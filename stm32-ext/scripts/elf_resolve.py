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
import tempfile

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
SHF_WRITE = 0x1

# DW_AT_encoding is a numeric constant, never a string (spec 1.2).
DW_ATE_BOOLEAN = 0x02
DW_ATE_FLOAT = 0x04
DW_ATE_SIGNED = 0x05
DW_ATE_SIGNED_CHAR = 0x06

DW_OP_PLUS_UCONST = 0x23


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
CONTAINER_TAGS = ("DW_TAG_structure_type", "DW_TAG_union_type")
INTERESTING_TAGS = (
    "DW_TAG_member",
    "DW_TAG_structure_type",
    "DW_TAG_union_type",
    "DW_TAG_array_type",
    "DW_TAG_subrange_type",
    "DW_TAG_enumerator",
)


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
        if len(parts) == 4:
            addr, size, typ, name = parts
            try:
                syms[name] = (int(addr, 16), int(size, 16), typ)
            except ValueError:
                continue
        elif len(parts) == 3:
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
#   bit_offset, upper_bound, count, const_value, children
# `type` is always a CU-global .debug_info offset (ref_addr form included).
# ---------------------------------------------------------------------------


class DwarfModel:
    """A resolved DIE graph: one root node plus a lazy offset -> node lookup.

    The lookup is lazy on purpose. `uint32_t` and every other base type is a
    top-level DIE of the compile unit, not a descendant of DebugGlobal, so a
    pure tree walk cannot build a complete offset map up front.
    """

    def __init__(self, root, lookup):
        self.root = root
        self._lookup = lookup

    def resolve(self, ref):
        if ref is None or not isinstance(ref, int):
            return None
        return self._lookup(ref)


def peel(model, node, limit=16):
    """Descend through typedef/qualifier wrappers to the real type DIE.

    Required for size/signedness: `uint32_t` is a DW_TAG_typedef whose own
    DW_AT_byte_size is 0 in this firmware.
    """
    seen = 0
    while (node is not None and node.get("tag") in WRAPPER_TAGS
           and seen < limit):
        node = model.resolve(node.get("type"))
        seen += 1
    return node


def _variable_root(nodes, lookup):
    """Root struct DIE from the `debug` variable's own DW_AT_type.

    Only DW_TAG_variable candidates count: a member or a type may share
    the name `debug`. Returns (root, actual); actual names the peeled
    type so the failure message can say what was really found.
    """
    actual = None
    for node in nodes:
        if node.get("tag") != "DW_TAG_variable":
            continue
        if node.get("name") != "debug":
            continue
        ref = node.get("type")
        if not isinstance(ref, int) or isinstance(ref, bool):
            continue
        target = lookup(ref)
        if target is None:
            continue
        peeled, seen = target, 0
        while (peeled is not None and peeled.get("tag") in WRAPPER_TAGS
               and seen < 16):
            nxt = peeled.get("type")
            if not isinstance(nxt, int) or isinstance(nxt, bool):
                peeled = None
                break
            peeled = lookup(nxt)
            seen += 1
        if actual is None and peeled is not None:
            actual = peeled.get("name") or peeled.get("tag")
        if peeled is not None and peeled.get("tag") in CONTAINER_TAGS:
            return peeled, actual
    return None, actual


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
        return max(0, _int(node, "count"))
    if node.get("upper_bound") is not None:
        return max(0, _int(node, "upper_bound") + 1)
    return 0


