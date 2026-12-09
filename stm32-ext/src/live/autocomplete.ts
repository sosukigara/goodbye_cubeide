// Pure DWARF-backed predictive autocomplete + CubeIDE Live Expressions helpers
// (no vscode dependency). Shared between host tests and the STM32 Studio webview
// via AUTOCOMPLETE_JS (strictly free of backticks, template literals, and </script>).

export interface AutocompleteEntry {
  readonly path: string;
  readonly type: string;
  readonly kind: string;
  readonly address: string;
  readonly isGroup: boolean;
}

export interface AutocompleteSuggestion {
  readonly insertText: string;
  readonly label: string;
  readonly path: string;
  readonly type: string;
  readonly kind: string;
  readonly address: string;
  readonly isGroup: boolean;
  readonly score: number;
}

/**
 * Validate whether an address falls inside standard STM32 / Cortex-M memory
 * regions so dereferencing NULL (0x0) or garbage pointers never triggers a
 * target HardFault or SWD lockup.
 */
export function isValidMcuAddress(addr: string | number): boolean {
  let n: number;
  if (typeof addr === "number") {
    n = addr;
  } else {
    const s = String(addr).trim();
    if (!/^0x[0-9a-fA-F]+$/.test(s)) {
      return false;
    }
    n = Number.parseInt(s.slice(2), 16);
  }
  if (!Number.isFinite(n) || n <= 0 || n > 0xffffffff) {
    return false;
  }
  // Flash (0x0800_0000..0x0FFF_FFFF), CCM/SRAM/TCM (0x1000_0000..0x3FFF_FFFF),
  // Peripherals (0x4000_0000..0x5FFF_FFFF), External RAM (0x6000_0000..0xDFFF_FFFF),
  // Cortex-M PPB (0xE000_0000..0xE00F_FFFF).
  return (
    (n >= 0x08000000 && n <= 0x0fffffff) ||
    (n >= 0x10000000 && n <= 0x3fffffff) ||
    (n >= 0x40000000 && n <= 0x5fffffff) ||
    (n >= 0x60000000 && n <= 0xdfffffff) ||
    (n >= 0xe0000000 && n <= 0xe00fffff)
  );
}

/** Normalize C pointer syntax (`a->b->c`) to canonical dot-path (`a.b.c`). */
export function normalizeExpressionPath(raw: string): string {
  return String(raw || "").trim().replace(/->/g, ".");
}

function isBoundaryChar(ch: string): boolean {
  return ch === "_" || ch === "." || ch === "[" || ch === "]";
}

function scoreMatch(candidate: string, query: string): number {
  const c = candidate.toLowerCase();
  const q = query.toLowerCase();
  if (q === "") {
    return 10;
  }
  if (c === q) {
    return 1000;
  }
  if (c.startsWith(q)) {
    return 800 - Math.min(200, c.length - q.length);
  }
  const idx = c.indexOf(q);
  if (idx >= 0) {
    const prev = idx > 0 ? candidate.charAt(idx - 1) : "";
    const cur = candidate.charAt(idx);
    const camel = prev >= "a" && prev <= "z" && cur >= "A" && cur <= "Z";
    const boundary = idx === 0 || isBoundaryChar(prev) || camel;
    return (boundary ? 550 : 300) - Math.min(200, idx * 2);
  }
  // Subsequence fuzzy match
  let qi = 0;
  let score = 120;
  for (let i = 0; i < c.length && qi < q.length; i += 1) {
    if (c.charAt(i) === q.charAt(qi)) {
      if (i === 0 || isBoundaryChar(candidate.charAt(i - 1))) {
        score += 12;
      }
      qi += 1;
    }
  }
  return qi === q.length ? score : -1;
}

/**
 * Return ranked predictive autocomplete suggestions for a Live Expressions input.
 * - Bare prefix (`mot`) suggests matching globals/structs/leaves.
 * - Member chain (`motor.`, `motor.pid.`, `p_motor->`, `motors[0].`) suggests
 *   immediate fields under that parent, preserving `->` if the user typed it.
 */
