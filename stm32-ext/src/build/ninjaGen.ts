// Fast-build backend: .cproject -> build.ninja generator (todo3).
//
// Consumes the todo2 parser read-only: `parseCproject(xmlText)` returns
// ProjectConfig; everything below copies its text verbatim (G2).
//
// Verbatim contract (mirrors unit_omni3/Debug/*/subdir.mk + Debug/makefile,
// GNU Tools for STM32 14.3.rel1):
//   MCU:  -mcpu=cortex-m4 -mthumb -mfloat-abi=hard -mfpu=fpv4-sp-d16
//   C:    arm-none-eabi-gcc -std=gnu11 -g3 -D... -O0 -ffunction-sections
//         -fdata-sections -Wall -fstack-usage -fcyclomatic-complexity
//         --specs=nano.specs
//   C++:  arm-none-eabi-g++ -std=gnu++20 (from .cproject languagestandard
//         suffix) + C flags + -fno-rtti -fno-use-cxa-atexit
//   ASM:  arm-none-eabi-gcc -g3 -DDEBUG -x assembler-with-cpp --specs=nano.specs
//   LINK: arm-none-eabi-g++ @objs -T <ld> --specs=nosys.specs -Wl,-Map
//         -Wl,--gc-sections -static <otherLinkerFlags verbatim>
//         --specs=nano.specs -Wl,--start-group -lc -lm -lstdc++ -lsupc++
//         -Wl,--end-group
//
// Optimization note: the plan text says "Debug -g3 + -Og", but the real
// Debug artifacts (Debug/Core/Src/subdir.mk) use -O0 — the .cproject Debug
// configuration carries NO optimization.level value, and CubeIDE's default
// for an empty level is -O0. SCOPE OUT forbids changing opt levels and Done
// requires parity PASS (+-1%) against the existing Debug/*.elf, so -O0 is
// mirrored verbatim. If a future .cproject carries an explicit level, its
// suffix is mapped (-Os/-O0/-Og/-O1/-O2/-O3) and recorded in the header.

import { readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectConfig } from "../parser/index.js";

export type SourceKind = "c" | "cxx" | "asm";

export interface DiscoveredSource {
  /** Absolute path (read-only reference into the firmware tree). */
  readonly absPath: string;
  /** Posix-style path relative to projectRoot, e.g. "Core/Src/main.c". */
  readonly relPath: string;
  readonly kind: SourceKind;
}

export interface DiscoverResult {
  readonly sources: readonly DiscoveredSource[];
  readonly warnings: readonly string[];
}

const CXX_EXTS = new Set([".cpp", ".cxx", ".cc", ".C", ".c++"]);
const ASM_EXTS = new Set([".s", ".S"]);

function extOf(fileName: string): string {
  const i = fileName.lastIndexOf(".");
  return i < 0 ? "" : fileName.slice(i);
}

export function classifySource(fileName: string): SourceKind | undefined {
  const ext = extOf(fileName);
  if (ext === ".c") {
    return "c";
  }
  if (CXX_EXTS.has(ext)) {
    return "cxx";
  }
  if (ASM_EXTS.has(ext)) {
    return "asm";
  }
  return undefined;
}

