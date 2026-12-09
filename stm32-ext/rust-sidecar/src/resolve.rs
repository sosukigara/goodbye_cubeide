use clap::Args;
use gimli::{
    AttributeValue, Dwarf, EndianSlice, EvaluationResult, Expression, Location, RunTimeEndian,
    SectionId, Unit, UnitOffset,
};
use object::{elf, Object, ObjectSection, ObjectSymbol, SectionFlags, SymbolKind};
use serde::Serialize;
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{self, BufWriter, Write};

const MAX_ARRAY_EXPAND: usize = 32;
const MAX_DEPTH: usize = 16;

#[derive(Args, Debug)]
pub struct ResolveArgs {
    /// Path to the compiled STM32 ELF file
    pub elf: String,

    /// Emit all resolved leaves
    #[arg(long = "all-members")]
    pub all_members: bool,

    /// Build writable RAM variable catalog
    #[arg(long = "catalog")]
    pub catalog: bool,

    /// Emit JSON output
    #[arg(long = "json")]
    pub json: bool,

    /// Specific member names to resolve
    #[arg(long = "member")]
    pub members: Vec<String>,

    /// Toolchain prefix (accepted for CLI compatibility with elf_resolve.py)
    #[arg(long = "prefix", default_value = "arm-none-eabi-")]
    pub _prefix: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Enumerator {
    pub name: String,
    pub value: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResolvedSymbol {
    pub name: String,
    pub address: String,
    pub offset: u64,
    pub size: u64,
    #[serde(rename = "type")]
    pub type_name: String,
    pub kind: String,
    pub signed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enumerators: Option<Vec<Enumerator>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_offset: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct IndexEntry {
    pub size: u64,
    pub kind: String,
    pub signed: bool,
    #[serde(rename = "type")]
    pub type_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enumerators: Option<Vec<Enumerator>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_offset: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TypeNode {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
    pub address: String,
    pub size: u64,
    #[serde(rename = "type")]
    pub type_name: String,
    pub kind: String,
    pub signed: bool,
    pub children: Vec<TypeNode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enumerators: Option<Vec<Enumerator>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_offset: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_elements: Option<u64>,
}

#[derive(Debug, Serialize)]
struct OutputBody {
    elf: String,
    base: String,
    end: String,
    size: u64,
    has_debug_info: bool,
    backend: &'static str,
    symbols: Vec<ResolvedSymbol>,
    tree: Option<TypeNode>,
    index: BTreeMap<String, IndexEntry>,
    unresolved: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    roots: Option<Vec<TypeNode>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    catalog_skipped: Option<usize>,
}

type Slice<'a> = EndianSlice<'a, RunTimeEndian>;

struct ParsedUnits<'a> {
    dwarf: Dwarf<Slice<'a>>,
    units: Vec<Unit<Slice<'a>>>,
    /// Complete struct/class/union definitions indexed by name.
    complete_types: HashMap<String, (usize, UnitOffset)>,
    /// Global variables indexed by linkage name -> (unit_idx, type_offset).
    vars_by_linkage: HashMap<String, (usize, UnitOffset)>,
    /// Global variables indexed by source name -> (unit_idx, type_offset).
    vars_by_name: HashMap<String, (usize, UnitOffset)>,
    /// Memoized display type names by (unit_idx, UnitOffset).
    display_cache: RefCell<HashMap<(usize, UnitOffset), String>>,
    /// Memoized byte sizes by (unit_idx, UnitOffset).
    size_cache: RefCell<HashMap<(usize, UnitOffset), u64>>,
}

fn is_ram_section(name: &str, flags: SectionFlags, kind: object::SectionKind) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.starts_with(".debug")
        || lower.starts_with(".rodata")
        || lower.starts_with(".text")
        || lower.starts_with(".isr_vector")
        || lower.starts_with(".init_array")
        || lower.starts_with(".fini_array")
        || lower.starts_with(".preinit_array")
        || lower.starts_with(".got")
        || lower.starts_with(".plt")
        || lower.starts_with(".arm.")
        || lower.starts_with(".comment")
        || lower.starts_with(".note")
    {
        return false;
    }
    if let SectionFlags::Elf { sh_flags } = flags {
        let alloc = (sh_flags & (elf::SHF_ALLOC as u64)) != 0;
        let write = (sh_flags & (elf::SHF_WRITE as u64)) != 0;
        let exec = (sh_flags & (elf::SHF_EXECINSTR as u64)) != 0;
        if alloc && write && !exec {
            return true;
        }
    }
    matches!(
        kind,
        object::SectionKind::Data | object::SectionKind::UninitializedData
    )
}

fn demangle_name(sym: &str) -> String {
    if sym.starts_with("_Z") {
        if let Ok(parsed) = cpp_demangle::Symbol::new(sym) {
            if let Ok(s) = parsed.demangle(&cpp_demangle::DemangleOptions::default()) {
                return s;
            }
        }
    }
    sym.to_string()
}

fn attr_string<'a>(
    dwarf: &Dwarf<Slice<'a>>,
    unit: &Unit<Slice<'a>>,
    val: AttributeValue<Slice<'a>>,
) -> Option<String> {
    dwarf
        .attr_string(unit, val)
        .ok()
        .and_then(|s| s.to_string().ok().map(|v| v.to_string()))
}

fn attr_udata<'a>(val: &AttributeValue<Slice<'a>>) -> Option<u64> {
    val.udata_value()
}

