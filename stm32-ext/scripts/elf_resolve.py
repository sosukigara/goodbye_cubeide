#!/usr/bin/env python3
r"""ELF/DWARF type-tree resolver for the Live monitor.

Resolves `debug` (volatile DebugGlobal, see unit_omni3/Core/Inc/debug.hpp)
base address + size from a build-ext .elf, per build (re-resolve every
build; addresses shift when the struct layout changes), plus the *whole*
type tree of that struct so the sidebar can browse nested / anonymous
groups and decode each leaf from its DWARF type.

Strategy (in order):
  1. pyelftools (if importable): symbol table for `debug` + a DWARF DIE walk
     that produces the full type tree.
  2. Fallback: `arm-none-eabi-nm -S` for base+size, plus
     `arm-none-eabi-readelf --debug-dump=info` parsed into the very same
     DIE model, so the fallback output is structurally identical.

Stripped ELF (no .debug_info / no symtab) is NOT silently accepted:
exits 2 with an explicit message demanding a Debug -g3 rebuild.

Usage:
  elf_resolve.py <firmware.elf> [--prefix arm-none-eabi-] [--json]
      [--member sys.loop_hz]  (repeatable; default: a curated watch list)
      [--all-members]         (every leaf of DebugGlobal, declaration order)
      [--catalog]             (every writable RAM variable as extra roots)

Output (--json, one object on stdout):
  {"elf": path, "base": "0x200000b4", "size": 976, "end": "0x20000484",
   "has_debug_info": true, "backend": "pyelftools|nm+readelf",
   "symbols": [{"name": "sys.loop_hz", "address": "0x200000b4", "offset": 0,
                "size": 4, "type": "uint32_t", "kind": "scalar",
                "signed": false}, ...],
   "tree": {"name": "debug", "path": "", "address": "0x200000b4", "size": 976,
            "type": "DebugGlobal", "kind": "struct", "children": [...]},
    "index": {"sys.loop_hz": {"size": 4, "kind": "scalar", "signed": false,
                              "type": "uint32_t"}, ...},
    "unresolved": ["name", ...]}

With --catalog two fields are appended and `symbols`/`index` gain one flat
entry per catalog path; everything else is byte-identical to the call
without it:
    "roots": [{"name": "debug", "path": "debug", "display": "debug", ...}],
    "catalog_skipped": 12 (candidates with no DWARF type: skipped, counted)

Three `size` meanings coexist; do not conflate them:
  * top-level `size`              -> byte span of the DebugGlobal window
  * `tree` container node `size`  -> byte span of that struct / array
  * `symbols[].size`, tree leaf `size`, `index[].size` -> member width, bytes

Only stdlib + optional pyelftools. Never touches firmware sources.
"""
import bisect
import hashlib
import json
import math
import os
import re
import subprocess
import sys

# Curated default watch list: stable, high-signal DebugGlobal leaves.
# (The full struct has 324 leaves; --all-members lists every one of them,
# and `tree` always describes the whole struct either way.)
DEFAULT_MEMBERS = [
    "sys.loop_hz",
    "sys.loop_period_us",
    "sys.uptime_ms",
    "comm.tn3_tx_count",
    "comm.tn3_rx_count",
    "drive.motor_timeout",
    "drive.drive_mode",
    "nav.odom_source_active",
    "nav.robot_yaw_deg",
    "periph.max_output_current_a",
]

STRIP_ERROR = (
    "ELF has no debug info (stripped or built without -g). "
    "Rebuild the Debug configuration with -g3 (todo3 enforces -g3+-Og) "
    "and re-resolve: ninja -C build-ext"
)

MISSING_DEBUG = ("symbol `debug` not found; is this a firmware ELF with "
                 "debug.hpp linked in?")

CATALOG_ONLY_NOTICE = (
    "project has no DebugGlobal `debug` symbol; "
    "using the RAM-variable catalog instead "
    "(DWARF is present but the `debug` struct is absent)"
)

STRUCT_NAME = "DebugGlobal"

RAM_SECTION_PREFIXES = (".data", ".bss", ".ccmram", ".ram", ".sram",
                        ".noinit")
EXCLUDED_RAM_SECTIONS = (
    ".init_array",
    ".fini_array",
    ".preinit_array",
    ".got",
    ".tdata",
    ".tbss",
    ".dynamic",
    ".ctors",
    ".dtors",
)
SHF_WRITE = 0x1

# Cap inline array expansion to avoid OOM/UI freeze on large DMA/heap buffers.
MAX_INLINE_ARRAY = 64

# DW_AT_encoding is a numeric constant, never a string (spec 1.2).
DW_ATE_BOOLEAN = 0x02
DW_ATE_FLOAT = 0x04
DW_ATE_SIGNED = 0x05
DW_ATE_SIGNED_CHAR = 0x06

DW_OP_CONST1U = 0x08
DW_OP_CONST1S = 0x09
DW_OP_CONST2U = 0x0A
DW_OP_CONST2S = 0x0B
DW_OP_CONST4U = 0x0C
DW_OP_CONST4S = 0x0D
DW_OP_CONST8U = 0x0E
DW_OP_CONST8S = 0x0F
DW_OP_CONSTU = 0x10
DW_OP_CONSTS = 0x11
DW_OP_PLUS = 0x22
DW_OP_PLUS_UCONST = 0x23
DW_OP_LIT0 = 0x30
DW_OP_LIT31 = 0x4F


def _is_signed_encoding(enc):
    """True for DW_ATE_signed (0x05) and DW_ATE_signed_char (0x06).

    `int8_t` is a DW_TAG_typedef onto `signed char`, which is encoding 0x06
    and not 0x05, so testing only for 0x05 renders every int8_t as 0..255.
    """
    return enc in (DW_ATE_SIGNED, DW_ATE_SIGNED_CHAR)


WRAPPER_TAGS = (
    "DW_TAG_typedef",
    "DW_TAG_const_type",
    "DW_TAG_volatile_type",
    "DW_TAG_restrict_type",
    "DW_TAG_atomic_type",
    "DW_TAG_immutable_type",
)
CONTAINER_TAGS = (
    "DW_TAG_structure_type",
    "DW_TAG_union_type",
    "DW_TAG_class_type",
)
INTERESTING_TAGS = (
    "DW_TAG_member",
    "DW_TAG_inheritance",
    "DW_TAG_structure_type",
    "DW_TAG_union_type",
    "DW_TAG_class_type",
    "DW_TAG_array_type",
    "DW_TAG_subrange_type",
    "DW_TAG_enumerator",
)

# Frozensets for O(1) hot-path membership checks.
_WRAPPER_TAGS = frozenset(WRAPPER_TAGS)
_QUALIFIER_TAGS = frozenset(t for t in WRAPPER_TAGS if t != "DW_TAG_typedef")
_CONTAINER_TAGS = frozenset(CONTAINER_TAGS)
_INTERESTING_TAGS = frozenset(INTERESTING_TAGS)
_FUNCTION_SCOPE_TAGS = frozenset((
    "DW_TAG_subprogram",
    "DW_TAG_inlined_subroutine",
    "DW_TAG_lexical_block",
))
_STRUCT_FALLBACK_TAGS = frozenset((
    "DW_TAG_structure_type",
    "DW_TAG_class_type",
))
_MISSING = object()


class StripError(RuntimeError):
    """No usable DWARF. Reported, never guessed around."""


class MissingDebug(RuntimeError):
    """Symbol table is there but the `debug` object is not."""


def run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True)


# ---------------------------------------------------------------------------
# nm / readelf probes (fallback backend + strip check)
# ---------------------------------------------------------------------------


def nm_symbols(elf, prefix):
    """Return (symtab dict name->(addr,size,type), has_symtab)."""
    p = run([f"{prefix}nm", "-S", elf])
    if p.returncode != 0:
        # No symtab at all (fully stripped): nm errors out.
        return {}, False
    syms = {}
    for line in p.stdout.splitlines():
        parts = line.split()
        n = len(parts)
        if n == 4:
            addr, size, typ, name = parts
            try:
                syms[name] = (int(addr, 16), int(size, 16), typ)
            except ValueError:
                continue
        elif n == 3:
            addr, typ, name = parts
            try:
                syms[name] = (int(addr, 16), 0, typ)
            except ValueError:
                continue
    return syms, True


def has_debug_info(elf, prefix):
    p = run([f"{prefix}readelf", "-S", elf])
    if p.returncode != 0:
        return False
    return ".debug_info" in p.stdout


# ---------------------------------------------------------------------------
# Backend-independent DIE model
#
# Nodes are plain dicts, so the pyelftools adapter and the readelf text
# parser produce identical trees and the walker below is written once:
#   tag, name, type, loc, byte_size, encoding, bit_size, data_bit_offset,
#   bit_offset, upper_bound, lower_bound, count, const_value,
#   declaration, external, specification, abstract_origin, children
# `type` is always a CU-global .debug_info offset (ref_addr form included).
# ---------------------------------------------------------------------------


class DwarfModel:
    """A resolved DIE graph: one root node plus a lazy offset -> node lookup.

    The lookup is lazy on purpose. `uint32_t` and every other base type is a
    top-level DIE of the compile unit, not a descendant of DebugGlobal, so a
    pure tree walk cannot build a complete offset map up front.
    """

    __slots__ = (
        "root",
        "_lookup",
        "_peel_cache",
        "_display_cache",
        "_type_info_cache",
        "catalog_variables",
        "complete_types",
    )

    def __init__(self, root, lookup, complete_types=None):
        self.root = root
        self._lookup = lookup
        self._peel_cache = {}
        self._display_cache = {}
        self._type_info_cache = {}
        self.catalog_variables = ({}, {})
        self.complete_types = complete_types if complete_types is not None else {}

    def resolve(self, ref):
        if ref is None or not isinstance(ref, int) or isinstance(ref, bool):
            return None
        return self._lookup(ref)


def peel(model, node, limit=16):
    """Descend through typedef/qualifier wrappers to the real type DIE.

    Required for size/signedness: `uint32_t` is a DW_TAG_typedef whose own
    DW_AT_byte_size is 0 in this firmware.
    """
    if node is None:
        return None
    if node.get("tag") not in _WRAPPER_TAGS:
        return node
    cache = getattr(model, "_peel_cache", None)
    key = id(node)
    if cache is not None and limit == 16 and key in cache:
        return cache[key]
    cur = node
    seen = 0
    while (cur is not None and cur.get("tag") in _WRAPPER_TAGS
           and seen < limit):
        cur = model.resolve(cur.get("type"))
        seen += 1
    if cache is not None and limit == 16:
        cache[key] = cur
    return cur