def _array_dims(model, array_node):
    dims = [_subrange_count(c) for c in array_node.get("children") or []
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
    if declared.get("tag") == "DW_TAG_typedef" and declared.get("name"):
        return declared["name"]
    core = peel(model, declared)
    if core is None:
        return declared.get("name") or "?"
    tag = core.get("tag")
    if tag == "DW_TAG_array_type":
        elem = _display_type(model, model.resolve(core.get("type")))
        return elem + "".join("[%d]" % d for d in _array_dims(model, core))
    if tag == "DW_TAG_pointer_type":
        inner = _display_type(model, model.resolve(core.get("type")))
        return f"{inner} *"
    if tag == "DW_TAG_enumeration_type":
        return "enum %s" % (core.get("name") or "<anonymous>")
    if tag in CONTAINER_TAGS:
        if core.get("name"):
            return core["name"]
        if tag == "DW_TAG_union_type":
            return "union <anonymous>"
        return "struct <anonymous>"
    return core.get("name") or tag or "?"


def _is_char_array_element(node):
    """True only for plain `char`; int8_t/uint8_t share its encodings."""
    return (node is not None and node.get("tag") == "DW_TAG_base_type"
            and node.get("name") == "char")


def _enumerators(model, enum_node):
    out = []
    for child in enum_node.get("children") or []:
        if child.get("tag") != "DW_TAG_enumerator":
            continue
        name = child.get("name")
        if name is None:
            continue
        out.append({"name": name, "value": _int(child, "const_value")})
    return out


def _type_info(model, declared):
    """Shared per-node fact extraction for a declared type DIE.

    Both the member path (`classify_member`) and the array-element path
    (`_array_elem_entries`) build entries from this one helper so the two
    stay identical. `declared` is the unpeeled DW_AT_type target (possibly
    a typedef); size/signedness always come from the DW_TAG_base_type at
    the END of the typedef chain.
    """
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

    if tag in CONTAINER_TAGS:
        info["kind"] = "struct"
        info["size"] = _leaf_size(core)
        info["container"] = core
        return info

    if tag == "DW_TAG_array_type":
        count = 1
        for d in _array_dims(model, core):
            count *= d
        elem = peel(model, model.resolve(core.get("type")))
        if _is_char_array_element(elem):
            # NUL-terminated text is a value: poll it as a string leaf.
            info["kind"] = "string"
            info["size"] = count
            info["length"] = count
            return info
        # Other arrays are containers (spec 3.1): browsable, never polled.
        info["kind"] = "array"
        info["size"] = count * _leaf_size(elem)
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
        info["kind"] = "enum"
        info["size"] = _leaf_size(core) or _leaf_size(base)
        info["signed"] = _is_signed_encoding(enc)
        info["enumerators"] = _enumerators(model, core)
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
                         ultimate_declared, ultimate_info):
    """Children for a flat dimension list; intermediates are array groups."""
    children = []
    base_display = _display_type(model, ultimate_declared)
    for i in range(dims[0]):
        segment = f"[{i}]"
        elem_path = f"{path}[{i}]"
        elem_off = off_abs + i * strides[0]
        if len(dims) == 1:
            entry = _node_entry(segment, elem_path, elem_off, base,
                                ultimate_info)
            if ultimate_info["container"] is not None:
                # Array of structs: reuse the single member walker so
                # bitfield re-anchoring and offsets thread through untouched.
                entry["children"] = _walk_members(
                    model, ultimate_info["container"], elem_path, elem_off,
                    base, leaves)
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
                leaves, ultimate_declared, ultimate_info)
            children.append(entry)
    return children


def _array_elem_entries(model, array_node, path, off_abs, base, leaves):
    """Expand one array DIE into per-element child nodes.

    Sibling of _walk_members: the member walker calls here when an array
    member's container is an array DIE (whose children are subranges, never
    members, so the member walker alone would yield nothing). Multi-dim
    arrays nest with the leftmost dimension outermost; a struct element
    recurses back into _walk_members. Zero-length or unbounded arrays yield
    no children and never raise. Callers keep the array node itself as a
    group and never append it to leaves.
    """
    dims = _array_dims(model, array_node)
    if not dims or any(d <= 0 for d in dims):
        return []
    total = 1
    for d in dims:
        total *= d
    if total <= 0:
        return []
    elem_declared = model.resolve(array_node.get("type"))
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
            for i in range(dims[0]):
                segment = f"[{i}]"
                elem_path = f"{path}[{i}]"
                elem_off = off_abs + i * strides[0]
                entry = _node_entry(segment, elem_path, elem_off, base,
                                    elem_info)
                entry["size"] = strides[0]
                entry["children"] = _array_elem_entries(
                    model, inner, elem_path, elem_off, base, leaves)
                children.append(entry)
            return children
        # Flat outer dims on top of a nested inner array: expand the outer
        # prefix flatly, each prefix cell rooting one inner expansion.
        inner_dims = _array_dims(model, inner)
        ultimate = _innermost_declared(model, array_node)
        ultimate_info = _type_info(model, ultimate)

        def _outer(depth, cur_path, cur_off):
            kids = []
            for i in range(dims[depth]):
                segment = f"[{i}]"
                elem_path = f"{cur_path}[{i}]"
                elem_off = cur_off + i * strides[depth]
                if depth == len(dims) - 1:
                    entry = _node_entry(segment, elem_path, elem_off, base,
                                        elem_info)
                    entry["size"] = strides[depth]
                    entry["children"] = _array_elem_entries(
                        model, inner, elem_path, elem_off, base, leaves)
                    kids.append(entry)
                else:
                    tail = dims[depth + 1:] + list(inner_dims)
                    base_display = _display_type(model, ultimate)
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
                    entry = _node_entry(segment, elem_path, elem_off, base,
                                        row_info)
                    entry["children"] = _outer(depth + 1, elem_path, elem_off)
                    kids.append(entry)
            return kids

        return _outer(0, path, off_abs)
    ultimate = elem_declared
    if len(dims) > 1:
        # Flat multi-dim DIE: the immediate element already is the innermost
        # scalar/struct, so expand every dimension here with row groups.
        ultimate = elem_declared
    ultimate_info = _type_info(model, ultimate)
    return _flat_array_children(model, dims, strides, path, off_abs, base,
                                leaves, ultimate, ultimate_info)


