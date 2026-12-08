// Variable panel: instrument-grade Live Expressions editor-area WebviewPanel.
// Renders a true hierarchical struct/array tree grid with live inline struct
// summary previews, Dec/Hex/Bin format cycling, tree-aware search, direct
// expression entry, inline writes, and one-click Graph plotting.
//
// Host -> webview messages consumed:
//   live-sample         { samples: LiveSample[] }                  value updates
//   live-types          { tree, index: Record<string, LeafMeta> }  type + tree metadata
//   live-watchlist      { names: string[] }                        watched leaf subset
//   live-watchlist-note { summary }                                status note
//   live-write-result   { name, ok, message }                      per-row write feedback
//   live-drop is deliberately ignored here.
// webview -> host messages produced (see parseVariablePanelMessage):
//   var-add / var-remove   { name }              add or remove variable/group
//   var-plot               { name }              one-click graph plot for leaf or struct
//   var-write              { name, value }       Enter or ↵ in a row's write input
//   var-pick               { query }             fallback QuickPick when query is partial/empty
//
// The inlined script avoids template literals and backticks on purpose so `${`
// or `</script>` can never break the host string builder.

import { randomBytes } from "node:crypto";
import type * as vscode from "vscode";
import { CSV_HEADER } from "./poller.js";
import { NAME_PATH_JS } from "./namePath.js";
import { EXT_VERSION } from "../version.js";

/** viewType the host registers in the editor area. */
export const VARIABLE_PANEL_VIEW_TYPE = "stm32ext.variables";
export const VARIABLE_PANEL_TITLE = "STM32 Variables";