def _peel_qualifiers(model, node, limit=16):
    """Descend through const/volatile/restrict/atomic wrappers, stopping at typedef."""
    seen = 0
    while (node is not None and node.get("tag") in _QUALIFIER_TAGS
           and seen < limit):
        node = model.resolve(node.get("type"))
        seen += 1
    return node


def _resolve_var_attrs(node, lookup, limit=4):
    """Fill missing name/linkage/type from DW_AT_specification / DW_AT_abstract_origin."""
    name = node.get("name")
    linkage = node.get("linkage")
    ref = node.get("type")
    if name is not None and ref is not None and linkage is not None:
        return name, linkage, ref
    cur = node
    for _ in range(limit):
        origin_ref = cur.get("specification")
        if origin_ref is None:
            origin_ref = cur.get("abstract_origin")
        if not isinstance(origin_ref, int) or isinstance(origin_ref, bool):
            break
        origin = lookup(origin_ref)
        if origin is None or origin is cur:
            break
        if name is None:
            name = origin.get("name")
        if linkage is None:
            linkage = origin.get("linkage")
        if ref is None:
            ref = origin.get("type")
        if name is not None and ref is not None and linkage is not None:
            break
        cur = origin
    return name, linkage, ref


def _variable_root(nodes, lookup):
    """Root struct DIE from the `debug` variable's own DW_AT_type.

    Only DW_TAG_variable candidates count: a member or a type may share
    the name `debug`. Returns (root, actual); actual names the peeled
    type so the failure message can say what was really found.
    Prefers complete (non-declaration) container DIEs and non-local variables.
    """
    actual = None
    best = None
    best_rank = -1  # 0=local/decl, 1=local/complete, 2=global/decl, 3=global/complete
    for node in nodes:
        if node.get("tag") != "DW_TAG_variable":
            continue
        vname, _linkage, ref = _resolve_var_attrs(node, lookup)
        if vname != "debug":
            continue
        if not isinstance(ref, int) or isinstance(ref, bool):
            continue
        target = lookup(ref)
        if target is None:
            continue
        peeled, seen = target, 0
        while (peeled is not None and peeled.get("tag") in _WRAPPER_TAGS
               and seen < 16):
            nxt = peeled.get("type")
            if not isinstance(nxt, int) or isinstance(nxt, bool):
                peeled = None
                break
            peeled = lookup(nxt)
            seen += 1
        if actual is None and peeled is not None:
            actual = peeled.get("name") or peeled.get("tag")
        if peeled is not None and peeled.get("tag") in _CONTAINER_TAGS:
            is_global = not node.get("is_local", False)
            is_complete = not peeled.get("declaration", False)
            rank = (2 if is_global else 0) + (1 if is_complete else 0)
            if rank > best_rank:
                best = peeled
                best_rank = rank
                if rank == 3:
                    return best, actual
    return best, actual


def _no_root_message(actual, struct_name):
    return (
        f"no struct/union DIE for the `debug` global "
        f"(type `{actual or 'unknown'}`, fallback `{struct_name}`); "
        f"is this a firmware ELF with debug.hpp linked in?")


def _int(node, key):
    v = node.get(key)
    return int(v) if isinstance(v, int) and not isinstance(v, bool) else 0


def _leaf_size(node):
    return _int(node, "byte_size") if node is not None else 0


def _subrange_count(node):
    if node.get("count") is not None:
        c = _int(node, "count")
        if c < 0 or c >= 0x7FFFFFFF:
            return 0
        return c
    if node.get("upper_bound") is not None:
        ub = _int(node, "upper_bound")
        if ub < 0 or ub >= 0x7FFFFFFF:
            return 0
        lb = _int(node, "lower_bound") if node.get("lower_bound") is not None else 0
        if lb < 0 or ub < lb:
            return 0
        return ub - lb + 1
    return 0


def _array_dims(model, array_node):
    dims = [_subrange_count(c) for c in array_node.get("children") or ()
            if c.get("tag") == "DW_TAG_subrange_type"]
    if dims:
        return dims
    # Some producers hang the bound straight off the array DIE.
    if (array_node.get("count") is not None
            or array_node.get("upper_bound") is not None):
        return [_subrange_count(array_node)]
    return [0]


def _display_type(model, declared):
    """C type name of a member's declared type; a typedef keeps its name."""
    if declared is None:
        return "?"
    cache = getattr(model, "_display_cache", None)
    key = id(declared)
    if cache is not None and key in cache:
        return cache[key]
    res = _display_type_uncached(model, declared)
    if cache is not None:
        cache[key] = res
    return res


def _display_type_uncached(model, declared):
    # Preserve typedef names even when wrapped in const/volatile/etc.
    unqual = _peel_qualifiers(model, declared)
    if unqual is not None and unqual.get("tag") == "DW_TAG_typedef" and unqual.get("name"):
        return unqual["name"]
    core = peel(model, declared)
    if core is None:
        return declared.get("name") or "?"
    tag = core.get("tag")
    if tag == "DW_TAG_array_type":
        # Collect nested anonymous array DIEs outer-first so int[2][3] never
        # renders backwards as int[3][2], while stopping at typedef'd arrays.
        dims = list(_array_dims(model, core))
        cur_decl = model.resolve(core.get("type"))
        seen = 0
        while cur_decl is not None and seen < 16:
            cur_unqual = _peel_qualifiers(model, cur_decl)
            if (cur_unqual is not None
                    and cur_unqual.get("tag") == "DW_TAG_typedef"
                    and cur_unqual.get("name")):
                break
            cur_core = peel(model, cur_decl)
            if cur_core is None or cur_core.get("tag") != "DW_TAG_array_type":
                break
            dims.extend(_array_dims(model, cur_core))
            cur_decl = model.resolve(cur_core.get("type"))
            seen += 1
        elem = _display_type(model, cur_decl)
        return elem + "".join("[%d]" % d for d in dims)
    if tag == "DW_TAG_pointer_type":
        inner = _display_type(model, model.resolve(core.get("type")))
        return f"{inner} *"
    if tag == "DW_TAG_enumeration_type":
        return "enum %s" % (core.get("name") or "<anonymous>")
    if tag in _CONTAINER_TAGS:
        if core.get("name"):
            return core["name"]
        if tag == "DW_TAG_union_type":
            return "union <anonymous>"
        if tag == "DW_TAG_class_type":
            return "class <anonymous>"
        return "struct <anonymous>"
    return core.get("name") or tag or "?"


def _is_char_array_element(node):
    """True only for plain `char`; int8_t/uint8_t share its encodings."""
    return (node is not None and node.get("tag") == "DW_TAG_base_type"
            and node.get("name") == "char")


def _enumerators(model, enum_node, signed=False, byte_size=0):
    out = []
    sign_bit = (1 << (8 * byte_size - 1)) if (signed and byte_size in (1, 2, 4, 8)) else 0
    modulus = (1 << (8 * byte_size)) if sign_bit else 0
    for child in enum_node.get("children") or ():
        if child.get("tag") != "DW_TAG_enumerator":
            continue
        name = child.get("name")
        if name is None:
            continue
        val = _int(child, "const_value")
        if sign_bit and sign_bit <= val < modulus:
            val -= modulus
        out.append({"name": name, "value": val})
    return out


def _type_info(model, declared):
    """Shared per-node fact extraction for a declared type DIE.

    Both the member path (`classify_member`) and the array-element path
    (`_array_elem_entries`) build entries from this one helper so the two
    stay identical. `declared` is the unpeeled DW_AT_type target (possibly
    a typedef); size/signedness always come from the DW_TAG_base_type at
    the END of the typedef chain.
    """
    cache = getattr(model, "_type_info_cache", None)
    if declared is not None and cache is not None:
        key = id(declared)
        cached = cache.get(key)
        if cached is not None:
            return cached
        info = _type_info_uncached(model, declared)
        cache[key] = info
        return info
    return _type_info_uncached(model, declared)


def _resolve_complete(model, core):
    """Resolve a forward-declared container DIE (DW_AT_declaration) across CUs."""
    if core is None or core.get("tag") not in _CONTAINER_TAGS:
        return core
    if not core.get("declaration"):
        return core
    name = core.get("name")
    if not name:
        return core
    cmap = getattr(model, "complete_types", None)
    if not cmap:
        return core
    hit = cmap.get((core["tag"], name))
    if hit is None:
        return core
    if isinstance(hit, int) and not isinstance(hit, bool):
        resolved = model.resolve(hit)
        return resolved if resolved is not None else core
    return hit


def _type_info_uncached(model, declared):
    core = peel(model, declared)
    info = {
        "type": _display_type(model, declared),
        "size": 0,
        "signed": False,
        "kind": "scalar",
        "enumerators": None,
        "length": None,
        "container": None,
    }
    if core is None:
        return info
    tag = core.get("tag")

    if tag in _CONTAINER_TAGS:
        core = _resolve_complete(model, core)
        info["kind"] = "struct"
        info["size"] = _leaf_size(core)
        info["container"] = core
        return info

    if tag == "DW_TAG_array_type":
        dims = _array_dims(model, core)
        count = 1
        for d in dims:
            count *= d
        elem_declared = model.resolve(core.get("type"))
        elem = peel(model, elem_declared)
        if len(dims) == 1 and _is_char_array_element(elem):
            # 1D NUL-terminated text is a value: poll it as a string leaf.
            info["kind"] = "string"
            info["size"] = count
            info["length"] = count
            return info
        # Other arrays (including multi-dim char[M][N]) are containers (spec 3.1):
        # browsable, never polled as a single scalar.
        info["kind"] = "array"
        elem_size = _leaf_size(elem)
        if elem_size <= 0 and elem_declared is not None and elem is not core:
            elem_size = _type_info(model, elem_declared)["size"]
        info["size"] = count * elem_size
        if info["size"] <= 0:
            # Missing/zero DW_AT_byte_size anywhere in the chain: fall back
            # to the array DIE's own span, else keep 0 rather than guessing.
            # The stride helper below applies the same rule per dimension.
            arr_bytes = _leaf_size(core)
            if arr_bytes > 0:
                info["size"] = arr_bytes
        info["length"] = count
        info["container"] = core
        return info

    if tag == "DW_TAG_enumeration_type":
        base = peel(model, model.resolve(core.get("type")))
        enc = core.get("encoding")
        if enc is None:
            enc = base.get("encoding") if base is not None else None
        size = _leaf_size(core) or _leaf_size(base)
        if enc is not None:
            signed = _is_signed_encoding(enc)
        else:
            # DWARF2 C enums often omit both DW_AT_encoding and DW_AT_type;
            # infer signedness if any enumerator is negative.
            signed = any(
                _int(c, "const_value") < 0
                for c in (core.get("children") or ())
                if c.get("tag") == "DW_TAG_enumerator"
            )
        info["kind"] = "enum"
        info["size"] = size
        info["signed"] = signed
        info["enumerators"] = _enumerators(model, core, signed=signed, byte_size=size)
        return info

    if tag == "DW_TAG_base_type":
        enc = core.get("encoding")
        info["size"] = _leaf_size(core)
        if enc == DW_ATE_BOOLEAN or core.get("name") in ("bool", "_Bool"):
            info["kind"] = "bool"
        elif enc == DW_ATE_FLOAT:
            info["kind"] = "float"
            info["signed"] = True
        else:
            info["kind"] = "scalar"
            info["signed"] = _is_signed_encoding(enc)
        return info

    # Pointer / subroutine / anything else addressable: an opaque scalar of
    # its own width rather than a silently dropped member.
    info["size"] = _leaf_size(core)
    info["signed"] = _is_signed_encoding(core.get("encoding"))
    return info