def _member_offset(member):
    loc = member.get("loc")
    if isinstance(loc, int) and not isinstance(loc, bool):
        return loc
    return None


def _bitfield_of(member):
    """(bit_size, absolute_bit_offset) for a bitfield member, else None.

    Defensive: this firmware has zero bitfields, but the two encodings differ
    enough to matter. DWARF3+ `DW_AT_data_bit_offset` counts bits from the
    start of the *struct* and arrives with NO `DW_AT_data_member_location` at
    all; the older `DW_AT_bit_offset` counts bits from the start of the
    storage unit and does come with a location. Both are normalized here to
    bits from the start of the struct, and `visit` re-anchors the read window
    on the field so the reported width always covers it.
    """
    if member.get("bit_size") is None:
        return None
    bits = _int(member, "bit_size")
    if member.get("data_bit_offset") is not None:
        off = _int(member, "data_bit_offset")
    elif member.get("bit_offset") is not None:
        off = _int(member, "bit_offset") + 8 * (_member_offset(member) or 0)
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


def _walk_members(model, node, path, off_abs, base, leaves):
    """Children of one struct/union node; leaves appended in order.

    Shared by build_tree (the `debug` window) and the --catalog roots, so
    there is exactly one DIE-walking implementation for nested members.
    """
    children = []
    members = [c for c in node.get("children") or []
               if c.get("tag") == "DW_TAG_member"]
    for index, member in enumerate(members):
        segment = member.get("name")
        if segment is None:
            segment = str(index)
        bits = _bitfield_of(member)
        loc = _member_offset(member)
        if loc is None and bits is not None:
            # DWARF3+ bitfield: the location lives inside the bit offset.
            loc = bits[1] // 8
        if loc is None:
            continue  # static/external member: not addressable in RAM
        if bits is not None:
            # Re-anchor the window on the field itself so the reported
            # width always covers every bit of it.
            loc = bits[1] // 8
        child_off = off_abs + loc
        child_path = f"{path}.{segment}" if path else segment
        info = classify_member(model, member)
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
                leaves)
        elif info["container"] is not None:
            entry["children"] = _walk_members(model, info["container"],
                                              child_path, child_off,
                                              base, leaves)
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


def _die_name(die):
    try:
        a = die.attributes.get("DW_AT_name")
        if a is None:
            return None
        v = a.value
        return v.decode("utf-8", "replace") if isinstance(v, bytes) else str(v)
    except Exception:
        return None


def _member_loc(die):
    try:
        a = die.attributes.get("DW_AT_data_member_location")
        if a is None:
            return None
        v = a.value
        if isinstance(v, bool):
            return None
        if isinstance(v, int):
            return v
        if not hasattr(v, "__iter__"):
            return None
        # DW_OP_plus_uconst arrives either as a raw block (DW_FORM_block*,
        # pyelftools hands back a byte list) or as decoded op objects,
        # depending on version and producer. Opcode 0x23, then ULEB128.
        ops = list(v)
        if not ops:
            return None
        if hasattr(ops[0], "opcode_name"):
            for op in ops:
                if op.opcode_name == "DW_OP_plus_uconst":
                    return op.args[0] if op.args else 0
            return 0
        if ops[0] != DW_OP_PLUS_UCONST:
            return 0
        result, shift = 0, 0
        for byte in ops[1:]:
            result |= (byte & 0x7F) << shift
            shift += 7
            if not byte & 0x80:
                break
        return result
    except Exception:
        return None