fn attr_sdata<'a>(val: &AttributeValue<Slice<'a>>) -> Option<i64> {
    val.sdata_value()
        .or_else(|| val.udata_value().map(|u| u as i64))
}

fn resolve_type_ref<'a>(
    unit_idx: usize,
    val: AttributeValue<Slice<'a>>,
    units: &[Unit<Slice<'a>>],
) -> Option<(usize, UnitOffset)> {
    match val {
        AttributeValue::UnitRef(off) => Some((unit_idx, off)),
        AttributeValue::DebugInfoRef(debug_off) => {
            for (idx, u) in units.iter().enumerate() {
                if let Some(local) = debug_off.to_unit_offset(&u.header) {
                    return Some((idx, local));
                }
            }
            None
        }
        _ => None,
    }
}

fn is_wrapper_tag(tag: gimli::DwTag) -> bool {
    matches!(
        tag,
        gimli::DW_TAG_typedef
            | gimli::DW_TAG_const_type
            | gimli::DW_TAG_volatile_type
            | gimli::DW_TAG_restrict_type
            | gimli::DW_TAG_atomic_type
    )
}

fn is_qualifier_tag(tag: gimli::DwTag) -> bool {
    matches!(
        tag,
        gimli::DW_TAG_const_type
            | gimli::DW_TAG_volatile_type
            | gimli::DW_TAG_restrict_type
            | gimli::DW_TAG_atomic_type
    )
}

fn is_container_tag(tag: gimli::DwTag) -> bool {
    matches!(
        tag,
        gimli::DW_TAG_structure_type | gimli::DW_TAG_class_type | gimli::DW_TAG_union_type
    )
}

impl<'a> ParsedUnits<'a> {
    fn from_elf(obj: &'a object::File<'a>) -> Result<Self, String> {
        let endian = if obj.is_little_endian() {
            RunTimeEndian::Little
        } else {
            RunTimeEndian::Big
        };
        let load_section = |id: SectionId| -> Result<Slice<'a>, gimli::Error> {
            let data: &'a [u8] = obj
                .section_by_name(id.name())
                .and_then(|s| s.data().ok())
                .unwrap_or(&[]);
            Ok(EndianSlice::new(data, endian))
        };
        let dwarf = Dwarf::load(load_section).map_err(|e| format!("DWARF load error: {e}"))?;
        let mut units = Vec::new();
        let mut iter = dwarf.units();
        while let Ok(Some(header)) = iter.next() {
            if let Ok(unit) = dwarf.unit(header) {
                units.push(unit);
            }
        }

        let mut complete_types: HashMap<String, (usize, UnitOffset)> = HashMap::new();
        let mut vars_by_linkage: HashMap<String, (usize, UnitOffset)> = HashMap::new();
        let mut vars_by_name: HashMap<String, (usize, UnitOffset)> = HashMap::new();

        for (u_idx, unit) in units.iter().enumerate() {
            let mut entries = unit.entries();
            let mut depth: isize = 0;
            let mut fn_depth: Option<isize> = None;
            while let Ok(Some((delta, entry))) = entries.next_dfs() {
                depth += delta;
                if let Some(fd) = fn_depth {
                    if depth <= fd {
                        fn_depth = None;
                    }
                }
                let tag = entry.tag();
                if matches!(
                    tag,
                    gimli::DW_TAG_subprogram | gimli::DW_TAG_inlined_subroutine
                ) && fn_depth.is_none()
                {
                    fn_depth = Some(depth);
                }

                if is_container_tag(tag) {
                    let is_decl = matches!(
                        entry.attr_value(gimli::DW_AT_declaration).ok().flatten(),
                        Some(AttributeValue::Flag(true))
                    );
                    if !is_decl {
                        if let Some(val) = entry.attr_value(gimli::DW_AT_name).ok().flatten() {
                            if let Some(name) = attr_string(&dwarf, unit, val) {
                                if !name.is_empty() {
                                    complete_types
                                        .entry(name)
                                        .or_insert((u_idx, entry.offset()));
                                }
                            }
                        }
                    }
                } else if tag == gimli::DW_TAG_variable {
                    // Prefer global / file-scope variables over function locals
                    let is_local = fn_depth.is_some();
                    let mut vname = entry
                        .attr_value(gimli::DW_AT_name)
                        .ok()
                        .flatten()
                        .and_then(|v| attr_string(&dwarf, unit, v));
                    let mut linkage = entry
                        .attr_value(gimli::DW_AT_linkage_name)
                        .ok()
                        .flatten()
                        .or_else(|| {
                            entry
                                .attr_value(gimli::DW_AT_MIPS_linkage_name)
                                .ok()
                                .flatten()
                        })
                        .and_then(|v| attr_string(&dwarf, unit, v));
                    let mut type_ref = entry
                        .attr_value(gimli::DW_AT_type)
                        .ok()
                        .flatten()
                        .and_then(|v| resolve_type_ref(u_idx, v, &units));

                    // Follow DW_AT_specification / DW_AT_abstract_origin if missing attrs
                    if vname.is_none() || type_ref.is_none() || linkage.is_none() {
                        if let Some(spec_val) = entry
                            .attr_value(gimli::DW_AT_specification)
                            .ok()
                            .flatten()
                            .or_else(|| {
                                entry
                                    .attr_value(gimli::DW_AT_abstract_origin)
                                    .ok()
                                    .flatten()
                            })
                        {
                            if let Some((su, so)) = resolve_type_ref(u_idx, spec_val, &units) {
                                if let Ok(se) = units[su].entry(so) {
                                    if vname.is_none() {
                                        vname = se
                                            .attr_value(gimli::DW_AT_name)
                                            .ok()
                                            .flatten()
                                            .and_then(|v| attr_string(&dwarf, &units[su], v));
                                    }
                                    if linkage.is_none() {
                                        linkage = se
                                            .attr_value(gimli::DW_AT_linkage_name)
                                            .ok()
                                            .flatten()
                                            .or_else(|| {
                                                se.attr_value(gimli::DW_AT_MIPS_linkage_name)
                                                    .ok()
                                                    .flatten()
                                            })
                                            .and_then(|v| attr_string(&dwarf, &units[su], v));
                                    }
                                    if type_ref.is_none() {
                                        type_ref = se
                                            .attr_value(gimli::DW_AT_type)
                                            .ok()
                                            .flatten()
                                            .and_then(|v| resolve_type_ref(su, v, &units));
                                    }
                                }
                            }
                        }
                    }

                    if let Some((tu, to)) = type_ref {
                        if !is_local {
                            if let Some(l) = linkage {
                                vars_by_linkage.entry(l).or_insert((tu, to));
                            }
                            if let Some(n) = vname {
                                vars_by_name.entry(n).or_insert((tu, to));
                            }
                        }
                    }
                }
            }
        }

