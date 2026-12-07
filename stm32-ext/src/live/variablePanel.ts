// Variable panel: the Live watchlist as an editor-area WebviewPanel tab, the
// same D1 shape as the graph panel. The sidebar keeps the status/controls
// surface (start/stop/pause/CSV); this file owns the table surface — search,
// decoded values, per-row write inputs, per-row add/remove/plot.
//
// Host -> webview messages consumed (same shapes as the sidebar uses):
//   live-sample       { samples: LiveSample[] }                  value updates
//   live-types        { tree, index: Record<string, LeafMeta> }   type decoding
//   live-watchlist    { names: string[] }                         watched subset (ordered first)
//   live-watchlist-note { summary }                               status note (never touches values)
//   live-write-result { name, ok, message }                       per-row write feedback
//   live-drop is the CSV ingest loss rate and is deliberately ignored here.
// webview -> host messages produced (see parseVariablePanelMessage):
//   var-add / var-remove   { name }              one message per leaf
//   var-plot               { name }              one-click graph plot for a leaf
//   var-write              { name, value }       Enter or ↵ in a row's write input
//
// Value decoding follows spec 3.4, same as graphPanel.ts: <=4-byte scalars,
// bools, float32, and <=31-bit bitfields take a zero-allocation 32-bit fast
// path; wider values fall back to BigInt / reusable DataView / TextDecoder.
// Raw hex is never shown as a number.
//
// The script below is written without template literals on purpose: it is
// inlined into a <script> block, so `${` and backticks would break the host
// string builder and a stray `</script>` would truncate the page.

import type * as vscode from "vscode";
import { CSV_HEADER } from "./poller.js";
import { NAME_PATH_JS } from "./namePath.js";
import { EXT_VERSION } from "../version.js";

/** viewType the host registers in the editor area. */
export const VARIABLE_PANEL_VIEW_TYPE = "stm32ext.variables";
export const VARIABLE_PANEL_TITLE = "STM32 Variables";

const VAR_CSS = `<style>`
  + `html,body{height:100%}`
  + `body{font-family:var(--vscode-font-family,sans-serif);font-size:var(--vscode-font-size,13px);color:var(--vscode-foreground,#ccc);margin:0;padding:16px 20px;line-height:1.4;box-sizing:border-box;overflow:auto}`
  + `h1{font-size:1.1em;font-weight:700;margin:0 0 2px;padding:0 0 0 10px;border-left:3px solid var(--vscode-textLink-foreground,#3794ff);letter-spacing:.03em}`
  + `h1 .ver{font-weight:400;font-size:.8em;opacity:.5}`
  + `.bar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:12px 0;padding:10px 12px;background:rgba(127,127,127,.07);border:1px solid rgba(127,127,127,.2);border-radius:10px}`
  + `.grp{display:flex;gap:6px;align-items:center;flex-wrap:wrap}`
  + `.lbl{font-size:.82em;font-weight:700;letter-spacing:.08em;opacity:.65;white-space:nowrap}`
  + `input,button{font:inherit;background:var(--vscode-input-background,#3c3c3c);color:var(--vscode-input-foreground,#ccc);border:1px solid var(--vscode-input-border,rgba(128,128,128,.35));border-radius:6px;padding:4px 8px}`
  + `button{cursor:pointer;background:var(--vscode-button-secondaryBackground,#3a3d41);color:var(--vscode-button-secondaryForeground,#ccc);border-color:transparent;transition:filter .12s ease}`
  + `button:hover{filter:brightness(1.15)}`
  + `button.primary{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff)}`
  + `button:focus-visible,input:focus-visible{outline:1px solid var(--vscode-focusBorder,#007fd4)}`
  + `.pick{width:280px;max-width:60vw}`
  + `.srch-wrap{position:relative;display:inline-flex;align-items:center}`
  + `.srch{width:220px;max-width:50vw;padding-right:24px}`
  + `.srch-clr{position:absolute;right:3px;padding:0 5px;line-height:1.2;font-size:.95em;background:transparent;border:none;opacity:.65;border-radius:4px}`
  + `.srch-clr:hover{opacity:1;background:rgba(127,127,127,.2)}`
  + `.srch-clr[data-empty="1"]{display:none}`
  + `table.vars{width:100%;border-collapse:separate;border-spacing:0;margin-top:6px;font-size:.95em;background:rgba(127,127,127,.05);border:1px solid rgba(127,127,127,.2);border-radius:10px;overflow:hidden}`
  + `table.vars th{font-weight:700;text-align:left;font-size:.8em;letter-spacing:.08em;opacity:.7;padding:8px 10px;border-bottom:1px solid rgba(127,127,127,.25);background:rgba(127,127,127,.08);position:sticky;top:0}`
  + `table.vars td{padding:5px 10px;border-bottom:1px solid rgba(127,127,127,.12);overflow:hidden}`
  + `table.vars tbody tr:hover td{background:rgba(127,127,127,.09)}`
  + `table.vars tbody tr:last-child td{border-bottom:none}`
  + `td.n{font-family:var(--vscode-editor-font-family,monospace);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:38vw}`
  + `.tbadge{display:inline-block;margin-left:6px;padding:0 5px;border-radius:4px;font-size:.72em;font-weight:600;letter-spacing:.03em;vertical-align:middle;background:rgba(127,127,127,.16);color:var(--vscode-descriptionForeground,#9aa0a6);font-family:var(--vscode-editor-font-family,monospace)}`
  + `.tbadge[data-kind="float"]{background:rgba(76,154,255,.16);color:var(--vscode-charts-blue,#4c9aff)}`
  + `.tbadge[data-kind="bool"]{background:rgba(106,196,124,.16);color:var(--vscode-charts-green,#6ac47c)}`
  + `.tbadge[data-kind="enum"]{background:rgba(197,134,192,.18);color:var(--vscode-charts-purple,#c586c0)}`
  + `.tbadge[data-kind="bitfield"]{background:rgba(215,186,125,.18);color:var(--vscode-charts-yellow,#d7ba7d)}`
  + `.tbadge[data-kind="string"]{background:rgba(206,145,120,.18);color:var(--vscode-charts-orange,#ce9178)}`
  + `td.v{font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap;max-width:22vw;overflow:hidden;text-overflow:ellipsis;font-weight:600;cursor:pointer;transition:background-color .3s ease}`
  + `td.v[data-changed="1"]{background-color:rgba(55,148,255,.22)}`
  + `td.v[data-hex="1"]::before{content:"HEX";display:inline-block;font-size:.68em;font-weight:700;letter-spacing:.05em;padding:0 4px;margin-right:6px;border-radius:3px;background:rgba(55,148,255,.22);color:var(--vscode-textLink-foreground,#3794ff);vertical-align:middle}`
  + `label.chk{display:inline-flex;align-items:center;gap:4px;font-size:.9em;cursor:pointer;user-select:none}`
  + `td.w{white-space:nowrap}`
  + `td.w input{width:130px;max-width:18vw;padding:2px 6px}`
  + `td.w button.wgo{margin-left:3px;padding:1px 6px;line-height:1.4;border-radius:5px;font-size:.9em}`
  + `td.o{white-space:nowrap;text-align:right}`
  + `td.o button{padding:1px 8px;line-height:1.5;border-radius:6px}`
  + `.wmark{display:inline-block;margin-left:5px;font-weight:700}`
  + `.wmark.ok{color:var(--vscode-testing-iconPassed,#73c991)}`
  + `.wmark.ng{color:var(--vscode-testing-iconFailed,#f14c4c)}`
  + `tr[data-hidden="1"]{display:none}`
  + `tr[data-watched="0"]{opacity:.62}`
  + `tr[data-watched="0"] td.n{font-style:italic}`
  + `.msg{min-height:1.2em;margin:4px 0;font-size:.9em}`
  + `.err{color:var(--vscode-testing-iconFailed,#f14c4c)}`
  + `.note{opacity:.75}`
  + `footer{display:flex;gap:14px;flex-wrap:wrap;align-items:baseline;margin-top:8px}`
  + `footer span[data-testid="var-status"]{font-size:.82em;font-weight:700;letter-spacing:.06em;padding:2px 12px;border-radius:999px;background:rgba(127,127,127,.16)}`
  + `footer .cnt{font-size:.82em;opacity:.75;font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums}`
  + `::-webkit-scrollbar{width:10px;height:10px}`
  + `::-webkit-scrollbar-thumb{background:rgba(127,127,127,.35);border-radius:999px;border:2px solid transparent;background-clip:content-box}`
  + `::-webkit-scrollbar-track{background:transparent}`
  + `</style>`;