def _int_attr(die, name):
    try:
        a = die.attributes.get(name)
        if a is None:
            return None
        v = a.value
        if isinstance(v, bool):
            return int(v)
        return v if isinstance(v, int) else None
    except Exception:
        return None


def _py_node(die):
    node = {
        "tag": die.tag,
        "name": _die_name(die),
        "loc": _member_loc(die),
        "byte_size": _int_attr(die, "DW_AT_byte_size"),
        "encoding": _int_attr(die, "DW_AT_encoding"),
        "bit_size": _int_attr(die, "DW_AT_bit_size"),
        "data_bit_offset": _int_attr(die, "DW_AT_data_bit_offset"),
        "bit_offset": _int_attr(die, "DW_AT_bit_offset"),
        "upper_bound": _int_attr(die, "DW_AT_upper_bound"),
        "count": _int_attr(die, "DW_AT_count"),
        "const_value": _int_attr(die, "DW_AT_const_value"),
        "type": None,
        "children": [],
    }
    a = die.attributes.get("DW_AT_type")
    if a is not None and isinstance(a.value, int):
        # ref4 / ref_udata are CU-relative, ref_addr is already absolute.
        node["type"] = (a.value if a.form == "DW_FORM_ref_addr"
                        else die.cu.cu_offset + a.value)
    return node


def _py_convert(die, by_off):
    key = die.offset
    cached = by_off.get(key)
    if cached is not None:
        return cached
    node = _py_node(die)
    by_off[key] = node
    # Only the walkable tags belong in `children`; everything else is still
    # converted so a later DW_AT_type ref resolves from the same cache.
    walkable = []
    for child in die.iter_children():
        child_node = _py_convert(child, by_off)
        if child.tag in INTERESTING_TAGS:
            walkable.append(child_node)
    node["children"] = walkable
    return node


def _py_type_ref(die):
    a = die.attributes.get("DW_AT_type")
    if a is None or not isinstance(a.value, int) \
            or isinstance(a.value, bool):
        return None
    return (a.value if a.form == "DW_FORM_ref_addr"
            else die.cu.cu_offset + a.value)


def _py_linkage(die):
    try:
        a = die.attributes.get("DW_AT_linkage_name")
        if a is None:
            return None
        v = a.value
        return v.decode("utf-8", "replace") if isinstance(v, bytes) else str(v)
    except Exception:
        return None


def _py_root_from_debug_variable(dwarf, collect=False, struct_name=STRUCT_NAME):
    """Root struct DIE from the `debug` variable's own DW_AT_type.

    Same rule as _variable_root, over pyelftools DIEs: only
    DW_TAG_variable candidates, wrappers peeled, first struct/union wins.
    With collect, every variable DIE is also recorded as (linkage, name,
    absolute type ref) in the same single pass, and the scan runs to the
    end instead of returning at the first struct match.

    Also captures the first matching `struct_name` DW_TAG_structure_type DIE
    in the same single pass so the fallback never has to re-walk every CU.
    """
    actual = None
    found = None
    struct_fallback = None
    variables = [] if collect else None
    for cu in dwarf.iter_CUs():
        for die in cu.iter_DIEs():
            tag = die.tag
            if tag == "DW_TAG_structure_type":
                if struct_fallback is None and found is None and _die_name(die) == struct_name:
                    struct_fallback = die
                continue
            if tag != "DW_TAG_variable":
                continue
            name = _die_name(die)
            ref = _py_type_ref(die) if (collect or name == "debug") else None
            if collect:
                variables.append((_py_linkage(die), name, ref))
            if name != "debug" or ref is None:
                continue
            try:
                target = cu.get_DIE_from_refaddr(ref)
            except Exception:
                continue
            peeled, seen = target, 0
            while peeled is not None and peeled.tag in WRAPPER_TAGS \
                    and seen < 16:
                nxt = _py_type_ref(peeled)
                if nxt is None:
                    peeled = None
                    break
                try:
                    peeled = peeled.cu.get_DIE_from_refaddr(nxt)
                except Exception:
                    peeled = None
                    break
                seen += 1
            if actual is None and peeled is not None:
                actual = _die_name(peeled) or peeled.tag
            if peeled is not None and peeled.tag in CONTAINER_TAGS:
                if not collect:
                    return peeled, actual, variables, struct_fallback
                if found is None:
                    found = peeled
    if found is not None:
        return found, actual, variables, struct_fallback
    return None, actual, variables, struct_fallback