/** Walk sourceEntries (e.g. ["Core", "Drivers"]) under projectRoot. Pure read. */
export function discoverSources(projectRoot: string, sourceEntries: readonly string[]): DiscoverResult {
  const sources: DiscoveredSource[] = [];
  const warnings: string[] = [];
  const visitedDirs = new Set<string>();
  const visit = (dirAbs: string): void => {
    if (visitedDirs.has(dirAbs)) {
      return;
    }
    visitedDirs.add(dirAbs);
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch {
      warnings.push(`discoverSources: cannot read directory "${dirAbs}"; skipped`);
      return;
    }
    for (let i = 0; i < entries.length; i++) {
      const dirent = entries[i]!;
      const name = dirent.name;
      const abs = join(dirAbs, name);
      let isDir = dirent.isDirectory();
      if (!isDir && dirent.isSymbolicLink()) {
        try {
          isDir = statSync(abs).isDirectory();
        } catch {
          warnings.push(`discoverSources: cannot stat "${abs}"; skipped`);
          continue;
        }
      }
      if (isDir) {
        visit(abs);
        continue;
      }
      const kind = classifySource(name);
      if (kind !== undefined) {
        const rel = relative(projectRoot, abs);
        sources.push({ absPath: abs, relPath: sep === "/" ? rel : rel.split(sep).join("/"), kind });
      }
    }
  };
  if (sourceEntries.length === 0) {
    warnings.push("discoverSources: empty sourceEntries; no sources indexed");
  }
  for (let i = 0; i < sourceEntries.length; i++) {
    const entry = sourceEntries[i]!;
    const abs = resolve(projectRoot, entry);
    let isDir = false;
    try {
      isDir = statSync(abs).isDirectory();
    } catch {
      warnings.push(`discoverSources: source entry "${entry}" not found under "${projectRoot}"; skipped`);
      continue;
    }
    if (!isDir) {
      warnings.push(`discoverSources: source entry "${entry}" is not a directory; skipped`);
      continue;
    }
    visit(abs);
  }
  return { sources, warnings };
}

export interface RenderArgs {
  readonly cfg: ProjectConfig;
  /** Absolute firmware project root (include dirs resolve against Debug build dir). */
  readonly projectRoot: string;
  /** Absolute build output dir (build-ext/). Never inside Debug/. */
  readonly outDirAbs: string;
  readonly artifactName: string;
  readonly sources: readonly DiscoveredSource[];
  readonly useCcache: boolean;
  /** Absolute linker script path (already resolved). */
  readonly linkerAbs: string;
  /** Absolute include dirs (already resolved). */
  readonly includesAbs: readonly string[];
  /** Absolute path of the Debug build dir used for relative -I resolution note. */
  readonly debugBuildDirAbs: string;
}

// CubeIDE-only analysis flags: -fcyclomatic-complexity exists solely in
// STMicroelectronics' patched "GNU Tools for STM32" GCC fork and only emits
// .cyclo side reports (zero codegen effect). Stock arm-none-eabi-gcc rejects
// it, so it is dropped here and the drop is recorded in the ninja header.
// -fstack-usage is kept verbatim (supported upstream, .su side files only).
const ANALYSIS_FLAGS = "-fstack-usage";
const DROPPED_ANALYSIS_FLAGS = "-fcyclomatic-complexity";

const SAFE_SHELL_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;
const NINJA_PATH_SPECIAL_RE = /[$ :\n]/;

/** Escape a path for Ninja `build` / `default` statements ($ -> $$, space -> $ , : -> $:). */
function ninjaEscapePath(p: string): string {
  if (!NINJA_PATH_SPECIAL_RE.test(p)) {
    return p;
  }
  return p.replace(/[$ :\n]/g, (ch) => (ch === "$" ? "$$" : "$" + ch));
}

/**
 * Quote a single argument for a Ninja `command = ...` line (which Ninja expands
 * `$vars` on before passing to `/bin/sh -c`). Safe bare tokens pass through
 * unchanged; tokens with spaces, quotes, `$`, or shell metacharacters are
 * double-quoted with proper shell and Ninja `$` escaping.
 */
function ninjaShellArg(s: string): string {
  if (SAFE_SHELL_RE.test(s)) {
    return s;
  }
  const escaped = s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/`/g, "\\`")
    .replace(/\$/g, () => "\\$$");
  return `"${escaped}"`;
}

function formatDefineFlag(d: string): string {
  return ninjaShellArg(`-D${d}`);
}

function joinNonEmpty(parts: readonly string[]): string {
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.length === 0) {
      continue;
    }
    out = out.length === 0 ? p : `${out} ${p}`;
  }
  return out;
}

