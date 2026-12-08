// Generic .cproject XML parser (todo2). Zero runtime dependencies.
// Rules: .cproject wins on divergence (G1); verbatim flags, no reinterpretation (G2);
// ${workspace_loc} multi-root (G3); MCU table best-effort + unknown-MCU warn-and-continue (G11).

import { lookupMcu, unknownMcuWarning } from "./mcuTable.js";
import { resolveWorkspaceLoc } from "./workspaceLoc.js";
import type { BuildConfiguration, McuFlags, ParseOptions, ProjectConfig } from "./types.js";

const ENTITY_RE = /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g;

function decodeEntities(s: string): string {
  if (s.indexOf("&") === -1) {
    return s;
  }
  return s.replace(ENTITY_RE, (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    switch (named) {
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      default:
        return match;
    }
  });
}

const ATTR_RE_CACHE = new Map<string, RegExp>();

function attr(tag: string, name: string): string | undefined {
  let re = ATTR_RE_CACHE.get(name);
  if (re === undefined) {
    re = new RegExp(`(?:^|[\\s<])${name}=(?:"([^"]*)"|'([^']*)')`);
    ATTR_RE_CACHE.set(name, re);
  }
  const m = re.exec(tag);
  if (m === null) {
    return undefined;
  }
  const raw = m[1] ?? m[2];
  return raw === undefined ? undefined : decodeEntities(raw);
}

function isTagBoundary(ch: number): boolean {
  // space, tab, LF, CR, '>', '/'
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 62 || ch === 47;
}

/** Strip XML <!-- ... --> comments so commented-out tags are never parsed. */
function stripXmlComments(xml: string): string {
  if (xml.indexOf("<!--") === -1) {
    return xml;
  }
  let out = "";
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf("<!--", pos);
    if (start === -1) {
      out += xml.slice(pos);
      break;
    }
    out += xml.slice(pos, start);
    const end = xml.indexOf("-->", start + 4);
    if (end === -1) {
      break;
    }
    pos = end + 3;
  }
  return out;
}

/** Find the closing `>` of an XML tag while skipping quoted attribute values. */
function findTagEnd(text: string, from: number): number {
  let quote = 0; // 0 = none, 34 = ", 39 = '
  for (let i = from; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) {
        quote = 0;
      }
    } else if (ch === 34 || ch === 39) {
      quote = ch;
    } else if (ch === 62) {
      return i;
    }
  }
  return -1;
}

const HAS_NAME_ATTR_RE = /(?:^|\s)name=(?:"|')/;
const UNRESOLVED_VAR_RE = /\$\{[^}]*\}/;

/** Split XML into <configuration ...>...</configuration> blocks with their open tags. */
function configurationBlocks(xml: string): Array<{ openTag: string; body: string }> {
  const out: Array<{ openTag: string; body: string }> = [];
  const openNeedle = "<configuration";
  const closeNeedle = "</configuration>";
  const openLen = openNeedle.length;
  const closeLen = closeNeedle.length;
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf(openNeedle, pos);
    if (start === -1) {
      break;
    }
    const afterName = start + openLen;
    if (afterName >= xml.length || !isTagBoundary(xml.charCodeAt(afterName))) {
      pos = afterName;
      continue;
    }
    const tagEnd = findTagEnd(xml, afterName);
    if (tagEnd === -1) {
      break;
    }
    // Self-closing <configuration .../> (e.g. inside refreshScope): do not search
    // for </configuration>, which would swallow the next real build configuration.
    if (xml.charCodeAt(tagEnd - 1) === 47) {
      pos = tagEnd + 1;
      continue;
    }
    const openTag = xml.slice(afterName, tagEnd);
    const closeStart = xml.indexOf(closeNeedle, tagEnd + 1);
    if (closeStart === -1) {
      pos = tagEnd + 1;
      continue;
    }
    // Skip <configuration configurationName="..."> (refreshScope): only real
    // build configurations carry a plain name="..." attribute.
    if (HAS_NAME_ATTR_RE.test(openTag)) {
      out.push({ openTag, body: xml.slice(tagEnd + 1, closeStart) });
    }
    pos = closeStart + closeLen;
  }
  return out;
}