def _model_from_root_die(root_die, actual, struct_name, dwarf, struct_fallback=None):
    if root_die is None:
        root_die = struct_fallback
    if root_die is None:
        for cu in dwarf.iter_CUs():
            for die in cu.iter_DIEs():
                if die.tag == "DW_TAG_structure_type" \
                        and _die_name(die) == struct_name:
                    root_die = die
                    break
            if root_die is not None:
                break
    if root_die is None:
        raise MissingDebug(_no_root_message(actual, struct_name))
    by_off = {}
    cu = root_die.cu

    def lookup(ref):
        node = by_off.get(ref)
        if node is not None:
            return node
        try:
            return _py_convert(cu.get_DIE_from_refaddr(ref), by_off)
        except Exception:
            return None

    return DwarfModel(_py_convert(root_die, by_off), lookup)


def pyelftools_model(elffile, struct_name=STRUCT_NAME):
    """Build a DwarfModel for the `debug` global's own type.

    Falls back to `struct_name`, and raises MissingDebug naming the
    actual type when neither yields a struct/union DIE.
    """
    dwarf = elffile.get_dwarf_info()
    root_die, actual, _, struct_fallback = _py_root_from_debug_variable(
        dwarf, struct_name=struct_name)
    return _model_from_root_die(
        root_die, actual, struct_name, dwarf, struct_fallback=struct_fallback)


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
                root_die, actual, variables, struct_fallback = \
                    _py_root_from_debug_variable(
                        dwarf, collect=True, struct_name=struct_name)
                by_linkage, by_name = {}, {}
                for linkage, name, ref in variables:
                    if linkage and linkage not in by_linkage:
                        by_linkage[linkage] = (name, ref)
                    if name and name not in by_name:
                        by_name[name] = (name, ref)
                roots, flats, skipped = build_catalog(
                    _catalog_model(dwarf), by_linkage, by_name,
                    _py_candidates(elffile), prefix)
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
                model = _model_from_root_die(root_die, actual, struct_name,
                                             dwarf, struct_fallback=struct_fallback)
                return {
                    "stripped": False, "base": base, "size": size,
                    "has_debug_info": has_di, "model": model,
                    "catalog": catalog, "backend": "pyelftools",
                }
            if base is None:
                return {"stripped": False, "missing": True}
            has_di = elffile.get_section_by_name(".debug_info") is not None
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
    r"^\s*<(\d+)><([0-9a-f]+)>:\s*Abbrev Number:\s*(\d+)"
    r"(?:\s*\((DW_TAG_\w+)\))?")
_ATTR_RE = re.compile(r"DW_AT_(\w+)\s*:\s*(.*)$")
_NAME_RE = re.compile(r"^(?:\([^)]*\):\s*)?(.*\S)\s*$")
_REF_RE = re.compile(r"^<0x([0-9a-f]+)>")
_UPCONST_RE = re.compile(r"DW_OP_plus_uconst:\s*(\S+)")
_LEADING_INT_RE = re.compile(r"^(-?0x[0-9a-fA-F]+|-?\d+)")
_INT_ATTRS = ("byte_size", "encoding", "bit_size", "data_bit_offset",
              "bit_offset", "upper_bound", "count", "const_value")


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
    return int(token, 16) if "x" in token else int(token, 10)