/** Map a .cproject optimization suffix to a GCC flag. Empty = CubeIDE Debug default -O0. */
export function optimizationFlag(suffix: string | undefined): { flag: string; note: string } {
  switch (suffix?.toLowerCase()) {
    case "os":
      return { flag: "-Os", note: "verbatim .cproject optimization.level=os" };
    case "o0":
      return { flag: "-O0", note: "verbatim .cproject optimization.level=o0" };
    case "og":
      return { flag: "-Og", note: "verbatim .cproject optimization.level=og" };
    case "o1":
      return { flag: "-O1", note: "verbatim .cproject optimization.level=o1" };
    case "o2":
      return { flag: "-O2", note: "verbatim .cproject optimization.level=o2" };
    case "o3":
      return { flag: "-O3", note: "verbatim .cproject optimization.level=o3" };
    case undefined:
    case "":
      return { flag: "-O0", note: "empty .cproject optimization.level in Debug = CubeIDE default -O0 (verbatim Debug/subdir.mk)" };
    default:
      return { flag: "-O0", note: `unknown optimization suffix "${suffix}"; keeping CubeIDE Debug default -O0` };
  }
}

/** Render the .cproject languagestandard suffix the way CubeIDE does: gnupp20 -> -std=gnu++20. */
export function cxxStdFlag(cppStandard: string): string {
  const gnuM = /^gnupp(\d+)$/i.exec(cppStandard);
  if (gnuM !== null) {
    return `-std=gnu++${gnuM[1] as string}`;
  }
  const isoM = /^(?:isocpp|cpp)(\d+)$/i.exec(cppStandard);
  if (isoM !== null) {
    return `-std=c++${isoM[1] as string}`;
  }
  if (cppStandard.startsWith("-std=")) {
    return cppStandard;
  }
  if (cppStandard !== "") {
    return `-std=${cppStandard}`;
  }
  return "-std=gnu++20";
}

function debugConfigOf(cfg: ProjectConfig): { debugLevel: string; cppStandard: string; optimizationRaw: string | undefined } {
  const lower = cfg.configurations.find((c) => c.name.toLowerCase() === "debug") ?? cfg.configurations[0];
  return {
    debugLevel: lower?.debugLevel ?? "g3",
    cppStandard: lower?.cppStandard ?? "gnupp20",
    optimizationRaw: lower?.optimizationRaw,
  };
}

function objOf(relPath: string): string {
  const dot = relPath.lastIndexOf(".");
  const slash = relPath.lastIndexOf("/");
  if (dot > slash) {
    return `obj/${relPath.slice(0, dot)}.o`;
  }
  return `obj/${relPath}.o`;
}