        Ok(Self {
            dwarf,
            units,
            complete_types,
            vars_by_linkage,
            vars_by_name,
            display_cache: RefCell::new(HashMap::new()),
            size_cache: RefCell::new(HashMap::new()),
        })
    }

    fn peel(&self, mut loc: (usize, UnitOffset)) -> Option<(usize, UnitOffset)> {
        for _ in 0..16 {
            let entry = self.units[loc.0].entry(loc.1).ok()?;
            if !is_wrapper_tag(entry.tag()) {
                // If forward declaration of a struct/class, resolve complete definition
                if is_container_tag(entry.tag()) {
                    let is_decl = matches!(
                        entry.attr_value(gimli::DW_AT_declaration).ok().flatten(),
                        Some(AttributeValue::Flag(true))
                    );
                    if is_decl {
                        if let Some(val) = entry.attr_value(gimli::DW_AT_name).ok().flatten() {
                            if let Some(name) = attr_string(&self.dwarf, &self.units[loc.0], val) {
                                if let Some(&complete) = self.complete_types.get(&name) {
                                    return Some(complete);
                                }
                            }
                        }
                    }
                }
                return Some(loc);
            }
            let next_val = entry.attr_value(gimli::DW_AT_type).ok().flatten()?;
            loc = resolve_type_ref(loc.0, next_val, &self.units)?;
        }
        Some(loc)
    }

    fn peel_qualifiers(&self, mut loc: (usize, UnitOffset)) -> Option<(usize, UnitOffset)> {
        for _ in 0..16 {
            let entry = self.units[loc.0].entry(loc.1).ok()?;
            if !is_qualifier_tag(entry.tag()) {
                return Some(loc);
            }
            let next_val = entry.attr_value(gimli::DW_AT_type).ok().flatten()?;
            loc = resolve_type_ref(loc.0, next_val, &self.units)?;
        }
        Some(loc)
    }

    fn array_dims(&self, loc: (usize, UnitOffset)) -> Vec<usize> {
        let mut dims = Vec::new();
        let unit = &self.units[loc.0];
        if let Ok(mut tree) = unit.entries_tree(Some(loc.1)) {
            if let Ok(root) = tree.root() {
                let mut children = root.children();
                while let Ok(Some(child)) = children.next() {
                    let entry = child.entry();
                    if entry.tag() == gimli::DW_TAG_subrange_type {
                        if let Some(c) = entry
                            .attr_value(gimli::DW_AT_count)
                            .ok()
                            .flatten()
                            .and_then(|v| attr_udata(&v))
                        {
                            if c < 0x7FFF_FFFF {
                                dims.push(c as usize);
                                continue;
                            }
                        }
                        if let Some(ub) = entry
                            .attr_value(gimli::DW_AT_upper_bound)
                            .ok()
                            .flatten()
                            .and_then(|v| attr_sdata(&v))
                        {
                            let lb = entry
                                .attr_value(gimli::DW_AT_lower_bound)
                                .ok()
                                .flatten()
                                .and_then(|v| attr_sdata(&v))
                                .unwrap_or(0);
                            if ub >= lb && ub < 0x7FFF_FFFF {
                                dims.push((ub - lb + 1) as usize);
                                continue;
                            }
                        }
                        dims.push(0);
                    }
                }
            }
        }
        if dims.is_empty() {
            dims.push(0);
        }
        dims
    }

    fn display_type(&self, loc: (usize, UnitOffset), depth: usize) -> String {
        if depth > 12 {
            return "?".to_string();
        }
        if depth == 0 {
            if let Some(cached) = self.display_cache.borrow().get(&loc) {
                return cached.clone();
            }
        }
        let res = self.display_type_uncached(loc, depth);
        if depth == 0 {
            self.display_cache.borrow_mut().insert(loc, res.clone());
        }
        res
    }

    fn display_type_uncached(&self, loc: (usize, UnitOffset), depth: usize) -> String {
        if let Some(unqual) = self.peel_qualifiers(loc) {
            if let Ok(e) = self.units[unqual.0].entry(unqual.1) {
                if e.tag() == gimli::DW_TAG_typedef {
                    if let Some(v) = e.attr_value(gimli::DW_AT_name).ok().flatten() {
                        if let Some(name) = attr_string(&self.dwarf, &self.units[unqual.0], v) {
                            if !name.is_empty() {
                                return name;
                            }
                        }
                    }
                }
            }
        }
        let Some(core) = self.peel(loc) else {
            return "?".to_string();
        };
        let Ok(e) = self.units[core.0].entry(core.1) else {
            return "?".to_string();
        };
        match e.tag() {
            gimli::DW_TAG_pointer_type => {
                if let Some(inner_val) = e.attr_value(gimli::DW_AT_type).ok().flatten() {
                    if let Some(inner) = resolve_type_ref(core.0, inner_val, &self.units) {
                        return format!("{} *", self.display_type(inner, depth + 1));
                    }
                }
                "void *".to_string()
            }
            gimli::DW_TAG_array_type => {
                let dims = self.array_dims(core);
                let elem = e
                    .attr_value(gimli::DW_AT_type)
                    .ok()
                    .flatten()
                    .and_then(|v| resolve_type_ref(core.0, v, &self.units))
                    .map(|el| self.display_type(el, depth + 1))
                    .unwrap_or_else(|| "?".to_string());
                let mut out = elem;
                for d in dims {
                    out.push_str(&format!("[{d}]"));
                }
                out
            }
            gimli::DW_TAG_enumeration_type => {
                let name = e
                    .attr_value(gimli::DW_AT_name)
                    .ok()
                    .flatten()
                    .and_then(|v| attr_string(&self.dwarf, &self.units[core.0], v))
                    .unwrap_or_else(|| "<anonymous>".to_string());
                format!("enum {name}")
            }
            gimli::DW_TAG_structure_type
            | gimli::DW_TAG_class_type
            | gimli::DW_TAG_union_type => e
                .attr_value(gimli::DW_AT_name)
                .ok()
                .flatten()
                .and_then(|v| attr_string(&self.dwarf, &self.units[core.0], v))
                .unwrap_or_else(|| "struct <anonymous>".to_string()),
            _ => e
                .attr_value(gimli::DW_AT_name)
                .ok()
                .flatten()
                .and_then(|v| attr_string(&self.dwarf, &self.units[core.0], v))
                .unwrap_or_else(|| "?".to_string()),
        }
    }

    fn type_size(&self, loc: (usize, UnitOffset), depth: usize) -> u64 {
        if depth > 12 {
            return 0;
        }
        if depth == 0 {
            if let Some(&cached) = self.size_cache.borrow().get(&loc) {
                return cached;
            }
        }
        let res = self.type_size_uncached(loc, depth);
        if depth == 0 {
            self.size_cache.borrow_mut().insert(loc, res);
        }
        res
    }

    fn type_size_uncached(&self, loc: (usize, UnitOffset), depth: usize) -> u64 {
        let Some(core) = self.peel(loc) else {
            return 0;
        };
        let Ok(e) = self.units[core.0].entry(core.1) else {
            return 0;
        };
        if let Some(sz) = e
            .attr_value(gimli::DW_AT_byte_size)
            .ok()
            .flatten()
            .and_then(|v| attr_udata(&v))
        {
            if sz > 0 {
                return sz;
            }
        }
        match e.tag() {
            gimli::DW_TAG_pointer_type => self.units[core.0].header.address_size() as u64,
            gimli::DW_TAG_array_type => {
                let dims = self.array_dims(core);
                let total: u64 = dims.iter().map(|&d| d as u64).product();
                let elem_sz = e
                    .attr_value(gimli::DW_AT_type)
                    .ok()
                    .flatten()
                    .and_then(|v| resolve_type_ref(core.0, v, &self.units))
                    .map(|el| self.type_size(el, depth + 1))
                    .unwrap_or(0);
                total.saturating_mul(elem_sz)
            }
            _ => 0,
        }
    }

    fn is_char_base(&self, loc: (usize, UnitOffset)) -> bool {
        let Some(core) = self.peel(loc) else {
            return false;
        };
        let Ok(e) = self.units[core.0].entry(core.1) else {
            return false;
        };
        if e.tag() != gimli::DW_TAG_base_type {
            return false;
        }
        e.attr_value(gimli::DW_AT_name)
            .ok()
            .flatten()
            .and_then(|v| attr_string(&self.dwarf, &self.units[core.0], v))
            .map(|n| n == "char")
            .unwrap_or(false)
    }

    fn enumerators(&self, loc: (usize, UnitOffset)) -> Option<Vec<Enumerator>> {
        let mut out = Vec::new();
        let unit = &self.units[loc.0];
        if let Ok(mut tree) = unit.entries_tree(Some(loc.1)) {
            if let Ok(root) = tree.root() {
                let mut children = root.children();
                while let Ok(Some(child)) = children.next() {
                    let e = child.entry();
                    if e.tag() == gimli::DW_TAG_enumerator {
                        let name = e
                            .attr_value(gimli::DW_AT_name)
                            .ok()
                            .flatten()
                            .and_then(|v| attr_string(&self.dwarf, unit, v));
                        let value = e
                            .attr_value(gimli::DW_AT_const_value)
                            .ok()
                            .flatten()
                            .and_then(|v| attr_sdata(&v));
                        if let (Some(n), Some(val)) = (name, value) {
                            out.push(Enumerator { name: n, value: val });
                        }
                    }
                }
            }
        }
        if out.is_empty() {
            None
        } else {
            Some(out)
        }
    }

    fn member_offset(&self, unit_idx: usize, entry: &gimli::DebuggingInformationEntry<'_, '_, Slice<'a>>) -> Option<u64> {
        if let Some(val) = entry
            .attr_value(gimli::DW_AT_data_member_location)
            .ok()
            .flatten()
        {
            if let Some(u) = attr_udata(&val) {
                return Some(u);
            }
            if let Some(expr) = val.exprloc_value() {
                return eval_member_expr(expr, self.units[unit_idx].encoding());
            }
        }
        if let Some(bit_off) = entry
            .attr_value(gimli::DW_AT_data_bit_offset)
            .ok()
            .flatten()
            .and_then(|v| attr_udata(&v))
        {
            return Some(bit_off / 8);
        }
        None
    }

    #[allow(clippy::too_many_arguments)]
    fn build_node(
        &self,
        name: String,
        path: String,
        display: Option<String>,
        type_loc: (usize, UnitOffset),
        base_addr: u64,
        rel_offset: u64,
        bit_size: Option<u64>,
        bit_offset: Option<u64>,
        leaves: &mut Vec<ResolvedSymbol>,
        seen: &mut HashSet<(usize, usize)>,
        depth: usize,
    ) -> TypeNode {
        let addr_str = format!("0x{:08x}", base_addr.saturating_add(rel_offset));
        let type_name = self.display_type(type_loc, 0);
        let core_opt = self.peel(type_loc);
        let size = self.type_size(type_loc, 0);

        let Some(core) = core_opt else {
            let sym = ResolvedSymbol {
                name: path.clone(),
                address: addr_str.clone(),
                offset: rel_offset,
                size,
                type_name: type_name.clone(),
                kind: "unknown".to_string(),
                signed: false,
                enumerators: None,
                length: None,
                bit_size,
                bit_offset,
            };
            leaves.push(sym);
            return TypeNode {
                name,
                path: Some(path),
                offset: Some(rel_offset),
                display,
                address: addr_str,
                size,
                type_name,
                kind: "unknown".to_string(),
                signed: false,
                children: Vec::new(),
                enumerators: None,
                length: None,
                bit_size,
                bit_offset,
                truncated: None,
                total_elements: None,
            };
        };

        let Ok(core_entry) = self.units[core.0].entry(core.1) else {
            return TypeNode {
                name,
                path: Some(path),
                offset: Some(rel_offset),
                display,
                address: addr_str,
                size,
                type_name,
                kind: "unknown".to_string(),
                signed: false,
                children: Vec::new(),
                enumerators: None,
                length: None,
                bit_size,
                bit_offset,
                truncated: None,
                total_elements: None,
            };
        };

        let tag = core_entry.tag();

        // Struct / Class / Union container
        if is_container_tag(tag) && depth < MAX_DEPTH {
            let key = (core.0, core.1 .0);
            if seen.insert(key) {
                let is_union = tag == gimli::DW_TAG_union_type;
                let mut children = Vec::new();
                let mut member_specs: Vec<(String, (usize, UnitOffset), u64, Option<u64>, Option<u64>, bool)> = Vec::new();

                if let Ok(mut tree) = self.units[core.0].entries_tree(Some(core.1)) {
                    if let Ok(root) = tree.root() {
                        let mut ch = root.children();
                        while let Ok(Some(cnode)) = ch.next() {
                            let ce = cnode.entry();
                            let ctag = ce.tag();
                            if ctag != gimli::DW_TAG_member && ctag != gimli::DW_TAG_inheritance {
                                continue;
                            }
                            let is_decl = matches!(
                                ce.attr_value(gimli::DW_AT_declaration).ok().flatten(),
                                Some(AttributeValue::Flag(true))
                            );
                            if is_decl {
                                continue;
                            }
                            let m_off = match self.member_offset(core.0, ce) {
                                Some(o) => o,
                                None if is_union => 0,
                                None => continue,
                            };
                            let Some(m_type_val) = ce.attr_value(gimli::DW_AT_type).ok().flatten() else {
                                continue;
                            };
                            let Some(m_type) = resolve_type_ref(core.0, m_type_val, &self.units) else {
                                continue;
                            };
                            let m_name = ce
                                .attr_value(gimli::DW_AT_name)
                                .ok()
                                .flatten()
                                .and_then(|v| attr_string(&self.dwarf, &self.units[core.0], v))
                                .unwrap_or_default();
                            let bsize = ce
                                .attr_value(gimli::DW_AT_bit_size)
                                .ok()
                                .flatten()
                                .and_then(|v| attr_udata(&v));
                            let boff = if bsize.is_some() {
                                ce.attr_value(gimli::DW_AT_data_bit_offset)
                                    .ok()
                                    .flatten()
                                    .and_then(|v| attr_udata(&v))
                                    .or_else(|| Some(m_off * 8))
                            } else {
                                None
                            };
                            member_specs.push((
                                m_name,
                                m_type,
                                m_off,
                                bsize,
                                boff,
                                ctag == gimli::DW_TAG_inheritance,
                            ));
                        }
                    }
                }

                for (m_name, m_type, m_off, bsize, boff, is_base) in member_specs {
                    if is_base && m_name.is_empty() {
                        // Flatten anonymous base class members into current struct
                        let sub = self.build_node(
                            String::new(),
                            path.clone(),
                            None,
                            m_type,
                            base_addr,
                            rel_offset + m_off,
                            None,
                            None,
                            leaves,
                            seen,
                            depth + 1,
                        );
                        children.extend(sub.children);
                        continue;
                    }
                    if m_name.is_empty() {
                        // Anonymous inner struct/union: flatten children
                        let sub = self.build_node(
                            String::new(),
                            path.clone(),
                            None,
                            m_type,
                            base_addr,
                            rel_offset + m_off,
                            None,
                            None,
                            leaves,
                            seen,
                            depth + 1,
                        );
                        children.extend(sub.children);
                        continue;
                    }
                    let child_path = if path.is_empty() {
                        m_name.clone()
                    } else {
                        format!("{path}.{m_name}")
                    };
                    let child = self.build_node(
                        m_name,
                        child_path,
                        None,
                        m_type,
                        base_addr,
                        rel_offset + m_off,
                        bsize,
                        boff,
                        leaves,
                        seen,
                        depth + 1,
                    );
                    children.push(child);
                }
                seen.remove(&key);

                return TypeNode {
                    name,
                    path: Some(path),
                    offset: Some(rel_offset),
                    display,
                    address: addr_str,
                    size,
                    type_name,
                    kind: "struct".to_string(),
                    signed: false,
                    children,
                    enumerators: None,
                    length: None,
                    bit_size: None,
                    bit_offset: None,
                    truncated: None,
                    total_elements: None,
                };
            }
        }

        // Array type
        if tag == gimli::DW_TAG_array_type && depth < MAX_DEPTH {
            let dims = self.array_dims(core);
            let count = dims.first().copied().unwrap_or(0);
            let elem_ref = core_entry
                .attr_value(gimli::DW_AT_type)
                .ok()
                .flatten()
                .and_then(|v| resolve_type_ref(core.0, v, &self.units));

            if let Some(el) = elem_ref {
                if dims.len() == 1 && self.is_char_base(el) && count > 0 {
                    let sym = ResolvedSymbol {
                        name: path.clone(),
                        address: addr_str.clone(),
                        offset: rel_offset,
                        size: count as u64,
                        type_name: type_name.clone(),
                        kind: "string".to_string(),
                        signed: false,
                        enumerators: None,
                        length: Some(count as u64),
                        bit_size: None,
                        bit_offset: None,
                    };
                    leaves.push(sym);
                    return TypeNode {
                        name,
                        path: Some(path),
                        offset: Some(rel_offset),
                        display,
                        address: addr_str,
                        size: count as u64,
                        type_name,
                        kind: "string".to_string(),
                        signed: false,
                        children: Vec::new(),
                        enumerators: None,
                        length: Some(count as u64),
                        bit_size: None,
                        bit_offset: None,
                        truncated: None,
                        total_elements: None,
                    };
                }

                let elem_sz = self.type_size(el, 0);
                let expand = count.min(MAX_ARRAY_EXPAND);
                let mut children = Vec::with_capacity(expand);
                if elem_sz > 0 {
                    for i in 0..expand {
                        let idx_name = format!("[{i}]");
                        let child_path = format!("{path}[{i}]");
                        let child = self.build_node(
                            idx_name,
                            child_path,
                            None,
                            el,
                            base_addr,
                            rel_offset + (i as u64) * elem_sz,
                            None,
                            None,
                            leaves,
                            seen,
                            depth + 1,
                        );
                        children.push(child);
                    }
                }
                let truncated = if count > MAX_ARRAY_EXPAND {
                    Some(true)
                } else {
                    None
                };
                let total_elements = if count > MAX_ARRAY_EXPAND {
                    Some(count as u64)
                } else {
                    None
                };
                return TypeNode {
                    name,
                    path: Some(path),
                    offset: Some(rel_offset),
                    display,
                    address: addr_str,
                    size,
                    type_name,
                    kind: "array".to_string(),
                    signed: false,
                    children,
                    enumerators: None,
                    length: Some(count as u64),
                    bit_size: None,
                    bit_offset: None,
                    truncated,
                    total_elements,
                };
            }
        }

        // Scalar / Bool / Float / Enum / Pointer / Bitfield leaf
        let (mut kind, signed, enumerators) = match tag {
            gimli::DW_TAG_enumeration_type => {
                let signed = core_entry
                    .attr_value(gimli::DW_AT_type)
                    .ok()
                    .flatten()
                    .and_then(|v| resolve_type_ref(core.0, v, &self.units))
                    .and_then(|tl| self.peel(tl))
                    .and_then(|pl| self.units[pl.0].entry(pl.1).ok())
                    .and_then(|be| be.attr_value(gimli::DW_AT_encoding).ok().flatten())
                    .map(|enc| {
                        matches!(
                            enc,
                            AttributeValue::Encoding(
                                gimli::DW_ATE_signed | gimli::DW_ATE_signed_char
                            )
                        )
                    })
                    .unwrap_or(false);
                ("enum".to_string(), signed, self.enumerators(core))
            }
            gimli::DW_TAG_pointer_type => ("scalar".to_string(), false, None),
            gimli::DW_TAG_base_type => {
                match core_entry
                    .attr_value(gimli::DW_AT_encoding)
                    .ok()
                    .flatten()
                {
                    Some(AttributeValue::Encoding(gimli::DW_ATE_boolean)) => {
                        ("bool".to_string(), false, None)
                    }
                    Some(AttributeValue::Encoding(gimli::DW_ATE_float)) => {
                        ("float".to_string(), true, None)
                    }
                    Some(AttributeValue::Encoding(
                        gimli::DW_ATE_signed | gimli::DW_ATE_signed_char,
                    )) => ("scalar".to_string(), true, None),
                    _ => ("scalar".to_string(), false, None),
                }
            }
            _ => ("scalar".to_string(), false, None),
        };

        if bit_size.is_some() {
            kind = "bitfield".to_string();
        }

        if !path.is_empty() {
            leaves.push(ResolvedSymbol {
                name: path.clone(),
                address: addr_str.clone(),
                offset: rel_offset,
                size,
                type_name: type_name.clone(),
                kind: kind.clone(),
                signed,
                enumerators: enumerators.clone(),
                length: None,
                bit_size,
                bit_offset,
            });
        }

        TypeNode {
            name,
            path: Some(path),
            offset: Some(rel_offset),
            display,
            address: addr_str,
            size,
            type_name,
            kind,
            signed,
            children: Vec::new(),
            enumerators,
            length: None,
            bit_size,
            bit_offset,
            truncated: None,
            total_elements: None,
        }
    }
}