function configName(openTag: string): string {
  return attr(openTag, "name") ?? "";
}

interface IndexedOption {
  readonly superClass: string;
  readonly openTag: string;
  readonly body: string;
}

/** Single-pass extraction of all <option> elements in a configuration block. */
function extractAllOptions(block: string): IndexedOption[] {
  const out: IndexedOption[] = [];
  const openNeedle = "<option";
  const closeNeedle = "</option>";
  const openLen = openNeedle.length;
  const closeLen = closeNeedle.length;
  let pos = 0;
  while (pos < block.length) {
    const start = block.indexOf(openNeedle, pos);
    if (start === -1) {
      break;
    }
    const afterName = start + openLen;
    if (afterName >= block.length || !isTagBoundary(block.charCodeAt(afterName))) {
      pos = afterName;
      continue;
    }
    const tagEnd = findTagEnd(block, afterName);
    if (tagEnd === -1) {
      break;
    }
    const openTag = block.slice(start, tagEnd + 1);
    let body = "";
    if (block.charCodeAt(tagEnd - 1) === 47) {
      // Self-closing <option .../>
      pos = tagEnd + 1;
    } else {
      const closeStart = block.indexOf(closeNeedle, tagEnd + 1);
      if (closeStart === -1) {
        pos = tagEnd + 1;
      } else {
        body = block.slice(tagEnd + 1, closeStart);
        pos = closeStart + closeLen;
      }
    }
    const superClass = attr(openTag, "superClass") ?? "";
    out.push({ superClass, openTag, body });
  }
  return out;
}

function listValues(optionBody: string): string[] {
  if (optionBody.length === 0) {
    return [];
  }
  const out: string[] = [];
  const needle = "<listOptionValue";
  const needleLen = needle.length;
  let pos = 0;
  while (pos < optionBody.length) {
    const start = optionBody.indexOf(needle, pos);
    if (start === -1) {
      break;
    }
    const afterName = start + needleLen;
    if (afterName >= optionBody.length || !isTagBoundary(optionBody.charCodeAt(afterName))) {
      pos = afterName;
      continue;
    }
    const tagEnd = findTagEnd(optionBody, afterName);
    if (tagEnd === -1) {
      break;
    }
    const v = attr(optionBody.slice(afterName, tagEnd), "value");
    if (v !== undefined) {
      out.push(v);
    }
    pos = tagEnd + 1;
  }
  return out;
}

/** Verbatim enum suffix: "com.st...value.fpv4-sp-d16" -> "fpv4-sp-d16". No mapping. */
function enumSuffix(value: string | undefined): string {
  if (value === undefined || value === "") {
    return "";
  }
  const i = value.lastIndexOf(".");
  return i < 0 ? value : value.slice(i + 1);
}

function dedupeKeepOrder(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/** Split whitespace-separated flags while preserving quoted substrings. */
function splitFlags(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = 0; // 0 = none, 34 = ", 39 = '
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (quote !== 0) {
      if (ch === 92 && quote === 34 && i + 1 < raw.length) {
        // Backslash escape inside double quotes
        cur += raw[i]! + raw[i + 1]!;
        i++;
      } else if (ch === quote) {
        quote = 0;
        cur += raw[i]!;
      } else {
        cur += raw[i]!;
      }
    } else if (ch === 34 || ch === 39) {
      quote = ch;
      cur += raw[i]!;
    } else if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      if (cur.length > 0) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += raw[i]!;
    }
  }
  if (cur.length > 0) {
    out.push(cur);
  }
  return out;
}

/** Find the first open tag matching `<tagName ...>` without regex backtracking. */
function findFirstOpenTag(xml: string, tagName: string): string {
  const needle = `<${tagName}`;
  const needleLen = needle.length;
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf(needle, pos);
    if (start === -1) {
      return "";
    }
    const afterName = start + needleLen;
    if (afterName < xml.length && isTagBoundary(xml.charCodeAt(afterName))) {
      const tagEnd = findTagEnd(xml, afterName);
      return tagEnd === -1 ? "" : xml.slice(start, tagEnd + 1);
    }
    pos = afterName;
  }
  return "";
}