function makeNonce(): string {
  return randomBytes(16).toString("base64");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const VAR_CSS = `<style>`
  + `*,*::before,*::after{box-sizing:border-box}`
  + `html,body{height:100%}`
  + `body{font-family:var(--vscode-font-family,sans-serif);font-size:var(--vscode-font-size,13px);color:var(--vscode-foreground,#ccc);margin:0;padding:14px 18px 20px;line-height:1.4;overflow:auto;background:transparent}`
  + `.hdr{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px}`
  + `.hdr-l{display:flex;align-items:center;gap:10px}`
  + `h1{font-size:1.12em;font-weight:700;margin:0;padding:0 0 0 10px;border-left:3px solid var(--vscode-textLink-foreground,#3794ff);letter-spacing:.02em;display:flex;align-items:center;gap:8px}`
  + `h1 .ver{font-family:var(--vscode-editor-font-family,monospace);font-weight:500;font-size:.72em;opacity:.7;padding:1px 7px;border-radius:999px;background:rgba(127,127,127,.14)}`
  + `.hdr-stats{display:flex;align-items:center;gap:8px;flex-wrap:wrap}`
  + `.stat-pill{font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums;font-size:.8em;font-weight:600;padding:2px 10px;border-radius:999px;background:rgba(55,148,255,.15);color:var(--vscode-textLink-foreground,#4c9aff);border:1px solid rgba(55,148,255,.28)}`
  + `.stat-pill.muted{background:rgba(127,127,127,.12);color:var(--vscode-descriptionForeground,#9aa0a6);border-color:rgba(127,127,127,.22)}`
  + `.bar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:0 0 8px;padding:9px 12px;background:var(--vscode-editorWidget-background,rgba(127,127,127,.07));border:1px solid var(--vscode-widget-border,rgba(127,127,127,.22));border-radius:10px}`
  + `.grp{display:flex;gap:6px;align-items:center;flex-wrap:wrap}`
  + `.grp-sep{width:1px;height:20px;background:rgba(127,127,127,.24);margin:0 2px}`
  + `.lbl{font-size:.76em;font-weight:700;text-transform:uppercase;letter-spacing:.08em;opacity:.62;white-space:nowrap}`
  + `input,button{font:inherit;background:var(--vscode-input-background,#3c3c3c);color:var(--vscode-input-foreground,#ccc);border:1px solid var(--vscode-input-border,rgba(128,128,128,.35));border-radius:6px;padding:4px 8px}`
  + `input:focus-visible,button:focus-visible,td.v:focus-visible{outline:2px solid var(--vscode-focusBorder,#007fd4);outline-offset:-1px}`
  + `button{cursor:pointer;background:var(--vscode-button-secondaryBackground,#3a3d41);color:var(--vscode-button-secondaryForeground,#ccc);border-color:rgba(127,127,127,.2);transition:background-color .12s ease,filter .12s ease,border-color .12s ease}`
  + `button:hover:not(:disabled){filter:brightness(1.14);border-color:rgba(127,127,127,.38)}`
  + `button.primary{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);border-color:transparent}`
  + `button.primary:hover:not(:disabled){background:var(--vscode-button-hoverBackground,#1177bb);filter:none}`
  + `.pick{width:240px;max-width:50vw;font-family:var(--vscode-editor-font-family,monospace);font-size:.92em}`
  + `.srch-wrap{position:relative;display:inline-flex;align-items:center}`
  + `.srch{width:200px;max-width:45vw;padding-right:26px}`
  + `.srch-clr{position:absolute;right:3px;padding:0 5px;line-height:1.2;font-size:.95em;background:transparent;border:none;opacity:.65;border-radius:4px}`
  + `.srch-clr:hover{opacity:1;background:rgba(127,127,127,.2)}`
  + `.srch-clr[data-empty="1"]{display:none}`
  + `.seg{display:inline-flex;gap:2px;padding:2px;border-radius:7px;background:rgba(127,127,127,.1);border:1px solid rgba(127,127,127,.2)}`
  + `.seg button{padding:3px 9px;font-size:.82em;font-weight:600;border-radius:5px;border:none;background:transparent;color:var(--vscode-foreground,#ccc);opacity:.72}`
  + `.seg button:hover{opacity:1;background:rgba(127,127,127,.14);filter:none}`
  + `.seg button.active{opacity:1;background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff)}`
  + `.tool-btn{padding:4px 8px;font-size:.82em;font-weight:500}`
  + `label.chk{display:inline-flex;align-items:center;gap:5px;font-size:.85em;font-weight:600;cursor:pointer;user-select:none;padding:3px 9px;border-radius:6px;background:rgba(127,127,127,.1);border:1px solid rgba(127,127,127,.2)}`
  + `label.chk:has(input:checked){background:rgba(55,148,255,.18);border-color:rgba(55,148,255,.4);color:var(--vscode-textLink-foreground,#4c9aff)}`
  + `.table-shell{border:1px solid var(--vscode-widget-border,rgba(127,127,127,.22));border-radius:10px;background:var(--vscode-editorWidget-background,rgba(127,127,127,.04));overflow:clip}`
  + `table.vars{width:100%;border-collapse:separate;border-spacing:0;font-size:.93em;table-layout:fixed}`
  + `table.vars col.c-name{width:38%}table.vars col.c-val{width:30%}table.vars col.c-write{width:18%}table.vars col.c-ops{width:14%}`
  + `table.vars th{font-weight:700;text-align:left;font-size:.76em;text-transform:uppercase;letter-spacing:.08em;opacity:.75;padding:8px 10px;border-bottom:1px solid var(--vscode-widget-border,rgba(127,127,127,.25));background:var(--vscode-editorGroupHeader-tabsBackground,rgba(40,42,46,.96));position:sticky;top:0;z-index:2}`
  + `table.vars th.th-val{text-align:right}`
  + `table.vars th.th-ops{text-align:right}`
  + `table.vars td{padding:4px 10px;border-bottom:1px solid rgba(127,127,127,.1);overflow:hidden;vertical-align:middle}`
  + `table.vars tbody tr:hover td{background:var(--vscode-list-hoverBackground,rgba(127,127,127,.1))}`
  + `table.vars tbody tr:last-child td{border-bottom:none}`
  + `table.vars tbody tr[data-group="1"] td{background:rgba(127,127,127,.045)}`
  + `table.vars tbody tr[data-group="1"]:hover td{background:var(--vscode-list-hoverBackground,rgba(127,127,127,.12))}`
  + `td.n{font-family:var(--vscode-editor-font-family,monospace);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;position:relative}`
  + `.n-inner{display:inline-flex;align-items:center;gap:5px;max-width:100%;overflow:hidden;vertical-align:middle}`
  + `.twisty{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:none;border-radius:4px;background:transparent;color:var(--vscode-foreground,#ccc);opacity:.75;font-size:.82em;flex:0 0 auto;transition:transform .12s ease,background-color .12s ease}`
  + `.twisty:hover{opacity:1;background:rgba(127,127,127,.2);filter:none}`
  + `.twisty[aria-expanded="false"]{transform:rotate(-90deg)}`
  + `.leaf-dot{display:inline-block;width:18px;text-align:center;opacity:.32;flex:0 0 auto;font-size:.75em}`
  + `.sym-name{overflow:hidden;text-overflow:ellipsis;font-weight:500}`
  + `tr[data-group="1"] .sym-name{font-weight:700;cursor:pointer}`
  + `.tbadge{display:inline-block;padding:0 5px;border-radius:4px;font-size:.7em;font-weight:600;letter-spacing:.02em;flex:0 0 auto;background:rgba(127,127,127,.16);color:var(--vscode-descriptionForeground,#9aa0a6);font-family:var(--vscode-editor-font-family,monospace)}`
  + `.tbadge[data-kind="struct"]{background:rgba(78,201,176,.16);color:var(--vscode-symbolIcon-structForeground,#4ec9b0)}`
  + `.tbadge[data-kind="array"]{background:rgba(156,220,254,.16);color:var(--vscode-symbolIcon-arrayForeground,#9cdcfe)}`
  + `.tbadge[data-kind="float"]{background:rgba(76,154,255,.16);color:var(--vscode-charts-blue,#4c9aff)}`
  + `.tbadge[data-kind="bool"]{background:rgba(106,196,124,.16);color:var(--vscode-charts-green,#6ac47c)}`
  + `.tbadge[data-kind="enum"]{background:rgba(197,134,192,.18);color:var(--vscode-charts-purple,#c586c0)}`
  + `.tbadge[data-kind="bitfield"]{background:rgba(215,186,125,.18);color:var(--vscode-charts-yellow,#d7ba7d)}`
  + `.tbadge[data-kind="string"]{background:rgba(206,145,120,.18);color:var(--vscode-charts-orange,#ce9178)}`
  + `td.v{font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:600;cursor:pointer;transition:background-color .22s ease}`
  + `tr[data-group="1"] td.v{font-weight:400;font-size:.88em;opacity:.82;color:var(--vscode-descriptionForeground,#9aa0a6);cursor:pointer}`
  + `td.v[data-changed="1"]{background-color:rgba(55,148,255,.22)}`
  + `td.v[data-fmt="hex"]::before{content:"HEX";display:inline-block;font-size:.66em;font-weight:700;letter-spacing:.05em;padding:0 4px;margin-right:6px;border-radius:3px;background:rgba(55,148,255,.22);color:var(--vscode-textLink-foreground,#3794ff);vertical-align:middle}`
  + `td.v[data-fmt="bin"]::before{content:"BIN";display:inline-block;font-size:.66em;font-weight:700;letter-spacing:.05em;padding:0 4px;margin-right:6px;border-radius:3px;background:rgba(78,201,176,.22);color:var(--vscode-symbolIcon-structForeground,#4ec9b0);vertical-align:middle}`
  + `td.w{white-space:nowrap}`
  + `td.w input{width:calc(100% - 30px);min-width:60px;max-width:160px;padding:2px 6px;font-family:var(--vscode-editor-font-family,monospace);font-size:.9em}`
  + `td.w button.wgo{margin-left:3px;padding:1px 6px;line-height:1.4;border-radius:5px;font-size:.88em}`
  + `td.o{white-space:nowrap;text-align:right}`
  + `td.o button{padding:1px 7px;line-height:1.5;border-radius:5px;font-size:.88em;margin-left:2px}`
  + `.wmark{display:inline-block;margin-left:4px;font-weight:700}`
  + `.wmark.ok{color:var(--vscode-testing-iconPassed,#73c991)}`
  + `.wmark.ng{color:var(--vscode-testing-iconFailed,#f14c4c)}`
  + `tr[data-hidden="1"]{display:none}`
  + `tr[data-watched="0"]{opacity:.6}`
  + `tr[data-watched="0"] .sym-name{font-style:italic}`
  + `.empty-state{margin:0;padding:26px 16px;text-align:center;opacity:.68;font-size:.92em}`
  + `.empty-state[data-hidden="1"]{display:none}`
  + `.msg{min-height:1.1em;margin:3px 0;font-size:.88em}`
  + `.msg:empty{display:none}`
  + `.err{color:var(--vscode-testing-iconFailed,#f14c4c)}`
  + `.note{opacity:.75}`
  + `footer{display:flex;gap:12px;flex-wrap:wrap;align-items:center;justify-content:space-between;margin-top:8px;font-size:.8em;opacity:.65}`
  + `.csv-schema{margin:0;font-family:var(--vscode-editor-font-family,monospace);font-size:.9em;opacity:.7}`
  + `::-webkit-scrollbar{width:10px;height:10px}`
  + `::-webkit-scrollbar-thumb{background:rgba(127,127,127,.35);border-radius:999px;border:2px solid transparent;background-clip:content-box}`
  + `::-webkit-scrollbar-track{background:transparent}`
  + `</style>`;

const VAR_SCRIPT = `var __SEED = __VAR_SEED__;`
  + NAME_PATH_JS
  + `const vscode = acquireVsCodeApi();`
  + `const q = (s) => document.querySelector(s);`
  + `const mk = (t) => document.createElement(t);`
  + `const V = {`
  + ` types: new Map(),`
  + ` treeMeta: new Map(),`
  + ` order: [],`
  + ` watched: Object.create(null),`
  + ` last: new Map(),`
  + ` decoded: new Map(),`
  + ` query: '',`
  + ` collapsed: Object.create(null),`
  + ` format: Object.create(null),`
  + ` globalFormat: 'dec',`
  + ` onlyWatched: false`
  + `};`
  + `try {`
  + ` const saved = typeof vscode.getState === 'function' ? vscode.getState() : null;`
  + ` if (saved && typeof saved === 'object') {`
  + `  if (saved.collapsed && typeof saved.collapsed === 'object') {`
  + `   const ck = Object.keys(saved.collapsed);`
  + `   for (let i = 0; i < ck.length; i += 1) if (saved.collapsed[ck[i]]) V.collapsed[ck[i]] = true;`
  + `  }`
  + `  if (saved.format && typeof saved.format === 'object') {`
  + `   const fk = Object.keys(saved.format);`
  + `   for (let i = 0; i < fk.length; i += 1) {`
  + `    const fv = saved.format[fk[i]];`
  + `    if (fv === 'dec' || fv === 'hex' || fv === 'bin') V.format[fk[i]] = fv;`
  + `   }`
  + `  }`
  + `  if (saved.globalFormat === 'dec' || saved.globalFormat === 'hex' || saved.globalFormat === 'bin') V.globalFormat = saved.globalFormat;`
  + `  if (typeof saved.onlyWatched === 'boolean') V.onlyWatched = saved.onlyWatched;`
  + ` }`
  + `} catch (_) {}`
  + `function saveUiState() {`
  + ` try {`
  + `  if (typeof vscode.setState === 'function') {`
  + `   vscode.setState({ collapsed: V.collapsed, format: V.format, globalFormat: V.globalFormat, onlyWatched: V.onlyWatched });`
  + `  }`
  + ` } catch (_) {}`
  + `}`
  + `const tbody = q('[data-testid="var-rows"]');`
  + `const errBox = q('[data-testid="var-error"]');`
  + `const noteBox = q('[data-testid="var-note"]');`
  + `const statusBox = q('[data-testid="var-status"]');`
  + `const countBox = q('[data-testid="var-count"]');`
  + `const emptyBox = q('[data-testid="var-empty"]');`
  + `const picker = q('[data-testid="var-picker"]');`
  + `const search = q('[data-testid="var-search"]');`
  + `const searchClear = q('[data-testid="var-search-clear"]');`
  + `const onlyWatchedChk = q('[data-testid="var-only-watched"]');`
  + `const expandAllBtn = q('[data-testid="var-expand-all"]');`
  + `const collapseAllBtn = q('[data-testid="var-collapse-all"]');`
  + `const fmtBtns = [q('[data-testid="var-fmt-dec"]'), q('[data-testid="var-fmt-hex"]'), q('[data-testid="var-fmt-bin"]')].filter(Boolean);`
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
  + `const F_BUF = new ArrayBuffer(8), F_U8 = new Uint8Array(F_BUF), F_DV = new DataView(F_BUF);`
  + `const UTF8_DEC = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;`
  + `function formatBinary(big, bits) {`
  + ` const w = bits > 0 ? bits : 8;`
  + ` const u = BigInt.asUintN(w, big);`
  + ` let s = u.toString(2);`
  + ` const padTo = w <= 8 ? 8 : (w <= 16 ? 16 : (w <= 32 ? 32 : w));`
  + ` while (s.length < padTo) s = '0' + s;`
  + ` let out = '';`
  + ` for (let i = 0; i < s.length; i += 1) {`
  + `  if (i > 0 && (s.length - i) % 4 === 0) out += '_';`
  + `  out += s.charAt(i);`
  + ` }`
  + ` return '0b' + out;`
  + `}`
  + `function decode(name, raw) {`
  + ` const meta = V.types.get(name) || null;`
  + ` const kind = kindOf(meta);`
  + ` const str = String(raw === undefined || raw === null ? '' : raw).trim();`
  + ` const hex = /^0x([0-9a-fA-F]+)$/.exec(str);`
  + ` const note = !meta ? '型不明' : (kind === 'enum' ? 'enum' : (kind === 'string' ? 'string' : (kind === 'bitfield' ? 'bit' : (meta.type || kind) + ' ' + meta.size + 'B')));`
  + ` if (kind === 'string' && hex) {`
  + `  const size0 = (meta && typeof meta.size === 'number' && meta.size > 0) ? meta.size : (hex[1].length >> 1);`
  + `  let b0 = 0n;`
  + `  try { b0 = BigInt('0x' + hex[1]); } catch (e) { return { label: str, note: note, bin: str }; }`
  + `  const txt = textOf(b0, size0);`
  + `  return { label: txt, note: note, bin: txt }; }`
  + ` if (kind === 'string') return { label: str, note: note, bin: str };`
  + ` if (!hex) return { label: str, note: note, bin: str };`
  + ` const digits = hex[1].length;`
  + ` const size = (meta && typeof meta.size === 'number' && meta.size > 0) ? meta.size : (digits >> 1);`
  + ` const isBitfield = kind === 'bitfield' || (meta && typeof meta.bitSize === 'number' && meta.bitSize > 0);`
  + ` if (digits <= 8 && size > 0 && size <= 4) {`
  + `  if (!isBitfield) {`
  + `   if (kind === 'scalar' && meta) {`
  + `    const u = parseInt(hex[1], 16) >>> 0;`
  + `    const n = meta.signed ? (size === 4 ? (u | 0) : ((u << (32 - size * 8)) >> (32 - size * 8))) : u;`
  + `    return { label: String(n), note: note, bin: formatBinary(BigInt(u), size * 8) };`
  + `   }`
  + `   if (kind === 'bool') {`
  + `    const u = parseInt(hex[1], 16) >>> 0;`
  + `    return { label: u !== 0 ? 'true' : 'false', note: note, bin: u !== 0 ? '0b1' : '0b0' };`
  + `   }`
  + `   if (kind === 'float' && size === 4) {`
  + `    const u = parseInt(hex[1], 16) >>> 0;`
  + `    F_DV.setUint32(0, u, true);`
  + `    const f = F_DV.getFloat32(0, true);`
  + `    return { label: f.toPrecision(6), note: note, bin: formatBinary(BigInt(u), 32) };`
  + `   }`
  + `  } else {`
  + `   const w = (meta && typeof meta.bitSize === 'number' && meta.bitSize > 0) ? meta.bitSize : digits * 4;`
  + `   const at = (meta && typeof meta.bitOffset === 'number') ? meta.bitOffset : 0;`
  + `   if (w > 0 && w <= 31 && at >= 0 && at + w <= 32) {`
  + `    const u = parseInt(hex[1], 16) >>> 0;`
  + `    const raw2 = (u >>> at) & ((1 << w) - 1);`
  + `    const sv = (meta && meta.signed) ? ((raw2 << (32 - w)) >> (32 - w)) : raw2;`
  + `    return { label: String(sv), note: note, bin: formatBinary(BigInt(raw2), w) };`
  + `   }`
  + `  }`
  + ` }`
  + ` let big = 0n;`
  + ` try { big = BigInt('0x' + hex[1]); } catch (e) { return { label: str, note: note, bin: str }; }`
  + ` if (isBitfield) {`
  + `  const w = Number(meta && typeof meta.bitSize === 'number' && meta.bitSize > 0 ? meta.bitSize : digits * 4);`
  + `  const bw = BigInt(w);`
  + `  const at = BigInt(meta && typeof meta.bitOffset === 'number' ? meta.bitOffset : 0);`
  + `  const raw2 = (big >> at) & ((1n << bw) - 1n);`
  + `  const sv = (meta && meta.signed) ? BigInt.asIntN(w, raw2) : raw2;`
  + `  return { label: sv.toString(10), note: note, bin: formatBinary(raw2, w) }; }`
  + ` if (kind === 'bool') { const b = big !== 0n; return { label: b ? 'true' : 'false', note: note, bin: b ? '0b1' : '0b0' }; }`
  + ` if (kind === 'float') {`
  + `  const f = toFloat(big, size);`
  + `  if (f === null) return { label: str + ' (型不明)', note: note, bin: formatBinary(big, size * 8) };`
  + `  return { label: f.toPrecision(6), note: note, bin: formatBinary(big, size * 8) }; }`
  + ` if (kind === 'enum') {`
  + `  const en = (meta && Array.isArray(meta.enumerators)) ? meta.enumerators : [];`
  + `  const bits = size * 8;`
  + `  const want = BigInt.asUintN(bits, big);`
  + `  for (let i = 0; i < en.length; i += 1) {`
  + `   if (BigInt.asUintN(bits, BigInt(en[i].value)) === want) return { label: String(en[i].name), note: note, bin: formatBinary(want, bits) }; }`
  + `  const shown = (meta && meta.signed) ? BigInt.asIntN(bits, want) : want;`
  + `  return { label: shown.toString(10) + ' (unknown)', note: note, bin: formatBinary(want, bits) }; }`
  + ` if (!meta) return { label: str + ' 型不明', note: note, bin: formatBinary(big, size * 8) };`
  + ` if (meta.signed) { const sv = BigInt.asIntN(size * 8, big); return { label: sv.toString(10), note: note, bin: formatBinary(big, size * 8) }; }`
  + ` return { label: big.toString(10), note: note, bin: formatBinary(big, size * 8) };`
  + `}`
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
  + `function fail(msg) { if (errBox) { errBox.textContent = msg; errBox.className = 'err msg'; } }`
  + `function note(msg) { if (noteBox) { noteBox.textContent = msg; noteBox.className = 'note msg'; } }`
  + `function clearErr() { if (errBox) { errBox.textContent = ''; errBox.className = 'err msg'; } }`
  + `function formatOf(name) {`
  + ` const f = V.format[name];`
  + ` return (f === 'dec' || f === 'hex' || f === 'bin') ? f : V.globalFormat;`
  + `}`
  + `function nextFormat(cur) {`
  + ` return cur === 'dec' ? 'hex' : (cur === 'hex' ? 'bin' : 'dec');`
  + `}`
  + `function syncFormatButtons() {`
  + ` for (let i = 0; i < fmtBtns.length; i += 1) {`
  + `  const b = fmtBtns[i];`
  + `  const on = b.getAttribute('data-fmt') === V.globalFormat;`
  + `  if (b.classList && typeof b.classList.toggle === 'function') b.classList.toggle('active', on);`
  + `  b.setAttribute('aria-pressed', on ? 'true' : 'false');`
  + ` }`
  + `}`
  + `function ingestTree(node, parentPath, seqRef) {`
  + ` if (!node) return;`
  + ` if (Array.isArray(node)) {`
  + `  for (let i = 0; i < node.length; i += 1) ingestTree(node[i], parentPath, seqRef);`
  + `  return;`
  + ` }`
  + ` if (typeof node !== 'object') return;`
  + ` const rawName = typeof node.name === 'string' ? node.name : '';`
  + ` let path = typeof node.path === 'string' && node.path !== '' ? node.path : '';`
  + ` if (path === '' && rawName !== '') {`
  + `  if (parentPath === '') path = rawName;`
  + `  else if (rawName.charAt(0) === '[') path = parentPath + rawName;`
  + `  else path = parentPath + '.' + rawName;`
  + ` }`
  + ` if (path !== '') {`
  + `  seqRef.n += 1;`
  + `  V.treeMeta.set(path, {`
  + `   type: typeof node.type === 'string' ? node.type : '',`
  + `   kind: typeof node.kind === 'string' ? node.kind : '',`
  + `   order: seqRef.n`
  + `  });`
  + ` }`
  + ` if (Array.isArray(node.children)) {`
  + `  for (let i = 0; i < node.children.length; i += 1) ingestTree(node.children[i], path, seqRef);`
  + ` }`
  + `}`
  + `let treeRoots = [];`
  + `let nodeMap = new Map();`
  + `function relativeLabel(path, parentPath) {`
  + ` if (parentPath === '') return path;`
  + ` if (path.indexOf(parentPath + '.') === 0) return path.slice(parentPath.length + 1);`
  + ` if (path.indexOf(parentPath + '[') === 0) return path.slice(parentPath.length);`
  + ` return path;`
  + `}`
  + `function buildTree() {`
  + ` const map = new Map();`
  + ` const roots = [];`
  + ` const leafSet = Object.create(null);`
  + ` const watchIdx = Object.create(null);`
  + ` for (let i = 0; i < V.order.length; i += 1) {`
  + `  watchIdx[V.order[i]] = i;`
  + `  leafSet[V.order[i]] = true;`
  + ` }`
  + ` V.types.forEach((_, k) => { if (!npIsNoise(k)) leafSet[k] = true; });`
  + ` const allLeaves = Object.keys(leafSet);`
  + ` function ensureNode(path, parentPath, isLeaf) {`
  + `  let nd = map.get(path);`
  + `  if (!nd) {`
  + `   const tm = V.treeMeta.get(path) || null;`
  + `   const depth = parentPath === '' ? 0 : (map.get(parentPath) ? map.get(parentPath).depth + 1 : 0);`
  + `   nd = {`
  + `    path: path,`
  + `    parent: parentPath,`
  + `    label: relativeLabel(path, parentPath),`
  + `    depth: depth,`
  + `    isGroup: !isLeaf,`
  + `    groupKind: tm && tm.kind ? tm.kind : 'struct',`
  + `    typeName: tm && tm.type ? tm.type : '',`
  + `    order: tm ? tm.order : -1,`
  + `    children: [],`
  + `    childSet: Object.create(null),`
  + `    leafCount: 0,`
  + `    watchedLeafCount: 0,`
  + `    minWatchIdx: 1e9`
  + `   };`
  + `   map.set(path, nd);`
  + `   if (parentPath === '') {`
  + `    roots.push(nd);`
  + `   } else {`
  + `    const p = map.get(parentPath);`
  + `    if (p && !p.childSet[path]) { p.childSet[path] = true; p.children.push(nd); p.isGroup = true; }`
  + `   }`
  + `  } else if (!isLeaf) {`
  + `   nd.isGroup = true;`
  + `  }`
  + `  return nd;`
  + ` }`
  + ` for (let i = 0; i < allLeaves.length; i += 1) {`
  + `  const leaf = allLeaves[i];`
  + `  const ancs = npAncestorsOf(leaf);`
  + `  let prev = '';`
  + `  for (let k = 0; k < ancs.length; k += 1) {`
  + `   ensureNode(ancs[k], prev, false);`
  + `   prev = ancs[k];`
  + `  }`
  + `  ensureNode(leaf, prev, true);`
  + ` }`
  + ` function finalize(nd) {`
  + `  if (!nd.isGroup || nd.children.length === 0) {`
  + `   nd.isGroup = false;`
  + `   nd.leafCount = 1;`
  + `   const w = !!V.watched[nd.path];`
  + `   nd.watchedLeafCount = w ? 1 : 0;`
  + `   nd.minWatchIdx = w ? (watchIdx[nd.path] !== undefined ? watchIdx[nd.path] : 1e8) : 1e9;`
  + `   return;`
  + `  }`
  + `  let lc = 0; let wlc = 0; let mwi = 1e9; let allBrackets = true;`
  + `  for (let i = 0; i < nd.children.length; i += 1) {`
  + `   const c = nd.children[i];`
  + `   finalize(c);`
  + `   lc += c.leafCount;`
  + `   wlc += c.watchedLeafCount;`
  + `   if (c.minWatchIdx < mwi) mwi = c.minWatchIdx;`
  + `   if (c.label.charAt(0) !== '[') allBrackets = false;`
  + `  }`
  + `  nd.leafCount = lc;`
  + `  nd.watchedLeafCount = wlc;`
  + `  nd.minWatchIdx = mwi;`
  + `  if (allBrackets && nd.children.length > 0) nd.groupKind = 'array';`
  + `  else if (nd.groupKind !== 'array') nd.groupKind = 'struct';`
  + `  if (nd.typeName === '') {`
  + `   if (nd.groupKind === 'array') {`
  + `    const c0 = nd.children[0];`
  + `    const c0Meta = c0 && !c0.isGroup ? V.types.get(c0.path) : null;`
  + `    const elemType = c0Meta && c0Meta.type ? c0Meta.type : (c0 && c0.typeName ? c0.typeName : 'elem');`
  + `    nd.typeName = elemType + '[' + nd.children.length + ']';`
  + `   } else {`
  + `    nd.typeName = 'struct';`
  + `   }`
  + `  }`
  + `  nd.children.sort((a, b) => {`
  + `   if (a.order >= 0 && b.order >= 0 && a.order !== b.order) return a.order - b.order;`
  + `   return npComparePath(a.path, b.path);`
  + `  });`
  + ` }`
  + ` for (let i = 0; i < roots.length; i += 1) finalize(roots[i]);`
  + ` roots.sort((a, b) => {`
  + `  const wa = a.watchedLeafCount > 0 ? 0 : 1;`
  + `  const wb = b.watchedLeafCount > 0 ? 0 : 1;`
  + `  if (wa !== wb) return wa - wb;`
  + `  if (wa === 0 && a.minWatchIdx !== b.minWatchIdx) return a.minWatchIdx - b.minWatchIdx;`
  + `  if (a.order >= 0 && b.order >= 0 && a.order !== b.order) return a.order - b.order;`
  + `  return npComparePath(a.path, b.path);`
  + ` });`
  + ` treeRoots = roots;`
  + ` nodeMap = map;`
  + `}`
  + `function flattenTree(roots) {`
  + ` const out = [];`
  + ` function walk(nd) {`
  + `  out.push(nd);`
  + `  if (nd.isGroup) {`
  + `   for (let i = 0; i < nd.children.length; i += 1) walk(nd.children[i]);`
  + `  }`
  + ` }`
  + ` for (let i = 0; i < roots.length; i += 1) walk(roots[i]);`
  + ` return out;`
  + `}`
  + `function formatGroupPreview(nd) {`
  + ` if (!nd || !nd.isGroup) return '';`
  + ` const lim = nd.children.length < 3 ? nd.children.length : 3;`
  + ` const parts = [];`
  + ` let hasAnyVal = false;`
  + ` for (let i = 0; i < lim; i += 1) {`
  + `  const c = nd.children[i];`
  + `  let vStr = '-';`
  + `  if (c.isGroup) {`
  + `   vStr = c.groupKind === 'array' ? '[…]' : '{…}';`
  + `  } else if (V.decoded.has(c.path)) {`
  + `   vStr = V.decoded.get(c.path);`
  + `   hasAnyVal = true;`
  + `  } else if (V.last.has(c.path)) {`
  + `   const raw = V.last.get(c.path);`
  + `   const d = decode(c.path, raw);`
  + `   const fmt = formatOf(c.path);`
  + `   vStr = raw === '' ? '-' : (fmt === 'hex' ? String(raw) : (fmt === 'bin' ? d.bin : d.label));`
  + `   V.decoded.set(c.path, vStr);`
  + `   if (raw !== '') hasAnyVal = true;`
  + `  }`
  + `  parts.push(nd.groupKind === 'array' ? vStr : (c.label + ': ' + vStr));`
  + ` }`
  + ` const more = nd.children.length > lim ? (', … +' + (nd.children.length - lim)) : '';`
  + ` if (!hasAnyVal && nd.children.length > 0 && !V.collapsed[nd.path]) {`
  + `  return nd.groupKind === 'array' ? ('[' + parts.join(', ') + more + ']') : ('{ ' + parts.join(', ') + more + ' }');`
  + ` }`
  + ` return nd.groupKind === 'array' ? ('[' + parts.join(', ') + more + ']') : ('{ ' + parts.join(', ') + more + ' }');`
  + `}`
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
  + ` V.treeMeta = new Map();`
  + ` if (m && m.tree) ingestTree(m.tree, '', { n: 0 });`
  + ` const idx = m && m.index;`
  + ` if (idx && typeof idx === 'object') {`
  + `  const next = new Map();`
  + `  const keys = Object.keys(idx);`
  + `  for (let i = 0; i < keys.length; i += 1) next.set(keys[i], idx[keys[i]]);`
  + `  V.types = next;`
  + ` }`
  + ` V.decoded.clear();`
  + ` rebuild();`
  + `}`
  + `const PAINT_INTERVAL_MS = 10;`
  + `let paintQueued = false;`
  + `const paintNow = () => { paintQueued = false; paintDirty(); };`
  + `function schedulePaint() {`
  + ` if (typeof requestAnimationFrame === 'function') { requestAnimationFrame(paintNow); return; }`
  + ` if (typeof setTimeout === 'function') { setTimeout(paintNow, PAINT_INTERVAL_MS); return; }`
  + ` paintNow();`
  + `}`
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
  + `function resolveVarInput(raw) {`
  + ` const name = String(raw === undefined || raw === null ? '' : raw).trim();`
  + ` if (name === '') return [];`
  + ` if (nodeMap.has(name)) return [name];`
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
  + `const rowIndex = new Map();`
  + `const rowCache = new WeakMap();`
  + `const draftWrites = new Map();`
  + `const writeMarks = new Map();`
  + `function addRow(tr) {`
  + ` rowIndex.set(tr.getAttribute('data-name') || '', tr);`
  + ` tbody.appendChild(tr);`
  + `}`
  + `function clearRows() {`
  + ` rowIndex.forEach((tr, name) => {`
  + `  const wcell = tr && tr.children && tr.children[2];`
  + `  const inp = wcell && wcell.children && wcell.children[0];`
  + `  if (inp && inp.tagName === 'INPUT') {`
  + `   const v = String(inp.value === undefined || inp.value === null ? '' : inp.value);`
  + `   if (v !== '') draftWrites.set(name, v); else draftWrites.delete(name);`
  + `  }`
  + ` });`
  + ` rowIndex.clear();`
  + ` changedUntil.clear();`
  + ` tbody.textContent = '';`
  + `}`
  + `function rowFor(name) {`
  + ` const tr = rowIndex.get(name);`
  + ` return tr === undefined ? null : tr;`
  + `}`
  + `function updateStatusText() {`
  + ` if (statusBox) statusBox.textContent = '監視 ' + V.order.length + ' 件';`
  + `}`
  + `let rebuildGen = 0;`
  + `function rebuild() {`
  + ` rebuildGen += 1;`
  + ` const gen = rebuildGen;`
  + ` if (!tbody) return;`
  + ` const prevScroll = (document.body && typeof document.body.scrollTop === 'number') ? document.body.scrollTop : 0;`
  + ` clearRows();`
  + ` buildTree();`
  + ` const flat = flattenTree(treeRoots);`
  + ` updateStatusText();`
  + ` appendRowsChunked(flat, 0, gen, prevScroll);`
  + `}`
  + `function appendRowsChunked(list, i, gen, prevScroll) {`
  + ` if (gen !== rebuildGen || !tbody) return;`
  + ` const end = Math.min(list.length, i + 250);`
  + ` for (let k = i; k < end; k += 1) {`
  + `  const tr = mkTreeRow(list[k]);`
  + `  addRow(tr);`
  + `  paintRow(tr);`
  + ` }`
  + ` if (end < list.length) {`
  + `  applyFilter();`
  + `  if (typeof setTimeout !== 'function') { appendRowsChunked(list, end, gen, prevScroll); return; }`
  + `  setTimeout(() => appendRowsChunked(list, end, gen, prevScroll), 0);`
  + `  return;`
  + ` }`
  + ` applyFilter();`
  + ` if (document.body && typeof document.body.scrollTop === 'number' && prevScroll > 0) document.body.scrollTop = prevScroll;`
  + `}`
  + `function indentStyle(depth) {`
  + ` const px = 10 + depth * 16;`
  + ` if (depth <= 0) return 'padding-left:' + px + 'px';`
  + ` return 'padding-left:' + px + 'px;background-image:repeating-linear-gradient(to right,transparent 0,transparent 15px,rgba(127,127,127,.2) 15px,rgba(127,127,127,.2) 16px);background-size:' + (depth * 16) + 'px 100%;background-position:10px 0;background-repeat:no-repeat';`
  + `}`
  + `function mkTreeRow(nd) {`
  + ` return nd.isGroup ? mkGroupRow(nd) : mkLeafRow(nd);`
  + `}`
  + `function mkLeafRow(nd) {`
  + ` const name = nd.path;`
  + ` const meta = V.types.get(name) || null;`
  + ` const tr = mk('tr');`
  + ` tr.setAttribute('data-name', name);`
  + ` tr.setAttribute('data-group', '0');`
  + ` tr.setAttribute('data-depth', String(nd.depth));`
  + ` tr.setAttribute('aria-level', String(nd.depth + 1));`
  + ` tr.setAttribute('data-watched', V.watched[name] ? '1' : '0');`
  + ` const n = mk('td'); n.className = 'n'; n.title = name;`
  + ` n.setAttribute('style', indentStyle(nd.depth));`
  + ` const inner = mk('span'); inner.className = 'n-inner';`
  + ` const dot = mk('span'); dot.className = 'leaf-dot'; dot.setAttribute('aria-hidden', 'true'); dot.textContent = '·';`
  + ` const sym = mk('span'); sym.className = 'sym-name'; sym.textContent = nd.label;`
  + ` inner.appendChild(dot); inner.appendChild(sym);`
  + ` const tb = typeBadge(meta);`
  + ` if (tb !== '') {`
  + `  const badge = mk('span'); badge.className = 'tbadge'; badge.setAttribute('data-kind', kindOf(meta)); badge.textContent = tb;`
  + `  inner.appendChild(badge);`
  + ` }`
  + ` n.appendChild(inner);`
  + ` const v = mk('td'); v.className = 'v'; v.textContent = '-';`
  + ` v.setAttribute('tabindex', '0');`
  + ` v.setAttribute('role', 'button');`
  + ` v.setAttribute('data-action', 'fmt');`
  + ` const w = mk('td'); w.className = 'w';`
  + ` const inp = mk('input');`
  + ` inp.setAttribute('type', 'text');`
  + ` inp.setAttribute('data-action', 'write-input');`
  + ` inp.setAttribute('aria-label', name + ' 書込');`
  + ` const ph = writePlaceholder(meta);`
  + ` if (ph !== '') inp.setAttribute('placeholder', ph);`
  + ` inp.title = '値を入力してEnterで書き込み（Escで取り消し）';`
  + ` if (draftWrites.has(name)) inp.value = draftWrites.get(name);`
  + ` const wgo = mk('button'); wgo.className = 'wgo'; wgo.setAttribute('type', 'button'); wgo.setAttribute('data-action', 'write-go'); wgo.setAttribute('aria-label', name + ' へ書き込み'); wgo.textContent = '↵'; wgo.title = name + ' へ書き込み';`
  + ` w.appendChild(inp); w.appendChild(wgo);`
  + ` const o = mk('td'); o.className = 'o';`
  + ` const add = mk('button'); add.setAttribute('type', 'button'); add.setAttribute('data-action', 'add'); add.setAttribute('aria-label', name + ' を監視に追加'); add.textContent = '+'; add.title = name + ' を監視に追加';`
  + ` const del = mk('button'); del.setAttribute('type', 'button'); del.setAttribute('data-action', 'remove'); del.setAttribute('aria-label', name + ' を監視から除外'); del.textContent = 'x'; del.title = name + ' を監視から除外';`
  + ` const plot = mk('button'); plot.setAttribute('type', 'button'); plot.setAttribute('data-action', 'plot'); plot.setAttribute('data-plot', '1'); plot.setAttribute('aria-label', name + ' をグラフに追加'); plot.textContent = '📈'; plot.title = name + ' をグラフに追加';`
  + ` o.appendChild(add); o.appendChild(del); o.appendChild(plot);`
  + ` const wm = writeMarks.get(name);`
  + ` if (wm) {`
  + `  const mark = mk('span'); mark.setAttribute('data-wmark', '1'); mark.className = wm.ok ? 'wmark ok' : 'wmark ng'; mark.textContent = wm.ok ? '✓' : '✗'; mark.title = wm.msg;`
  + `  o.appendChild(mark);`
  + ` }`
  + ` tr.appendChild(n); tr.appendChild(v); tr.appendChild(w); tr.appendChild(o);`
  + ` return tr;`
  + `}`
  + `function mkGroupRow(nd) {`
  + ` const name = nd.path;`
  + ` const collapsed = !!V.collapsed[name];`
  + ` const tr = mk('tr');`
  + ` tr.setAttribute('data-name', name);`
  + ` tr.setAttribute('data-group', '1');`
  + ` tr.setAttribute('data-group-kind', nd.groupKind);`
  + ` tr.setAttribute('data-count', String(nd.leafCount));`
  + ` tr.setAttribute('data-depth', String(nd.depth));`
  + ` tr.setAttribute('aria-level', String(nd.depth + 1));`
  + ` tr.setAttribute('aria-expanded', collapsed ? 'false' : 'true');`
  + ` tr.setAttribute('data-watched', nd.watchedLeafCount > 0 ? '1' : '0');`
  + ` const n = mk('td'); n.className = 'n'; n.title = name + ' (' + nd.leafCount + '件) — クリックで展開/折畳';`
  + ` n.setAttribute('style', indentStyle(nd.depth));`
  + ` const inner = mk('span'); inner.className = 'n-inner';`
  + ` const twisty = mk('button'); twisty.className = 'twisty'; twisty.setAttribute('type', 'button'); twisty.setAttribute('data-action', 'toggle'); twisty.setAttribute('aria-expanded', collapsed ? 'false' : 'true'); twisty.setAttribute('aria-label', name + ' を展開または折畳'); twisty.textContent = collapsed ? '▸' : '▾';`
  + ` const sym = mk('span'); sym.className = 'sym-name'; sym.setAttribute('data-action', 'toggle'); sym.textContent = nd.label;`
  + ` const badge = mk('span'); badge.className = 'tbadge'; badge.setAttribute('data-kind', nd.groupKind); badge.textContent = nd.typeName;`
  + ` inner.appendChild(twisty); inner.appendChild(sym); inner.appendChild(badge);`
  + ` n.appendChild(inner);`
  + ` const v = mk('td'); v.className = 'v'; v.setAttribute('data-action', 'toggle');`
  + ` v.textContent = formatGroupPreview(nd);`
  + ` v.title = name + ' (' + nd.leafCount + '件) — クリックで展開/折畳';`
  + ` const w = mk('td'); w.className = 'w'; w.textContent = '—';`
  + ` const o = mk('td'); o.className = 'o';`
  + ` const add = mk('button'); add.setAttribute('type', 'button'); add.setAttribute('data-action', 'add'); add.setAttribute('aria-label', name + ' 配下を監視に追加'); add.textContent = '+'; add.title = name + ' 配下' + nd.leafCount + '件を監視に追加';`
  + ` const del = mk('button'); del.setAttribute('type', 'button'); del.setAttribute('data-action', 'remove'); del.setAttribute('aria-label', name + ' 配下を監視から除外'); del.textContent = 'x'; del.title = name + ' 配下を監視から除外';`
  + ` const plot = mk('button'); plot.setAttribute('type', 'button'); plot.setAttribute('data-action', 'plot'); plot.setAttribute('data-plot', '1'); plot.setAttribute('aria-label', name + ' 配下をグラフに追加'); plot.textContent = '📈'; plot.title = name + ' 配下をグラフに追加';`
  + ` o.appendChild(add); o.appendChild(del); o.appendChild(plot);`
  + ` tr.appendChild(n); tr.appendChild(v); tr.appendChild(w); tr.appendChild(o);`
  + ` return tr;`
  + `}`
  + `function toggleGroup(name) {`
  + ` if (!nodeMap.has(name)) return;`
  + ` if (V.collapsed[name]) delete V.collapsed[name]; else V.collapsed[name] = true;`
  + ` saveUiState();`
  + ` const tr = rowFor(name);`
  + ` const collapsed = !!V.collapsed[name];`
  + ` if (tr) {`
  + `  tr.setAttribute('aria-expanded', collapsed ? 'false' : 'true');`
  + `  const ncell = tr.children && tr.children[0];`
  + `  const inner = ncell && ncell.children && ncell.children[0];`
  + `  const twisty = inner && inner.children && inner.children[0];`
  + `  if (twisty) { twisty.setAttribute('aria-expanded', collapsed ? 'false' : 'true'); twisty.textContent = collapsed ? '▸' : '▾'; }`
  + `  paintRow(tr);`
  + ` }`
  + ` applyFilter();`
  + `}`
  + `function commitWrite(name, inp) {`
  + ` const value = String(inp.value === undefined || inp.value === null ? '' : inp.value).trim();`
  + ` if (value === '') return;`
  + ` draftWrites.set(name, value);`
  + ` vscode.postMessage({ kind: 'var-write', name: name, value: value });`
  + ` note(name + ' への書き込みを要求しました');`
  + `}`
  + `function onWriteResult(m) {`
  + ` const nm = (m && typeof m.name === 'string') ? m.name : '';`
  + ` if (nm === '') return;`
  + ` const ok = m.ok === true;`
  + ` const msg = (m && typeof m.message === 'string') ? m.message : '';`
  + ` note(msg);`
  + ` writeMarks.set(nm, { ok: ok, msg: msg });`
  + ` if (ok) draftWrites.delete(nm);`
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
  + `  const nd = nodeMap.get(name);`
  + `  const preview = nd ? formatGroupPreview(nd) : (tr.getAttribute('data-count') + '件');`
  + `  if (cells[1].textContent !== preview) cells[1].textContent = preview;`
  + `  return;`
  + ` }`
  + ` const raw = V.last.has(name) ? V.last.get(name) : '';`
  + ` const fmt = formatOf(name);`
  + ` const cached = rowCache.get(tr);`
  + ` if (cached && cached.raw === raw && cached.fmt === fmt) return;`
  + ` rowCache.set(tr, { raw: raw, fmt: fmt });`
  + ` const d = decode(name, raw);`
  + ` const nextText = raw === '' ? '-' : (fmt === 'hex' ? String(raw) : (fmt === 'bin' ? d.bin : d.label));`
  + ` V.decoded.set(name, nextText);`
  + ` const prev = cells[1].textContent;`
  + ` if (prev !== nextText) {`
  + `  cells[1].textContent = nextText;`
  + `  if (prev !== '-' && prev !== '') markChanged(cells[1]);`
  + ` }`
  + ` if (cells[1].setAttribute) {`
  + `  if (cells[1].getAttribute('data-fmt') !== fmt) cells[1].setAttribute('data-fmt', fmt);`
  + `  const hx = fmt === 'hex' ? '1' : '0';`
  + `  if (cells[1].getAttribute('data-hex') !== hx) cells[1].setAttribute('data-hex', hx);`
  + ` }`
  + ` if (!cells[1].title) cells[1].title = name + ' [' + d.note + '] (クリックで10進/16進切替・2進表示)';`
  + `}`
  + `function computeVisibility() {`
  + ` const filt = V.query.trim().toLowerCase();`
  + ` const onlyW = !!V.onlyWatched;`
  + ` const matched = Object.create(null);`
  + ` const forceShow = Object.create(null);`
  + ` if (filt !== '') {`
  + `  nodeMap.forEach((nd, path) => {`
  + `   if (path.toLowerCase().indexOf(filt) >= 0 || nd.label.toLowerCase().indexOf(filt) >= 0 || (nd.typeName && nd.typeName.toLowerCase().indexOf(filt) >= 0)) {`
  + `    matched[path] = true;`
  + `    forceShow[path] = true;`
  + `    const ancs = npAncestorsOf(path);`
  + `    for (let i = 0; i < ancs.length; i += 1) forceShow[ancs[i]] = true;`
  + `    if (nd.isGroup) {`
  + `     const stack = [nd];`
  + `     while (stack.length > 0) {`
  + `      const cur = stack.pop();`
  + `      for (let c = 0; c < cur.children.length; c += 1) {`
  + `       const ch = cur.children[c];`
  + `       forceShow[ch.path] = true;`
  + `       if (ch.isGroup) stack.push(ch);`
  + `      }`
  + `     }`
  + `    }`
  + `   }`
  + `  });`
  + ` }`
  + ` return { filt: filt, onlyW: onlyW, forceShow: forceShow };`
  + `}`
  + `function isCollapsedAncestor(path) {`
  + ` const ancs = npAncestorsOf(path);`
  + ` for (let i = 0; i < ancs.length; i += 1) {`
  + `  if (V.collapsed[ancs[i]]) return true;`
  + ` }`
  + ` return false;`
  + `}`
  + `function applyFilter() {`
  + ` if (!tbody) return;`
  + ` const vis = computeVisibility();`
  + ` const kids = tbody.children;`
  + ` const total = kids.length;`
  + ` let visible = 0;`
  + ` for (let i = 0; i < total; i += 1) {`
  + `  const tr = kids[i];`
  + `  const name = tr.getAttribute('data-name') || '';`
  + `  const hideWatched = vis.onlyW && tr.getAttribute('data-watched') !== '1';`
  + `  let hideSearch = false;`
  + `  let hideCollapse = false;`
  + `  if (vis.filt !== '') {`
  + `   hideSearch = !vis.forceShow[name];`
  + `  } else {`
  + `   hideCollapse = isCollapsedAncestor(name);`
  + `  }`
  + `  const hidden = hideWatched || hideSearch || hideCollapse;`
  + `  const nextHidden = hidden ? '1' : '0';`
  + `  if (tr.getAttribute('data-hidden') !== nextHidden) tr.setAttribute('data-hidden', nextHidden);`
  + `  if (vis.filt !== '' && tr.getAttribute('data-group') === '1' && !hidden) {`
  + `   tr.setAttribute('aria-expanded', 'true');`
  + `  } else if (vis.filt === '' && tr.getAttribute('data-group') === '1') {`
  + `   tr.setAttribute('aria-expanded', V.collapsed[name] ? 'false' : 'true');`
  + `  }`
  + `  if (!hidden) visible += 1;`
  + ` }`
  + ` if (searchClear) searchClear.setAttribute('data-empty', V.query === '' ? '1' : '0');`
  + ` if (countBox) countBox.textContent = '表示 ' + visible + ' / ' + total + ' 件';`
  + ` if (emptyBox) {`
  + `  if (total === 0) {`
  + `   emptyBox.textContent = '変数がありません。ELF を読み込むか、上の入力欄から式（例: motor.pid）を追加してください。';`
  + `   emptyBox.setAttribute('data-hidden', '0');`
  + `  } else if (visible === 0) {`
  + `   emptyBox.textContent = vis.onlyW ? '監視中の変数がありません。行の + ボタンまたは上の入力欄から追加してください。' : '条件に一致する変数がありません。';`
  + `   emptyBox.setAttribute('data-hidden', '0');`
  + `  } else {`
  + `   emptyBox.setAttribute('data-hidden', '1');`
  + `  }`
  + ` }`
  + `}`
  + `function paintAll() {`
  + ` if (!tbody) return;`
  + ` applyFilter();`
  + ` const kids = tbody.children;`
  + ` for (let i = 0; i < kids.length; i += 1) paintRow(kids[i]);`
  + ` updateStatusText();`
  + `}`
  + `function paintDirty() {`
  + ` if (!tbody) return;`
  + ` const names = Object.keys(dirty);`
  + ` const dirtyGroups = Object.create(null);`
  + ` for (let i = 0; i < names.length; i += 1) {`
  + `  const name = names[i];`
  + `  delete dirty[name];`
  + `  const tr = rowFor(name);`
  + `  if (tr) paintRow(tr);`
  + `  const ancs = npAncestorsOf(name);`
  + `  for (let k = 0; k < ancs.length; k += 1) dirtyGroups[ancs[k]] = true;`
  + ` }`
  + ` const groups = Object.keys(dirtyGroups);`
  + ` for (let i = 0; i < groups.length; i += 1) {`
  + `  const gtr = rowFor(groups[i]);`
  + `  if (gtr) paintRow(gtr);`
  + ` }`
  + `}`
  + `function pickVars() {`
  + ` const query = picker ? String(picker.value === undefined || picker.value === null ? '' : picker.value) : '';`
  + ` vscode.postMessage({ kind: 'var-pick', query: query.trim() });`
  + `}`
  + `function submitPicker() {`
  + ` const qStr = picker ? String(picker.value === undefined || picker.value === null ? '' : picker.value).trim() : '';`
  + ` if (qStr === '') { pickVars(); return; }`
  + ` if (nodeMap.has(qStr) || V.types.has(qStr)) {`
  + `  addName(qStr);`
  + `  if (picker) picker.value = '';`
  + `  return;`
  + ` }`
  + ` pickVars();`
  + `}`
  + `function addName(raw) {`
  + ` const name = String(raw === undefined || raw === null ? '' : raw).trim();`
  + ` if (name === '') { fail('変数名が空です'); return; }`
  + ` if (V.types.size === 0) {`
  + `  if (V.watched[name]) { note(name + ' は追加済み'); return; }`
  + `  V.watched[name] = true; V.order.push(name);`
  + `  rebuild();`
  + `  vscode.postMessage({ kind: 'var-add', name: name });`
  + `  clearErr();`
  + `  return;`
  + ` }`
  + ` const nd = nodeMap.get(name);`
  + ` if (nd && nd.isGroup) {`
  + `  const leaves = [];`
  + `  const stack = [nd];`
  + `  while (stack.length > 0) {`
  + `   const cur = stack.pop();`
  + `   if (!cur.isGroup) leaves.push(cur.path);`
  + `   else for (let c = cur.children.length - 1; c >= 0; c -= 1) stack.push(cur.children[c]);`
  + `  }`
  + `  let fresh = 0;`
  + `  for (let i = 0; i < leaves.length; i += 1) {`
  + `   if (V.watched[leaves[i]]) continue;`
  + `   V.watched[leaves[i]] = true; V.order.push(leaves[i]); fresh += 1;`
  + `   vscode.postMessage({ kind: 'var-add', name: leaves[i] });`
  + `  }`
  + `  rebuild();`
  + `  if (fresh === 0) note(name + ' は追加済み');`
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
  + ` const desc = npDescendantsOf(name, V.order);`
  + ` if (desc.length > 0) {`
  + `  const drop = Object.create(null);`
  + `  for (let i = 0; i < desc.length; i += 1) {`
  + `   delete V.watched[desc[i]];`
  + `   drop[desc[i]] = true;`
  + `   vscode.postMessage({ kind: 'var-remove', name: desc[i] });`
  + `  }`
  + `  V.order = V.order.filter((n) => !drop[n]);`
  + `  rebuild();`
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
  + `function findRowAndAction(startEl) {`
  + ` let cur = startEl;`
  + ` let actionEl = null;`
  + ` let tr = null;`
  + ` while (cur && cur !== tbody) {`
  + `  if (!actionEl && cur.getAttribute && cur.getAttribute('data-action')) actionEl = cur;`
  + `  if (cur.tagName === 'TR') { tr = cur; break; }`
  + `  cur = cur.parentNode;`
  + ` }`
  + ` return { tr: tr, actionEl: actionEl };`
  + `}`
  + `if (tbody) {`
  + ` tbody.addEventListener('click', (e) => {`
  + `  const target = e && e.target;`
  + `  if (!target) return;`
  + `  const hit = findRowAndAction(target);`
  + `  if (!hit.tr || !hit.actionEl) return;`
  + `  const name = hit.tr.getAttribute('data-name') || '';`
  + `  const act = hit.actionEl.getAttribute('data-action');`
  + `  if (act === 'toggle') { toggleGroup(name); }`
  + `  else if (act === 'fmt') {`
  + `   V.format[name] = nextFormat(formatOf(name));`
  + `   saveUiState();`
  + `   paintRow(hit.tr);`
  + `   const ancs = npAncestorsOf(name);`
  + `   for (let i = 0; i < ancs.length; i += 1) { const g = rowFor(ancs[i]); if (g) paintRow(g); }`
  + `  }`
  + `  else if (act === 'write-go') {`
  + `   const wcell = hit.tr.children && hit.tr.children[2];`
  + `   const inp = wcell && wcell.children && wcell.children[0];`
  + `   if (inp) commitWrite(name, inp);`
  + `  }`
  + `  else if (act === 'add') { addName(name); }`
  + `  else if (act === 'remove') { removeName(name); }`
  + `  else if (act === 'plot') { vscode.postMessage({ kind: 'var-plot', name: name }); }`
  + ` });`
  + ` tbody.addEventListener('keydown', (e) => {`
  + `  if (!e || !e.target) return;`
  + `  const hit = findRowAndAction(e.target);`
  + `  if (!hit.tr) return;`
  + `  const name = hit.tr.getAttribute('data-name') || '';`
  + `  const act = hit.actionEl ? hit.actionEl.getAttribute('data-action') : '';`
  + `  if (act === 'write-input') {`
  + `   if (e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); commitWrite(name, hit.actionEl); }`
  + `   else if (e.key === 'Escape') { hit.actionEl.value = ''; draftWrites.delete(name); }`
  + `   return;`
  + `  }`
  + `  if (act === 'fmt' && (e.key === 'Enter' || e.key === ' ')) {`
  + `   if (e.preventDefault) e.preventDefault();`
  + `   V.format[name] = nextFormat(formatOf(name));`
  + `   saveUiState();`
  + `   paintRow(hit.tr);`
  + `   return;`
  + `  }`
  + `  if (hit.tr.getAttribute('data-group') === '1') {`
  + `   if (e.key === 'ArrowRight' && V.collapsed[name]) { if (e.preventDefault) e.preventDefault(); toggleGroup(name); }`
  + `   else if (e.key === 'ArrowLeft' && !V.collapsed[name]) { if (e.preventDefault) e.preventDefault(); toggleGroup(name); }`
  + `  }`
  + ` });`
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
  + `if (addBtn) addBtn.addEventListener('click', () => submitPicker());`
  + `const removeBtn = q('[data-testid="var-remove"]');`
  + `if (removeBtn) removeBtn.addEventListener('click', () => removeName(picker ? picker.value : ''));`
  + `if (picker) picker.addEventListener('keydown', (e) => { if (e && e.key === 'Enter') submitPicker(); });`
  + `if (onlyWatchedChk) {`
  + ` onlyWatchedChk.checked = !!V.onlyWatched;`
  + ` onlyWatchedChk.addEventListener('change', () => { V.onlyWatched = !!onlyWatchedChk.checked; saveUiState(); applyFilter(); });`
  + `}`
  + `if (expandAllBtn) expandAllBtn.addEventListener('click', () => {`
  + ` V.collapsed = Object.create(null);`
  + ` saveUiState();`
  + ` rowIndex.forEach((tr) => {`
  + `  if (tr.getAttribute('data-group') === '1') {`
  + `   tr.setAttribute('aria-expanded', 'true');`
  + `   const tw = tr.children && tr.children[0] && tr.children[0].children && tr.children[0].children[0] && tr.children[0].children[0].children && tr.children[0].children[0].children[0];`
  + `   if (tw) { tw.setAttribute('aria-expanded', 'true'); tw.textContent = '▾'; }`
  + `  }`
  + ` });`
  + ` applyFilter();`
  + `});`
  + `if (collapseAllBtn) collapseAllBtn.addEventListener('click', () => {`
  + ` nodeMap.forEach((nd, path) => { if (nd.isGroup) V.collapsed[path] = true; });`
  + ` saveUiState();`
  + ` rowIndex.forEach((tr) => {`
  + `  if (tr.getAttribute('data-group') === '1') {`
  + `   tr.setAttribute('aria-expanded', 'false');`
  + `   const tw = tr.children && tr.children[0] && tr.children[0].children && tr.children[0].children[0] && tr.children[0].children[0].children && tr.children[0].children[0].children[0];`
  + `   if (tw) { tw.setAttribute('aria-expanded', 'false'); tw.textContent = '▸'; }`
  + `  }`
  + ` });`
  + ` applyFilter();`
  + `});`
  + `for (let i = 0; i < fmtBtns.length; i += 1) {`
  + ` fmtBtns[i].addEventListener('click', (e) => {`
  + `  const f = e && e.currentTarget && e.currentTarget.getAttribute('data-fmt');`
  + `  if (f === 'dec' || f === 'hex' || f === 'bin') {`
  + `   V.globalFormat = f;`
  + `   V.format = Object.create(null);`
  + `   saveUiState();`
  + `   syncFormatButtons();`
  + `   paintAll();`
  + `  }`
  + ` });`
  + `}`
  + `let searchTimer = null;`
  + `if (search) {`
  + ` search.addEventListener('input', () => {`
  + `  const q2 = search.value || '';`
  + `  if (q2 === V.query) return;`
  + `  V.query = q2;`
  + `  if (typeof setTimeout === 'function') {`
  + `   if (searchTimer) clearTimeout(searchTimer);`
  + `   searchTimer = setTimeout(() => { searchTimer = null; applyFilter(); }, 80);`
  + `  } else {`
  + `   applyFilter();`
  + `  }`
  + ` });`
  + ` search.addEventListener('keydown', (e) => { if (e && e.key === 'Escape') { search.value = ''; V.query = ''; if (searchTimer && typeof clearTimeout === 'function') { clearTimeout(searchTimer); searchTimer = null; } applyFilter(); } });`
  + `}`
  + `if (searchClear) searchClear.addEventListener('click', () => { if (search) search.value = ''; V.query = ''; if (searchTimer && typeof clearTimeout === 'function') { clearTimeout(searchTimer); searchTimer = null; } applyFilter(); if (search && typeof search.focus === 'function') search.focus(); });`
  + `if (typeof window.addEventListener === 'function') { window.addEventListener('keydown', (e) => { if (!e || e.key !== '/') return; const tag = e.target && e.target.tagName ? String(e.target.tagName).toUpperCase() : ''; if (tag === 'INPUT' || tag === 'TEXTAREA') return; if (search && typeof search.focus === 'function') { if (e.preventDefault) e.preventDefault(); search.focus(); } }); }`
  + `syncFormatButtons();`
  + `if (Array.isArray(__SEED)) for (let i = 0; i < __SEED.length; i += 1) { const n = String(__SEED[i]); if (n !== '' && !V.watched[n]) { V.watched[n] = true; V.order.push(n); } }`
  + `rebuild();`;

/** Self-contained document for a webview opened in the editor area. */
export function variablePanelHtml(watched: readonly string[] = [], nonce: string = makeNonce()): string {
  const safeNonce = escapeHtml(nonce);
  const seed = JSON.stringify(watched)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const script = VAR_SCRIPT.replace("__VAR_SEED__", () => seed);
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${safeNonce}';">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1.0">`
    + `<title>${escapeHtml(VARIABLE_PANEL_TITLE)}</title>${VAR_CSS}</head>`
    + `<body>`
    + `<div class="hdr">`
    + `<div class="hdr-l"><h1>${escapeHtml(VARIABLE_PANEL_TITLE)} <span class="ver">v${escapeHtml(EXT_VERSION)}</span></h1></div>`
    + `<div class="hdr-stats">`
    + `<span data-testid="var-status" class="stat-pill">監視 0 件</span>`
    + `<span data-testid="var-count" class="stat-pill muted">表示 0 / 0 件</span>`
    + `</div>`
    + `</div>`
    + `<div class="bar" role="toolbar" aria-label="変数操作">`
    + `<div class="grp"><span class="lbl">式</span>`
    + `<input data-testid="var-picker" class="pick" type="text" placeholder="motor.pid / arr[0].vel" aria-label="変数または構造体式">`
    + `<button data-testid="var-add" type="button" class="primary" title="式を追加（未一致・空なら候補を開く）">追加</button>`
    + `<button data-testid="var-remove" type="button" title="入力した変数・構造体を監視から除外">削除</button></div>`
    + `<span class="grp-sep" aria-hidden="true"></span>`
    + `<div class="grp"><span class="lbl">検索</span>`
    + `<span class="srch-wrap"><input data-testid="var-search" class="srch" type="text" placeholder="構造体・変数を検索 (/)" aria-label="変数を検索">`
    + `<button data-testid="var-search-clear" class="srch-clr" type="button" data-empty="1" title="検索をクリア" aria-label="検索をクリア">×</button></span>`
    + `<label class="chk" title="監視中の変数のみ表示（親構造体は維持）"><input data-testid="var-only-watched" type="checkbox">監視中のみ</label></div>`
    + `<span class="grp-sep" aria-hidden="true"></span>`
    + `<div class="grp">`
    + `<button data-testid="var-expand-all" class="tool-btn" type="button" title="すべての構造体を展開">全展開</button>`
    + `<button data-testid="var-collapse-all" class="tool-btn" type="button" title="すべての構造体を折畳">全折畳</button>`
    + `<div class="seg" role="group" aria-label="表示基数">`
    + `<button data-testid="var-fmt-dec" data-fmt="dec" type="button" class="active" aria-pressed="true" title="10進表示">Dec</button>`
    + `<button data-testid="var-fmt-hex" data-fmt="hex" type="button" aria-pressed="false" title="16進表示">Hex</button>`
    + `<button data-testid="var-fmt-bin" data-fmt="bin" type="button" aria-pressed="false" title="2進表示">Bin</button>`
    + `</div>`
    + `</div>`
    + `</div>`
    + `<p data-testid="var-error" class="err msg" role="alert"></p>`
    + `<p data-testid="var-note" class="note msg" aria-live="polite"></p>`
    + `<div class="table-shell">`
    + `<table data-testid="var-table" class="vars" role="treegrid">`
    + `<colgroup><col class="c-name"><col class="c-val"><col class="c-write"><col class="c-ops"></colgroup>`
    + `<thead><tr>`
    + `<th>式 / 構造体</th><th class="th-val">値 / プレビュー</th><th>書込</th><th class="th-ops">操作</th>`
    + `</tr></thead><tbody data-testid="var-rows"></tbody></table>`
    + `<p data-testid="var-empty" class="empty-state" data-hidden="1"></p>`
    + `</div>`
    + `<footer><p data-testid="var-csv-schema" class="csv-schema">${escapeHtml(CSV_HEADER)}</p></footer>`
    + `<script nonce="${safeNonce}">${script}</` + `script>`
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
  webview.options = { enableScripts: true };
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