/** Pure renderer: RenderArgs -> build.ninja text. No fs access. */
export function renderNinja(args: RenderArgs): string {
  const { cfg, outDirAbs, artifactName, sources, useCcache, linkerAbs, includesAbs, debugBuildDirAbs } = args;
  const prefix = cfg.toolchainPrefix !== "" ? cfg.toolchainPrefix : "arm-none-eabi-";
  const cc = `${prefix}gcc`;
  const cxx = `${prefix}g++`;
  const dbg = debugConfigOf(cfg);
  const opt = optimizationFlag(dbg.optimizationRaw);
  // Parser yields the verbatim suffix ("g3"); the GCC flag is "-"+suffix.
  const debugFlag = dbg.debugLevel !== "" ? `-${dbg.debugLevel}` : "-g3";
  const mcuFlags = cfg.mcuFlags.argv.join(" ");

  const defineFlags: string[] = [];
  let hasDebugDefine = false;
  for (let i = 0; i < cfg.defines.length; i++) {
    const d = cfg.defines[i]!;
    if (d === "") {
      continue;
    }
    if (d === "DEBUG") {
      hasDebugDefine = true;
    }
    defineFlags.push(formatDefineFlag(d));
  }
  const defines = defineFlags.join(" ");
  // CubeIDE assembler template only injects the assembler tool's own defines
  // (verbatim: just -DDEBUG). Never invent extra -D for .s files.
  const asmDefines = hasDebugDefine ? "-DDEBUG" : defines;

  const incParts: string[] = [];
  for (let i = 0; i < includesAbs.length; i++) {
    const inc = includesAbs[i]!;
    if (inc !== "") {
      incParts.push(`-I${ninjaShellArg(inc)}`);
    }
  }
  const incFlags = incParts.join(" ");

  const ldParts: string[] = [];
  for (let i = 0; i < cfg.otherLinkerFlags.length; i++) {
    const f = cfg.otherLinkerFlags[i]!;
    if (f !== "") {
      ldParts.push(ninjaShellArg(f));
    }
  }
  const otherLd = ldParts.join(" ");

  const elf = `${outDirAbs}/${artifactName}.elf`;
  const map = `${outDirAbs}/${artifactName}.map`;
  const elfEsc = ninjaEscapePath(elf);
  const linkerEsc = ninjaEscapePath(linkerAbs);

  const cFlags = joinNonEmpty([
    "-std=gnu11",
    debugFlag,
    defines,
    "-c",
    incFlags,
    opt.flag,
    "-ffunction-sections -fdata-sections -Wall",
    ANALYSIS_FLAGS,
    "--specs=nano.specs",
    mcuFlags,
  ]);
  const cxxFlags = joinNonEmpty([
    cxxStdFlag(dbg.cppStandard),
    debugFlag,
    defines,
    "-c",
    incFlags,
    opt.flag,
    "-ffunction-sections -fdata-sections -fno-rtti -fno-use-cxa-atexit -Wall",
    ANALYSIS_FLAGS,
    "--specs=nano.specs",
    mcuFlags,
  ]);
  // -I matters here: the assembler runs through the C preprocessor
  // (`-x assembler-with-cpp`), so a startup or vector file that includes a
  // device header needs the same include path as a C file. CubeIDE's template
  // passes $(AS_INCLUDES) for exactly this reason; leaving it out built the
  // stock startup file and broke any .s that #includes anything.
  const asmFlags = joinNonEmpty([
    debugFlag,
    asmDefines,
    "-c",
    incFlags,
    "-x assembler-with-cpp --specs=nano.specs",
    mcuFlags,
  ]);
  const ldFlags = joinNonEmpty([
    mcuFlags,
    `-T${ninjaShellArg(linkerAbs)}`,
    "--specs=nosys.specs",
    `-Wl,-Map=${ninjaShellArg(map)}`,
    "-Wl,--gc-sections -static",
    otherLd,
    "--specs=nano.specs -Wl,--start-group -lc -lm -lstdc++ -lsupc++ -Wl,--end-group",
  ]);

  const ccCmd = useCcache ? `ccache ${cc}` : cc;
  const cxxCmd = useCcache ? `ccache ${cxx}` : cxx;

  const lines: string[] = [
    "# AUTO-GENERATED by stm32-ext todo3 (ninjaGen). Do not edit.",
    `# project=${cfg.projectName} mcu=${cfg.mcu} toolchain=${prefix} artifact=${artifactName}`,
    `# mcuFlags verbatim: ${mcuFlags}`,
    `# debugLevel verbatim: ${dbg.debugLevel} -> ${debugFlag}; cppStandard verbatim: ${dbg.cppStandard}`,
    `# optimization: ${opt.note} -> ${opt.flag}`,
    `# includes resolved against Debug build dir: ${debugBuildDirAbs}`,
    `# linker script: ${linkerAbs}`,
    `# dropped CubeIDE-only analysis flags (no codegen effect, stock GCC rejects): ${DROPPED_ANALYSIS_FLAGS}`,
    `# outputs: ${outDirAbs} (independent dir; existing Debug/ untouched)`,
    "ninja_required_version = 1.10",
    "",
    "rule cc",
    `  command = ${ccCmd} $in ${cFlags} -MMD -MP -MF $depfile -MT $out -o $out`,
    "  description = CC $in",
    "  depfile = $out.d",
    "  deps = gcc",
    "",
    "rule cxx",
    `  command = ${cxxCmd} $in ${cxxFlags} -MMD -MP -MF $depfile -MT $out -o $out`,
    "  description = CXX $in",
    "  depfile = $out.d",
    "  deps = gcc",
    "",
    "rule asm",
    `  command = ${ccCmd} ${asmFlags} -MMD -MP -MF $depfile -MT $out -o $out $in`,
    "  description = ASM $in",
    "  depfile = $out.d",
    "  deps = gcc",
    "",
    "rule link",
    `  command = ${cxxCmd} -o $out $in ${ldFlags}`,
    "  description = LINK $out",
    "",
    "rule size",
    `  command = ${prefix}size -B $in`,
    "  description = SIZE $in",
    "",
  ];

  const sorted = sources.length > 1
    ? [...sources].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
    : sources;
  const objsEsc: string[] = new Array(sorted.length);
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]!;
    const rule = s.kind === "c" ? "cc" : s.kind === "cxx" ? "cxx" : "asm";
    const objEsc = ninjaEscapePath(`${outDirAbs}/${objOf(s.relPath)}`);
    objsEsc[i] = objEsc;
    lines.push(`build ${objEsc}: ${rule} ${ninjaEscapePath(s.absPath)}`);
  }
  lines.push("");
  lines.push(`build ${elfEsc}: link ${objsEsc.join(" ")} | ${linkerEsc}`);
  lines.push(`build size: size ${elfEsc}`);
  lines.push(`default ${elfEsc}`);
  lines.push("");
  return lines.join("\n");
}