// A .cproject stores a path that needs quoting as "..." INSIDE the attribute,
// so the quotes survive XML decoding and end up as the first and last
// characters of the path. The compiler would then search a directory whose
// name begins with a double quote, and every include through it fails.
const stripOuterQuotes = (p: string): string =>
  p.length >= 2 && p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p;

function parseSourceEntries(block: string): { entries: string[]; exclusions: string[] } {
  const entries: string[] = [];
  const exclusions: string[] = [];
  const secStart = block.indexOf("<sourceEntries>");
  let scope = block;
  if (secStart !== -1) {
    const contentStart = secStart + "<sourceEntries>".length;
    const secEnd = block.indexOf("</sourceEntries>", contentStart);
    if (secEnd !== -1) {
      scope = block.slice(contentStart, secEnd);
    }
  }
  const needle = "<entry";
  const needleLen = needle.length;
  let pos = 0;
  while (pos < scope.length) {
    const start = scope.indexOf(needle, pos);
    if (start === -1) {
      break;
    }
    const afterName = start + needleLen;
    if (afterName >= scope.length || !isTagBoundary(scope.charCodeAt(afterName))) {
      pos = afterName;
      continue;
    }
    const tagEnd = findTagEnd(scope, afterName);
    if (tagEnd === -1) {
      break;
    }
    const tag = scope.slice(afterName, tagEnd);
    pos = tagEnd + 1;
    const kind = attr(tag, "kind") ?? "";
    if (kind !== "sourcePath") {
      continue;
    }
    const rawName = stripOuterQuotes(attr(tag, "name") ?? "").trim();
    // In Eclipse CDT, <entry kind="sourcePath" name=""/> means the project root (".").
    const entryName = rawName === "" ? "." : rawName;
    entries.push(entryName);

    const exclAttr = attr(tag, "excluding");
    if (exclAttr !== undefined && exclAttr !== "") {
      const prefix = entryName === "." ? "" : `${entryName.replace(/\/+$/, "")}/`;
      for (const part of exclAttr.split("|")) {
        const cleaned = part.trim().replace(/^\/+/, "");
        if (cleaned !== "") {
          exclusions.push(`${prefix}${cleaned}`);
        }
      }
    }
  }
  return { entries: dedupeKeepOrder(entries), exclusions: dedupeKeepOrder(exclusions) };
}

function parseToolchainPrefix(defaultsValue: string | undefined): string {
  if (defaultsValue !== undefined && defaultsValue !== "") {
    for (const seg of defaultsValue.split(" || ")) {
      const t = seg.trim();
      if (/^arm-none-eabi-$/.test(t) || /^arm-none-eabi-[a-z-]*-$/.test(t)) {
        return t;
      }
    }
  }
  return "arm-none-eabi-";
}

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  return undefined;
}