export function suggestExpressions(
  rawInput: string,
  entries: readonly AutocompleteEntry[],
  limit = 24,
): AutocompleteSuggestion[] {
  const trimmed = String(rawInput || "").trim();
  const hasArrow = trimmed.includes("->");
  const norm = normalizeExpressionPath(trimmed);

  // Detect member-completion mode: ends with `.` or has `.` after a valid prefix
  let memberParent = "";
  let memberFilter = "";
  let memberMode = false;
  const lastDot = norm.lastIndexOf(".");
  if (lastDot >= 0) {
    memberParent = norm.slice(0, lastDot);
    memberFilter = norm.slice(lastDot + 1);
    memberMode = memberParent !== "";
  }

  const out: AutocompleteSuggestion[] = [];
  const seen = new Set<string>();

  if (memberMode) {
    const prefixDot = memberParent + ".";
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]!;
      if (!e.path.startsWith(prefixDot)) {
        continue;
      }
      const rest = e.path.slice(prefixDot.length);
      // Immediate child only (no further `.` inside rest; array indices like `arr[0]` allowed only if no `.`)
      if (rest === "" || rest.includes(".")) {
        continue;
      }
      const sc = scoreMatch(rest, memberFilter);
      if (sc < 0) {
        continue;
      }
      let insertText = e.path;
      if (hasArrow) {
        const lastArrowIdx = trimmed.lastIndexOf("->");
        const baseRaw = trimmed.slice(0, lastArrowIdx + 2);
        insertText = baseRaw + rest;
      }
      if (seen.has(insertText)) {
        continue;
      }
      seen.add(insertText);
      out.push({
        insertText,
        label: rest,
        path: e.path,
        type: e.type,
        kind: e.kind,
        address: e.address,
        isGroup: e.isGroup,
        score: sc + (e.isGroup ? 20 : 0),
      });
    }
  } else {
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]!;
      const sc = scoreMatch(e.path, norm);
      if (sc < 0) {
        continue;
      }
      if (seen.has(e.path)) {
        continue;
      }
      seen.add(e.path);
      // Prefer top-level structs/globals when query is short
      const depthPenalty = (e.path.split(".").length - 1) * 18;
      const groupBonus = e.isGroup ? 35 : 0;
      out.push({
        insertText: e.path,
        label: e.path,
        path: e.path,
        type: e.type,
        kind: e.kind,
        address: e.address,
        isGroup: e.isGroup,
        score: sc + groupBonus - depthPenalty,
      });
    }
  }

  out.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  return out.slice(0, Math.max(1, limit));
}

export interface ArrayChunk<T> {
  readonly label: string;
  readonly start: number;
  readonly end: number;
  readonly items: readonly T[];
}

/**
 * Paginate large arrays (> threshold elements) into fixed-size chunks
 * (`[0..15]`, `[16..31]`, ...) so huge firmware buffers never flood the DOM or SWD.
 */
export function paginateArrayItems<T>(
  items: readonly T[],
  chunkSize = 16,
  threshold = 32,
): { readonly chunked: false; readonly items: readonly T[] } | { readonly chunked: true; readonly chunks: readonly ArrayChunk<T>[] } {
  if (items.length <= threshold || chunkSize <= 0) {
    return { chunked: false, items };
  }
  const chunks: ArrayChunk<T>[] = [];
  for (let start = 0; start < items.length; start += chunkSize) {
    const end = Math.min(items.length - 1, start + chunkSize - 1);
    chunks.push({
      label: `[${start}..${end}]`,
      start,
      end,
      items: items.slice(start, end + 1),
    });
  }
  return { chunked: true, chunks };
}

/**
 * Inlined JS mirror for the STM32 Studio webview (zero backticks, zero template
 * literals, zero `</script>`).
 */