fn eval_member_expr(expr: Expression<Slice<'_>>, encoding: gimli::Encoding) -> Option<u64> {
    let mut eval = expr.evaluation(encoding);
    let mut res = eval.evaluate().ok()?;
    while res != EvaluationResult::Complete {
        match res {
            EvaluationResult::RequiresRelocatedAddress(a) => {
                res = eval.resume_with_relocated_address(a).ok()?;
            }
            _ => return None,
        }
    }
    let pieces = eval.result();
    if let Some(piece) = pieces.first() {
        if let Location::Address { address } = piece.location {
            return Some(address);
        }
    }
    None
}

fn index_of(leaves: &[ResolvedSymbol]) -> BTreeMap<String, IndexEntry> {
    let mut map = BTreeMap::new();
    for leaf in leaves {
        map.insert(
            leaf.name.clone(),
            IndexEntry {
                size: leaf.size,
                kind: leaf.kind.clone(),
                signed: leaf.signed,
                type_name: leaf.type_name.clone(),
                enumerators: leaf.enumerators.clone(),
                length: leaf.length,
                bit_size: leaf.bit_size,
                bit_offset: leaf.bit_offset,
            },
        );
    }
    map
}

pub fn run(args: ResolveArgs) -> i32 {
    let data = match fs::read(&args.elf) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("elf_resolve: cannot read {}: {e}", args.elf);
            return 2;
        }
    };
    let obj = match object::File::parse(&*data) {
        Ok(o) => o,
        Err(e) => {
            eprintln!("elf_resolve: invalid ELF {}: {e}", args.elf);
            return 2;
        }
    };

    let has_debug_info = obj.section_by_name(".debug_info").is_some();
    let has_symtab = obj.section_by_name(".symtab").is_some();
    if !has_symtab || !has_debug_info {
        eprintln!(
            "elf_resolve: ELF has no debug info (stripped or built without -g). Rebuild with -g3.\nelf={}",
            args.elf
        );
        return 2;
    }

    let parsed = match ParsedUnits::from_elf(&obj) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("elf_resolve: {e}\nelf={}", args.elf);
            return 2;
        }
    };

    // Collect symtab candidates (writable RAM OBJECTs) and optional `debug` symbol
    let mut debug_sym: Option<(u64, u64)> = None;
    let mut ram_candidates: Vec<(String, u64, u64)> = Vec::new();
    let mut seen_sym: HashSet<String> = HashSet::new();

    for sym in obj.symbols() {
        let Ok(name) = sym.name() else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        if name == "debug" && sym.address() != 0 {
            debug_sym = Some((sym.address(), sym.size()));
        }
        if sym.kind() != SymbolKind::Data || sym.size() == 0 {
            continue;
        }
        let Some(sec_idx) = sym.section_index() else {
            continue;
        };
        let Ok(sec) = obj.section_by_index(sec_idx) else {
            continue;
        };
        let sec_name = sec.name().unwrap_or("");
        if !is_ram_section(sec_name, sec.flags(), sec.kind()) {
            continue;
        }
        if seen_sym.insert(name.to_string()) {
            ram_candidates.push((name.to_string(), sym.address(), sym.size()));
        }
    }

    let mut debug_tree: Option<TypeNode> = None;
    let mut debug_leaves: Vec<ResolvedSymbol> = Vec::new();
    let mut base_addr: u64 = 0;
    let mut win_size: u64 = 0;

    if let Some((addr, sz)) = debug_sym {
        if let Some(&type_loc) = parsed.vars_by_name.get("debug") {
            if let Some(core) = parsed.peel(type_loc) {
                if let Ok(ce) = parsed.units[core.0].entry(core.1) {
                    if is_container_tag(ce.tag()) {
                        let mut seen = HashSet::new();
                        let tree = parsed.build_node(
                            "debug".to_string(),
                            String::new(),
                            None,
                            type_loc,
                            addr,
                            0,
                            None,
                            None,
                            &mut debug_leaves,
                            &mut seen,
                            0,
                        );
                        base_addr = addr;
                        win_size = sz.max(tree.size);
                        debug_tree = Some(tree);
                    }
                }
            }
        }
    }

    let mut catalog_roots: Option<Vec<TypeNode>> = None;
    let mut catalog_flats: Vec<ResolvedSymbol> = Vec::new();
    let mut catalog_skipped: Option<usize> = None;

    if args.catalog {
        let mut roots = Vec::new();
        let mut skipped = 0usize;
        for (sym_name, addr, _sz) in &ram_candidates {
            if debug_tree.is_some() && sym_name == "debug" {
                continue;
            }
            let hit = parsed
                .vars_by_linkage
                .get(sym_name)
                .or_else(|| parsed.vars_by_name.get(sym_name));
            let Some(&type_loc) = hit else {
                skipped += 1;
                continue;
            };
            let display = demangle_name(sym_name);
            let mut seen = HashSet::new();
            let root = parsed.build_node(
                sym_name.clone(),
                sym_name.clone(),
                Some(display),
                type_loc,
                *addr,
                0,
                None,
                None,
                &mut catalog_flats,
                &mut seen,
                0,
            );
            roots.push(root);
        }
        catalog_roots = Some(roots);
        catalog_skipped = Some(skipped);
    }

    if debug_tree.is_none() && catalog_roots.is_none() {
        eprintln!(
            "elf_resolve: no struct/union DIE for the `debug` global and --catalog not requested\nelf={}",
            args.elf
        );
        return 2;
    }

    let mut symbols = Vec::new();
    let mut unresolved = Vec::new();
    if args.all_members {
        symbols.extend(debug_leaves.iter().cloned());
        if !args.members.is_empty() {
            let existing: HashSet<String> = symbols.iter().map(|s| s.name.clone()).collect();
            for m in &args.members {
                if !existing.contains(m) {
                    unresolved.push(m.clone());
                }
            }
        }
    } else if !args.members.is_empty() {
        let by_name: HashMap<&str, &ResolvedSymbol> =
            debug_leaves.iter().map(|l| (l.name.as_str(), l)).collect();
        for m in &args.members {
            if let Some(leaf) = by_name.get(m.as_str()) {
                symbols.push((*leaf).clone());
            } else {
                unresolved.push(m.clone());
            }
        }
    } else {
        symbols.extend(debug_leaves.iter().cloned());
    }

    if args.catalog {
        symbols.extend(catalog_flats);
    }

    let index = index_of(&symbols);
    let body = OutputBody {
        elf: args.elf,
        base: format!("0x{:08x}", base_addr),
        end: format!("0x{:08x}", base_addr.saturating_add(win_size)),
        size: win_size,
        has_debug_info: true,
        backend: "rust-gimli",
        symbols,
        tree: debug_tree,
        index,
        unresolved,
        roots: catalog_roots,
        catalog_skipped,
    };

    let stdout = io::stdout();
    let mut writer = BufWriter::new(stdout.lock());
    if let Err(e) = serde_json::to_writer(&mut writer, &body) {
        eprintln!("elf_resolve: json serialize error: {e}");
        return 2;
    }
    let _ = writeln!(writer);
    let _ = writer.flush();
    0
}

#[allow(dead_code)]
fn _cow_str(s: Cow<'_, str>) -> String {
    s.into_owned()
}