/** Resolve verbatim relative -I entries against the Debug build dir (CubeIDE semantics). */
export function resolveIncludes(includes: readonly string[], debugBuildDirAbs: string): string[] {
  return includes.map((inc) => (isAbsolute(inc) || inc.includes("${") ? inc : resolve(debugBuildDirAbs, inc)));
}

/** Absolute path of the Debug build dir: prefer the parsed buildPathResolved when absolute. */
export function debugBuildDirOf(cfg: ProjectConfig, projectRoot: string): string {
  const dbg = cfg.configurations.find((c) => c.name.toLowerCase() === "debug") ?? cfg.configurations[0];
  const resolved = dbg?.buildPathResolved ?? "";
  if (resolved !== "" && isAbsolute(resolved) && !resolved.includes("${")) {
    return resolved;
  }
  return join(projectRoot, "Debug");
}

/** Absolute linker script: prefer parsed linkerScriptResolved when absolute. */
export function linkerAbsOf(cfg: ProjectConfig, projectRoot: string): string {
  const resolved = cfg.linkerScriptResolved;
  if (resolved !== "" && isAbsolute(resolved) && !resolved.includes("${")) {
    return resolved;
  }
  // Manual fallback for ${workspace_loc:/${ProjName}/X} when no workspaceRoots given.
  const rawUnquoted = cfg.linkerScriptRaw.length >= 2 && cfg.linkerScriptRaw.startsWith('"') && cfg.linkerScriptRaw.endsWith('"')
    ? cfg.linkerScriptRaw.slice(1, -1)
    : cfg.linkerScriptRaw;
  const m = /([^/\\]+\.ld)$/.exec(rawUnquoted);
  const leaf = m?.[1] ?? "STM32G474RETX_FLASH.ld";
  return join(projectRoot, leaf);
}

/** Artifact name: strip ${ProjName}-style placeholders, fall back to projectName. */
export function artifactOf(cfg: ProjectConfig): string {
  const raw = cfg.configurations.find((c) => c.name.toLowerCase() === "debug")?.artifactName
    ?? cfg.configurations[0]?.artifactName
    ?? "";
  if (raw === "" || raw.includes("${")) {
    return cfg.projectName !== "" ? cfg.projectName : "firmware";
  }
  return raw;
}