// The whole webview program. Kept as one string so the host owns exactly one
// place where HTML and script can drift apart.
const VAR_SCRIPT = `var __SEED = __VAR_SEED__;`
  // Shared hierarchy logic (src/live/namePath.ts): concatenated, not nested
  // as a template literal, so `${`/backticks can never break the builder.
  + NAME_PATH_JS
  + `const vscode = acquireVsCodeApi();`
  + `const q = (s) => document.querySelector(s);`
  + `const mk = (t) => document.createElement(t);`
  + `const V = { types: new Map(), order: [], watched: Object.create(null), last: new Map(), query: '', collapsed: Object.create(null) };`
  + `const tbody = q('[data-testid="var-rows"]');`
  + `const errBox = q('[data-testid="var-error"]');`
  + `const noteBox = q('[data-testid="var-note"]');`
  + `const statusBox = q('[data-testid="var-status"]');`
  + `const countBox = q('[data-testid="var-count"]');`
  + `const picker = q('[data-testid="var-picker"]');`
  + `const search = q('[data-testid="var-search"]');`
  + `const searchClear = q('[data-testid="var-search-clear"]');`
  + `const kindOf = (meta) => (meta && typeof meta.kind === 'string' && meta.kind !== '' ? meta.kind : 'scalar');`
  + `function typeBadge(meta) {`
  + ` if (!meta) return '';`
  + ` const k = kindOf(meta);`
  + ` if (k === 'bitfield' || (typeof meta.bitSize === 'number' && meta.bitSize > 0)) return 'bit';`
  + ` if (k === 'bool') return 'bool';`
  + ` if (k === 'enum') return 'enum';`
  + ` if (k === 'string') return 'str';`
  + ` if (k === 'float') return meta.size === 8 ? 'f64' : (meta.size === 4 ? 'f32' : 'flt');`
  + ` if (k === 'scalar') { const bits = (typeof meta.size === 'number' && meta.size > 0) ? (meta.size * 8) : 0; return bits > 0 ? ((meta.signed ? 'i' : 'u') + bits) : (meta.type || 'num'); }`
  + ` return k;`
  + `}`
  + `function writePlaceholder(meta) {`
  + ` if (!meta) return '';`
  + ` const k = kindOf(meta);`
  + ` if (k === 'bool') return 'true / false';`
  + ` if (k === 'enum') {`
  + `  const en = Array.isArray(meta.enumerators) ? meta.enumerators : [];`
  + `  if (en.length === 0) return 'enum';`
  + `  const names = [];`
  + `  const lim = en.length < 3 ? en.length : 3;`
  + `  for (let i = 0; i < lim; i += 1) names.push(String(en[i].name));`
  + `  return names.join(' / ') + (en.length > 3 ? ' ...' : '');`
  + ` }`
  + ` if (k === 'bitfield' || (typeof meta.bitSize === 'number' && meta.bitSize > 0)) return (meta.type && String(meta.type) !== '') ? String(meta.type) : 'bit';`
  + ` if (k === 'string') return 'string';`
  + ` return (meta.type && String(meta.type) !== '') ? String(meta.type) : k;`
  + `}`
  // Reusable scratch buffers for zero-allocation hot-path value decoding.
  + `const F_BUF = new ArrayBuffer(8), F_U8 = new Uint8Array(F_BUF), F_DV = new DataView(F_BUF);`
  + `const UTF8_DEC = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;`
  // hex string -> readable label. Same conventions as the graph decode: the
  // raw hex is shown with a type note, never as a bare number.
  + `function decode(name, raw) {`
  + ` const meta = V.types.get(name) || null;`
  + ` const kind = kindOf(meta);`
  + ` const str = String(raw === undefined || raw === null ? '' : raw).trim();`
  + ` const hex = /^0x([0-9a-fA-F]+)$/.exec(str);`
  + ` const note = !meta ? '型不明' : (kind === 'enum' ? 'enum' : (kind === 'string' ? 'string' : (kind === 'bitfield' ? 'bit' : (meta.type || kind) + ' ' + meta.size + 'B')));`
  + ` if (kind === 'string' && hex) {`
  + `  const size0 = (meta && typeof meta.size === 'number' && meta.size > 0) ? meta.size : (hex[1].length >> 1);`
  + `  let b0 = 0n;`
  + `  try { b0 = BigInt('0x' + hex[1]); } catch (e) { return { label: str, note: note }; }`
  + `  return { label: textOf(b0, size0), note: note }; }`
  + ` if (kind === 'string') return { label: str, note: note };`
  + ` if (!hex) return { label: str, note: note };`
  + ` const digits = hex[1].length;`
  + ` const size = (meta && typeof meta.size === 'number' && meta.size > 0) ? meta.size : (digits >> 1);`
  + ` const isBitfield = kind === 'bitfield' || (meta && typeof meta.bitSize === 'number' && meta.bitSize > 0);`
  + ` if (digits <= 8 && size > 0 && size <= 4) {`
  + `  if (!isBitfield) {`
  + `   if (kind === 'scalar' && meta) {`
  + `    const u = parseInt(hex[1], 16);`
  + `    const n = meta.signed ? (size === 4 ? (u | 0) : ((u << (32 - size * 8)) >> (32 - size * 8))) : u;`
  + `    return { label: String(n), note: note };`
  + `   }`
  + `   if (kind === 'bool') { const b = parseInt(hex[1], 16) !== 0; return { label: b ? 'true' : 'false', note: note }; }`
  + `   if (kind === 'float' && size === 4) {`
  + `    F_DV.setUint32(0, parseInt(hex[1], 16) >>> 0, true);`
  + `    const f = F_DV.getFloat32(0, true);`
  + `    return { label: f.toPrecision(6), note: note };`
  + `   }`
  + `  } else {`
  + `   const w = (meta && typeof meta.bitSize === 'number' && meta.bitSize > 0) ? meta.bitSize : digits * 4;`
  + `   const at = (meta && typeof meta.bitOffset === 'number') ? meta.bitOffset : 0;`
  + `   if (w > 0 && w <= 31 && at >= 0 && at + w <= 32) {`
  + `    const u = parseInt(hex[1], 16) >>> 0;`
  + `    const raw2 = (u >>> at) & ((1 << w) - 1);`
  + `    const sv = (meta && meta.signed) ? ((raw2 << (32 - w)) >> (32 - w)) : raw2;`
  + `    return { label: String(sv), note: note };`
  + `   }`
  + `  }`
  + ` }`
  + ` let big = 0n;`
  + ` try { big = BigInt('0x' + hex[1]); } catch (e) { return { label: str, note: note }; }`
  + ` if (isBitfield) {`
  + `  const w = BigInt(meta && typeof meta.bitSize === 'number' && meta.bitSize > 0 ? meta.bitSize : digits * 4);`
  + `  const at = BigInt(meta && typeof meta.bitOffset === 'number' ? meta.bitOffset : 0);`
  + `  const raw2 = (big >> at) & ((1n << w) - 1n);`
  + `  const sv = (meta && meta.signed) ? BigInt.asIntN(Number(w), raw2) : raw2;`
  + `  return { label: sv.toString(10), note: note }; }`
  + ` if (kind === 'bool') { const b = big !== 0n; return { label: b ? 'true' : 'false', note: note }; }`
  + ` if (kind === 'float') {`
  + `  const f = toFloat(big, size);`
  + `  if (f === null) return { label: str + ' (型不明)', note: note };`
  + `  return { label: f.toPrecision(6), note: note }; }`
  + ` if (kind === 'enum') {`
  + `  const en = (meta && Array.isArray(meta.enumerators)) ? meta.enumerators : [];`
  // Enumerators can be negative (MODE_STOP = -1) while the CSV carries the
  // member's two's-complement bits, so both sides are compared at the member's
  // unsigned width. The unnamed fallback is printed signed like the type.
  + `  const bits = size * 8;`
  + `  const want = BigInt.asUintN(bits, big);`
  + `  for (let i = 0; i < en.length; i += 1) {`
  + `   if (BigInt.asUintN(bits, BigInt(en[i].value)) === want) return { label: String(en[i].name), note: note }; }`
  + `  const shown = (meta && meta.signed) ? BigInt.asIntN(bits, want) : want;`
  + `  return { label: shown.toString(10) + ' (unknown)', note: note }; }`
  + ` if (!meta) return { label: str + ' 型不明', note: note };`
  + ` if (meta.signed) { const sv = BigInt.asIntN(size * 8, big); return { label: sv.toString(10), note: note }; }`
  + ` return { label: big.toString(10), note: note };`
  + `}`
  // Little-endian bytes out of a BigInt: JS bit operators stop at 32 bits, so
  // every byte is extracted with a BigInt shift into the shared 8-byte buffer.
  + `function bytesOf(big, size) {`
  + ` const out = size <= 8 ? F_U8.subarray(0, size) : new Uint8Array(size);`
  + ` let rest = big;`
  + ` for (let i = 0; i < size; i += 1) { out[i] = Number(rest & 255n); rest = rest >> 8n; }`
  + ` return out;`
  + `}`
  + `function toFloat(big, size) {`
  + ` if (size !== 4 && size !== 8) return null;`
  + ` bytesOf(big, size);`
  + ` return size === 4 ? F_DV.getFloat32(0, true) : F_DV.getFloat64(0, true);`
  + `}`
  + `function textOf(big, size) {`
  + ` const b = bytesOf(big, size);`
  + ` let end = b.length;`
  + ` for (let i = 0; i < b.length; i += 1) { if (b[i] === 0) { end = i; break; } }`
  + ` const s = UTF8_DEC ? UTF8_DEC.decode(b.subarray(0, end)) : '';`
  + ` return s === '' ? '(空)' : s;`
  + `}`
  + `function fail(msg) { if (errBox) { errBox.textContent = msg; errBox.className = 'err'; } }`
  + `function note(msg) { if (noteBox) { noteBox.textContent = msg; noteBox.className = 'note'; } }`
  + `function clearErr() { if (errBox) { errBox.textContent = ''; errBox.className = 'err'; } }`
  // Membership is the UNION of the host watchlist and every leaf in the
  // live-types index: watched names first in watchlist order, then the
  // remaining type keys sorted. Nothing is excluded — unwatched rows are
  // still selectable/searchable, styled via data-watched="0", and show `-`
  // until a sample arrives (they are not polled until watched).
  // watched/keep are null-prototype maps, not {}: a C symbol called
  // `constructor` or `toString` would otherwise hit Object.prototype, look
  // already registered, and never get a row (same class the graph panel
  // fixed with a Set).
  + `function onWatchlist(m) {`
  + ` const arr = m.names;`
  + ` if (!Array.isArray(arr)) return;`
  + ` const keep = Object.create(null);`
  + ` for (let i = 0; i < arr.length; i += 1) {`
  + `  const n = String(arr[i]);`
  + `  if (n === '') continue;`
  + `  keep[n] = true;`
  + `  if (!V.watched[n]) { V.watched[n] = true; V.order.push(n); }`
  + ` }`
  + ` V.order = V.order.filter((n) => keep[n]);`
  + ` const drop = Object.keys(V.watched).filter((n) => !keep[n]);`
  + ` for (let i = 0; i < drop.length; i += 1) delete V.watched[drop[i]];`
  + ` rebuild();`
  + `}`
  + `function onTypes(m) {`
  + ` const idx = m.index;`
  + ` if (idx && typeof idx === 'object') {`
  + `  const next = new Map();`
  + `  const keys = Object.keys(idx);`
  + `  for (let i = 0; i < keys.length; i += 1) next.set(keys[i], idx[keys[i]]);`
  + `  V.types = next;`
  + ` }`
  + ` rebuild();`
  + `}`
  // Display cadence. The sidecar polls at 100Hz and the host CSV tail ticks
  // every 10ms, so one paint window per poll period puts every sample on
  // screen; the window still drains the dirty set once, so several batches
  // arriving inside it coalesce into a single repaint.
  + `const PAINT_INTERVAL_MS = 10;`
  + `let paintQueued = false;`
  + `const paintNow = () => { paintQueued = false; paintDirty(); };`
  + `function schedulePaint() {`
  // No scheduler in this environment (the test vm): the PAINT_INTERVAL_MS
  // window collapses to an immediate paint, and the dirty-set drain is
  // identical, so the acceptance tests observe the same coalescing.
  + ` if (typeof setTimeout !== 'function') { paintNow(); return; }`
  + ` setTimeout(paintNow, PAINT_INTERVAL_MS);`
  + `}`
  // Single shared 100ms sweep timer for data-changed highlight expiry instead
  // of scheduling a per-cell setTimeout on every value tick.
  + `const changedUntil = new Map();`
  + `let sweepQueued = false;`
  + `function sweepChanged() {`
  + ` sweepQueued = false;`
  + ` const now = Date.now();`
  + ` changedUntil.forEach((exp, el) => {`
  + `  if (exp <= now) {`
  + `   changedUntil.delete(el);`
  + `   if (el && el.removeAttribute) el.removeAttribute('data-changed');`
  + `  }`
  + ` });`
  + ` if (changedUntil.size > 0 && typeof setTimeout === 'function') {`
  + `  sweepQueued = true;`
  + `  setTimeout(sweepChanged, 100);`
  + ` }`
  + `}`
  + `function markChanged(el) {`
  + ` if (!el || !el.setAttribute) return;`
  + ` el.setAttribute('data-changed', '1');`
  + ` if (typeof setTimeout !== 'function') return;`
  + ` changedUntil.set(el, Date.now() + 260);`
  + ` if (!sweepQueued) {`
  + `  sweepQueued = true;`
  + `  setTimeout(sweepChanged, 100);`
  + ` }`
  + `}`
  + `const dirty = Object.create(null);`
  + `function onSamples(arr) {`
  + ` for (let i = 0; i < arr.length; i += 1) {`
  + `  const s = arr[i];`
  + `  if (!s || typeof s.name !== 'string' || s.name === '') continue;`
  + `  V.last.set(s.name, String(s.value === undefined || s.value === null ? '' : s.value));`
  + `  dirty[s.name] = true;`
  + ` }`
  + ` if (paintQueued) return;`
  + ` paintQueued = true;`
  + ` schedulePaint();`
  + `}`
  // The picker is a plain input: completion is the host QuickPick
  // (var-pick), because the in-page datalist rendered at odd offsets.
  // A trailing segment typed in the picker back to the full paths it names.
  // Exact full paths never reach here: the caller checks those first.
  + `function resolveVarInput(raw) {`
  + ` const name = String(raw === undefined || raw === null ? '' : raw).trim();`
  + ` if (name === '') return [];`
  + ` const keys = Array.from(V.types.keys());`
  + ` const cands = npCandidates(keys);`
  + ` if (cands.indexOf(name) >= 0) return [name];`
  + ` const out = [];`
  + ` const seen = Object.create(null);`
  + ` for (let i = 0; i < cands.length; i += 1) {`
  + `  if (npLastSegment(cands[i]) === name && !seen[cands[i]]) { seen[cands[i]] = true; out.push(cands[i]); }`
  + ` }`
  + ` return out;`
  + `}`
  // name -> <tr> for every row currently in tbody. paintDirty resolves one row
  // per dirty name, so at 100Hz a linear scan over tbody.children would cost
  // dirty x rows getAttribute calls (~74M/s at 220 names x 3,380 rows).
  // addRow / clearRows are the only writers: every row enters through
  // addRow and leaves through rebuild()'s tbody clear.
  + `const rowIndex = new Map();`
  // Per-row memo of { raw, hex } so paintRow() skips decode() and DOM reads
  // when neither the raw sample nor hexMode has changed.
  + `const rowCache = new WeakMap();`
  + `function addRow(tr) {`
  + ` rowIndex.set(tr.getAttribute('data-name') || '', tr);`
  + ` tbody.appendChild(tr);`
  + `}`
  + `function clearRows() {`
  + ` rowIndex.clear();`
  + ` changedUntil.clear();`
  + ` tbody.textContent = '';`
  + `}`
  + `function rowFor(name) {`
  + ` const tr = rowIndex.get(name);`
  + ` return tr === undefined ? null : tr;`
  + `}`
  + `function isNoise(n) {`
  + ` return npIsNoise(n);`
  + `}`
  + `let groupLeafCount = Object.create(null);`
  + `function rebuildGroupCounts(keys) {`
  + ` const counts = Object.create(null);`
  + ` for (let i = 0; i < keys.length; i += 1) {`
  + `  const ancs = npAncestorsOf(keys[i]);`
  + `  for (let k = 0; k < ancs.length; k += 1) counts[ancs[k]] = (counts[ancs[k]] || 0) + 1;`
  + ` }`
  + ` groupLeafCount = counts;`
  + `}`
  + `let rebuildGen = 0;`
  + `function rebuild() {`
  + ` rebuildGen += 1;`
  + ` const gen = rebuildGen;`
  + ` if (!tbody) return;`
  + ` clearRows();`
  + ` const leafKeys = Array.from(V.types.keys()).filter((k) => !isNoise(k));`
  + ` rebuildGroupCounts(leafKeys);`
  + ` function underCollapsed(name) { const ancs = npAncestorsOf(name); for (let c = 0; c < ancs.length; c += 1) if (V.collapsed[ancs[c]]) return true; return false; }`
  + ` for (let i = 0; i < V.order.length; i += 1) { if (!underCollapsed(V.order[i])) addRow(mkRow(V.order[i])); }`
  + ` paintAll();`
  + ` const rest = npCandidates(leafKeys).filter((n) => !V.watched[n] && !underCollapsed(n));`
  + ` appendRowsChunked(rest, 0, gen);`
  + `}`
  + `function appendRowsChunked(list, i, gen) {`
  + ` if (gen !== rebuildGen || !tbody) return;`
  + ` const end = Math.min(list.length, i + 200);`
  + ` for (let k = i; k < end; k += 1) addRow(mkRow(list[k]));`
  + ` if (end < list.length) {`
  + `  if (typeof setTimeout !== 'function') { appendRowsChunked(list, end, gen); return; }`
  + `  setTimeout(() => appendRowsChunked(list, end, gen), 0);`
  + `  return;`
  + ` }`
  + ` paintAll();`
  + `}`
  + `function mkRow(name) {`
  + ` const kids = groupLeafCount[name] || 0;`
  + ` if (kids > 0) return mkGroupRow(name, kids);`
  + ` const meta = V.types.get(name) || null;`
  + ` const tr = mk('tr');`
  + ` tr.setAttribute('data-name', name);`
  + ` tr.setAttribute('data-watched', V.watched[name] ? '1' : '0');`
  + ` const n = mk('td'); n.className = 'n'; n.title = name;`
  + ` n.appendChild(document.createTextNode(name));`
  + ` const tb = typeBadge(meta);`
  + ` if (tb !== '') {`
  + `  const badge = mk('span'); badge.className = 'tbadge'; badge.setAttribute('data-kind', kindOf(meta)); badge.textContent = tb;`
  + `  n.appendChild(document.createTextNode(' ')); n.appendChild(badge);`
  + ` }`
  + ` const v = mk('td'); v.className = 'v'; v.textContent = '-';`
  + ` v.addEventListener('click', () => { V.hexMode[name] = !V.hexMode[name]; paintRow(tr); });`
  + ` const w = mk('td'); w.className = 'w';`
  + ` const inp = mk('input');`
  + ` inp.setAttribute('type', 'text');`
  + ` inp.setAttribute('aria-label', name + ' 書込');`
  + ` const ph = writePlaceholder(meta);`
  + ` if (ph !== '') inp.setAttribute('placeholder', ph);`
  + ` inp.title = '値を入力してEnterで書き込み（Escで取り消し）';`
  + ` inp.addEventListener('keydown', (e) => {`
  + `  if (!e) return;`
  + `  if (e.key === 'Enter') commitWrite(name, inp);`
  + `  else if (e.key === 'Escape') { inp.value = ''; }`
  + ` });`
  + ` const wgo = mk('button'); wgo.className = 'wgo'; wgo.setAttribute('type', 'button'); wgo.textContent = '↵'; wgo.title = name + ' へ書き込み';`
  + ` wgo.addEventListener('click', () => commitWrite(name, inp));`
  + ` w.appendChild(inp); w.appendChild(wgo);`
  + ` const o = mk('td'); o.className = 'o';`
  + ` const add = mk('button'); add.textContent = '+'; add.title = name + ' を監視に追加';`
  + ` add.addEventListener('click', () => addName(name));`
  + ` const del = mk('button'); del.textContent = 'x'; del.title = name + ' を監視から除外';`
  + ` del.addEventListener('click', () => removeName(name));`
  + ` const plot = mk('button'); plot.textContent = '📈'; plot.title = name + ' をグラフに追加';`
  + ` plot.setAttribute('data-plot', '1');`
  + ` plot.addEventListener('click', () => vscode.postMessage({ kind: 'var-plot', name: name }));`
  + ` o.appendChild(add); o.appendChild(document.createTextNode(' ')); o.appendChild(del); o.appendChild(document.createTextNode(' ')); o.appendChild(plot);`
  + ` tr.appendChild(n); tr.appendChild(v); tr.appendChild(w); tr.appendChild(o);`
  + ` return tr;`
  + `}`
  + `function mkGroupRow(name, count) {`
  + ` const tr = mk('tr');`
  + ` tr.setAttribute('data-name', name);`
  + ` tr.setAttribute('data-group', '1');`
  + ` tr.setAttribute('data-count', String(count));`
  + ` tr.setAttribute('data-watched', V.watched[name] ? '1' : '0');`
  + ` const n = mk('td'); n.className = 'n'; n.textContent = name + ' (' + count + '件)';`
  + ` n.title = name + ' — クリックで配下に絞り込み表示';`
  + ` n.addEventListener('click', () => { V.collapsed[name] = !V.collapsed[name]; rebuild(); });`
  + ` const v = mk('td'); v.className = 'v'; v.textContent = count + '件';`
  + ` v.title = name + ' 配下の変数 (クリックで絞り込み)';`
  + ` const w = mk('td'); w.className = 'w';`
  + ` w.textContent = '—';`
  + ` const o = mk('td'); o.className = 'o';`
  + ` const add = mk('button'); add.textContent = '+'; add.title = name + ' 配下' + count + '件を監視に追加';`
  + ` add.addEventListener('click', () => addName(name));`
  + ` const del = mk('button'); del.textContent = 'x'; del.title = name + ' 配下を監視から除外';`
  + ` del.addEventListener('click', () => removeName(name));`
  + ` o.appendChild(add); o.appendChild(document.createTextNode(' ')); o.appendChild(del);`
  + ` tr.appendChild(n); tr.appendChild(v); tr.appendChild(w); tr.appendChild(o);`
  + ` return tr;`
  + `}`
  // Enter or explicit ↵ click commits. Blur and 'input' deliberately do nothing:
  // a repaint or a stray focus change could otherwise send a half-typed number.
  + `function commitWrite(name, inp) {`
  + ` const value = String(inp.value === undefined || inp.value === null ? '' : inp.value).trim();`
  + ` if (value === '') return;`
  + ` vscode.postMessage({ kind: 'var-write', name: name, value: value });`
  + ` note(name + ' への書き込みを要求しました');`
  + `}`
  // A write result marks only the row that asked: success clears that row's
  // input, failure keeps the typed text so the user can correct it. The
  // host text always lands in the note line. Every lookup is guarded: a
  // missing row (watchlist moved on) must not throw the listener away.
  + `function onWriteResult(m) {`
  + ` const nm = (m && typeof m.name === 'string') ? m.name : '';`
  + ` if (nm === '') return;`
  + ` const ok = m.ok === true;`
  + ` const msg = (m && typeof m.message === 'string') ? m.message : '';`
  + ` note(msg);`
  + ` const tr = rowFor(nm);`
  + ` if (!tr) return;`
  + ` const cells = tr.children;`
  + ` if (!cells) return;`
  + ` const wcell = cells[2];`
  + ` if (wcell && wcell.children && wcell.children[0] && wcell.children[0].tagName === 'INPUT' && ok) { wcell.children[0].value = ''; }`
  + ` const ocell = cells[3];`
  + ` if (!ocell) return;`
  + ` const kids = ocell.children;`
  + ` if (kids) { for (let i = kids.length - 1; i >= 0; i -= 1) { const k = kids[i]; if (k && k.getAttribute && k.getAttribute('data-wmark') === '1') ocell.removeChild(k); } }`
  + ` const mark = mk('span');`
  + ` mark.setAttribute('data-wmark', '1');`
  + ` mark.className = ok ? 'wmark ok' : 'wmark ng';`
  + ` mark.textContent = ok ? '✓' : '✗';`
  + ` mark.title = msg;`
  + ` ocell.appendChild(mark);`
  + `}`
  + `function paintRow(tr) {`
  + ` const name = tr.getAttribute('data-name') || '';`
  + ` const cells = tr.children;`
  + ` if (tr.getAttribute('data-group') === '1') {`
  + `  const gtxt = tr.getAttribute('data-count') + '件';`
  + `  if (cells[1].textContent !== gtxt) cells[1].textContent = gtxt;`
  + `  const gtitle = name + ' 配下の変数 (行名クリックで絞り込み)';`
  + `  if (cells[1].title !== gtitle) cells[1].title = gtitle;`
  + `  return;`
  + ` }`
  + ` const raw = V.last.has(name) ? V.last.get(name) : '';`
  + ` const hex = !!V.hexMode[name];`
  + ` const cached = rowCache.get(tr);`
  + ` if (cached && cached.raw === raw && cached.hex === hex) return;`
  + ` rowCache.set(tr, { raw: raw, hex: hex });`
  + ` const d = decode(name, raw);`
  + ` const nextText = raw === '' ? '-' : (hex ? String(raw) : d.label);`
  + ` const nextTitle = name + ' [' + d.note + '] ' + String(raw) + ' (クリックで10進/16進切替)';`
  + ` const prev = cells[1].textContent;`
  + ` if (prev !== nextText) {`
  + `  cells[1].textContent = nextText;`
  + `  if (prev !== '-' && prev !== '') markChanged(cells[1]);`
  + ` }`
  + ` if (cells[1].setAttribute) {`
  + `  const hx = hex ? '1' : '0';`
  + `  if (cells[1].getAttribute('data-hex') !== hx) cells[1].setAttribute('data-hex', hx);`
  + ` }`
  + ` if (cells[1].title !== nextTitle) cells[1].title = nextTitle;`
  + `}`
  + `function applyFilter() {`
  + ` if (!tbody) return;`
  + ` const filt = V.query.trim().toLowerCase();`
  + ` const onlyW = !!V.onlyWatched;`
  + ` const kids = tbody.children;`
  + ` const total = kids.length;`
  + ` let visible = 0;`
  + ` for (let i = 0; i < total; i += 1) {`
  + `  const tr = kids[i];`
  + `  const name = tr.getAttribute('data-name') || '';`
  + `  const hideSearch = filt !== '' && name.toLowerCase().indexOf(filt) < 0;`
  + `  const hideUnwatched = onlyW && tr.getAttribute('data-watched') !== '1';`
  + `  const hidden = hideSearch || hideUnwatched;`
  + `  const nextHidden = hidden ? '1' : '0';`
  + `  if (tr.getAttribute('data-hidden') !== nextHidden) tr.setAttribute('data-hidden', nextHidden);`
  + `  if (!hidden) visible += 1;`
  + ` }`
  + ` if (searchClear) searchClear.setAttribute('data-empty', V.query === '' ? '1' : '0');`
  + ` if (countBox) countBox.textContent = '表示 ' + visible + ' / ' + total + ' 件';`
  + `}`
  + `function paintAll() {`
  + ` if (!tbody) return;`
  + ` applyFilter();`
  + ` const kids = tbody.children;`
  + ` for (let i = 0; i < kids.length; i += 1) paintRow(kids[i]);`
  + ` if (statusBox) statusBox.textContent = '監視 ' + V.order.length + ' 件';`
  + `}`
  + `function paintDirty() {`
  + ` if (!tbody) return;`
  + ` const names = Object.keys(dirty);`
  + ` for (let i = 0; i < names.length; i += 1) {`
  + `  const name = names[i];`
  + `  delete dirty[name];`
  + `  const tr = rowFor(name);`
  + `  if (tr) paintRow(tr);`
  + ` }`
  + ` if (statusBox) statusBox.textContent = '監視 ' + V.order.length + ' 件';`
  + `}`
  + `function pickVars() {`
  + ` const query = picker ? String(picker.value === undefined || picker.value === null ? '' : picker.value) : '';`
  + ` vscode.postMessage({ kind: 'var-pick', query: query.trim() });`
  + `}`
  + `function addName(raw) {`
  + ` const name = String(raw === undefined || raw === null ? '' : raw).trim();`
  + ` if (name === '') { fail('変数名が空です'); return; }`
  // No type map yet: keep the optimistic path — a global outside the DWARF
  // tree is still addable and the host resolves it via nm.
  + ` if (V.types.size === 0) {`
  + `  if (V.watched[name]) { note(name + ' は追加済み'); return; }`
  + `  V.watched[name] = true; V.order.push(name);`
  + `  rebuild();`
  + `  vscode.postMessage({ kind: 'var-add', name: name });`
  + `  clearErr();`
  + `  return;`
  + ` }`
  + ` const targets = resolveVarInput(name);`
  + ` if (targets.length === 0) { fail('未知の変数: ' + name); return; }`
  + ` let fresh = 0;`
  + ` for (let i = 0; i < targets.length; i += 1) {`
  + `  if (V.watched[targets[i]]) continue;`
  + `  V.watched[targets[i]] = true; V.order.push(targets[i]); fresh += 1;`
  + `  vscode.postMessage({ kind: 'var-add', name: targets[i] });`
  + ` }`
  + ` rebuild();`
  + ` if (fresh === 0) note(name + ' は追加済み');`
  + ` clearErr();`
  + `}`
  + `function removeName(raw) {`
  + ` const name = String(raw === undefined || raw === null ? '' : raw).trim();`
  + ` if (name === '') { fail('変数名が空です'); return; }`
  + ` if (V.watched[name]) {`
  + `  delete V.watched[name];`
  + `  V.order = V.order.filter((n) => n !== name);`
  + `  rebuild();`
  + `  vscode.postMessage({ kind: 'var-remove', name: name });`
  + `  clearErr();`
  + `  return;`
  + ` }`
  + ` const targets = resolveVarInput(name).filter((t) => V.watched[t]);`
  + ` if (targets.length === 0) { fail('未登録の変数: ' + name); return; }`
  + ` const drop = Object.create(null);`
  + ` for (let i = 0; i < targets.length; i += 1) {`
  + `  delete V.watched[targets[i]];`
  + `  drop[targets[i]] = true;`
  + `  vscode.postMessage({ kind: 'var-remove', name: targets[i] });`
  + ` }`
  + ` V.order = V.order.filter((n) => !drop[n]);`
  + ` rebuild();`
  + ` clearErr();`
  + `}`
  + `window.addEventListener('message', (e) => {`
  + ` const m = (e && e.data) || {};`
  + ` const k = m.kind;`
  + ` if (k === 'live-sample' && Array.isArray(m.samples)) onSamples(m.samples);`
  + ` else if (k === 'live-types') onTypes(m);`
  + ` else if (k === 'live-watchlist') onWatchlist(m);`
  + ` else if (k === 'live-watchlist-note') note((m && typeof m.summary === 'string' && m.summary !== '') ? m.summary : ((m && typeof m.message === 'string') ? m.message : ''));`
  + ` else if (k === 'live-write-result') onWriteResult(m);`
  + `});`
  + `const addBtn = q('[data-testid="var-add"]');`
  + `if (addBtn) addBtn.addEventListener('click', () => pickVars());`
  + `const removeBtn = q('[data-testid="var-remove"]');`
  + `if (removeBtn) removeBtn.addEventListener('click', () => removeName(picker ? picker.value : ''));`
  + `if (picker) picker.addEventListener('keydown', (e) => { if (e && e.key === 'Enter') pickVars(); });`
  + `V.hexMode = Object.create(null); V.onlyWatched = false;`
  + `const onlyWatchedChk = q('[data-testid="var-only-watched"]');`
  + `if (onlyWatchedChk) onlyWatchedChk.addEventListener('change', () => { V.onlyWatched = !!onlyWatchedChk.checked; applyFilter(); });`
  + `if (search) { search.addEventListener('input', () => { const q2 = search.value || ''; if (q2 === V.query) return; V.query = q2; applyFilter(); }); search.addEventListener('keydown', (e) => { if (e && e.key === 'Escape') { search.value = ''; V.query = ''; applyFilter(); } }); }`
  + `if (searchClear) searchClear.addEventListener('click', () => { if (search) search.value = ''; V.query = ''; applyFilter(); if (search && typeof search.focus === 'function') search.focus(); });`
  + `if (typeof window.addEventListener === 'function') { window.addEventListener('keydown', (e) => { if (!e || e.key !== '/') return; const tag = e.target && e.target.tagName ? String(e.target.tagName).toUpperCase() : ''; if (tag === 'INPUT' || tag === 'TEXTAREA') return; if (search && typeof search.focus === 'function') { if (e.preventDefault) e.preventDefault(); search.focus(); } }); }`
  + `if (Array.isArray(__SEED)) for (let i = 0; i < __SEED.length; i += 1) { const n = String(__SEED[i]); if (n !== '' && !V.watched[n]) { V.watched[n] = true; V.order.push(n); } }`
  + `rebuild();`;