def classify_member(model, member):
    """Type facts of one DW_TAG_member.

    Returns display name, byte width, signedness, kind, and for containers
    the node to recurse into. Size/signedness always come from the
    DW_TAG_base_type at the END of the typedef chain. Accepts a DIE-like
    mapping with only a `type` key (no DW_AT_name, no location): the
    catalog root synthesizes `{"type": type_ref}` for globals.
    """
    declared = model.resolve(member.get("type"))
    return _type_info(model, declared)


def _node_entry(segment, path, off_abs, base, info):
    """One tree node dict from shared type facts; path is always full."""
    entry = {
        "name": segment,
        "path": path,
        "type": info["type"],
        "kind": info["kind"],
        "size": info["size"],
        "signed": info["signed"],
        "address": f"0x{base + off_abs:08x}",
        "offset": off_abs,
    }
    if info["length"] is not None:
        entry["length"] = info["length"]
    if info["enumerators"]:
        entry["enumerators"] = info["enumerators"]
    return entry


def _array_strides(array_node, dims, elem_info):
    """Per-dimension byte strides, outer first; [0]*n when unknowable."""
    n = len(dims)
    if n == 0 or any(d <= 0 for d in dims):
        return [0] * n
    arr_bytes = _leaf_size(array_node)
    if arr_bytes > 0:
        # Authoritative DWARF span first: peel one dimension at a time so a
        # flat float[2][3] (24 bytes) yields row stride 12 then elem stride 4.
        rem = arr_bytes
        top_down = []
        ok = True
        for d in dims:
            if d <= 0 or rem % d != 0:
                ok = False
                break
            step = rem // d
            if step <= 0:
                ok = False
                break
            top_down.append(step)
            rem = step
        if ok:
            return top_down
    # Fallback without guessing: innermost width times the suffix product.
    # For a nested outer level the element size already spans the inner
    # array, and dims[1:] is empty, so this degrades to just that span.
    inner = elem_info.get("size") or 0
    if inner <= 0:
        return [0] * n
    strides = [0] * n
    prod = 1
    for i in range(n - 1, -1, -1):
        strides[i] = inner * prod
        prod *= dims[i]
    return strides


def _innermost_declared(model, array_node):
    """Ultimate non-array element declaration below nested array DIEs."""
    cur = model.resolve(array_node.get("type"))
    seen = 0
    while seen < 16:
        core = peel(model, cur)
        if core is None or core.get("tag") != "DW_TAG_array_type":
            return cur
        cur = model.resolve(core.get("type"))
        seen += 1
    return cur


def _flat_array_children(model, dims, strides, path, off_abs, base, leaves,
                         ultimate_declared, ultimate_info, seen_containers=None,
                         budget=None):
    """Children for a flat dimension list; intermediates are array groups."""
    children = []
    base_display = _display_type(model, ultimate_declared)
    limit = dims[0]
    if len(dims) == 1 and budget is not None:
        if budget[0] <= 0:
            return []
        if limit > budget[0]:
            limit = budget[0]
            budget[1] = True
    for i in range(limit):
        if budget is not None and budget[0] <= 0:
            budget[1] = True
            break
        segment = f"[{i}]"
        elem_path = f"{path}[{i}]"
        elem_off = off_abs + i * strides[0]
        if len(dims) == 1:
            if budget is not None:
                budget[0] -= 1
            entry = _node_entry(segment, elem_path, elem_off, base,
                                ultimate_info)
            if ultimate_info["container"] is not None:
                # Array of structs: reuse the single member walker so
                # bitfield re-anchoring and offsets thread through untouched.
                entry["children"] = _walk_members(
                    model, ultimate_info["container"], elem_path, elem_off,
                    base, leaves, seen_containers=seen_containers)
            else:
                entry["children"] = []
                leaves.append(_leaf_entry(elem_path, elem_off, entry))
            children.append(entry)
        else:
            # Intermediate row: same keys as any group node so the sidebar
            # renders it and the graph panel resolves path without joining.
            remaining = dims[1:]
            count = 1
            for d in remaining:
                count *= d
            row_info = {
                "type": base_display + "".join(f"[{d}]" for d in remaining),
                "kind": "array",
                "size": strides[0],
                "signed": False,
                "length": count,
                "enumerators": None,
            }
            entry = _node_entry(segment, elem_path, elem_off, base, row_info)
            entry["children"] = _flat_array_children(
                model, remaining, strides[1:], elem_path, elem_off, base,
                leaves, ultimate_declared, ultimate_info,
                seen_containers=seen_containers, budget=budget)
            children.append(entry)
    return children


def _array_elem_entries(model, array_node, path, off_abs, base, leaves,
                        seen_containers=None, entry=None,
                        max_elements=MAX_INLINE_ARRAY):
    """Expand one array DIE into per-element child nodes.

    Sibling of _walk_members: the member walker calls here when an array
    member's container is an array DIE (whose children are subranges, never
    members, so the member walker alone would yield nothing). Multi-dim
    arrays nest with the leftmost dimension outermost; a struct element
    recurses back into _walk_members. Zero-length or unbounded arrays yield
    no children and never raise. Arrays exceeding `max_elements` are capped
    inline and marked with `truncated: True, totalElements: total`.
    """
    dims = _array_dims(model, array_node)
    if not dims or any(d <= 0 for d in dims):
        return []
    total = 1
    for d in dims:
        total *= d
    if total <= 0:
        return []
    budget = [max_elements, False] if max_elements is not None else None
    elem_declared = model.resolve(array_node.get("type"))
    elem_core = peel(model, elem_declared)
    # Multi-dim plain char array (e.g. char names[3][16]): treat the innermost
    # dimension as a string leaf so each row is a watchable string of length N.
    if len(dims) > 1 and _is_char_array_element(elem_core):
        str_len = dims[-1]
        outer_dims = dims[:-1]
        outer_total = 1
        for d in outer_dims:
            outer_total *= d
        str_info = {
            "type": f"char[{str_len}]",
            "size": str_len,
            "signed": False,
            "kind": "string",
            "enumerators": None,
            "length": str_len,
            "container": None,
        }
        outer_strides = _array_strides(array_node, dims, {"size": 1})[:-1]
        if any(s <= 0 for s in outer_strides):
            return []
        kids = _flat_array_children(
            model, outer_dims, outer_strides, path, off_abs, base, leaves,
            elem_declared, str_info, seen_containers=seen_containers,
            budget=budget)
        if entry is not None and budget is not None and budget[1]:
            entry["truncated"] = True
            entry["totalElements"] = outer_total
        return kids

    elem_info = _type_info(model, elem_declared)
    strides = _array_strides(array_node, dims, elem_info)
    if any(s <= 0 for s in strides):
        return []
    if elem_info["kind"] == "array" and elem_info["container"] is not None:
        # Nested array DIEs (outer [2] whose element is inner [3]): one
        # outer loop, each cell a group holding the inner expansion.
        inner = elem_info["container"]
        if len(dims) == 1:
            children = []
            limit = dims[0]
            if budget is not None and limit > budget[0]:
                limit = budget[0]
                budget[1] = True
            for i in range(limit):
                segment = f"[{i}]"
                elem_path = f"{path}[{i}]"
                elem_off = off_abs + i * strides[0]
                child_entry = _node_entry(segment, elem_path, elem_off, base,
                                          elem_info)
                child_entry["size"] = strides[0]
                child_entry["children"] = _array_elem_entries(
                    model, inner, elem_path, elem_off, base, leaves,
                    seen_containers=seen_containers, entry=child_entry,
                    max_elements=max_elements)
                children.append(child_entry)
            if entry is not None and budget is not None and budget[1]:
                entry["truncated"] = True
                entry["totalElements"] = total
            return children
        # Flat outer dims on top of a nested inner array: expand the outer
        # prefix flatly, each prefix cell rooting one inner expansion.
        inner_dims = _array_dims(model, inner)
        ultimate = _innermost_declared(model, array_node)
        base_display = _display_type(model, ultimate)

        def _outer(depth, cur_path, cur_off):
            kids = []
            lim = dims[depth]
            if depth == len(dims) - 1 and budget is not None and lim > budget[0]:
                lim = budget[0]
                budget[1] = True
            for i in range(lim):
                if budget is not None and budget[0] <= 0:
                    budget[1] = True
                    break
                segment = f"[{i}]"
                elem_path = f"{cur_path}[{i}]"
                elem_off = cur_off + i * strides[depth]
                if depth == len(dims) - 1:
                    if budget is not None:
                        budget[0] -= 1
                    child_entry = _node_entry(segment, elem_path, elem_off, base,
                                              elem_info)
                    child_entry["size"] = strides[depth]
                    child_entry["children"] = _array_elem_entries(
                        model, inner, elem_path, elem_off, base, leaves,
                        seen_containers=seen_containers, entry=child_entry,
                        max_elements=max_elements)
                    kids.append(child_entry)
                else:
                    tail = dims[depth + 1:] + list(inner_dims)
                    count = 1
                    for d in tail:
                        count *= d
                    row_info = {
                        "type": base_display + "".join(f"[{d}]" for d in tail),
                        "kind": "array",
                        "size": strides[depth],
                        "signed": False,
                        "length": count,
                        "enumerators": None,
                    }
                    child_entry = _node_entry(segment, elem_path, elem_off, base,
                                              row_info)
                    child_entry["children"] = _outer(depth + 1, elem_path, elem_off)
                    kids.append(child_entry)
            return kids

        res = _outer(0, path, off_abs)
        if entry is not None and budget is not None and budget[1]:
            entry["truncated"] = True
            entry["totalElements"] = total
        return res
    kids = _flat_array_children(model, dims, strides, path, off_abs, base,
                                leaves, elem_declared, elem_info,
                                seen_containers=seen_containers, budget=budget)
    if entry is not None and budget is not None and budget[1]:
        entry["truncated"] = True
        entry["totalElements"] = total
    return kids


