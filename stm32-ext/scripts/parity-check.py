#!/usr/bin/env python3
r"""Parity check: build-ext/*.elf vs CubeIDE Debug/*.elf (todo3, G12).

Compares Berkeley section sizes (text/data/bss within +-tol %) and
defined-symbol sets (name -> type:size via `nm -S --defined-only`,
addresses ignored). stdlib only.

Usage:
  parity-check.py <ref.elf> <new.elf> [--tol 1.0] [--max-diff 20]
    [--ignore REGEX] [--prefix PREFIX]

  --ignore REGEX: skip symbols matching REGEX (repeatable). Default ignores
    `^wm4\.`: GCC -g3 debug-macro merge symbols whose content hashes
    fingerprint the exact compiler build (CubeIDE-patched GCC 14.3.rel1 vs
    stock arm-none-eabi), not firmware content. They always differ across
    toolchain builds and would otherwise drown the real signal.

Exit 0 + "PARITY PASS" on success, exit 1 + "PARITY FAIL" otherwise.
"""
import argparse
import os
import re
import subprocess
import sys


def run(cmd):
    try:
        p = subprocess.run(cmd, capture_output=True, text=True)
    except FileNotFoundError as exc:
        raise RuntimeError(f"tool not found: {cmd[0]} ({exc})") from exc
    if p.returncode != 0:
        raise RuntimeError(f"command failed ({p.returncode}): {' '.join(cmd)}\n{p.stderr}")
    return p.stdout


def berkeley_sizes(elf, prefix):
    out = run([f"{prefix}size", "-B", elf])
    lines = out.strip().splitlines()
    if len(lines) < 2:
        raise RuntimeError(f"size output too short for {elf}:\n{out}")
    nums = lines[1].split()
    if len(nums) < 3:
        raise RuntimeError(f"unparsable size line for {elf}: {lines[1]}")
    return {"text": int(nums[0]), "data": int(nums[1]), "bss": int(nums[2])}


def defined_symbols(elf, prefix):
    out = run([f"{prefix}nm", "-S", "--defined-only", elf])
    buckets = {}
    for line in out.splitlines():
        parts = line.split()
        # forms: [addr] size type name | [addr] type name
        if len(parts) == 4:
            _addr, size, typ, name = parts
            buckets.setdefault(name, []).append(f"{typ}:{size}")
        elif len(parts) == 3:
            _addr, typ, name = parts
            buckets.setdefault(name, []).append(f"{typ}:?")
    return {
        name: sigs[0] if len(sigs) == 1 else ",".join(sorted(sigs))
        for name, sigs in buckets.items()
    }


def build_parser():
    parser = argparse.ArgumentParser(
        prog="parity-check.py",
        description="Compare Berkeley section sizes and defined-symbol multisets between two ELF files.",
    )
    parser.add_argument("ref", help="Reference ELF (e.g. CubeIDE Debug/*.elf)")
    parser.add_argument("new", help="Candidate ELF (e.g. build-ext/*.elf)")
    parser.add_argument("--tol", type=float, default=1.0, help="Section size tolerance in percent (default: 1.0)")
    parser.add_argument("--max-diff", type=int, default=20, help="Max symbol diffs to print per category (default: 20)")
    parser.add_argument(
        "--ignore",
        action="append",
        default=[],
        metavar="REGEX",
        help="Skip symbols matching REGEX (repeatable)",
    )
    parser.add_argument(
        "--no-default-ignore",
        action="store_true",
        help=r"Do not ignore default ^wm4\. debug-macro merge symbols",
    )
    parser.add_argument(
        "--prefix",
        default="arm-none-eabi-",
        help="Toolchain binary prefix (default: arm-none-eabi-)",
    )
    return parser


def main(argv):
    parser = build_parser()
    args = parser.parse_args(argv[1:])

    for label, path in (("reference ELF", args.ref), ("new ELF", args.new)):
        if not os.path.isfile(path):
            print(f"error: {label} not found: {path}", file=sys.stderr)
            return 2

    ignores = ([] if args.no_default_ignore else [r"^wm4\."]) + list(args.ignore)
    try:
        ign = [re.compile(p) for p in ignores]
    except re.error as exc:
        print(f"error: invalid --ignore regex: {exc}", file=sys.stderr)
        return 2

    try:
        ref_sz = berkeley_sizes(args.ref, args.prefix)
        new_sz = berkeley_sizes(args.new, args.prefix)
        ref_sym = defined_symbols(args.ref, args.prefix)
        new_sym = defined_symbols(args.new, args.prefix)
    except (RuntimeError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    ok = True
    for sec in ("text", "data", "bss"):
        r, n = ref_sz[sec], new_sz[sec]
        pct = 0.0 if r == 0 and n == 0 else (100.0 if r == 0 else abs(n - r) / r * 100)
        status = "ok" if pct <= args.tol else "DIFF"
        if pct > args.tol:
            ok = False
        print(f"section {sec}: ref={r} new={n} diff={pct:.3f}% [{status}] (tol=+-{args.tol}%)")

    if ign:
        ref_sym = {n: s for n, s in ref_sym.items() if not any(p.search(n) for p in ign)}
        new_sym = {n: s for n, s in new_sym.items() if not any(p.search(n) for p in ign)}
        print(f"ignored patterns: {ignores}")
    missing = sorted(set(ref_sym) - set(new_sym))
    extra = sorted(set(new_sym) - set(ref_sym))
    changed = sorted(n for n in set(ref_sym) & set(new_sym) if ref_sym[n] != new_sym[n])
    print(
        f"symbols: ref={len(ref_sym)} new={len(new_sym)} "
        f"missing={len(missing)} extra={len(extra)} changed={len(changed)}"
    )
    for n in missing[: args.max_diff]:
        print(f"  missing: {n} ({ref_sym[n]})")
    for n in extra[: args.max_diff]:
        print(f"  extra: {n} ({new_sym[n]})")
    for n in changed[: args.max_diff]:
        print(f"  changed: {n} ref={ref_sym[n]} new={new_sym[n]}")
    if missing or extra or changed:
        ok = False

    print("PARITY PASS" if ok else "PARITY FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