/** Self-contained document for a webview opened in the editor area. */
export function variablePanelHtml(watched: readonly string[] = []): string {
  // The seed is interpolated into a <script> block, so every character that
  // could close the block or start a tag is escaped as a JS string escape.
  const seed = JSON.stringify(watched)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  const script = VAR_SCRIPT.replace("__VAR_SEED__", seed);
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1.0">`
    + `<title>${VARIABLE_PANEL_TITLE}</title>${VAR_CSS}</head>`
    + `<body><h1>${VARIABLE_PANEL_TITLE} <span class="ver">v${EXT_VERSION}</span></h1>`
    + `<div class="bar" role="toolbar" aria-label="変数操作">`
    + `<div class="grp"><span class="lbl">変数</span>`
    + `<input data-testid="var-picker" class="pick" type="text" placeholder="sys.loop_hz" aria-label="変数名">`
    + `<button data-testid="var-add" type="button" class="primary" title="入力した変数を監視に追加">追加</button>`
    + `<button data-testid="var-remove" type="button" title="入力した変数を監視から除外">削除</button></div>`
    + `<div class="grp"><span class="lbl">検索</span>`
    + `<span class="srch-wrap"><input data-testid="var-search" class="srch" type="text" placeholder="変数を検索 (/)" aria-label="変数を検索">`
    + `<button data-testid="var-search-clear" class="srch-clr" type="button" data-empty="1" title="検索をクリア" aria-label="検索をクリア">×</button></span>`
    + `<label class="chk" title="監視中の変数のみ表示"><input data-testid="var-only-watched" type="checkbox">監視中のみ</label></div>`
    + `</div>`
    + `<p data-testid="var-error" class="err msg" role="alert"></p>`
    + `<p data-testid="var-note" class="note msg"></p>`
    + `<table data-testid="var-table" class="vars"><thead><tr>`
    + `<th>変数</th><th>値</th><th>書込</th><th>操作</th>`
    + `</tr></thead><tbody data-testid="var-rows"></tbody></table>`
    + `<footer><span data-testid="var-status"></span><span data-testid="var-count" class="cnt"></span></footer>`
    + `<p data-testid="var-csv-schema" class="note">${CSV_HEADER}</p>`
    + `<script>${script}</` + `script>`
    + `</body></html>`;
}