def readelf_die_model(elf, prefix, struct_name=STRUCT_NAME,
                      allow_missing=False):
    """Parse `readelf --debug-dump=info` into the same node model."""
    p = run([f"{prefix}readelf", "--debug-dump=info", elf])
    if p.returncode != 0:
        return None
    nodes = []
    current = None
    for raw in p.stdout.splitlines():
        if "Abbrev Number:" in raw:
            m = _DIE_RE.match(raw)
        else:
            m = None
        if m:
            depth, off, tag = int(m.group(1)), int(m.group(2), 16), m.group(4)
            if tag is None:
                current = None  # null DIE: ends the sibling chain
                continue
            current = {
                "depth": depth, "off": off, "tag": tag, "name": None,
                "type": None, "loc": None, "linkage": None,
                "byte_size": None,
                "encoding": None, "bit_size": None, "data_bit_offset": None,
                "bit_offset": None, "upper_bound": None, "count": None,
                "const_value": None, "children": [],
            }
            nodes.append(current)
            continue
        if current is None or "DW_AT_" not in raw:
            continue
        m = _ATTR_RE.search(raw)
        if not m:
            continue
        key, value = m.group(1), m.group(2)
        if key == "name" and current["name"] is None:
            nm = _NAME_RE.match(value)
            if nm:
                current["name"] = nm.group(1)
        elif key in ("linkage_name", "MIPS_linkage_name") \
                and current["linkage"] is None:
            nm = _NAME_RE.match(value)
            if nm:
                current["linkage"] = nm.group(1)
        elif key == "type" and current["type"] is None:
            rm = _REF_RE.match(value.strip())
            if rm:
                current["type"] = int(rm.group(1), 16)
        elif key == "data_member_location" and current["loc"] is None:
            parsed = _parse_int(value)
            current["loc"] = 0 if parsed is None else parsed
        elif key in _INT_ATTRS and current[key] is None:
            current[key] = _parse_int(value)

    if not nodes:
        return None
    by_off = {n["off"]: n for n in nodes}
    root, actual = _variable_root(nodes, by_off.get)
    if root is None:
        for n in nodes:
            if n["tag"] == "DW_TAG_structure_type" \
                    and n["name"] == struct_name:
                root = n
                break
    if root is None and not allow_missing:
        raise MissingDebug(_no_root_message(actual, struct_name))
    stack = []
    for n in nodes:
        while stack and stack[-1]["depth"] >= n["depth"]:
            stack.pop()
        if stack and n["tag"] in INTERESTING_TAGS:
            stack[-1]["children"].append(n)
        stack.append(n)
    for n in nodes:
        n.pop("depth", None)
        n.pop("off", None)
    model = DwarfModel(root, by_off.get)
    by_linkage, by_name = {}, {}
    for n in nodes:
        if n["tag"] != "DW_TAG_variable":
            continue
        ref = (n.get("name"), n.get("type"))
        if n.get("linkage") and n["linkage"] not in by_linkage:
            by_linkage[n["linkage"]] = ref
        if n.get("name") and n["name"] not in by_name:
            by_name[n["name"]] = ref
    model.catalog_variables = (by_linkage, by_name)
    return model


# ---------------------------------------------------------------------------
# Resolution
# ---------------------------------------------------------------------------


_CACHE_SCHEMA_VERSION = 1
_CACHE_MAX_ENTRIES = 64


def _elf_cache_dir():
    env_dir = os.environ.get("STM32_ELF_CACHE_DIR")
    if env_dir:
        return env_dir
    xdg = os.environ.get("XDG_CACHE_HOME")
    base = xdg if xdg else os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "stm32-ext", "elf_resolve")