function parseBuildConfiguration(
  openTag: string,
  body: string,
  options: readonly IndexedOption[],
  opts: ParseOptions | undefined,
): BuildConfiguration {
  const name = configName(openTag);
  const cfgOpts: ParseOptions | undefined = name !== "" ? { ...opts, configName: name } : opts;
  const builderTag = findFirstOpenTag(body, "builder");
  const decodedRaw = builderTag !== "" ? (attr(builderTag, "buildPath") ?? "") : "";
  const buildPathResolved = resolveWorkspaceLoc(stripOuterQuotes(decodedRaw), cfgOpts).resolved;

  let cDebugRaw: string | undefined;
  let cppDebugRaw: string | undefined;
  let asmDebugRaw: string | undefined;
  let optRaw: string | undefined;
  let noExcRaw: string | undefined;
  let noRttiRaw: string | undefined;
  let cLangStdRaw: string | undefined;
  let cppLangStdRaw: string | undefined;
  let genericLangStdRaw: string | undefined;

  for (let i = 0; i < options.length; i++) {
    const opt = options[i]!;
    const sc = opt.superClass;
    if (sc.length === 0) {
      continue;
    }
    if (cDebugRaw === undefined && sc.includes("tool.c.compiler.option.debuglevel")) {
      cDebugRaw = attr(opt.openTag, "value");
    } else if (cppDebugRaw === undefined && sc.includes("tool.cpp.compiler.option.debuglevel")) {
      cppDebugRaw = attr(opt.openTag, "value");
    } else if (asmDebugRaw === undefined && sc.includes("tool.assembler.option.debuglevel")) {
      asmDebugRaw = attr(opt.openTag, "value");
    } else if (optRaw === undefined && sc.includes("optimization.level")) {
      optRaw = attr(opt.openTag, "value");
    } else if (noExcRaw === undefined && sc.includes("noexceptions")) {
      noExcRaw = attr(opt.openTag, "value");
    } else if (noRttiRaw === undefined && sc.includes("nortti")) {
      noRttiRaw = attr(opt.openTag, "value");
    } else if (cLangStdRaw === undefined && sc.includes("tool.c.compiler.option.languagestandard")) {
      cLangStdRaw = attr(opt.openTag, "value");
    } else if (cppLangStdRaw === undefined && sc.includes("tool.cpp.compiler.option.languagestandard")) {
      cppLangStdRaw = attr(opt.openTag, "value");
    } else if (genericLangStdRaw === undefined && sc.includes("languagestandard")) {
      genericLangStdRaw = attr(opt.openTag, "value");
    }
  }

  const debugRaw = cDebugRaw ?? cppDebugRaw ?? asmDebugRaw;
  const cStd = enumSuffix(cLangStdRaw ?? "");
  const cppStd = enumSuffix(cppLangStdRaw ?? genericLangStdRaw ?? "");
  const prebuildStep = attr(openTag, "prebuildStep");
  const postbuildStep = attr(openTag, "postbuildStep");
  return {
    name,
    artifactName: attr(openTag, "artifactName") ?? "${ProjName}",
    buildPathRaw: decodedRaw,
    buildPathResolved,
    debugLevel: enumSuffix(debugRaw),
    optimizationRaw: optRaw === undefined || optRaw === "" ? undefined : enumSuffix(optRaw),
    ...(cStd !== "" ? { cStandard: cStd } : {}),
    cppStandard: cppStd === "" ? undefined : cppStd,
    noExceptions: parseOptionalBool(noExcRaw),
    ...(noRttiRaw !== undefined ? { noRtti: parseOptionalBool(noRttiRaw) } : {}),
    ...(prebuildStep !== undefined && prebuildStep !== "" ? { prebuildStep } : {}),
    ...(postbuildStep !== undefined && postbuildStep !== "" ? { postbuildStep } : {}),
  };
}

function normalizeFpuSuffix(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower === "" || lower === "none" || lower === "null") {
    return "";
  }
  return raw;
}

function buildMcuFlags(mcu: string, fpuVerbatim: string, floatAbiVerbatim: string, warnings: string[]): McuFlags {
  const { entry, known } = lookupMcu(mcu);
  const fpuClean = normalizeFpuSuffix(fpuVerbatim);
  if (!known) {
    warnings.push(unknownMcuWarning(mcu));
  } else {
    if (entry.mfpu !== "" && fpuClean !== "" && entry.mfpu !== fpuClean) {
      // G1: .cproject text wins over the table guess.
      warnings.push(`FPU divergence: table suggests "${entry.mfpu}" but .cproject says "${fpuClean}"; keeping .cproject`);
    }
    if (entry.mfloatAbi !== "" && floatAbiVerbatim !== "" && entry.mfloatAbi !== floatAbiVerbatim) {
      warnings.push(
        `FloatABI divergence: table suggests "${entry.mfloatAbi}" but .cproject says "${floatAbiVerbatim}"; keeping .cproject`,
      );
    }
  }
  const mcpu = entry.mcpu;
  // When .cproject requests hard/softfp ABI without specifying an FPU, fall back
  // to the table's known FPU so GCC does not reject `-mfloat-abi=hard` alone.
  const mfpu = fpuClean !== ""
    ? fpuClean
    : (known && (floatAbiVerbatim === "hard" || floatAbiVerbatim === "softfp") ? entry.mfpu : "");
  const mfloatAbi = floatAbiVerbatim;
  const argv: string[] = [`-mcpu=${mcpu}`, "-mthumb"];
  if (mfloatAbi !== "") {
    argv.push(`-mfloat-abi=${mfloatAbi}`);
  }
  if (mfpu !== "") {
    argv.push(`-mfpu=${mfpu}`);
  }
  return { mcpu, mthumb: true, mfloatAbi, mfpu, argv };
}