export type VariablePanelMessageKind = "var-add" | "var-remove" | "var-write" | "var-pick" | "var-plot";

export interface VariablePanelMessage {
  readonly kind: VariablePanelMessageKind;
  readonly name: string;
  /** Only set for var-write: the raw text from the row's write input. */
  readonly value: string;
  /** Only set for var-pick: the picker's current text as the QuickPick seed. */
  readonly query?: string;
}

export function parseVariablePanelMessage(raw: unknown): VariablePanelMessage | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  if (r["kind"] === "var-add" && typeof r["name"] === "string" && r["name"] !== "") {
    return { kind: "var-add", name: r["name"], value: "" };
  }
  if (r["kind"] === "var-remove" && typeof r["name"] === "string" && r["name"] !== "") {
    return { kind: "var-remove", name: r["name"], value: "" };
  }
  if (r["kind"] === "var-plot" && typeof r["name"] === "string" && r["name"] !== "") {
    return { kind: "var-plot", name: r["name"], value: "" };
  }
  if (
    r["kind"] === "var-write"
    && typeof r["name"] === "string" && r["name"] !== ""
    && typeof r["value"] === "string" && r["value"] !== ""
  ) {
    return { kind: "var-write", name: r["name"], value: r["value"] };
  }
  if (r["kind"] === "var-pick" && typeof r["query"] === "string") {
    return { kind: "var-pick", name: "", value: "", query: r["query"] };
  }
  return null;
}

/**
 * Editor-area mount state. One panel at a time: openVariablePanel reveals the
 * existing one instead of creating a second, so a single slot is enough —
 * the same shape as GraphPanelProvider.postTarget.
 */
let postTarget: vscode.Webview | undefined;

/** Assign the panel document. Called once per panel, like graphPanel.mount. */
export function mount(webview: vscode.Webview, watched: readonly string[] = []): void {
  postTarget = webview;
  webview.options = { enableScripts: true, enableCommandUris: true };
  webview.html = variablePanelHtml(watched);
}

/** Detach the panel document. */
export function unmount(webview: vscode.Webview): void {
  if (postTarget === webview) {
    postTarget = undefined;
  }
}

/** Forward one live sample batch. Wired into the Live sample sink in activate. */
export function pushVariableSamples(samples: readonly { readonly name: string }[]): void {
  if (postTarget !== undefined) {
    void postTarget.postMessage({ kind: "live-sample", samples });
  }
}
