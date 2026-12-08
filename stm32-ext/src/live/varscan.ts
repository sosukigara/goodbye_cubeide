// Source-level variable scan (pure, testable): harvest watchable global
// identifiers from firmware C/C++ sources so the add-watch QuickPick can
// suggest names the user is typing — including globals the ELF resolution
// does not list (resolved later via nm at confirm time).

export interface ScannedVar {
  readonly name: string;
  readonly file: string;
  readonly line: number;
}

const C_KEYWORDS = new Set([
  "if", "else", "for", "while", "do", "switch", "case", "return", "break",
  "continue", "goto", "sizeof", "typedef", "struct", "union", "enum", "class",
  "namespace", "using", "include", "define", "ifdef", "ifndef", "endif",
  "template", "typename", "public", "private", "protected", "virtual",
  "override", "final", "new", "delete", "try", "catch", "throw", "consteval",
  "constexpr", "static_assert", "extern",
]);

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((l) => l.replace(/\/\/.*$/, ""))
    .join("\n");
}

const SKIP_DECL_RE = /^(?:typedef|extern|using|static_assert|template|friend|namespace|public|private|protected)\b/;
const TYPE_DEF_RE = /^(?:struct|union|class|enum|namespace)\b/;

/**
 * Scan one translation unit for file-scope and namespace-scope variable
 * declarations. Handles multi-D arrays, brace-initialized structs, and
 * C++ namespaces while skipping typedef/extern/using/static_assert and
 * function/type-definition bodies.
 */
export function scanSourceVars(path: string, text: string): ScannedVar[] {
  const out: ScannedVar[] = [];
  const clean = stripComments(text);
  // Scope stack: "ns" for namespace blocks (declarations still scanned),
  // "block" for functions, structs, classes, enums, and initializer lists.
  const scopes: ("ns" | "block")[] = [];
  let blockDepth = 0;
  const lines = clean.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (
      blockDepth === 0
      && trimmed !== ""
      && !trimmed.startsWith("#")
      && !SKIP_DECL_RE.test(trimmed)
    ) {
      // Extract declaration head before '=', '{', or ';'.
      const eqIdx = trimmed.indexOf("=");
      const braceIdx = trimmed.indexOf("{");
      const semiIdx = trimmed.indexOf(";");
      let cut = -1;
      let viaBrace = false;
      if (eqIdx >= 0 && (braceIdx < 0 || eqIdx < braceIdx) && (semiIdx < 0 || eqIdx < semiIdx)) {
        cut = eqIdx;
      } else if (braceIdx >= 0 && (semiIdx < 0 || braceIdx < semiIdx)) {
        cut = braceIdx;
        viaBrace = true;
      } else if (semiIdx >= 0) {
        cut = semiIdx;
      }
      if (cut > 0) {
        const head = trimmed.slice(0, cut).trim();
        const isTypeDef = viaBrace && TYPE_DEF_RE.test(head);
        if (!isTypeDef && !head.includes("(") && !head.includes("}")) {
          // Must have a type specifier before the variable name (at least two tokens).
          const m = /^(?:.+\s+|\*+)([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)*$/.exec(head);
          const name = m?.[1];
          if (name && !C_KEYWORDS.has(name)) {
            out.push({ name, file: path, line: i + 1 });
          }
        }
      }
    }
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (ch === "{") {
        const before = line.slice(0, j).trim();
        const isNs = blockDepth === 0 && /^namespace\b/.test(before);
        scopes.push(isNs ? "ns" : "block");
        if (!isNs) {
          blockDepth += 1;
        }
      } else if (ch === "}") {
        const popped = scopes.pop();
        if (popped === "block") {
          blockDepth = Math.max(0, blockDepth - 1);
        }
      }
    }
  }
  return out;
}

/** Merge scanned globals under their resolved dotted names (dedupe, stable order). */
export function mergeSuggestions(
  resolved: readonly string[],
  scanned: readonly ScannedVar[],
): { name: string; detail: string }[] {
  const seen = new Set(resolved);
  const out = resolved.map((name) => ({ name, detail: "ELF解決済み" }));
  const extra = new Map<string, string>();
  for (const s of scanned) {
    if (!seen.has(s.name) && !extra.has(s.name)) {
      extra.set(s.name, `${s.file.split("/").slice(-1)[0]}:${s.line}`);
    }
  }
  for (const [name, where] of extra) {
    out.push({ name, detail: `ソース内検出 (${where})・要解決` });
  }
  return out;
}