def _elf_fingerprint(elf):
    """Fast content fingerprint (size + mtime_ns + head/mid/tail BLAKE2b)."""
    st = os.stat(elf)
    h = hashlib.blake2b(digest_size=16)
    h.update(f"{st.st_size}:{st.st_mtime_ns}".encode("ascii"))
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
    key_src = (
        f"v{_CACHE_SCHEMA_VERSION}|{fp}|{os.path.realpath(elf)}|"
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


def _save_cache(path, payload):
    if not path:
        return
    try:
        d = os.path.dirname(path)
        os.makedirs(d, exist_ok=True)
        tmp = f"{path}.{os.getpid()}.tmp"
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
                entries.sort(key=lambda p: os.path.getmtime(p))
                for stale in entries[:-_CACHE_MAX_ENTRIES]:
                    try:
                        os.remove(stale)
                    except OSError:
                        pass
        except OSError:
            pass
    except Exception:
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
                        catalog = _catalog_from_readelf(elf, prefix, cat_model)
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
            catalog = _catalog_from_readelf(elf, prefix, model)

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


def _is_ram_section(writable, name):
    return writable or name.startswith(RAM_SECTION_PREFIXES)


def _py_candidates(elffile):
    """Writable STT_OBJECT symtab entries: (name, address, size)."""
    symtab = elffile.get_section_by_name(".symtab")
    if symtab is None:
        return []
    # Precompute RAM section indices once (O(1) per symbol instead of repeated get_section).
    ram_shndxs = set()
    for idx, sec in enumerate(elffile.iter_sections()):
        if _is_ram_section(sec["sh_flags"] & SHF_WRITE, sec.name):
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


def _catalog_model(dwarf):
    """DwarfModel resolving across every CU, using O(log C) bisect lookup."""
    by_off = {}
    cu_entries = []
    for cu in dwarf.iter_CUs():
        cu_entries.append((cu.cu_offset, cu.cu_offset + cu.size, cu))
    cu_entries.sort(key=lambda item: item[0])
    cu_starts = [item[0] for item in cu_entries]

    def lookup(ref):
        node = by_off.get(ref)
        if node is not None:
            return node
        try:
            idx = bisect.bisect_right(cu_starts, ref) - 1
            if idx >= 0:
                start, end, cu = cu_entries[idx]
                if start <= ref < end:
                    return _py_convert(cu.get_DIE_from_refaddr(ref), by_off)
            return _py_convert(dwarf.get_DIE_from_refaddr(ref), by_off)
        except Exception:
            return None

    return DwarfModel(None, lookup)


def _demangle_map(names, prefix="arm-none-eabi-"):
    """Mangled -> qualified display name; identity when c++filt is missing.

    Only Itanium C++ mangled names (starting with '_Z') are sent to c++filt;
    plain C symbols skip the subprocess entirely.
    """
    identity = {n: n for n in names}
    if not names:
        return identity
    mangled = [n for n in names if n.startswith("_Z")]
    if not mangled:
        return identity
    blob = "\n".join(mangled) + "\n"
    for exe in ("%sc++filt" % prefix, "c++filt"):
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
            model, info["container"], sym_name, 0, addr, leaves)
    elif info["container"] is not None:
        entry["children"] = _walk_members(model, info["container"], sym_name,
                                          0, addr, leaves)
    else:
        entry["children"] = []
    entry["display"] = display
    return entry, [_leaf_entry(sym_name, 0, entry)] + leaves


def build_catalog(model, by_linkage, by_name, candidates, prefix):
    """Roots, flat path entries and skip count for the catalog candidates."""
    displays = _demangle_map([n for n, _, _ in candidates], prefix)
    roots = []
    flats = []
    skipped = 0
    for sym_name, addr, _size in candidates:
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
    r"\s*\[\s*(\d+)\]\s*(\S+)\s+\S+\s+[0-9a-fA-F]+\s+[0-9a-fA-F]+\s+"
    r"[0-9a-fA-F]+\s+\S+\s*([A-Z]*)")
_SYMTAB_RE = re.compile(
    r"^\s*\d+:\s*([0-9a-fA-F]+)\s+(\d+)\s+(\S+)\s+\S+\s+\S+\s+(\S+)\s+"
    r"(\S+)\s*$")


def _readelf_sections(elf, prefix):
    p = run([f"{prefix}readelf", "-W", "-S", elf])
    if p.returncode != 0:
        return None
    secs = {}
    for line in p.stdout.splitlines():
        m = _SECTION_RE.match(line)
        if m:
            secs[int(m.group(1))] = (m.group(2), m.group(3) or "")
    return secs


def _readelf_candidates(elf, prefix):
    """Same writable-OBJECT rule as _py_candidates, via readelf -s/-S."""
    secs = _readelf_sections(elf, prefix)
    p = run([f"{prefix}readelf", "-W", "-s", elf])
    if secs is None or p.returncode != 0:
        return None
    out = []
    for line in p.stdout.splitlines():
        m = _SYMTAB_RE.match(line)
        if not m:
            continue
        addr, size, typ, ndx, name = (int(m.group(1), 16),
                                      int(m.group(2)), m.group(3),
                                      m.group(4), m.group(5))
        if typ != "OBJECT" or size <= 0 or not name or not ndx.isdigit():
            continue
        sec = secs.get(int(ndx))
        if sec is None:
            continue
        if not _is_ram_section("W" in sec[1], sec[0]):
            continue
        out.append((name, addr, size))
    return out


def _catalog_from_readelf(elf, prefix, model):
    cands = _readelf_candidates(elf, prefix)
    if cands is None:
        return {"roots": [], "flats": [], "skipped": 0}
    by_linkage, by_name = getattr(model, "catalog_variables", ({}, {}))
    roots, flats, skipped = build_catalog(model, by_linkage, by_name,
                                          cands, prefix)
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
    print(json.dumps(body, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv))