def _member_offset(member):
    loc = member.get("loc")
    if isinstance(loc, int) and not isinstance(loc, bool):
        return loc
    return None


def _bitfield_of(member, storage_bytes=0):
    """(bit_size, absolute_bit_offset) for a bitfield member, else None.

    DWARF3+ `DW_AT_data_bit_offset` counts LSB-relative bits from the start of
    the *struct* and arrives with NO `DW_AT_data_member_location`. The older
    DWARF2/3/4 `DW_AT_bit_offset` counts MSB-relative bits from the high bit of
    the storage unit (`DW_AT_byte_size`), so on little-endian ARM Cortex-M the
    LSB-relative bit offset within the storage unit is:
      lsb_offset = storage_bytes * 8 - dw_bit_offset - bit_size.
    Both are normalized here to LSB-relative bits from the start of the struct.
    """
    if member.get("bit_size") is None:
        return None
    bits = _int(member, "bit_size")
    if member.get("data_bit_offset") is not None:
        off = _int(member, "data_bit_offset")
    elif member.get("bit_offset") is not None:
        dw_bit_off = _int(member, "bit_offset")
        unit_bytes = _int(member, "byte_size") or storage_bytes
        if unit_bytes > 0:
            lsb_in_unit = unit_bytes * 8 - dw_bit_off - bits
        else:
            lsb_in_unit = dw_bit_off
        off = lsb_in_unit + 8 * (_member_offset(member) or 0)
    else:
        off = 8 * (_member_offset(member) or 0)
    return bits, off


def _leaf_entry(path, offset, entry):
    leaf = {
        "name": path,
        "address": entry["address"],
        "offset": offset,
        "size": entry["size"],
        "type": entry["type"],
        "kind": entry["kind"],
        "signed": bool(entry.get("signed")),
    }
    if entry.get("length") is not None:
        leaf["length"] = entry["length"]
    if entry.get("enumerators"):
        leaf["enumerators"] = entry["enumerators"]
    if entry.get("bit_size") is not None:
        leaf["bit_size"] = entry["bit_size"]
        leaf["bit_offset"] = entry["bit_offset"]
    return leaf


def _walk_members(model, node, path, off_abs, base, leaves,
                  seen_containers=None):
    """Children of one struct/union/class node; leaves appended in order.

    Shared by build_tree (the `debug` window) and the --catalog roots, so
    there is exactly one DIE-walking implementation for nested members.
    """
    node_id = id(node)
    if seen_containers is None:
        seen_containers = {node_id}
    else:
        if node_id in seen_containers:
            return []
        seen_containers = seen_containers | {node_id}

    children = []
    raw_children = node.get("children") or ()
    is_union = node.get("tag") == "DW_TAG_union_type"

    # C++ base-class subobjects (DW_TAG_inheritance): walk inherited members
    # at their base offset before direct members. Skip virtual inheritance
    # (DW_AT_virtuality != 0) or non-constant location expressions safely.
    for child in raw_children:
        if child.get("tag") != "DW_TAG_inheritance":
            continue
        if _int(child, "virtuality") != 0:
            continue
        inh_loc = _member_offset(child)
        if inh_loc is None:
            if child.get("loc_present"):
                continue
            inh_loc = 0
        base_core = _resolve_complete(model, peel(model, model.resolve(child.get("type"))))
        if base_core is None or base_core.get("tag") not in _CONTAINER_TAGS:
            continue
        children.extend(_walk_members(
            model, base_core, path, off_abs + inh_loc, base, leaves,
            seen_containers=seen_containers))

    for member in raw_children:
        if member.get("tag") != "DW_TAG_member":
            continue
        segment = member.get("name")
        info = classify_member(model, member)
        bits = _bitfield_of(member, storage_bytes=info["size"])
        if bits is not None and bits[0] <= 0:
            # Zero-width alignment bitfield (e.g. `unsigned : 0;`): not readable.
            continue
        loc = _member_offset(member)
        if loc is None and bits is not None:
            # DWARF3+ bitfield: the location lives inside the bit offset.
            loc = bits[1] // 8
        if loc is None and is_union and not member.get("declaration") \
                and not member.get("external") and not member.get("loc_present"):
            # DWARF omits DW_AT_data_member_location on union members because
            # every non-static union member starts at byte offset 0.
            loc = 0
        if loc is None:
            continue  # static/external/non-constant member: not addressable in RAM
        if bits is not None:
            # Re-anchor the window on the field itself so the reported
            # width always covers every bit of it.
            loc = bits[1] // 8
        child_off = off_abs + loc
        # C11/C++ anonymous struct/union member: transparently flatten its
        # members into the enclosing parent so `pkt.lo` resolves directly.
        if not segment:
            if info["kind"] == "struct" and info["container"] is not None:
                children.extend(_walk_members(
                    model, info["container"], path, child_off, base, leaves,
                    seen_containers=seen_containers))
            continue
        child_path = f"{path}.{segment}" if path else segment
        entry = _node_entry(segment, child_path, child_off, base, info)
        if bits is not None:
            bit_size, abs_bits = bits
            within = abs_bits % 8
            entry["kind"] = "bitfield"
            entry["size"] = max(1, math.ceil((within + bit_size) / 8))
            entry["bit_size"] = bit_size
            entry["bit_offset"] = within
        if info["kind"] == "array" and info["container"] is not None:
            # Array DIE children are subranges, never members: the shared
            # member walker would return [] and drop every element, so fan
            # out here. The array node stays a group and never joins leaves.
            entry["children"] = _array_elem_entries(
                model, info["container"], child_path, child_off, base,
                leaves, seen_containers=seen_containers, entry=entry)
        elif info["container"] is not None:
            entry["children"] = _walk_members(
                model, info["container"], child_path, child_off, base, leaves,
                seen_containers=seen_containers)
        else:
            entry["children"] = []
            leaves.append(_leaf_entry(child_path, child_off, entry))
        children.append(entry)
    return children


def build_tree(model, base, root_name="debug"):
    """Walk the whole struct. Returns (tree node, leaves in declaration order).

    A DW_TAG_member with no DW_AT_name (anonymous struct/union member) gets a
    synthesized path segment: its 0-based index among the parent's
    DW_TAG_member children, so the name is stable across runs. Rule:
    <parent path>.<decl index>.<field>. Such a member is never dropped; it
    gets a tree node like any other.
    """
    leaves = []
    root = model.root
    tree = {
        "name": root_name,
        "path": "",
        "address": f"0x{base:08x}",
        "offset": 0,
        "size": _leaf_size(root),
        "type": _display_type(model, root) or STRUCT_NAME,
        "kind": "struct",
        "children": _walk_members(model, root, "", 0, base, leaves),
    }
    return tree, leaves


# ---------------------------------------------------------------------------
# pyelftools adapter
# ---------------------------------------------------------------------------


class _CuIndex:
    """O(log C) CU bisect lookup + shared converted-DIE cache across a DWARF."""

    __slots__ = ("_dwarf", "_cu_entries", "_cu_starts", "by_off", "complete_types")

    def __init__(self, dwarf):
        self._dwarf = dwarf
        entries = []
        for cu in dwarf.iter_CUs():
            entries.append((cu.cu_offset, cu.cu_offset + cu.size, cu))
        entries.sort(key=lambda item: item[0])
        self._cu_entries = entries
        self._cu_starts = [item[0] for item in entries]
        self.by_off = {}
        self.complete_types = {}

    def get_die(self, ref):
        if ref is None or not isinstance(ref, int) or isinstance(ref, bool):
            return None
        starts = self._cu_starts
        idx = bisect.bisect_right(starts, ref) - 1
        if idx >= 0:
            start, end, cu = self._cu_entries[idx]
            if start <= ref < end:
                try:
                    return cu.get_DIE_from_refaddr(ref)
                except Exception:
                    pass
        try:
            return self._dwarf.get_DIE_from_refaddr(ref)
        except Exception:
            return None

    def lookup(self, ref):
        cached = self.by_off.get(ref, _MISSING)
        if cached is not _MISSING:
            return cached
        die = self.get_die(ref)
        if die is None:
            self.by_off[ref] = None
            return None
        return _py_convert(die, self.by_off)


def _decode_str(val):
    if isinstance(val, bytes):
        return val.decode("utf-8", "replace")
    return str(val)


def _die_name(die):
    a = die.attributes.get("DW_AT_name")
    if a is None:
        return None
    v = a.value
    return v.decode("utf-8", "replace") if isinstance(v, bytes) else str(v)