export function parseCproject(xmlText: string, opts?: ParseOptions): ProjectConfig {
  const warnings: string[] = [];
  const cleanXml = stripXmlComments(xmlText);
  const blocks = configurationBlocks(cleanXml);
  if (blocks.length === 0) {
    throw new Error("parseCproject: no <configuration> blocks found; not a CubeIDE .cproject file");
  }

  const projectTag = findFirstOpenTag(cleanXml, "project");
  const projectName = (projectTag !== "" ? attr(projectTag, "name") : undefined) ?? opts?.projectNameHint ?? "";

  const hint = projectName !== "" ? projectName : opts?.projectNameHint;

  // Prefer Debug (case-insensitive); fall back to the first configuration.
  let primaryIdx = 0;
  for (let i = 0; i < blocks.length; i++) {
    if (configName(blocks[i]!.openTag).toLowerCase() === "debug") {
      primaryIdx = i;
      break;
    }
  }
  const primary = blocks[primaryIdx]!;
  const primaryConfigName = configName(primary.openTag);
  const withOpts: ParseOptions = {
    ...(hint !== undefined && hint !== "" ? { projectNameHint: hint } : {}),
    ...(opts?.workspaceRoots !== undefined ? { workspaceRoots: opts.workspaceRoots } : {}),
    ...(opts?.defaultRoot !== undefined ? { defaultRoot: opts.defaultRoot } : {}),
    ...(opts?.projectDir !== undefined ? { projectDir: opts.projectDir } : {}),
    ...(opts?.configName !== undefined
      ? { configName: opts.configName }
      : primaryConfigName !== "" ? { configName: primaryConfigName } : {}),
  };

  const primaryOptions = extractAllOptions(primary.body);

  let mcuRaw: string | undefined;
  let fpuRaw: string | undefined;
  let floatAbiRaw: string | undefined;
  let cpuClockRaw: string | undefined;
  let defaultsRaw: string | undefined;
  let linkerScriptRawOpt: string | undefined;
  const rawDefines: string[] = [];
  const rawIncludes: string[] = [];
  const rawOtherLinkerFlags: string[] = [];
  const rawLibraryPaths: string[] = [];
  const rawLibraries: string[] = [];

  // Single pass over all options in the primary configuration.
  for (let i = 0; i < primaryOptions.length; i++) {
    const opt = primaryOptions[i]!;
    const sc = opt.superClass;
    if (sc.length === 0) {
      continue;
    }
    if (mcuRaw === undefined && sc.includes("option.target_mcu")) {
      mcuRaw = attr(opt.openTag, "value");
    } else if (fpuRaw === undefined && sc.includes("option.fpu")) {
      fpuRaw = attr(opt.openTag, "value");
    } else if (floatAbiRaw === undefined && sc.includes("option.floatabi")) {
      floatAbiRaw = attr(opt.openTag, "value");
    } else if (cpuClockRaw === undefined && sc.includes("debug.option.cpuclock")) {
      cpuClockRaw = attr(opt.openTag, "value");
    } else if (defaultsRaw === undefined && sc.includes("option.defaults")) {
      defaultsRaw = attr(opt.openTag, "value");
    } else if (sc.includes("linker.option.script")) {
      const candidate = attr(opt.openTag, "value");
      // Prefer first non-empty script (avoids an empty c.linker.option.script
      // shadowing cpp.linker.option.script in C++ projects).
      if ((linkerScriptRawOpt === undefined || linkerScriptRawOpt === "") && candidate !== undefined && candidate !== "") {
        linkerScriptRawOpt = candidate;
      }
    } else if (sc.includes("definedsymbols")) {
      const vals = listValues(opt.body);
      for (let j = 0; j < vals.length; j++) {
        const v = vals[j]!;
        if (v !== "") {
          rawDefines.push(v);
        }
      }
    } else if (sc.includes("includepaths")) {
      const vals = listValues(opt.body);
      for (let j = 0; j < vals.length; j++) {
        const inc = stripOuterQuotes(vals[j]!);
        if (inc !== "") {
          rawIncludes.push(resolveWorkspaceLoc(inc, withOpts).resolved);
        }
      }
    } else if (sc.includes("linker.option.paths") || sc.includes("linker.option.directories")) {
      const vals = listValues(opt.body);
      for (let j = 0; j < vals.length; j++) {
        const libPath = stripOuterQuotes(vals[j]!);
        if (libPath !== "") {
          rawLibraryPaths.push(resolveWorkspaceLoc(libPath, withOpts).resolved);
        }
      }
    } else if (sc.includes("linker.option.libs") || sc.includes("linker.option.libraries")) {
      const vals = listValues(opt.body);
      for (let j = 0; j < vals.length; j++) {
        const lib = stripOuterQuotes(vals[j]!).trim();
        if (lib !== "") {
          rawLibraries.push(lib);
        }
      }
    } else if (sc.includes("linker.option.otherflags")) {
      const inline = attr(opt.openTag, "value");
      if (inline !== undefined && inline !== "") {
        const tokens = splitFlags(inline);
        for (let j = 0; j < tokens.length; j++) {
          rawOtherLinkerFlags.push(tokens[j]!);
        }
      }
      const listed = listValues(opt.body);
      for (let j = 0; j < listed.length; j++) {
        const flag = listed[j]!.trim();
        if (flag !== "") {
          rawOtherLinkerFlags.push(flag);
        }
      }
    }
  }

  const mcu = mcuRaw ?? "";
  if (mcu === "") {
    warnings.push("missing target_mcu option; MCU unresolved");
  }
  const fpu = normalizeFpuSuffix(enumSuffix(fpuRaw));
  const floatAbi = enumSuffix(floatAbiRaw);
  const cpuClockMHz = cpuClockRaw !== undefined && cpuClockRaw !== "" && !Number.isNaN(Number(cpuClockRaw))
    ? Number(cpuClockRaw)
    : undefined;
  const toolchainPrefix = parseToolchainPrefix(defaultsRaw);

  const defines = dedupeKeepOrder(rawDefines);
  const includes = dedupeKeepOrder(rawIncludes);

  const linkerScriptRaw = linkerScriptRawOpt ?? "";
  const linkerScriptResolved = resolveWorkspaceLoc(stripOuterQuotes(linkerScriptRaw), withOpts).resolved;
  const otherLinkerFlags = dedupeKeepOrder(rawOtherLinkerFlags);
  const libraryPaths = dedupeKeepOrder(rawLibraryPaths);
  const libraries = dedupeKeepOrder(rawLibraries);

  const { entries: sourceEntries, exclusions: sourceExclusions } = parseSourceEntries(primary.body);
  const configurations = blocks.map((b, idx) =>
    parseBuildConfiguration(
      b.openTag,
      b.body,
      idx === primaryIdx ? primaryOptions : extractAllOptions(b.body),
      withOpts,
    ),
  );
  const mcuFlags = buildMcuFlags(mcu, fpu, floatAbi, warnings);

  if (linkerScriptRaw !== "" && UNRESOLVED_VAR_RE.test(linkerScriptResolved)) {
    warnings.push(`linker script partly unresolved: "${linkerScriptRaw}" -> "${linkerScriptResolved}"`);
  }
  for (let i = 0; i < includes.length; i++) {
    const inc = includes[i]!;
    if (UNRESOLVED_VAR_RE.test(inc)) {
      warnings.push(`include path partly unresolved: "${inc}"`);
    }
  }

  return {
    projectName,
    mcu,
    fpu,
    floatAbi,
    toolchainPrefix,
    cpuClockMHz,
    includes,
    defines,
    linkerScriptRaw,
    linkerScriptResolved,
    sourceEntries,
    ...(sourceExclusions.length > 0 ? { sourceExclusions } : {}),
    otherLinkerFlags,
    ...(libraryPaths.length > 0 ? { libraryPaths } : {}),
    ...(libraries.length > 0 ? { libraries } : {}),
    configurations,
    mcuFlags,
    warnings,
  };
}