export const AUTOCOMPLETE_JS: string = [
  "function acIsValidMcuAddress(addr) {",
  "  var n;",
  "  if (typeof addr === 'number') { n = addr; }",
  "  else {",
  "    var s = String(addr || '').trim();",
  "    if (!/^0x[0-9a-fA-F]+$/.test(s)) return false;",
  "    n = parseInt(s.slice(2), 16);",
  "  }",
  "  if (!isFinite(n) || n <= 0 || n > 0xffffffff) return false;",
  "  return (n >= 0x08000000 && n <= 0x0fffffff) ||",
  "    (n >= 0x10000000 && n <= 0x3fffffff) ||",
  "    (n >= 0x40000000 && n <= 0x5fffffff) ||",
  "    (n >= 0x60000000 && n <= 0xdfffffff) ||",
  "    (n >= 0xe0000000 && n <= 0xe00fffff);",
  "}",
  "function acNormalizeExpr(raw) {",
  "  return String(raw || '').trim().replace(/->/g, '.');",
  "}",
  "function acIsBoundary(ch) {",
  "  return ch === '_' || ch === '.' || ch === '[' || ch === ']';",
  "}",
  "function acScore(candidate, query) {",
  "  var c = candidate.toLowerCase();",
  "  var q = query.toLowerCase();",
  "  if (q === '') return 10;",
  "  if (c === q) return 1000;",
  "  if (c.indexOf(q) === 0) return 800 - Math.min(200, c.length - q.length);",
  "  var idx = c.indexOf(q);",
  "  if (idx >= 0) {",
  "    var prev = idx > 0 ? candidate.charAt(idx - 1) : '';",
  "    var cur = candidate.charAt(idx);",
  "    var camel = prev >= 'a' && prev <= 'z' && cur >= 'A' && cur <= 'Z';",
  "    var boundary = idx === 0 || acIsBoundary(prev) || camel;",
  "    return (boundary ? 550 : 300) - Math.min(200, idx * 2);",
  "  }",
  "  var qi = 0, score = 120;",
  "  for (var i = 0; i < c.length && qi < q.length; i += 1) {",
  "    if (c.charAt(i) === q.charAt(qi)) {",
  "      if (i === 0 || acIsBoundary(candidate.charAt(i - 1))) score += 12;",
  "      qi += 1;",
  "    }",
  "  }",
  "  return qi === q.length ? score : -1;",
  "}",
  "function acSuggest(rawInput, entries, limit) {",
  "  var maxN = limit > 0 ? limit : 24;",
  "  var trimmed = String(rawInput || '').trim();",
  "  var hasArrow = trimmed.indexOf('->') >= 0;",
  "  var norm = acNormalizeExpr(trimmed);",
  "  var memberParent = '', memberFilter = '', memberMode = false;",
  "  var lastDot = norm.lastIndexOf('.');",
  "  if (lastDot >= 0) {",
  "    memberParent = norm.slice(0, lastDot);",
  "    memberFilter = norm.slice(lastDot + 1);",
  "    memberMode = memberParent !== '';",
  "  }",
  "  var out = [];",
  "  var seen = Object.create(null);",
  "  if (memberMode) {",
  "    var prefixDot = memberParent + '.';",
  "    for (var i = 0; i < entries.length; i += 1) {",
  "      var e = entries[i];",
  "      if (e.path.indexOf(prefixDot) !== 0) continue;",
  "      var rest = e.path.slice(prefixDot.length);",
  "      if (rest === '' || rest.indexOf('.') >= 0) continue;",
  "      var sc = acScore(rest, memberFilter);",
  "      if (sc < 0) continue;",
  "      var insertText = e.path;",
  "      if (hasArrow) {",
  "        var lastArrow = trimmed.lastIndexOf('->');",
  "        insertText = trimmed.slice(0, lastArrow + 2) + rest;",
  "      }",
  "      if (seen[insertText]) continue;",
  "      seen[insertText] = true;",
  "      out.push({ insertText: insertText, label: rest, path: e.path, type: e.type, kind: e.kind, address: e.address, isGroup: !!e.isGroup, score: sc + (e.isGroup ? 20 : 0) });",
  "    }",
  "  } else {",
  "    for (var j = 0; j < entries.length; j += 1) {",
  "      var e2 = entries[j];",
  "      var sc2 = acScore(e2.path, norm);",
  "      if (sc2 < 0 || seen[e2.path]) continue;",
  "      seen[e2.path] = true;",
  "      var depthPen = (e2.path.split('.').length - 1) * 18;",
  "      out.push({ insertText: e2.path, label: e2.path, path: e2.path, type: e2.type, kind: e2.kind, address: e2.address, isGroup: !!e2.isGroup, score: sc2 + (e2.isGroup ? 35 : 0) - depthPen });",
  "    }",
  "  }",
  "  out.sort(function(a, b) { if (b.score !== a.score) return b.score - a.score; return a.path < b.path ? -1 : a.path > b.path ? 1 : 0; });",
  "  return out.slice(0, maxN);",
  "}",
].join("\n") + "\n";