def _read_uleb128(ops, pos):
    result, shift = 0, 0
    n = len(ops)
    while pos < n:
        byte = ops[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        shift += 7
        if not (byte & 0x80):
            return result, pos
    return None, pos


def _read_sleb128(ops, pos):
    result, shift = 0, 0
    n = len(ops)
    byte = 0
    while pos < n:
        byte = ops[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        shift += 7
        if not (byte & 0x80):
            if byte & 0x40:
                result |= -(1 << shift)
            return result, pos
    return None, pos


def _eval_member_loc_bytes(ops):
    """Evaluate a constant DW_AT_data_member_location expression; None if dynamic."""
    stack = [0]
    pos = 0
    n = len(ops)
    while pos < n:
        op = ops[pos]
        pos += 1
        if op == DW_OP_PLUS_UCONST:
            val, pos = _read_uleb128(ops, pos)
            if val is None or not stack:
                return None
            stack[-1] += val
        elif op == DW_OP_CONSTU:
            val, pos = _read_uleb128(ops, pos)
            if val is None:
                return None
            stack.append(val)
        elif op == DW_OP_CONSTS:
            val, pos = _read_sleb128(ops, pos)
            if val is None:
                return None
            stack.append(val)
        elif DW_OP_LIT0 <= op <= DW_OP_LIT31:
            stack.append(op - DW_OP_LIT0)
        elif op == DW_OP_PLUS:
            if len(stack) < 2:
                return None
            b = stack.pop()
            a = stack.pop()
            stack.append(a + b)
        elif op in (DW_OP_CONST1U, DW_OP_CONST1S):
            if pos + 1 > n:
                return None
            val = ops[pos]
            pos += 1
            if op == DW_OP_CONST1S and val >= 0x80:
                val -= 0x100
            stack.append(val)
        elif op in (DW_OP_CONST2U, DW_OP_CONST2S):
            if pos + 2 > n:
                return None
            val = int.from_bytes(bytes(ops[pos:pos + 2]), "little",
                                 signed=(op == DW_OP_CONST2S))
            pos += 2
            stack.append(val)
        elif op in (DW_OP_CONST4U, DW_OP_CONST4S):
            if pos + 4 > n:
                return None
            val = int.from_bytes(bytes(ops[pos:pos + 4]), "little",
                                 signed=(op == DW_OP_CONST4S))
            pos += 4
            stack.append(val)
        elif op in (DW_OP_CONST8U, DW_OP_CONST8S):
            if pos + 8 > n:
                return None
            val = int.from_bytes(bytes(ops[pos:pos + 8]), "little",
                                 signed=(op == DW_OP_CONST8S))
            pos += 8
            stack.append(val)
        else:
            # Non-constant / virtual-base expression (e.g. DW_OP_deref): refuse.
            return None
    if not stack or stack[-1] < 0:
        return None
    return stack[-1]


def _eval_member_loc_ops(ops):
    """Evaluate decoded pyelftools DWARFExprOp objects; None if dynamic."""
    stack = [0]
    for op in ops:
        name = op.opcode_name
        args = op.args or ()
        if name == "DW_OP_plus_uconst":
            if not stack or not args:
                return None
            stack[-1] += int(args[0])
        elif name in ("DW_OP_constu", "DW_OP_consts",
                      "DW_OP_const1u", "DW_OP_const1s",
                      "DW_OP_const2u", "DW_OP_const2s",
                      "DW_OP_const4u", "DW_OP_const4s",
                      "DW_OP_const8u", "DW_OP_const8s"):
            if not args:
                return None
            stack.append(int(args[0]))
        elif name.startswith("DW_OP_lit") and name[9:].isdigit():
            stack.append(int(name[9:]))
        elif name == "DW_OP_plus":
            if len(stack) < 2:
                return None
            b = stack.pop()
            a = stack.pop()
            stack.append(a + b)
        else:
            return None
    if not stack or stack[-1] < 0:
        return None
    return stack[-1]


def _member_loc_from_attr(a):
    if a is None:
        return None
    v = a.value
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v
    if not hasattr(v, "__iter__"):
        return None
    ops = list(v)
    if not ops:
        return None
    if hasattr(ops[0], "opcode_name"):
        return _eval_member_loc_ops(ops)
    return _eval_member_loc_bytes(ops)


def _member_loc(die):
    try:
        return _member_loc_from_attr(die.attributes.get("DW_AT_data_member_location"))
    except Exception:
        return None


def _int_from_attr(a):
    if a is None:
        return None
    v = a.value
    if isinstance(v, bool):
        return int(v)
    return v if isinstance(v, int) else None


def _int_attr(die, name):
    try:
        return _int_from_attr(die.attributes.get(name))
    except Exception:
        return None


def _ref_from_attr(die, a):
    if a is None:
        return None
    v = a.value
    if not isinstance(v, int) or isinstance(v, bool):
        return None
    return v if a.form == "DW_FORM_ref_addr" else die.cu.cu_offset + v


def _py_type_ref(die):
    return _ref_from_attr(die, die.attributes.get("DW_AT_type"))


def _py_linkage(die):
    attrs = die.attributes
    a = attrs.get("DW_AT_linkage_name")
    if a is None:
        a = attrs.get("DW_AT_MIPS_linkage_name")
    if a is None:
        return None
    v = a.value
    return v.decode("utf-8", "replace") if isinstance(v, bytes) else str(v)


def _py_node(die):
    attrs = die.attributes
    get = attrs.get
    a_name = get("DW_AT_name")
    a_decl = get("DW_AT_declaration")
    a_ext = get("DW_AT_external")
    a_loc = get("DW_AT_data_member_location")
    return {
        "tag": die.tag,
        "name": _decode_str(a_name.value) if a_name is not None else None,
        "loc": _member_loc_from_attr(a_loc),
        "loc_present": a_loc is not None,
        "byte_size": _int_from_attr(get("DW_AT_byte_size")),
        "encoding": _int_from_attr(get("DW_AT_encoding")),
        "bit_size": _int_from_attr(get("DW_AT_bit_size")),
        "data_bit_offset": _int_from_attr(get("DW_AT_data_bit_offset")),
        "bit_offset": _int_from_attr(get("DW_AT_bit_offset")),
        "upper_bound": _int_from_attr(get("DW_AT_upper_bound")),
        "lower_bound": _int_from_attr(get("DW_AT_lower_bound")),
        "count": _int_from_attr(get("DW_AT_count")),
        "const_value": _int_from_attr(get("DW_AT_const_value")),
        "virtuality": _int_from_attr(get("DW_AT_virtuality")) or 0,
        "declaration": bool(a_decl.value) if a_decl is not None else False,
        "external": bool(a_ext.value) if a_ext is not None else False,
        "specification": _ref_from_attr(die, get("DW_AT_specification")),
        "abstract_origin": _ref_from_attr(die, get("DW_AT_abstract_origin")),
        "type": _ref_from_attr(die, get("DW_AT_type")),
        "children": [],
    }


def _py_convert(die, by_off):
    key = die.offset
    cached = by_off.get(key)
    if cached is not None:
        return cached
    node = _py_node(die)
    by_off[key] = node
    # Only recurse into walkable tags; skip C++ method bodies (DW_TAG_subprogram),
    # template params, and call sites. Any nested type referenced by DW_AT_type
    # is resolved lazily on demand through _CuIndex.lookup().
    walkable = []
    for child in die.iter_children():
        if child.tag in _INTERESTING_TAGS:
            walkable.append(_py_convert(child, by_off))
    node["children"] = walkable
    return node


def _py_is_local_var(die):
    """True when a DW_TAG_variable DIE sits inside a function/block scope."""
    try:
        parent = die.get_parent()
        while parent is not None:
            ptag = parent.tag
            if ptag in _FUNCTION_SCOPE_TAGS:
                return True
            if ptag == "DW_TAG_compile_unit":
                return False
            parent = parent.get_parent()
    except Exception:
        pass
    return False


def _py_resolve_var_attrs(die, cu_index, limit=4):
    """Fill missing name/linkage/type on a pyelftools DW_TAG_variable DIE."""
    name = _die_name(die)
    linkage = _py_linkage(die)
    ref = _py_type_ref(die)
    if name is not None and ref is not None and linkage is not None:
        return name, linkage, ref
    cur = die
    for _ in range(limit):
        attrs = cur.attributes
        origin_ref = _ref_from_attr(cur, attrs.get("DW_AT_specification"))
        if origin_ref is None:
            origin_ref = _ref_from_attr(cur, attrs.get("DW_AT_abstract_origin"))
        if origin_ref is None:
            break
        origin = cu_index.get_die(origin_ref)
        if origin is None or origin.offset == cur.offset:
            break
        if name is None:
            name = _die_name(origin)
        if linkage is None:
            linkage = _py_linkage(origin)
        if ref is None:
            ref = _py_type_ref(origin)
        if name is not None and ref is not None and linkage is not None:
            break
        cur = origin
    return name, linkage, ref


def _py_root_from_debug_variable(dwarf, collect=False, struct_name=STRUCT_NAME,
                                 cu_index=None):
    """Root struct DIE from the `debug` variable's own DW_AT_type.

    Same rule as _variable_root, over pyelftools DIEs: only
    DW_TAG_variable candidates, wrappers peeled, first complete global
    struct/union/class wins. With collect, every variable DIE is also
    recorded as (linkage, name, absolute type ref, is_local) in the same
    single pass, and the scan runs to the end instead of returning at the
    first struct match.

    Also captures the first complete matching `struct_name` container DIE
    in the same single pass so the fallback never has to re-walk every CU.
    """
    if cu_index is None:
        cu_index = _CuIndex(dwarf)
    actual = None
    found = None
    found_rank = -1
    struct_fallback = None
    struct_fallback_decl = None
    variables = [] if collect else None

    for _start, _end, cu in cu_index._cu_entries:
        for die in cu.iter_DIEs():
            tag = die.tag
            if tag in _CONTAINER_TAGS:
                cname = _die_name(die)
                a_decl = die.attributes.get("DW_AT_declaration")
                is_decl = a_decl is not None and bool(a_decl.value)
                if cname and not is_decl:
                    cu_index.complete_types.setdefault((tag, cname), die.offset)
                if tag in _STRUCT_FALLBACK_TAGS and struct_fallback is None and found_rank < 3:
                    if cname == struct_name:
                        if is_decl:
                            if struct_fallback_decl is None:
                                struct_fallback_decl = die
                        else:
                            struct_fallback = die
                continue
            if tag != "DW_TAG_variable":
                continue
            name, linkage, ref = _py_resolve_var_attrs(die, cu_index)
            is_local = _py_is_local_var(die) if (collect or name == "debug") else False
            if collect:
                variables.append((linkage, name, ref, is_local))
            if name != "debug" or ref is None:
                continue
            target = cu_index.get_die(ref)
            if target is None:
                continue
            peeled, seen = target, 0
            while peeled is not None and peeled.tag in _WRAPPER_TAGS \
                    and seen < 16:
                nxt = _py_type_ref(peeled)
                if nxt is None:
                    peeled = None
                    break
                peeled = cu_index.get_die(nxt)
                seen += 1
            if actual is None and peeled is not None:
                actual = _die_name(peeled) or peeled.tag
            if peeled is not None and peeled.tag in _CONTAINER_TAGS:
                a_decl = peeled.attributes.get("DW_AT_declaration")
                is_complete = not (a_decl is not None and a_decl.value)
                rank = (0 if is_local else 2) + (1 if is_complete else 0)
                if rank > found_rank:
                    found = peeled
                    found_rank = rank
                    if not collect and rank == 3:
                        return found, actual, variables, (struct_fallback or struct_fallback_decl)

    best_fallback = struct_fallback if struct_fallback is not None else struct_fallback_decl
    return found, actual, variables, best_fallback


def _model_from_root_die(root_die, actual, struct_name, dwarf,
                         struct_fallback=None, cu_index=None):
    if root_die is None:
        root_die = struct_fallback
    if root_die is None:
        decl_hit = None
        for cu in dwarf.iter_CUs():
            for die in cu.iter_DIEs():
                if die.tag in _STRUCT_FALLBACK_TAGS \
                        and _die_name(die) == struct_name:
                    a_decl = die.attributes.get("DW_AT_declaration")
                    if a_decl is not None and a_decl.value:
                        if decl_hit is None:
                            decl_hit = die
                    else:
                        root_die = die
                        break
            if root_die is not None:
                break
        if root_die is None:
            root_die = decl_hit
    if root_die is None:
        raise MissingDebug(_no_root_message(actual, struct_name))
    if cu_index is None:
        cu_index = _CuIndex(dwarf)
    return DwarfModel(_py_convert(root_die, cu_index.by_off), cu_index.lookup,
                      complete_types=cu_index.complete_types)


def pyelftools_model(elffile, struct_name=STRUCT_NAME):
    """Build a DwarfModel for the `debug` global's own type.

    Falls back to `struct_name`, and raises MissingDebug naming the
    actual type when neither yields a struct/union DIE.
    """
    dwarf = elffile.get_dwarf_info()
    cu_index = _CuIndex(dwarf)
    root_die, actual, _, struct_fallback = _py_root_from_debug_variable(
        dwarf, struct_name=struct_name, cu_index=cu_index)
    return _model_from_root_die(
        root_die, actual, struct_name, dwarf,
        struct_fallback=struct_fallback, cu_index=cu_index)


def _index_catalog_variables(variables):
    """Build (by_linkage, by_name) preferring non-local variables and valid refs."""
    by_linkage, by_name = {}, {}
    linkage_local, name_local = {}, {}
    for linkage, name, ref, is_local in variables:
        if ref is None:
            continue
        entry = (name, ref)
        if linkage:
            prev_local = linkage_local.get(linkage)
            if prev_local is None or (prev_local and not is_local):
                by_linkage[linkage] = entry
                linkage_local[linkage] = is_local
        if name:
            prev_local = name_local.get(name)
            if prev_local is None or (prev_local and not is_local):
                by_name[name] = entry
                name_local[name] = is_local
    return by_linkage, by_name


def pyelftools_backend(elf, struct_name=STRUCT_NAME, want_catalog=False,
                       prefix="arm-none-eabi-"):
    """Try pyelftools; return a dict, or None when unavailable/failed.

    `{"stripped": True}` / `{"missing": True}` are definitive negatives from
    the symbol table and suppress the nm fallback (no half-guesses).
    With want_catalog, `{"catalog": ...}` carries the RAM-variable roots,
    built from the same single DWARF pass that finds the `debug` type.
    """
    try:
        from elftools.elf.elffile import ELFFile
    except ImportError:
        return None
    try:
        with open(elf, "rb") as f:
            elffile = ELFFile(f)
            symtab = elffile.get_section_by_name(".symtab")
            if symtab is None:
                return {"stripped": True}
            base = size = None
            for sym in symtab.iter_symbols():
                if sym.name == "debug":
                    base = sym["st_value"]
                    size = sym["st_size"]
                    break
            has_di = elffile.get_section_by_name(".debug_info") is not None
            if has_di and want_catalog:
                # Catalog first: it must be built even when the `debug`
                # symbol is absent (catalog-only resolution). The tree model
                # below still raises for a present-but-unresolvable `debug`.
                dwarf = elffile.get_dwarf_info()
                cu_index = _CuIndex(dwarf)
                root_die, actual, variables, struct_fallback = \
                    _py_root_from_debug_variable(
                        dwarf, collect=True, struct_name=struct_name,
                        cu_index=cu_index)
                by_linkage, by_name = _index_catalog_variables(variables)
                cat_model = DwarfModel(None, cu_index.lookup,
                                       complete_types=cu_index.complete_types)
                skip_names = {"debug"} if base is not None else None
                roots, flats, skipped = build_catalog(
                    cat_model, by_linkage, by_name,
                    _py_candidates(elffile), prefix, skip_names=skip_names)
                catalog = {"roots": roots, "flats": flats,
                           "skipped": skipped}
                if base is None:
                    # No DebugGlobal window: report the missing struct
                    # alongside the catalog rather than instead of it.
                    return {
                        "stripped": False, "missing": True,
                        "has_debug_info": has_di, "model": None,
                        "catalog": catalog, "backend": "pyelftools",
                    }
                model = _model_from_root_die(
                    root_die, actual, struct_name, dwarf,
                    struct_fallback=struct_fallback, cu_index=cu_index)
                return {
                    "stripped": False, "base": base, "size": size,
                    "has_debug_info": has_di, "model": model,
                    "catalog": catalog, "backend": "pyelftools",
                }
            if base is None:
                return {"stripped": False, "missing": True}
            model = pyelftools_model(elffile, struct_name) \
                if has_di else None
            return {
                "stripped": False, "base": base, "size": size,
                "has_debug_info": has_di, "model": model,
                "catalog": None, "backend": "pyelftools",
            }
    except MissingDebug:
        raise
    except Exception:
        return None


# ---------------------------------------------------------------------------
# `readelf --debug-dump=info` text adapter (fallback backend)
# ---------------------------------------------------------------------------

_DIE_RE = re.compile(
    r"^\s*<(\d+)><([0-9a-fA-F]+)>:\s*Abbrev Number:\s*(\d+)"
    r"(?:\s*\((DW_TAG_\w+)\))?")
_NAME_RE = re.compile(r"^(?:\([^)]*\):\s*)?(.*\S)\s*$")
_REF_RE = re.compile(r"^<0x([0-9a-fA-F]+)>")
_UPCONST_RE = re.compile(r"DW_OP_plus_uconst:\s*(\S+)")
_LEADING_INT_RE = re.compile(r"^(-?0[xX][0-9a-fA-F]+|-?\d+)")

_INT_ATTRS = frozenset((
    "byte_size",
    "encoding",
    "bit_size",
    "data_bit_offset",
    "bit_offset",
    "upper_bound",
    "lower_bound",
    "count",
    "const_value",
    "virtuality",
))

_READELF_KEEP_ATTRS = _INT_ATTRS | frozenset((
    "name",
    "linkage_name",
    "MIPS_linkage_name",
    "type",
    "data_member_location",
    "declaration",
    "external",
    "specification",
    "abstract_origin",
))

_READELF_KEEP_TAGS = (
    _WRAPPER_TAGS
    | _CONTAINER_TAGS
    | _INTERESTING_TAGS
    | frozenset((
        "DW_TAG_variable",
        "DW_TAG_enumeration_type",
        "DW_TAG_base_type",
        "DW_TAG_pointer_type",
        "DW_TAG_reference_type",
        "DW_TAG_rvalue_reference_type",
        "DW_TAG_ptr_to_member_type",
        "DW_TAG_subroutine_type",
        "DW_TAG_unspecified_type",
    ))
)


_EXPR_PARENS_RE = re.compile(r"\(([^)]+)\)")
_OP_TOKEN_RE = re.compile(r"(DW_OP_\w+)(?:\s*:\s*(-?0[xX][0-9a-fA-F]+|-?\d+))?")


def _parse_int(text):
    """readelf prints `5\\t(signed)` / `0x10` / `DW_OP_plus_uconst: 4`."""
    text = text.strip()
    m = _UPCONST_RE.search(text)
    if m:
        text = m.group(1).strip()
    m = _LEADING_INT_RE.match(text)
    if not m:
        return None
    token = m.group(1)
    return int(token, 16) if ("x" in token or "X" in token) else int(token, 10)


def _parse_member_loc(text):
    """Parse readelf DW_AT_data_member_location without mistaking block length for offset."""
    s = text.strip()
    if not s:
        return None
    if "byte block:" in s or "DW_OP_" in s:
        pm = _EXPR_PARENS_RE.search(s)
        expr = pm.group(1) if pm else s
        parts = [p.strip() for p in expr.split(";") if p.strip()]
        if not parts:
            return None
        stack = [0]
        for part in parts:
            om = _OP_TOKEN_RE.match(part)
            if not om:
                return None
            op_name = om.group(1)
            arg_str = om.group(2)
            arg = (int(arg_str, 16) if ("x" in arg_str or "X" in arg_str) else int(arg_str, 10)) if arg_str is not None else None
            if op_name == "DW_OP_plus_uconst":
                if arg is None or not stack:
                    return None
                stack[-1] += arg
            elif op_name in ("DW_OP_constu", "DW_OP_consts",
                             "DW_OP_const1u", "DW_OP_const1s",
                             "DW_OP_const2u", "DW_OP_const2s",
                             "DW_OP_const4u", "DW_OP_const4s",
                             "DW_OP_const8u", "DW_OP_const8s"):
                if arg is None:
                    return None
                stack.append(arg)
            elif op_name.startswith("DW_OP_lit") and op_name[9:].isdigit():
                stack.append(int(op_name[9:]))
            elif op_name == "DW_OP_plus":
                if len(stack) < 2:
                    return None
                b = stack.pop()
                a = stack.pop()
                stack.append(a + b)
            else:
                return None
        return stack[-1] if (stack and stack[-1] >= 0) else None
    m = _LEADING_INT_RE.match(s)
    if not m:
        return None
    token = m.group(1)
    val = int(token, 16) if ("x" in token or "X" in token) else int(token, 10)
    return val if val >= 0 else None


def _parse_flag(text):
    t = text.strip()
    if not t:
        return False
    if t.startswith("1") or t.lower().startswith("true"):
        return True
    if t.startswith("0") or t.lower().startswith("false"):
        return False
    return True


def readelf_die_model(elf, prefix, struct_name=STRUCT_NAME,
                      allow_missing=False):
    """Stream `readelf --debug-dump=info` into the same node model."""
    proc = subprocess.Popen(
        [f"{prefix}readelf", "--debug-dump=info", elf],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1024 * 1024,
    )
    nodes = []
    by_off = {}
    current = None
    # Stack of (depth, node_or_None, is_func_scope) for O(1) parent linking
    # and function-scope detection while streaming.
    stack = []
    func_depth = 0

    keep_tags = _READELF_KEEP_TAGS
    keep_attrs = _READELF_KEEP_ATTRS
    int_attrs = _INT_ATTRS
    interesting_tags = _INTERESTING_TAGS
    func_scope_tags = _FUNCTION_SCOPE_TAGS
    die_re = _DIE_RE
    name_re = _NAME_RE
    ref_re = _REF_RE

    try:
        for raw in proc.stdout:
            if "Abbrev Number:" in raw:
                m = die_re.match(raw)
                if m:
                    depth = int(m.group(1))
                    tag = m.group(4)
                    while stack and stack[-1][0] >= depth:
                        if stack.pop()[2]:
                            func_depth -= 1
                    if tag is None:
                        current = None  # null DIE: ends the sibling chain
                        continue
                    is_func = tag in func_scope_tags
                    if tag not in keep_tags:
                        current = None
                        if is_func:
                            func_depth += 1
                        stack.append((depth, None, is_func))
                        continue
                    off = int(m.group(2), 16)
                    current = {
                        "tag": tag,
                        "name": None,
                        "type": None,
                        "loc": None,
                        "loc_present": False,
                        "linkage": None,
                        "byte_size": None,
                        "encoding": None,
                        "bit_size": None,
                        "data_bit_offset": None,
                        "bit_offset": None,
                        "upper_bound": None,
                        "lower_bound": None,
                        "count": None,
                        "const_value": None,
                        "virtuality": 0,
                        "declaration": False,
                        "external": False,
                        "specification": None,
                        "abstract_origin": None,
                        "is_local": func_depth > 0,
                        "children": [],
                    }
                    nodes.append(current)
                    by_off[off] = current
                    if stack and stack[-1][1] is not None and tag in interesting_tags:
                        stack[-1][1]["children"].append(current)
                    if is_func:
                        func_depth += 1
                    stack.append((depth, current, is_func))
                    continue

            if current is None:
                continue
            idx = raw.find("DW_AT_")
            if idx == -1:
                continue
            colon = raw.find(":", idx + 6)
            if colon == -1:
                continue
            key = raw[idx + 6:colon].strip()
            if key not in keep_attrs:
                continue
            value = raw[colon + 1:]
            if key == "name":
                if current["name"] is None:
                    nm = name_re.match(value.lstrip())
                    if nm:
                        current["name"] = nm.group(1)
            elif key == "linkage_name" or key == "MIPS_linkage_name":
                if current["linkage"] is None:
                    nm = name_re.match(value.lstrip())
                    if nm:
                        current["linkage"] = nm.group(1)
            elif key == "type":
                if current["type"] is None:
                    rm = ref_re.match(value.strip())
                    if rm:
                        current["type"] = int(rm.group(1), 16)
            elif key == "data_member_location":
                if not current["loc_present"]:
                    current["loc_present"] = True
                    current["loc"] = _parse_member_loc(value)
            elif key in int_attrs:
                if current[key] is None or (key == "virtuality" and current[key] == 0):
                    parsed_int = _parse_int(value)
                    if parsed_int is not None:
                        current[key] = parsed_int
            elif key == "declaration":
                current["declaration"] = _parse_flag(value)
            elif key == "external":
                current["external"] = _parse_flag(value)
            elif key == "specification":
                if current["specification"] is None:
                    rm = ref_re.match(value.strip())
                    if rm:
                        current["specification"] = int(rm.group(1), 16)
            elif key == "abstract_origin":
                if current["abstract_origin"] is None:
                    rm = ref_re.match(value.strip())
                    if rm:
                        current["abstract_origin"] = int(rm.group(1), 16)
    finally:
        proc.stdout.close()
        proc.stderr.read()
        proc.stderr.close()
        rc = proc.wait()

    if rc != 0 or not nodes:
        return None

    lookup = by_off.get
    root, actual = _variable_root(nodes, lookup)
    if root is None:
        decl_hit = None
        for n in nodes:
            if n["tag"] in _STRUCT_FALLBACK_TAGS and n["name"] == struct_name:
                if n["declaration"]:
                    if decl_hit is None:
                        decl_hit = n
                else:
                    root = n
                    break
        if root is None:
            root = decl_hit
    if root is None and not allow_missing:
        raise MissingDebug(_no_root_message(actual, struct_name))

    complete_types = {}
    for n in nodes:
        if n["tag"] in _CONTAINER_TAGS and not n["declaration"] and n["name"]:
            complete_types.setdefault((n["tag"], n["name"]), n)

    model = DwarfModel(root, lookup, complete_types=complete_types)
    variables = []
    for n in nodes:
        if n["tag"] != "DW_TAG_variable":
            continue
        vname, linkage, ref = _resolve_var_attrs(n, lookup)
        variables.append((linkage, vname, ref, n["is_local"]))
    model.catalog_variables = _index_catalog_variables(variables)
    return model


# ---------------------------------------------------------------------------
# Resolution
# ---------------------------------------------------------------------------


_CACHE_SCHEMA_VERSION = 3
_CACHE_MAX_ENTRIES = 64


def _elf_cache_dir():
    env_dir = os.environ.get("STM32_ELF_CACHE_DIR")
    if env_dir:
        return env_dir
    xdg = os.environ.get("XDG_CACHE_HOME")
    base = xdg if xdg else os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "stm32-ext", "elf_resolve")


def _elf_fingerprint(elf):
    """Fast content fingerprint (size + mtime_ns + ctime_ns + ino + head/mid/tail BLAKE2b)."""
    st = os.stat(elf)
    h = hashlib.blake2b(digest_size=16)
    h.update(
        f"{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}:{st.st_ino}".encode("ascii")
    )
    with open(elf, "rb") as f:
        h.update(f.read(8192))
        if st.st_size > 16384:
            f.seek(st.st_size // 2)
            h.update(f.read(4096))
        if st.st_size > 8192:
            f.seek(max(0, st.st_size - 8192))
            h.update(f.read(8192))
    return h.hexdigest()


def _pyelftools_available():
    try:
        import elftools.elf.elffile  # noqa: F401
        return True
    except ImportError:
        return False


def _cache_path(elf, prefix, struct_name, want_catalog):
    if os.environ.get("STM32_ELF_NO_CACHE") == "1":
        return None
    try:
        fp = _elf_fingerprint(elf)
    except OSError:
        return None
    backend_tag = "pyelftools" if _pyelftools_available() else "fallback"
    try:
        script_mtime_ns = os.stat(os.path.abspath(__file__)).st_mtime_ns
    except OSError:
        script_mtime_ns = 0
    key_src = (
        f"v{_CACHE_SCHEMA_VERSION}|{script_mtime_ns}|{fp}|{os.path.realpath(elf)}|"
        f"{prefix}|{struct_name}|{int(bool(want_catalog))}|{backend_tag}"
    )
    key = hashlib.blake2b(key_src.encode("utf-8"), digest_size=16).hexdigest()
    return os.path.join(_elf_cache_dir(), f"{key}.json")


def _load_cache(path, elf):
    if not path:
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and data.get("has_debug_info") is True:
            data["elf"] = elf
            return data
    except Exception:
        pass
    return None


def _safe_mtime(path):
    try:
        return os.path.getmtime(path)
    except OSError:
        return 0.0


def _save_cache(path, payload):
    if not path:
        return
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        d = os.path.dirname(path)
        os.makedirs(d, exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, separators=(",", ":"))
        os.replace(tmp, path)
        # Bound cache directory size best-effort
        try:
            entries = [
                os.path.join(d, name)
                for name in os.listdir(d)
                if name.endswith(".json")
            ]
            if len(entries) > _CACHE_MAX_ENTRIES:
                entries.sort(key=_safe_mtime)
                for stale in entries[:-_CACHE_MAX_ENTRIES]:
                    try:
                        os.remove(stale)
                    except OSError:
                        pass
        except OSError:
            pass
    except Exception:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass


def resolve(elf, prefix="arm-none-eabi-", struct_name=STRUCT_NAME,
            want_catalog=False):
    """Resolve the DebugGlobal window and its whole type tree.

    Returns {"elf", "base", "size", "end", "has_debug_info", "backend",
    "tree", "leaves"}. `leaves` is every leaf in declaration order; the CLI
    filters it down to the requested members. Raises StripError or
    MissingDebug for the two conditions that must be reported explicitly.
    With want_catalog, "catalog" carries {"roots", "flats", "skipped"}.
    """
    cpath = _cache_path(elf, prefix, struct_name, want_catalog)
    cached = _load_cache(cpath, elf)
    if cached is not None:
        return cached
    out = _resolve_uncached(elf, prefix, struct_name, want_catalog)
    _save_cache(cpath, out)
    return out


def _resolve_uncached(elf, prefix="arm-none-eabi-", struct_name=STRUCT_NAME,
                      want_catalog=False):
    result = pyelftools_backend(elf, struct_name, want_catalog, prefix)
    if result is not None and not result.get("stripped") \
            and not result.get("missing"):
        base, size = result["base"], result["size"]
        has_di, backend = result["has_debug_info"], result["backend"]
        if not has_di:
            # --strip-debug keeps .symtab but drops DWARF: member offsets are
            # unknowable, so this is the same explicit -g3 error as stripped.
            raise StripError(STRIP_ERROR)
        model = result.get("model")
        catalog = result.get("catalog")
    elif result is not None and result.get("stripped"):
        raise StripError(STRIP_ERROR)
    elif result is not None and result.get("missing"):
        catalog = result.get("catalog")
        if want_catalog and catalog is not None:
            # No DebugGlobal window: report an explicit zero window so the
            # host routes every watched symbol through --extra instead of
            # mis-classifying them into a synthesized range.
            return {
                "elf": elf,
                "base": "0x00000000",
                "size": 0,
                "end": "0x00000000",
                "has_debug_info": result.get("has_debug_info", True),
                "backend": result.get("backend", "pyelftools"),
                "tree": None,
                "leaves": [],
                "catalog": catalog,
            }
        raise MissingDebug(MISSING_DEBUG)
    else:
        # pyelftools absent/failed -> nm + readelf wrap. P0-14: this branch
        # must produce a complete result on its own, never a NameError.
        backend = "nm+readelf"
        syms, has_sym = nm_symbols(elf, prefix)
        # Single `readelf -W -S` call serves both has_debug_info and --catalog.
        secs = _readelf_sections(elf, prefix)
        if secs is not None:
            has_di = any(sec[0] == ".debug_info" for sec in secs.values())
        else:
            has_di = has_debug_info(elf, prefix)
        if not has_sym and not has_di:
            raise StripError(STRIP_ERROR)
        if "debug" not in syms:
            if want_catalog and has_di and has_sym:
                try:
                    cat_model = readelf_die_model(
                        elf, prefix, struct_name, allow_missing=True)
                except Exception:
                    cat_model = None
                if cat_model is not None:
                    try:
                        catalog = _catalog_from_readelf(
                            elf, prefix, cat_model, secs=secs)
                    except Exception:
                        catalog = None
                    if catalog is not None:
                        return {
                            "elf": elf,
                            "base": "0x00000000",
                            "size": 0,
                            "end": "0x00000000",
                            "has_debug_info": has_di,
                            "backend": backend,
                            "tree": None,
                            "leaves": [],
                            "catalog": catalog,
                        }
            raise MissingDebug(MISSING_DEBUG)
        base, size, _typ = syms["debug"]
        if not has_di:
            raise StripError(STRIP_ERROR)
        try:
            model = readelf_die_model(elf, prefix, struct_name)
        except MissingDebug:
            raise
        except Exception:
            model = None
        catalog = None
        if want_catalog and model is not None:
            catalog = _catalog_from_readelf(elf, prefix, model, secs=secs,
                                            skip_names={"debug"})

    tree, leaves = (None, [])
    if model is not None:
        tree, leaves = build_tree(model, base)
    if tree is not None:
        # symtab 'debug' size can be smaller than the DWARF tree span
        # (observed: base 0x20000100 size 0x250=592B vs leaf at 0x20002957
        # ~10KB away). Take the max so valid leaves are not clipped; base
        # stays from symtab.
        size = max(int(size or 0), int(tree.get("size") or 0))
    return {
        "elf": elf,
        "base": f"0x{base:08x}",
        "size": int(size),
        "end": f"0x{base + int(size):08x}",
        "has_debug_info": has_di,
        "backend": backend,
        "tree": tree,
        "leaves": leaves,
        "catalog": catalog,
    }


def index_of(leaves):
    """leaf dot-path -> LeafMeta, the per-row shape the webview needs."""
    index = {}
    for leaf in leaves:
        meta = {
            "size": leaf["size"],
            "kind": leaf["kind"],
            "signed": leaf["signed"],
            "type": leaf["type"],
        }
        if leaf.get("length") is not None:
            meta["length"] = leaf["length"]
        if leaf.get("enumerators"):
            meta["enumerators"] = leaf["enumerators"]
        if leaf.get("bit_size") is not None:
            meta["bit_size"] = leaf["bit_size"]
            meta["bit_offset"] = leaf["bit_offset"]
        index[leaf["name"]] = meta
    return index


# ---------------------------------------------------------------------------
# --catalog: every writable RAM variable as a browsable root
# ---------------------------------------------------------------------------


def _is_ram_section(writable, name, sec_type=None):
    if sec_type is not None and sec_type not in ("SHT_PROGBITS", "SHT_NOBITS",
                                                 "PROGBITS", "NOBITS"):
        return False
    for excl in EXCLUDED_RAM_SECTIONS:
        if name == excl or name.startswith(excl + "."):
            return False
    return bool(writable) or name.startswith(RAM_SECTION_PREFIXES)


def _py_candidates(elffile):
    """Writable STT_OBJECT symtab entries: (name, address, size)."""
    symtab = elffile.get_section_by_name(".symtab")
    if symtab is None:
        return []
    # Precompute RAM section indices once (O(1) per symbol instead of repeated get_section).
    ram_shndxs = set()
    for idx, sec in enumerate(elffile.iter_sections()):
        if _is_ram_section(sec["sh_flags"] & SHF_WRITE, sec.name,
                           sec_type=sec["sh_type"]):
            ram_shndxs.add(idx)
    if not ram_shndxs:
        return []
    out = []
    for sym in symtab.iter_symbols():
        entry = sym.entry
        if entry["st_size"] <= 0:
            continue
        if entry["st_info"]["type"] != "STT_OBJECT":
            continue
        shndx = entry["st_shndx"]
        if shndx not in ram_shndxs:
            continue
        name = sym.name
        if not name:
            continue
        out.append((name, entry["st_value"], entry["st_size"]))
    return out


def _catalog_model(dwarf, cu_index=None):
    """DwarfModel resolving across every CU, using O(log C) bisect lookup."""
    if cu_index is None:
        cu_index = _CuIndex(dwarf)
    return DwarfModel(None, cu_index.lookup)


def _demangle_map(names, prefix="arm-none-eabi-"):
    """Mangled -> qualified display name; identity when c++filt is missing.

    Only Itanium C++ mangled names (starting with '_Z') are sent to c++filt;
    plain C symbols skip the subprocess entirely.
    """
    identity = {n: n for n in names}
    if not names:
        return identity
    mangled = list(dict.fromkeys(n for n in names if n.startswith("_Z")))
    if not mangled:
        return identity
    blob = "\n".join(mangled) + "\n"
    for exe in dict.fromkeys((f"{prefix}c++filt", "c++filt")):
        try:
            p = subprocess.run([exe], input=blob,
                               capture_output=True, text=True)
        except Exception:
            continue
        if p.returncode != 0:
            continue
        lines = p.stdout.splitlines()
        if len(lines) != len(mangled):
            continue
        for n, d in zip(mangled, lines):
            if d:
                identity[n] = d
        return identity
    return identity


def _catalog_root(model, type_ref, addr, sym_name, display):
    """One catalog root from a variable's type ref, via the shared walker.

    Returns (root node, flat entries); (None, []) when the DWARF type
    cannot be resolved, which the caller counts as skipped, never fatal.
    """
    if peel(model, model.resolve(type_ref)) is None:
        return None, []
    info = classify_member(model, {"type": type_ref})
    leaves = []
    entry = {
        "name": sym_name,
        "path": sym_name,
        "type": info["type"],
        "kind": info["kind"],
        "size": info["size"],
        "signed": info["signed"],
        "address": f"0x{addr:08x}",
        "offset": 0,
    }
    if info["length"] is not None:
        entry["length"] = info["length"]
    if info["enumerators"]:
        entry["enumerators"] = info["enumerators"]
    if info["kind"] == "array" and info["container"] is not None:
        # A global array (e.g. noinit_blob) has the same subrange-only shape
        # as a member array, so it needs the element fan-out, not the member
        # walker. Struct globals still go through _walk_members, which fans
        # out any arrays nested inside them.
        entry["children"] = _array_elem_entries(
            model, info["container"], sym_name, 0, addr, leaves, entry=entry)
    elif info["container"] is not None:
        entry["children"] = _walk_members(model, info["container"], sym_name,
                                          0, addr, leaves)
    else:
        entry["children"] = []
    entry["display"] = display
    if info["container"] is None:
        return entry, [_leaf_entry(sym_name, 0, entry)]
    return entry, leaves


def build_catalog(model, by_linkage, by_name, candidates, prefix,
                  skip_names=None):
    """Roots, flat path entries and skip count for the catalog candidates."""
    displays = _demangle_map([n for n, _, _ in candidates], prefix)
    roots = []
    flats = []
    skipped = 0
    for sym_name, addr, _size in candidates:
        if skip_names and sym_name in skip_names:
            continue
        hit = by_linkage.get(sym_name)
        if hit is None:
            hit = by_name.get(sym_name)
        if hit is None:
            skipped += 1
            continue
        _vname, type_ref = hit
        try:
            root, flat = _catalog_root(model, type_ref, addr, sym_name,
                                       displays.get(sym_name) or sym_name)
        except Exception:
            skipped += 1
            continue
        if root is None:
            skipped += 1
            continue
        roots.append(root)
        flats.extend(flat)
    return roots, flats, skipped


_SECTION_RE = re.compile(
    r"\s*\[\s*(\d+)\]\s*(\S+)\s+(\S+)\s+[0-9a-fA-F]+\s+[0-9a-fA-F]+\s+"
    r"[0-9a-fA-F]+\s+\S+\s*([A-Za-z]*)")
_SYMTAB_RE = re.compile(
    r"^\s*\d+:\s*([0-9a-fA-F]+)\s+(0[xX][0-9a-fA-F]+|\d+)\s+(\S+)\s+\S+\s+\S+\s+(\S+)\s+"
    r"(\S+)\s*$")


def _readelf_sections(elf, prefix):
    p = run([f"{prefix}readelf", "-W", "-S", elf])
    if p.returncode != 0:
        return None
    secs = {}
    for line in p.stdout.splitlines():
        m = _SECTION_RE.match(line)
        if m:
            secs[int(m.group(1))] = (m.group(2), m.group(4) or "", m.group(3))
    return secs


def _readelf_candidates(elf, prefix, secs=None):
    """Same writable-OBJECT rule as _py_candidates, via readelf -s/-S."""
    if secs is None:
        secs = _readelf_sections(elf, prefix)
    p = run([f"{prefix}readelf", "-W", "-s", elf])
    if secs is None or p.returncode != 0:
        return None
    out = []
    symtab_re = _SYMTAB_RE
    for line in p.stdout.splitlines():
        m = symtab_re.match(line)
        if not m:
            continue
        typ = m.group(3)
        if typ != "OBJECT":
            continue
        size = int(m.group(2), 0)
        ndx = m.group(4)
        name = m.group(5)
        if size <= 0 or not name or not ndx.isdigit():
            continue
        sec = secs.get(int(ndx))
        if sec is None:
            continue
        sec_type = sec[2] if len(sec) > 2 else None
        if not _is_ram_section("W" in sec[1], sec[0], sec_type=sec_type):
            continue
        out.append((name, int(m.group(1), 16), size))
    return out


def _catalog_from_readelf(elf, prefix, model, secs=None, skip_names=None):
    cands = _readelf_candidates(elf, prefix, secs=secs)
    if cands is None:
        return {"roots": [], "flats": [], "skipped": 0}
    by_linkage, by_name = getattr(model, "catalog_variables", ({}, {}))
    roots, flats, skipped = build_catalog(model, by_linkage, by_name,
                                          cands, prefix, skip_names=skip_names)
    return {"roots": roots, "flats": flats, "skipped": skipped}


def _main(argv):
    prefix = "arm-none-eabi-"
    want_all = False
    want_catalog = False
    extra = []
    positional = []
    i = 1
    while i < len(argv):
        a = argv[i]
        if a.startswith("--prefix"):
            prefix = a.split("=", 1)[1] if "=" in a else argv[i + 1]
            i += 2 if "=" not in a else 1
        elif a == "--json":
            i += 1
        elif a == "--member" and i + 1 < len(argv):
            extra.append(argv[i + 1])
            i += 2
        elif a == "--all-members":
            want_all = True
            i += 1
        elif a == "--catalog":
            want_catalog = True
            i += 1
        elif a.startswith("--"):
            print(f"unknown arg: {a}", file=sys.stderr)
            return 2
        else:
            positional.append(a)
            i += 1
    if not positional:
        print(__doc__)
        return 2
    elf = positional[0]

    try:
        res = resolve(elf, prefix, want_catalog=want_catalog)
    except (StripError, MissingDebug) as exc:
        print(f"elf_resolve: {exc}\nelf={elf}", file=sys.stderr)
        return 2

    if res.get("tree") is None and res.get("catalog") is not None:
        print(f"elf_resolve: {CATALOG_ONLY_NOTICE}\nelf={elf}",
              file=sys.stderr)

    by_name = {leaf["name"]: leaf for leaf in res["leaves"]}
    if want_all:
        want = list(by_name) + [m for m in extra if m not in by_name]
    elif extra:
        want = extra
    else:
        want = list(DEFAULT_MEMBERS)

    symbols = []
    unresolved = []
    for m in want:
        leaf = by_name.get(m)
        if leaf is None:
            unresolved.append(m)
        else:
            symbols.append(leaf)

    body = {
        "elf": res["elf"],
        "base": res["base"],
        "end": res["end"],
        "size": res["size"],
        "has_debug_info": res["has_debug_info"],
        "backend": res["backend"],
        "symbols": symbols,
        "tree": res["tree"],
        "index": index_of(res["leaves"]),
        "unresolved": unresolved,
    }
    if want_catalog and res.get("catalog") is not None:
        catalog = res["catalog"]
        body["symbols"] = symbols + catalog["flats"]
        body["index"] = {**body["index"],
                         **index_of(catalog["flats"])}
        body["roots"] = catalog["roots"]
        body["catalog_skipped"] = catalog["skipped"]
    print(json.dumps(body, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv))
