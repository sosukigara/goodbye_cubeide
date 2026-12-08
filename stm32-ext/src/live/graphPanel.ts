// Graph panel (D1): a real webview panel in the editor area, not a thumbnail
// inside the 300px sidebar. The sidebar keeps the control/status surface; this
// file owns the whole graph surface — axes, legend, readout, controls.
//
// Host -> webview messages consumed (design 3.3):
//   live-sample   { samples: LiveSample[] }                    appended, no redraw
//   live-types    { tree, index: Record<string, LeafMeta> }     type decoding
//   graph-series  { series: {name,color,visible}[] }            authoritative set
// webview -> host messages produced (see parseGraphPanelMessage):
//   graph-add / graph-remove   { name }   one message per leaf
//   graph-download-csv         {}         no payload: the host owns the archive
//   var-pick                   { query }  the series input asks the host for the
//                                         QuickPick, as the variable tab does
//
// Value decoding follows 3.4: hex -> BigInt, float little-endian through a
// DataView, enum through the enumerator table, signed scalars via asIntN.
// Raw hex is never plotted as-is (the old num() did that and turned a float
// into its bit pattern).
//
// The script below is written without template literals on purpose: it is
// inlined into a <script> block, so `${` and backticks would break the host
// string builder and a stray `</script>` would truncate the page.

import { randomBytes } from "node:crypto";
import { NAME_PATH_JS } from "./namePath.js";
import { EXT_VERSION } from "../version.js";

/** viewType the host registers in the editor area. */
export const GRAPH_PANEL_VIEW_TYPE = "stm32ext.graph";
export const GRAPH_PANEL_TITLE = "STM32 Graph";

/** Default series colours. The host may override per series via `graph-series`. */
export const GRAPH_SERIES_COLORS: readonly string[] = [
  "#4c9aff", "#f78166", "#c586c0", "#6ac47c", "#d7ba7d", "#9cdcfe",
  "#e5e510", "#ce9178", "#b5cea8", "#f44747", "#8bd5ca", "#ffea7f",
];

/**
 * Time windows the selector offers, in ms. Single source of truth: the
 * `<option>` list AND the webview's per-series retention cap are both derived
 * from it, so adding a window can never leave the buffer too short to fill it.
 */
const GRAPH_WINDOW_OPTIONS: readonly number[] = [1000, 5000, 10000, 30000, 60000];
const DEFAULT_WINDOW_MS = 10000;
/** Fastest rate the sidecar can run at: stm32ext.pollHz has a maximum of 200. */
const POLL_HZ_MAX = 200;
/** Points dropped per prune tick, and the headroom the cap keeps above the window. */
const PRUNE_BATCH = 256;
/**
 * Points one series retains. INVARIANT: at least
 * (widest offered window / 1000) x poll rate, so no selectable window can be
 * silently shorter than the user asked for, plus one prune batch so the batched
 * trim can never dip below it either. 1500 satisfied that only at the old 50Hz
 * default (30s): at 100Hz it is 15s, which is why 30s and 60s could not be
 * honoured. This is a backstop, not the working size: prune() also cuts the
 * stale prefix on every sample, so the buffer settles at window x rate.
 */
const MAX_POINTS = Math.max(...GRAPH_WINDOW_OPTIONS) / 1000 * POLL_HZ_MAX + PRUNE_BATCH;

const GRAPH_CSS = `<style>`
  + `html,body{height:100%}`
  + `body{--axis-text:var(--vscode-foreground,#ccc);--tip-bg:var(--vscode-editorWidget-background,rgba(20,22,28,0.94));--tip-border:var(--vscode-editorWidget-border,rgba(128,128,128,0.35));--badge-bg:var(--vscode-badge-background,#0e639c);--badge-fg:var(--vscode-badge-foreground,#ffffff);--accent:var(--vscode-textLink-foreground,#3794ff);--surface:color-mix(in srgb,var(--vscode-editor-background,#1e1e1e) 92%,var(--vscode-foreground,#ccc) 8%);--surface-2:color-mix(in srgb,var(--vscode-editor-background,#1e1e1e) 86%,var(--vscode-foreground,#ccc) 14%);--line:rgba(128,128,128,.22);font-family:var(--vscode-font-family,system-ui,-apple-system,sans-serif);font-size:var(--vscode-font-size,13px);color:var(--vscode-foreground,#ccc);background:var(--vscode-editor-background,#1e1e1e);margin:0;padding:10px 14px 8px;line-height:1.35;display:flex;flex-direction:column;gap:6px;box-sizing:border-box;overflow:hidden}`
  + `.hdr{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}`
  + `.brand{display:flex;align-items:center;gap:8px}`
  + `h1{font-size:1.02em;font-weight:700;margin:0;padding:0 0 0 9px;border-left:3px solid var(--accent);letter-spacing:.04em;text-transform:uppercase}`
  + `h1 .ver{font-weight:500;font-size:.78em;opacity:.55;text-transform:none;margin-left:4px}`
  + `.telem{display:inline-flex;align-items:center;gap:7px;padding:3px 10px;border-radius:999px;background:var(--surface);border:1px solid var(--line);font-family:var(--vscode-editor-font-family,ui-monospace,monospace);font-size:.82em;font-variant-numeric:tabular-nums}`
  + `.telem .dot{width:7px;height:7px;border-radius:50%;background:#6ac47c;box-shadow:0 0 6px rgba(106,196,124,.7);flex:0 0 auto}`
  + `.telem[data-state="paused"] .dot{background:#d7ba7d;box-shadow:0 0 6px rgba(215,186,125,.6)}`
  + `.telem[data-state="idle"] .dot{background:rgba(128,128,128,.6);box-shadow:none}`
  + `.bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:7px 10px;background:var(--surface);border:1px solid var(--line);border-radius:10px}`
  + `.grp{display:flex;gap:5px;align-items:center;flex-wrap:wrap}`
  + `.sep{width:1px;height:20px;background:var(--line);margin:0 2px}`
  + `.lbl{font-size:.76em;font-weight:700;letter-spacing:.08em;text-transform:uppercase;white-space:nowrap}`
  + `input,select,button{font:inherit;background:var(--vscode-input-background,#2b2d30);color:var(--vscode-input-foreground,#ccc);border:1px solid var(--vscode-input-border,var(--line));border-radius:6px;padding:4px 8px;height:27px;box-sizing:border-box}`
  + `input[type="text"]{min-width:140px;max-width:210px;font-family:var(--vscode-editor-font-family,ui-monospace,monospace);font-size:.9em}`
  + `button{cursor:pointer;display:inline-flex;align-items:center;gap:5px;background:var(--surface-2);color:var(--vscode-foreground,#ccc);border:1px solid var(--line);font-weight:500;font-size:.88em;padding:0 9px;transition:background .12s ease,border-color .12s ease,transform .06s ease}`
  + `button:hover{border-color:var(--accent);filter:brightness(1.08)}`
  + `button.primary{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);border-color:transparent}`
  + `button.primary:hover{filter:brightness(1.12)}`
  + `button.active{background:var(--accent);color:#fff;border-color:transparent}`
  + `button.warn.active{background:#c87f1d;color:#fff;border-color:transparent}`
  + `button.subtle{background:transparent;border-color:transparent}`
  + `button.subtle:hover{background:var(--surface-2);border-color:var(--line)}`
  + `button:active{transform:translateY(1px)}`
  + `button:focus-visible,input:focus-visible,select:focus-visible{outline:1.5px solid var(--vscode-focusBorder,#007fd4);outline-offset:1px}`
  + `kbd{font-family:var(--vscode-editor-font-family,ui-monospace,monospace);font-size:.78em;padding:0 4px;border-radius:4px;background:rgba(128,128,128,.22);border:1px solid rgba(128,128,128,.28);line-height:1.4}`
  + `button.active kbd{background:rgba(255,255,255,.22);border-color:rgba(255,255,255,.35);color:#fff}`
  + `.seg{display:inline-flex;padding:2px;border-radius:7px;background:var(--vscode-editor-background,#1e1e1e);border:1px solid var(--line);gap:2px}`
  + `.seg button{height:23px;padding:0 8px;border:none;border-radius:5px;background:transparent;font-family:var(--vscode-editor-font-family,ui-monospace,monospace);font-size:.82em;font-variant-numeric:tabular-nums}`
  + `.seg button:hover{background:var(--surface-2)}`
  + `.seg button.active{background:var(--accent);color:#fff}`
  + `.sr-select{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);border:0}`
  + `.unit-pill{margin-left:auto;font-family:var(--vscode-editor-font-family,ui-monospace,monospace);font-size:.82em;padding:2px 8px;border-radius:999px;background:var(--surface-2);border:1px solid var(--line)}`
  + `.unit-pill:empty{display:none}`
  + `.wrap{flex:1 1 auto;min-height:190px;position:relative}`
  + `canvas{position:absolute;left:0;top:0;width:100%;height:100%;box-sizing:border-box;display:block;border:1px solid var(--line);border-radius:10px;background:var(--vscode-editor-background,#1e1e1e);cursor:crosshair}`
  + `ul.series{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:5px;max-height:74px;overflow-y:auto}`
  + `ul.series li{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--surface);border-radius:999px;padding:2px 5px 2px 9px;cursor:pointer;max-width:100%;transition:background .12s ease,border-color .12s ease,opacity .12s ease}`
  + `ul.series li:hover{background:var(--surface-2);border-color:var(--accent)}`
  + `ul.series li[data-visible="false"]{opacity:.38}`
  + `ul.series li[data-kind="enum"]{border-style:dashed}`
  + `ul.series li button{height:18px;width:18px;padding:0;justify-content:center;border:none;background:transparent;border-radius:50%;font-size:.95em;line-height:1}`
  + `ul.series li button:hover{background:rgba(241,76,76,.22);color:var(--vscode-testing-iconFailed,#f14c4c)}`
  + `.sw{width:9px;height:9px;border-radius:50%;display:inline-block;flex:0 0 auto}`
  + `span.nm{font-family:var(--vscode-editor-font-family,ui-monospace,monospace);font-size:.86em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}`
  + `.read-wrap{max-height:28vh;overflow-y:auto;border:1px solid var(--line);border-radius:10px;background:var(--surface)}`
  + `table.read{width:100%;border-collapse:separate;border-spacing:0;font-size:.88em}`
  + `table.read th{position:sticky;top:0;z-index:1;font-weight:700;font-size:.76em;letter-spacing:.08em;text-align:right;padding:6px 10px;background:var(--vscode-editor-background,#1e1e1e);border-bottom:1px solid var(--line)}`
  + `table.read th:first-child{text-align:left}`
  + `table.read td{padding:4px 10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:44%;border-bottom:1px solid rgba(128,128,128,.08)}`
  + `table.read tbody tr:last-child td{border-bottom:none}`
  + `table.read tbody tr:hover td,table.read tr[data-gen="1"]:hover td{background:var(--surface-2)}`
  + `table.read tr[data-gen="1"]{cursor:pointer;transition:opacity .12s ease}`
  + `table.read tr[data-spotlight="true"] td{background:rgba(55,148,255,.16)}`
  + `table.read tr[data-spotlight="dim"]{opacity:.4}`
  + `td.n{width:auto;font-family:var(--vscode-editor-font-family,ui-monospace,monospace);font-weight:600}`
  + `td.v{font-family:var(--vscode-editor-font-family,ui-monospace,monospace);font-variant-numeric:tabular-nums;text-align:right;width:92px;font-weight:500}`
  + `td.v.curr{font-weight:700}`
  + `td.u{width:56px;text-align:right;font-family:var(--vscode-editor-font-family,ui-monospace,monospace);font-size:.88em}`
  + `.msgs{display:flex;gap:12px;align-items:center;min-height:0}`
  + `.msg{margin:0;font-size:.85em}`
  + `.msg:empty{display:none}`
  + `.err{color:var(--vscode-testing-iconFailed,#f14c4c);font-weight:600}`
  + `.note{opacity:.8}`
  + `footer{display:flex;gap:14px;flex-wrap:wrap;align-items:baseline;font-size:.82em;opacity:.8}`
  + `footer .stat{font-family:var(--vscode-editor-font-family,ui-monospace,monospace);font-variant-numeric:tabular-nums}`
  + `footer .keys{margin-left:auto;font-family:var(--vscode-editor-font-family,ui-monospace,monospace);font-size:.92em}`
  + `::-webkit-scrollbar{width:8px;height:8px}`
  + `::-webkit-scrollbar-thumb{background:rgba(127,127,127,.35);border-radius:999px;border:2px solid transparent;background-clip:content-box}`
  + `::-webkit-scrollbar-track{background:transparent}`
  + `</style>`;

// The whole webview program. Kept as one string so the host owns exactly one
// place where HTML and script can drift apart.
const GRAPH_SCRIPT = `var __SEED = __GRAPH_SEED__;`
  // Shared hierarchy logic (src/live/namePath.ts): concatenated, not nested
  // as a template literal, so `${`/backticks can never break the builder.
  + NAME_PATH_JS
  + `const vscode = acquireVsCodeApi();`
  + `const q = (s) => document.querySelector(s);`
  + `const qa = (s) => (typeof document.querySelectorAll === 'function' ? document.querySelectorAll(s) : []);`
  + `const mk = (t) => document.createElement(t);`
  + `const clamp = (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v));`

  + `const PALETTE = ['#4c9aff', '#f78166', '#c586c0', '#6ac47c', '#d7ba7d', '#9cdcfe', '#e5e510', '#ce9178', '#b5cea8', '#f44747', '#8bd5ca', '#ffea7f'];`
  + `const PALETTE_LIGHT = ['#005fb8', '#c43e1c', '#8b2fc9', '#1e7e34', '#9a6700', '#007acc', '#806d00', '#a34a28', '#2e7d32', '#c50f1f', '#0b7285', '#9c6f00'];`
  + `const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgb\\(\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*\\)|rgba\\(\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*(?:0|1|0?\\.\\d+)\\s*\\)|hsl\\(\\s*\\d{1,3}\\s*,\\s*\\d{1,3}%\\s*,\\s*\\d{1,3}%\\s*\\))$/;`
  // Retention, interpolated by the host from the offered window list: the cap is
  // widest window x fastest poll rate + one prune batch, so it can never be
  // shorter than the window the user selected. prune() below also drops the
  // stale prefix on every sample, so a narrower window costs less than the cap.
  + `const WINDOWS = __GRAPH_WINDOWS__;`
  + `const MAX_POINTS = __MAX_POINTS__;`
  + `const PRUNE_BATCH = __PRUNE_BATCH__;`
  // Enum lanes under the numeric plot: four is as many as stay legible in the
  // space the footer leaves below it.
  + `const MAX_LANES = 4;`
  // One readout per host poll period. The sidecar runs at 100Hz and the host
  // tail tick is 10ms, so anything slower here hides samples that have already
  // been read. Batches inside one window coalesce into a single readout.
  + `const READOUT_MS = 10;`
  + `const STALE_SLACK = 0.05;`
  + `const DEF_W = 960;`
  + `const DEF_H = 440;`
  + `const PAD = { l: 66, r: 12, t: 12, b: 26 };`
  + `const LANE_H = 20;`
  + `const GRID = 'rgba(128,128,128,0.28)';`
  + `const GRID_MINOR = 'rgba(128,128,128,0.11)';`
  // Axis text is not a grid line. GRID at 0.28 alpha is unreadable as a digit,
  // so the labels take the page foreground: the value the token resolves to on
  // the active theme, read back from CSS because canvas fillStyle ignores
  // custom properties.
  + `let AXIS_TEXT = '#cccccc';`
  + `let TIP_BG = 'rgba(20,22,28,0.94)';`
  + `let TIP_BORDER = GRID;`
  + `let BADGE_BG = '#0e639c';`
  + `let BADGE_FG = '#ffffff';`
  + `let IS_LIGHT = false;`
  + `const activePalette = () => (IS_LIGHT ? PALETTE_LIGHT : PALETTE);`
  + `function isValidColor(c) { return typeof c === 'string' && COLOR_RE.test(c.trim()); }`
  + `function resolveAxisText() {`
  + ` try {`
  + `  const cls = document.body ? String(document.body.className || '') : '';`
  + `  const nextLight = (document.body && document.body.classList && typeof document.body.classList.contains === 'function')`
  + `   ? document.body.classList.contains('vscode-light')`
  + `   : /(?:^|\\s)vscode-light(?:\\s|$)/.test(cls);`
  + `  const themeChanged = nextLight !== IS_LIGHT;`
  + `  IS_LIGHT = nextLight;`
  + `  if (typeof getComputedStyle === 'function' && document.body) {`
  + `   const cs = getComputedStyle(document.body);`
  + `   const named = String(cs.getPropertyValue('--axis-text') || '').trim();`
  + `   if (named !== '') AXIS_TEXT = named;`
  + `   else { const fg = String(cs.color || '').trim(); if (fg !== '') AXIS_TEXT = fg; }`
  + `   const tb = String(cs.getPropertyValue('--tip-bg') || '').trim();`
  + `   if (tb !== '') TIP_BG = tb; else TIP_BG = IS_LIGHT ? 'rgba(248,248,250,0.96)' : 'rgba(20,22,28,0.94)';`
  + `   const tbd = String(cs.getPropertyValue('--tip-border') || '').trim();`
  + `   if (tbd !== '') TIP_BORDER = tbd; else TIP_BORDER = GRID;`
  + `   const bbg = String(cs.getPropertyValue('--badge-bg') || '').trim();`
  + `   if (bbg !== '') BADGE_BG = bbg;`
  + `   const bfg = String(cs.getPropertyValue('--badge-fg') || '').trim();`
  + `   if (bfg !== '') BADGE_FG = bfg;`
  + `  } else {`
  + `   TIP_BG = IS_LIGHT ? 'rgba(248,248,250,0.96)' : 'rgba(20,22,28,0.94)';`
  + `  }`
  + `  if (themeChanged) {`
  + `   const pal = activePalette();`
  + `   for (let i = 0; i < G.order.length; i += 1) {`
  + `    const s = G.series.get(G.order[i]);`
  + `    if (s && !s.customColor) s.color = pal[s.paletteIdx % pal.length];`
  + `   }`
  + `  }`
  + ` } catch (e) { /* keep the last good colour */ }`
  + `}`
  // DWARF carries no unit, so the unit is derived from the symbol suffix.
  + `const UNITS = [['_khz', 'kHz'], ['_hz', 'Hz'], ['_ms', 'ms'], ['_us', 'us'], ['_ns', 'ns'], ['_pct', '%'], ['_percent', '%'], ['_degc', 'degC'], ['_celsius', 'degC'], ['_temp', 'degC'], ['_volt', 'V'], ['_voltage', 'V'], ['_current', 'A'], ['_amps', 'A'], ['_rpm', 'rpm'], ['_mm', 'mm']];`
  + `const G = { series: new Map(), order: [], types: new Map(), windowMs: __DEFAULT_WINDOW_MS__, queued: 0, readoutQueued: 0, dpr: 0, spotlight: null, hoverSpotlight: null, nextPaletteIdx: 0 };`
  + `const canvas = q('[data-testid="graph-canvas"]');`
  + `const wrap = q('[data-testid="graph-wrap"]');`
  + `const legend = q('[data-testid="graph-selected"]');`
  + `const readout = q('[data-testid="graph-readout"]');`
  + `const readoutBody = q('[data-testid="graph-readout-body"]') || readout;`
  + `const errBox = q('[data-testid="graph-error"]');`
  + `const noteBox = q('[data-testid="graph-note"]');`
  + `const unitBox = q('[data-testid="graph-y-unit"]');`
  + `const statusBox = q('[data-testid="graph-status"]');`
  + `const telemBox = q('[data-testid="graph-telemetry"]');`
  + `const telemText = q('[data-testid="graph-telemetry-text"]');`
  + `const picker = q('[data-testid="graph-var-picker"]');`

  + `const winSel = q('[data-testid="graph-window"]');`
  + `const winPills = q('[data-testid="graph-window-pills"]');`
  + `const ctx = canvas ? canvas.getContext('2d') : null;`
  + `const unitOf = (name) => { const n = String(name).toLowerCase(); for (let i = 0; i < UNITS.length; i += 1) { if (n.endsWith(UNITS[i][0])) return UNITS[i][1]; } return ''; };`
  + `const kindOf = (meta) => (meta && typeof meta.kind === 'string' && meta.kind !== '' ? meta.kind : 'scalar');`
  + `const activeSpotlight = () => (G.spotlight !== null ? G.spotlight : G.hoverSpotlight);`
  // Fixed-capacity Float64Array ring buffer helpers: zero splice(), zero per-sample object allocations.
  + `function rbIdx(s, i) { const idx = s.head + i; return idx >= MAX_POINTS ? idx - MAX_POINTS : idx; }`
  + `function rbT(s, i) { return s.ts[rbIdx(s, i)]; }`
  + `function rbV(s, i) { return s.vs[rbIdx(s, i)]; }`
  + `function rbPush(s, t, v) {`
  + ` if (s.len === MAX_POINTS) {`
  + `  s.ts[s.head] = t; s.vs[s.head] = v;`
  + `  s.head += 1; if (s.head >= MAX_POINTS) s.head = 0;`
  + `  s.dirty = true;`
  + ` } else {`
  + `  const idx = rbIdx(s, s.len);`
  + `  s.ts[idx] = t; s.vs[idx] = v;`
  + `  s.len += 1;`
  + ` }`
  + `}`
  + `function rbDrop(s, cut) {`
  + ` if (cut <= 0) return;`
  + ` if (cut >= s.len) {`
  + `  s.head = 0; s.len = 0; s.mono = true; s.min = 0; s.max = 0; s.sum = 0; s.avg = 0; s.hasRange = false; s.dirty = false;`
  + `  return;`
  + ` }`
  + ` s.head = (s.head + cut) % MAX_POINTS;`
  + ` s.len -= cut;`
  + ` s.dirty = true;`
  + `}`
  + `function rbClear(s) {`
  + ` s.head = 0; s.len = 0; s.mono = true; s.min = 0; s.max = 0; s.sum = 0; s.avg = 0; s.hasRange = false; s.dirty = false; s.lastLabel = '';`
  + `}`
  // hex string -> {plottable, v, label}. v is the number for numeric kinds and
  // the enumerator ordinal for enums (the step lane plots the ordinal).
  + `function decode(name, raw) {`
  + ` const meta = G.types.get(name) || null;`
  + ` const kind = kindOf(meta);`
  + ` const str = String(raw === undefined || raw === null ? '' : raw).trim();`
  + ` const hex = /^0x([0-9a-fA-F]+)$/.exec(str);`
  + ` if (kind === 'string' && hex) {`
  + `  const size0 = (meta && typeof meta.size === 'number' && meta.size > 0) ? meta.size : (hex[1].length >> 1);`
  + `  let b0 = 0n;`
  + `  try { b0 = BigInt('0x' + hex[1]); } catch (e) { return { plottable: false, v: 0, label: str }; }`
  + `  return { plottable: false, v: 0, label: textOf(b0, size0) }; }`
  + ` if (kind === 'string') return { plottable: false, v: 0, label: str };`
  + ` if (!hex) { const f = parseFloat(str);`
  + `  return Number.isFinite(f) ? { plottable: true, v: f, label: String(f) } : { plottable: false, v: 0, label: str }; }`
  + ` const digits = hex[1].length;`
  + ` const size = (meta && typeof meta.size === 'number' && meta.size > 0) ? meta.size : (digits >> 1);`
  + ` if (digits <= 8 && !(meta && typeof meta.bitSize === 'number' && meta.bitSize > 0)) {`
  + `  if (kind === 'scalar' && meta) {`
  + `   const u = parseInt(hex[1], 16);`
  + `   const n = meta.signed ? (size === 4 ? (u | 0) : ((u << (32 - size * 8)) >> (32 - size * 8))) : u;`
  + `   return { plottable: true, v: n, label: String(n) };`
  + `  }`
  + `  if (kind === 'bool') { const b = parseInt(hex[1], 16) !== 0; return { plottable: true, v: b ? 1 : 0, label: b ? 'true' : 'false' }; }`
  + `  if (kind === 'float' && size === 4) {`
  + `   F_DV.setUint32(0, parseInt(hex[1], 16) >>> 0, true);`
  + `   const f = F_DV.getFloat32(0, true);`
  + `   if (!Number.isFinite(f)) return { plottable: false, v: 0, label: String(f) };`
  + `   return { plottable: true, v: f, label: f.toPrecision(6) };`
  + `  }`
  + ` }`
  + ` let big = 0n;`
  + ` try { big = BigInt('0x' + hex[1]); } catch (e) { return { plottable: false, v: 0, label: str }; }`
  // Bitfield before bool/float/enum: a 1-bit bool field inside a word must not
  // be read as the whole word. Shifts are BigInt on purpose - the 32-bit JS
  // operators are wrong for bitSize 32 and for any 8-byte member.
  + ` if (kind === 'bitfield' || (meta && typeof meta.bitSize === 'number' && meta.bitSize > 0)) {`
  + `  const w = BigInt(meta && typeof meta.bitSize === 'number' && meta.bitSize > 0 ? meta.bitSize : digits * 4);`
  + `  const at = BigInt(meta && typeof meta.bitOffset === 'number' ? meta.bitOffset : 0);`
  + `  const raw = (big >> at) & ((1n << w) - 1n);`
  + `  const sv = (meta && meta.signed) ? BigInt.asIntN(Number(w), raw) : raw;`
  + `  return { plottable: true, v: Number(sv), label: sv.toString(10) }; }`
  + ` if (kind === 'bool') { const b = big !== 0n; return { plottable: true, v: b ? 1 : 0, label: b ? 'true' : 'false' }; }`
  + ` if (kind === 'float') {`
  + `  const f = toFloat(big, size);`
  + `  if (f === null) return { plottable: false, v: 0, label: str + ' (型不明)' };`
  + `  if (!Number.isFinite(f)) return { plottable: false, v: 0, label: String(f) };`
  + `  return { plottable: true, v: f, label: f.toPrecision(6) }; }`
  + ` if (kind === 'enum') {`
  + `  const en = (meta && Array.isArray(meta.enumerators)) ? meta.enumerators : [];`
  // Negative enumerators (MODE_STOP = -1) arrive as two's-complement bits, so
  // the comparison happens at the member's unsigned width; the unnamed
  // fallback is printed signed like the type.
  + `  const eb = size * 8;`
  + `  const want = BigInt.asUintN(eb, big);`
  + `  for (let i = 0; i < en.length; i += 1) {`
  + `   if (BigInt.asUintN(eb, BigInt(en[i].value)) === want) return { plottable: false, v: i, label: String(en[i].name) }; }`
  + `  const shown = (meta && meta.signed) ? BigInt.asIntN(eb, want) : want;`
  + `  return { plottable: false, v: -1, label: shown.toString(10) + ' (unknown)' }; }`
  + ` if (kind !== 'scalar' || !meta) return { plottable: false, v: 0, label: str + ' 型不明' };`
  + ` if (meta.signed) { const sv = BigInt.asIntN(size * 8, big); return { plottable: true, v: Number(sv), label: sv.toString(10) }; }`
  + ` return { plottable: true, v: Number(big), label: big.toString(10) };`
  + `}`
  // Little-endian bytes out of a BigInt: JS bit operators stop at 32 bits, so
  // every byte is extracted with a BigInt shift.
  + `const F_BUF = new ArrayBuffer(8), F_U8 = new Uint8Array(F_BUF), F_DV = new DataView(F_BUF);`
  + `const UTF8_DEC = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;`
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
  // 3.4: a char array reads as UTF-8 from the first NUL onwards.
  + `function textOf(big, size) {`
  + ` const b = bytesOf(big, size);`
  + ` let end = b.length;`
  + ` for (let i = 0; i < b.length; i += 1) { if (b[i] === 0) { end = i; break; } }`
  + ` const s = UTF8_DEC ? UTF8_DEC.decode(b.subarray(0, end)) : '';`
  + ` return s === '' ? '(空)' : s;`
  + `}`
  + `let TS_PREFIX = '', TS_UTC = false, TS_BASE = NaN;`
  + `function parseTs(str) {`
  + ` if (typeof str !== 'string') return NaN;`
  + ` const len = str.length;`
  + ` const isUtc = len === 24 && str.charCodeAt(23) === 90;`
  + ` if ((isUtc || len === 23) && str.charCodeAt(19) === 46 && str.charCodeAt(10) === 84 && str.charCodeAt(13) === 58 && str.charCodeAt(16) === 58) {`
  + `  const d0 = str.charCodeAt(20) - 48, d1 = str.charCodeAt(21) - 48, d2 = str.charCodeAt(22) - 48;`
  + `  if (d0 >= 0 && d0 <= 9 && d1 >= 0 && d1 <= 9 && d2 >= 0 && d2 <= 9) {`
  + `   if (TS_UTC !== isUtc || TS_PREFIX === '' || !str.startsWith(TS_PREFIX)) {`
  + `    const p = str.slice(0, 19);`
  + `    const b = Date.parse(isUtc ? p + 'Z' : p);`
  + `    if (!Number.isFinite(b)) return Date.parse(str);`
  + `    TS_PREFIX = p; TS_UTC = isUtc; TS_BASE = b;`
  + `   }`
  + `   return TS_BASE + d0 * 100 + d1 * 10 + d2;`
  + `  }`
  + ` }`
  + ` return Date.parse(str);`
  + `}`
  + `function lowerBound(s, t) { let lo = 0, hi = s.len; while (lo < hi) { const mid = (lo + hi) >> 1; if (rbT(s, mid) < t) lo = mid + 1; else hi = mid; } return lo; }`
  + `function nearestIdxInWindow(s, t, x0) {`
  + ` if (s.len === 0) return -1;`
  + ` if (s.mono) {`
  + `  const start = lowerBound(s, x0);`
  + `  if (start >= s.len) return -1;`
  + `  const idx = lowerBound(s, t);`
  + `  if (idx <= start) return start;`
  + `  if (idx >= s.len) return s.len - 1;`
  + `  return (t - rbT(s, idx - 1)) <= (rbT(s, idx) - t) ? idx - 1 : idx;`
  + ` }`
  + ` let best = -1, bestD = Infinity;`
  + ` for (let i = 0; i < s.len; i += 1) {`
  + `  const ptT = rbT(s, i);`
  + `  if (ptT < x0) continue;`
  + `  const d = Math.abs(ptT - t);`
  + `  if (d < bestD) { bestD = d; best = i; }`
  + ` }`
  + ` return best;`
  + `}`
  + `function enumLabel(s, ord) {`
  + ` const en = (s.meta && Array.isArray(s.meta.enumerators)) ? s.meta.enumerators : [];`
  + ` if (ord >= 0 && ord < en.length && en[ord] && typeof en[ord].name === 'string') return en[ord].name;`
  + ` return s.lastLabel || String(ord);`
  + `}`
  + `function computeDisplayLabels(names) {`
  + ` const segs = names.map((n) => String(n).split('.'));`
  + ` const depths = names.map(() => 1);`
  + ` for (let guard = 0; guard < 16; guard += 1) {`
  + `  const counts = Object.create(null);`
  + `  const cur = [];`
  + `  for (let i = 0; i < names.length; i += 1) {`
  + `   const parts = segs[i];`
  + `   const lbl = depths[i] >= parts.length ? names[i] : parts.slice(parts.length - depths[i]).join('.');`
  + `   cur.push(lbl);`
  + `   counts[lbl] = (counts[lbl] || 0) + 1;`
  + `  }`
  + `  let expanded = false;`
  + `  for (let i = 0; i < names.length; i += 1) {`
  + `   if (counts[cur[i]] > 1 && depths[i] < segs[i].length) { depths[i] += 1; expanded = true; }`
  + `  }`
  + `  if (!expanded) {`
  + `   const out = new Map();`
  + `   for (let i = 0; i < names.length; i += 1) out.set(names[i], cur[i]);`
  + `   return out;`
  + `  }`
  + ` }`
  + ` const fallback = new Map();`
  + ` for (let i = 0; i < names.length; i += 1) fallback.set(names[i], names[i]);`
  + ` return fallback;`
  + `}`
  + `function seriesFor(name) {`
  + ` let s = G.series.get(name);`
  + ` if (s) return s;`
  + ` const meta = G.types.get(name) || null;`
  + ` const pal = activePalette();`
  + ` const pIdx = G.nextPaletteIdx; G.nextPaletteIdx += 1;`
  + ` s = { name: name, label: npLastSegment(name), color: pal[pIdx % pal.length], paletteIdx: pIdx, customColor: false, visible: true, kind: kindOf(meta), meta: meta,`
  + `  ts: new Float64Array(MAX_POINTS), vs: new Float64Array(MAX_POINTS), head: 0, len: 0, mono: true,`
  + `  min: 0, max: 0, sum: 0, avg: 0, hasRange: false, dirty: true, lastLabel: '', row: null, li: null };`
  + ` G.series.set(name, s);`
  + ` G.order.push(name);`
  + ` return s;`
  + `}`
  // Min/max/sum/avg is maintained on append; the full pass only runs after a
  // prune has invalidated it. No Math.min(...pts) spread, no per-point array.
  + `function ensureRange(s) {`
  + ` if (!s.dirty) return;`
  + ` let lo = Infinity, hi = -Infinity, sum = 0, mono = true, prevT = -Infinity;`
  + ` const n = s.len;`
  + ` for (let i = 0; i < n; i += 1) {`
  + `  const t = rbT(s, i);`
  + `  if (t < prevT) mono = false;`
  + `  prevT = t;`
  + `  const v = rbV(s, i);`
  + `  if (v < lo) lo = v;`
  + `  if (v > hi) hi = v;`
  + `  sum += v;`
  + ` }`
  + ` s.mono = mono;`
  + ` s.hasRange = n > 0 && Number.isFinite(lo) && Number.isFinite(hi);`
  + ` s.min = lo; s.max = hi; s.sum = sum; s.avg = n > 0 ? sum / n : 0;`
  + ` s.dirty = false;`
  + `}`
  + `function prune(s, t) {`
  + ` if (s.len <= 2) return;`
  + ` const stale = rbT(s, 0) < t - G.windowMs * (1 + STALE_SLACK);`
  + ` if (!stale) return;`
  + ` let cut = 0;`
  + ` if (s.mono) { cut = lowerBound(s, t - G.windowMs); }`
  + ` else { while (cut < s.len && rbT(s, cut) < t - G.windowMs) cut += 1; }`
  + ` rbDrop(s, cut);`
  + `}`
  + `function ingest(sm) {`
  + ` if (!sm || typeof sm.name !== 'string' || sm.name === '') return;`
  + ` const s = G.series.get(sm.name);`
  + ` if (!s) return;`
  + ` const d = decode(sm.name, sm.value);`
  + ` s.lastLabel = d.label;`
  + ` const t = parseTs(sm.timestamp);`
  + ` if (!d.plottable && s.kind !== 'enum') return;`
  + ` if (!(t > 0) || !Number.isFinite(d.v)) return;`
  + ` if (s.len > 0 && t < rbT(s, s.len - 1)) s.mono = false;`
  + ` rbPush(s, t, d.v);`
  + ` if (!s.dirty) {`
  + `  if (!s.hasRange) { s.min = d.v; s.max = d.v; s.sum = d.v; s.avg = d.v; s.hasRange = true; }`
  + `  else { if (d.v < s.min) s.min = d.v; if (d.v > s.max) s.max = d.v; s.sum += d.v; s.avg = s.sum / s.len; }`
  + ` }`
  + ` prune(s, t);`
  + `}`
  + `function visible() {`
  + ` const out = [];`
  + ` for (let i = 0; i < G.order.length; i += 1) { const s = G.series.get(G.order[i]); if (s && s.visible) out.push(s); }`
  + ` return out;`
  + `}`
  + `function niceStep(span, count) {`
  + ` const raw = span / count;`
  + ` if (!(raw > 0) || !Number.isFinite(raw)) return 1;`
  + ` const mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));`
  + ` const n = raw / mag;`
  + ` return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;`
  + `}`
  + `function decimalsOf(step) { const d = -Math.floor(Math.log(step) / Math.LN10 + 1e-9); return d < 0 ? 0 : (d > 6 ? 6 : d); }`
  + `function fmtTick(v, step) { const d = decimalsOf(step); return (Math.abs(v) < step * 1e-9 ? 0 : v).toFixed(d); }`
  // Readout precision follows the data (D10), not the axis step: a float shows
  // 6 significant digits, an integer stays an integer.
  + `const fmtValue = (v, kind) => (!Number.isFinite(v) ? String(v) : (kind === 'float' ? v.toPrecision(6) : (Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(6))))));`
  + `function estimateHz(vis) {`
  + ` for (let i = 0; i < vis.length; i += 1) {`
  + `  const s = vis[i];`
  + `  if (s.len >= 2) {`
  + `   const dt = rbT(s, s.len - 1) - rbT(s, 0);`
  + `   if (dt > 0) return Math.round(((s.len - 1) * 1000) / dt);`
  + `  }`
  + ` }`
  + ` return 0;`
  + `}`
  + `function syncCanvas() {`
  + ` const r = (typeof canvas.getBoundingClientRect === 'function') ? canvas.getBoundingClientRect() : null;`
  + ` if (r && (r.width === 0 || r.height === 0)) return null;`
  + ` const w = Math.max(120, Math.floor((r && r.width) ? r.width : (canvas.clientWidth || DEF_W)));`
  + ` const h = Math.max(120, Math.floor((r && r.height) ? r.height : (canvas.clientHeight || DEF_H)));`
  + ` const d = (typeof devicePixelRatio === 'number' && devicePixelRatio > 0) ? devicePixelRatio : 1;`
  + ` const bw = Math.round(w * d), bh = Math.round(h * d);`
  + ` if (canvas.width !== bw || canvas.height !== bh || G.dpr !== d) {`
  + `  canvas.width = bw; canvas.height = bh; G.dpr = d;`
  + `  if (ctx.setTransform) ctx.setTransform(d, 0, 0, d, 0, 0);`
  + ` }`
  + ` return { w: w, h: h };`
  + `}`
  + `function draw() {`
  + ` if (!ctx || document.hidden) return;`
  + ` const size = syncCanvas();`
  + ` if (!size) return;`
  + ` const W = size.w, H = size.h;`
  + ` ctx.clearRect(0, 0, W, H);`
  + ` const vis = visible();`
  + ` const nums = [], enums = [];`
  + ` for (let i = 0; i < vis.length; i += 1) { if (vis[i].kind === 'enum') enums.push(vis[i]); else nums.push(vis[i]); }`
  + ` const laneN = Math.min(enums.length, MAX_LANES);`
  + ` const plotTop = PAD.t;`
  + ` const plotBottom = Math.max(plotTop + 30, H - PAD.b - (laneN ? laneN * LANE_H : 0));`
  + ` const plotLeft = PAD.l, plotRight = Math.max(plotLeft + 40, W - PAD.r);`
  + ` const plotW = plotRight - plotLeft, plotH = plotBottom - plotTop;`
  + ` let xLast = -Infinity, xFirst = Infinity, lo = Infinity, hi = -Infinity;`
  + ` for (let i = 0; i < vis.length; i += 1) {`
  + `  const s = vis[i];`
  + `  if (s.kind !== 'enum') { ensureRange(s); if (s.hasRange) { if (s.min < lo) lo = s.min; if (s.max > hi) hi = s.max; } }`
  + `  const nPts = s.len;`
  + `  if (nPts > 0) {`
  + `   if (s.mono) {`
  + `    const t0 = rbT(s, 0), t1 = rbT(s, nPts - 1);`
  + `    if (t0 < xFirst) xFirst = t0; if (t1 > xLast) xLast = t1;`
  + `   } else {`
  + `    for (let k = 0; k < nPts; k += 1) { const ptT = rbT(s, k); if (ptT > xLast) xLast = ptT; if (ptT < xFirst) xFirst = ptT; }`
  + `   }`
  + `  }`
  + ` }`
  + ` if (!Number.isFinite(xLast)) { xLast = 0; xFirst = 0; }`
  + ` const x0 = xFirst < xLast - G.windowMs ? xLast - G.windowMs : xFirst;`
  + ` const spanX = (xLast - x0) || 1;`
  + ` if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0; hi = 1; }`
  + ` if (hi === lo) { const pad = Math.max(Math.abs(lo) * 0.1, 1e-6); lo -= pad; hi += pad; }`
  + ` const effLo = G.yLocked ? G.yLockMin : lo;`
  + ` const effHi = G.yLocked ? G.yLockMax : hi;`
  + ` const step = niceStep((effHi - effLo) || 1, 5);`
  + ` const yMin = G.yLocked ? G.yLockMin : Math.floor(effLo / step) * step;`
  + ` const yMax = G.yLocked ? G.yLockMax : Math.ceil(effHi / step) * step;`
  + ` G.lastYMin = yMin; G.lastYMax = yMax;`
  + ` const ySpan = (yMax - yMin) || 1;`
  + ` const yOf = (v) => plotBottom - ((v - yMin) / ySpan) * plotH;`
  + ` const xOf = (t) => plotLeft + ((t - x0) / spanX) * plotW;`
  // Subtle minor vertical & horizontal grid subdivisions for scope readability.
  + ` ctx.lineWidth = 1;`
  + ` ctx.strokeStyle = GRID_MINOR;`
  + ` for (let k = 1; k < 16; k += 1) {`
  + `  if (k % 4 === 0) continue;`
  + `  const mx = Math.round(plotLeft + (plotW * k) / 16) + 0.5;`
  + `  ctx.beginPath(); ctx.moveTo(mx, plotTop); ctx.lineTo(mx, plotBottom); ctx.stroke();`
  + ` }`
  + ` ctx.strokeStyle = GRID;`
  + ` for (let k = 0; k <= 4; k += 1) {`
  + `  const gx = Math.round(plotLeft + (plotW * k) / 4) + 0.5;`
  + `  ctx.beginPath(); ctx.moveTo(gx, plotTop); ctx.lineTo(gx, plotBottom); ctx.stroke();`
  + ` }`
  // A CSS variable is not valid in ctx.font and would be dropped silently, so
  // the tick labels ask for a concrete monospace stack instead.
  + ` ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';`
  + ` ctx.textBaseline = 'middle';`
  + ` ctx.fillStyle = AXIS_TEXT;`
  + ` ctx.textAlign = 'right';`
  + ` const first = Math.ceil(yMin / step - 1e-9) * step;`
  + ` for (let v = first, n = 0; v <= yMax + step * 1e-9 && n < 24; v += step, n += 1) {`
  + `  const y = Math.round(yOf(v)) + 0.5;`
  + `  ctx.strokeStyle = GRID;`
  + `  ctx.beginPath(); ctx.moveTo(plotLeft, y); ctx.lineTo(plotRight, y); ctx.stroke();`
  + `  ctx.fillText(fmtTick(v, step), plotLeft - 6, y);`
  + `  const midV = v + step * 0.5;`
  + `  if (midV < yMax - step * 1e-9) {`
  + `   const my = Math.round(yOf(midV)) + 0.5;`
  + `   ctx.strokeStyle = GRID_MINOR;`
  + `   ctx.beginPath(); ctx.moveTo(plotLeft, my); ctx.lineTo(plotRight, my); ctx.stroke();`
  + `  }`
  + ` }`
  + ` ctx.textAlign = 'left';`
  + ` const spanSec = spanX / 1000;`
  + ` for (let k = 0; k <= 4; k += 1) {`
  + `  const x = plotLeft + (plotW * k) / 4;`
  + `  const back = (xLast - (x0 + (spanX * k) / 4)) / 1000;`
  + `  ctx.fillText(back === 0 ? '0.0s' : '-' + back.toFixed(spanSec < 2 ? 2 : 1) + 's', clamp(x - 10, plotLeft, plotRight - 34), plotBottom + 13);`
  + ` }`
  + ` if (yMin < 0 && yMax > 0) {`
  + `  const y0 = Math.round(yOf(0)) + 0.5;`
  + `  ctx.save();`
  + `  ctx.strokeStyle = AXIS_TEXT;`
  + `  ctx.globalAlpha = 0.55;`
  + `  ctx.lineWidth = 1.25;`
  + `  if (ctx.setLineDash) ctx.setLineDash([5, 4]);`
  + `  ctx.beginPath(); ctx.moveTo(plotLeft, y0); ctx.lineTo(plotRight, y0); ctx.stroke();`
  + `  ctx.restore();`
  + ` }`
  + ` const spot = activeSpotlight();`
  + ` for (let i = 0; i < nums.length; i += 1) {`
  + `  const s = nums[i];`
  + `  if (!s.hasRange || s.len === 0) continue;`
  + `  let k = s.mono ? lowerBound(s, x0) : 0;`
  + `  const count = s.len - k;`
  + `  if (count < 1) continue;`
  + `  const dimmed = spot !== null && spot !== s.name;`
  + `  const focused = spot !== null && spot === s.name;`
  + `  ctx.save();`
  + `  ctx.beginPath(); ctx.rect(plotLeft, plotTop, plotW, plotH); ctx.clip();`
  + `  if (dimmed) ctx.globalAlpha = 0.22;`
  + `  ctx.strokeStyle = s.color;`
  + `  ctx.lineWidth = focused ? 2.4 : 1.75;`
  + `  ctx.lineJoin = 'round';`
  + `  ctx.lineCap = 'round';`
  + `  ctx.beginPath();`
  + `  let started = false;`
  + `  let drawnPts = 0, singleX = 0, singleY = 0;`
  + `  if (!s.mono || count <= plotW * 2) {`
  + `   for (; k < s.len; k += 1) {`
  + `    const ptT = rbT(s, k);`
  + `    if (!s.mono && ptT < x0) continue;`
  + `    const x = xOf(ptT), y = yOf(rbV(s, k));`
  + `    if (!started) { ctx.moveTo(x, y); started = true; singleX = x; singleY = y; } else ctx.lineTo(x, y);`
  + `    drawnPts += 1;`
  + `   }`
  + `  } else {`
  + `   const buckets = Math.max(64, Math.floor(plotW));`
  + `   const stepIdx = count / buckets;`
  + `   for (let b = 0; b < buckets; b += 1) {`
  + `    const bStart = k + Math.floor(b * stepIdx);`
  + `    const bEnd = Math.min(s.len, k + Math.floor((b + 1) * stepIdx));`
  + `    if (bStart >= bEnd) continue;`
  + `    let minIdx = bStart, maxIdx = bStart;`
  + `    let minV = rbV(s, bStart), maxV = minV;`
  + `    for (let j = bStart + 1; j < bEnd; j += 1) {`
  + `     const vj = rbV(s, j);`
  + `     if (vj < minV) { minV = vj; minIdx = j; }`
  + `     if (vj > maxV) { maxV = vj; maxIdx = j; }`
  + `    }`
  + `    const tMin = rbT(s, minIdx), tMax = rbT(s, maxIdx);`
  + `    const iA = tMin <= tMax ? minIdx : maxIdx;`
  + `    const iB = tMin <= tMax ? maxIdx : minIdx;`
  + `    const xA = xOf(rbT(s, iA)), yA = yOf(rbV(s, iA));`
  + `    if (!started) { ctx.moveTo(xA, yA); started = true; } else ctx.lineTo(xA, yA);`
  + `    drawnPts += 1;`
  + `    if (iB !== iA) { ctx.lineTo(xOf(rbT(s, iB)), yOf(rbV(s, iB))); drawnPts += 1; }`
  + `   }`
  + `   if (started) { const lastI = s.len - 1; ctx.lineTo(xOf(rbT(s, lastI)), yOf(rbV(s, lastI))); drawnPts += 1; }`
  + `  }`
  + `  if (started) {`
  + `   ctx.stroke();`
  + `   if (drawnPts === 1 && ctx.arc && ctx.fill) {`
  + `    ctx.fillStyle = s.color;`
  + `    ctx.beginPath(); ctx.arc(singleX, singleY, 3, 0, Math.PI * 2); ctx.fill();`
  + `   }`
  + `  }`
  + `  ctx.restore();`
  + ` }`
  // Enum series get their own lane under the numeric plot: a step line keyed to
  // the enumerator ordinal with the current name written at the right edge.
  + ` for (let i = 0; i < laneN; i += 1) {`
  + `  const s = enums[i];`
  + `  const top = plotBottom + 6 + i * LANE_H;`
  + `  const bot = top + LANE_H - 4;`
  + `  const en = (s.meta && Array.isArray(s.meta.enumerators)) ? s.meta.enumerators : [];`
  + `  const ordMax = Math.max(1, en.length - 1);`
  + `  const yOrd = (v) => (v < 0 ? bot : bot - (v / ordMax) * (bot - top));`
  + `  ctx.fillStyle = GRID;`
  + `  ctx.fillRect(plotLeft, Math.round(bot) + 0.5, plotW, 1);`
  + `  const eDim = spot !== null && spot !== s.name;`
  + `  ctx.save();`
  + `  if (eDim) ctx.globalAlpha = 0.22;`
  + `  ctx.beginPath(); ctx.rect(plotLeft, top, plotW, bot - top); ctx.clip();`
  + `  ctx.strokeStyle = s.color;`
  + `  ctx.lineWidth = (spot !== null && spot === s.name) ? 2.4 : 1.75;`
  + `  ctx.beginPath();`
  + `  let py = null, started = false;`
  + `  const eBound = s.mono ? lowerBound(s, x0) : 0;`
  + `  const eStart = s.mono ? Math.max(0, eBound - 1) : 0;`
  + `  for (let k = eStart; k < s.len; k += 1) {`
  + `   const ptT = rbT(s, k);`
  + `   if (!s.mono && ptT < x0) continue;`
  + `   const x = ptT < x0 ? plotLeft : xOf(ptT);`
  + `   const y = clamp(yOrd(rbV(s, k)), top, bot);`
  + `   if (!started) { ctx.moveTo(x, y); started = true; py = y; }`
  + `   else if (y !== py) { ctx.lineTo(x, py); ctx.lineTo(x, y); py = y; }`
  + `  }`
  + `  if (started && py !== null) { ctx.lineTo(plotRight, py); ctx.stroke(); }`
  + `  ctx.restore();`
  + `  ctx.textAlign = 'right';`
  + `  ctx.fillStyle = s.color;`
  + `  ctx.fillText(s.lastLabel, plotRight, top + 6, plotW * 0.4);`
  + `  ctx.textAlign = 'left';`
  + ` }`
  + ` if (G.hoverX !== null && G.hoverX >= plotLeft && G.hoverX <= plotRight && vis.length > 0 && spanX > 0) {`
  + `  const hx = Math.round(G.hoverX) + 0.5;`
  + `  const crossBot = laneN ? (plotBottom + 6 + laneN * LANE_H - 4) : plotBottom;`
  + `  ctx.save();`
  + `  ctx.strokeStyle = AXIS_TEXT;`
  + `  ctx.globalAlpha = 0.5;`
  + `  ctx.lineWidth = 1;`
  + `  if (ctx.setLineDash) ctx.setLineDash([3, 3]);`
  + `  ctx.beginPath(); ctx.moveTo(hx, plotTop); ctx.lineTo(hx, crossBot); ctx.stroke();`
  + `  if (ctx.setLineDash) ctx.setLineDash([]);`
  + `  ctx.globalAlpha = 1;`
  + `  const ht = x0 + ((G.hoverX - plotLeft) / plotW) * spanX;`
  + `  const backSec = Math.max(0, (xLast - ht) / 1000);`
  + `  const tipLines = ['t = -' + backSec.toFixed(2) + 's'];`
  + `  const tipColors = [AXIS_TEXT];`
  + `  for (let i = 0; i < nums.length && tipLines.length < 12; i += 1) {`
  + `   const s = nums[i];`
  + `   const ni = nearestIdxInWindow(s, ht, x0);`
  + `   if (ni < 0) continue;`
  + `   const ptT = rbT(s, ni), ptV = rbV(s, ni);`
  + `   const px = xOf(ptT), py = clamp(yOf(ptV), plotTop, plotBottom);`
  + `   ctx.fillStyle = s.color;`
  + `   if (ctx.arc && ctx.fill && ptT >= x0) { ctx.beginPath(); ctx.arc(px, py, 3.5, 0, Math.PI * 2); ctx.fill(); }`
  + `   tipLines.push(s.label + ': ' + fmtValue(ptV, s.kind) + '  (avg ' + fmtValue(s.avg, s.kind) + ', \\u0394 ' + fmtValue(s.max - s.min, s.kind) + ')');`
  + `   tipColors.push(s.color);`
  + `  }`
  + `  for (let i = 0; i < enums.length && tipLines.length < 12; i += 1) {`
  + `   const s = enums[i];`
  + `   const ni = nearestIdxInWindow(s, ht, x0);`
  + `   if (ni < 0) continue;`
  + `   tipLines.push(s.label + ': ' + enumLabel(s, rbV(s, ni)));`
  + `   tipColors.push(s.color);`
  + `  }`
  + `  const boxW = Math.min(plotW - 12, 336);`
  + `  const boxH = tipLines.length * 16 + 12;`
  + `  const boxX = (hx + 12 + boxW <= plotRight) ? hx + 12 : Math.max(plotLeft + 4, hx - 12 - boxW);`
  + `  const boxY = plotTop + 8;`
  + `  ctx.fillStyle = TIP_BG;`
  + `  ctx.strokeStyle = TIP_BORDER;`
  + `  ctx.lineWidth = 1;`
  + `  if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(boxX, boxY, boxW, boxH, 8); ctx.fill(); ctx.stroke(); }`
  + `  else { ctx.fillRect(boxX, boxY, boxW, boxH); if (ctx.strokeRect) ctx.strokeRect(boxX + 0.5, boxY + 0.5, boxW, boxH); }`
  + `  ctx.textAlign = 'left';`
  + `  for (let i = 0; i < tipLines.length; i += 1) {`
  + `   if (i > 0 && ctx.arc && ctx.fill) {`
  + `    ctx.fillStyle = tipColors[i];`
  + `    ctx.beginPath(); ctx.arc(boxX + 12, boxY + 14 + i * 16, 3, 0, Math.PI * 2); ctx.fill();`
  + `   }`
  + `   ctx.fillStyle = i === 0 ? AXIS_TEXT : tipColors[i];`
  + `   ctx.fillText(tipLines[i], boxX + (i === 0 ? 10 : 20), boxY + 14 + i * 16, boxW - 26);`
  + `  }`
  + `  ctx.restore();`
  + ` }`
  + ` if (G.frozen) {`
  + `  const badge = '\\u23f8 一時停止中 — Space で再開';`
  + `  ctx.save();`
  + `  ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';`
  + `  const tw = ctx.measureText ? ctx.measureText(badge).width : badge.length * 9;`
  + `  const bw = tw + 22, bh = 24;`
  + `  const bx = plotLeft + (plotW - bw) / 2, by = plotTop + 8;`
  + `  ctx.fillStyle = BADGE_BG;`
  + `  ctx.strokeStyle = TIP_BORDER;`
  + `  ctx.lineWidth = 1.25;`
  + `  if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 12); ctx.fill(); ctx.stroke(); }`
  + `  else { ctx.fillRect(bx, by, bw, bh); if (ctx.strokeRect) ctx.strokeRect(bx + 0.5, by + 0.5, bw, bh); }`
  + `  ctx.fillStyle = BADGE_FG;`
  + `  ctx.textAlign = 'center';`
  + `  ctx.textBaseline = 'middle';`
  + `  ctx.fillText(badge, bx + bw / 2, by + bh / 2);`
  + `  ctx.restore();`
  + ` }`
  + ` if (vis.length === 0) {`
  + `  ctx.fillStyle = AXIS_TEXT;`
  + `  ctx.textAlign = 'center';`
  + `  ctx.fillText('系列未選択', plotLeft + plotW / 2, plotTop + plotH / 2 - 10);`
  + `  ctx.save();`
  + `  ctx.globalAlpha = 0.65;`
  + `  ctx.fillText('+ 追加 から監視する変数を選択', plotLeft + plotW / 2, plotTop + plotH / 2 + 12);`
  + `  ctx.restore();`
  + `  ctx.textAlign = 'left';`
  + ` }`
  + ` paintStatus(vis);`
  + `}`
  // The enum lane separator above stays GRID: it is a 1px plot line like the
  // grid, and its label is drawn in the series colour just above it.
  + `function paintStatus(vis) {`
  + ` const list = Array.isArray(vis) ? vis : visible();`
  + ` const vc = list.length;`
  + ` if (statusBox) {`
  + `  const next = '系列 ' + G.order.length + ' / 表示 ' + vc + ' / 保持上限 ' + MAX_POINTS + '点';`
  + `  if (statusBox.textContent !== next) statusBox.textContent = next;`
  + ` }`
  + ` if (telemBox && telemText) {`
  + `  const hz = estimateHz(list);`
  + `  const state = G.frozen ? 'paused' : (hz > 0 ? 'live' : 'idle');`
  + `  if (telemBox.getAttribute('data-state') !== state) telemBox.setAttribute('data-state', state);`
  + `  const tNext = (G.frozen ? 'HOLD' : (hz > 0 ? hz + ' Hz' : 'IDLE')) + ' · CH ' + vc + '/' + G.order.length;`
  + `  if (telemText.textContent !== tNext) telemText.textContent = tNext;`
  + ` }`
  + `}`
  + `function fail(msg) { if (errBox) { errBox.textContent = msg; errBox.className = 'err msg'; } }`
  + `function note(msg) { if (noteBox) { noteBox.textContent = msg; noteBox.className = 'note msg'; } }`
  + `function clearErr() { if (errBox) { errBox.textContent = ''; errBox.className = 'err msg'; } }`
  // One timer per poll period, coalescing every batch that lands inside it.
  // A rAF-driven repaint would cap the table at the display refresh, so the
  // readout is on its own clock: 100Hz values on a 60Hz screen.
  + `function scheduleReadout() {`
  + ` if (G.readoutQueued || document.hidden) return;`
  + ` G.readoutQueued = 1;`
  + ` if (typeof setTimeout !== 'function') { runReadout(); return; }`
  + ` setTimeout(runReadout, READOUT_MS);`
  + `}`
  + `function runReadout() {`
  + ` G.readoutQueued = 0;`
  + ` if (document.hidden) return;`
  + ` paintReadout();`
  + `}`
  + `function setCell(cell, next) {`
  + ` if (cell.nodeType === 1) { if (cell.textContent !== next) cell.textContent = next; }`
  + ` else { cell.textContent = next; }`
  + `}`
  + `function paintReadout() {`
  + ` let shared = '', mixed = false;`
  + ` for (let i = 0; i < G.order.length; i += 1) {`
  + `  const s = G.series.get(G.order[i]);`
  + `  const u = !s.meta ? '型不明' : (s.kind === 'enum' ? 'enum' : (s.kind === 'string' ? 'string' : (s.kind === 'bitfield' ? 'bit' : unitOf(s.name))));`
  + `  if (s.meta && s.kind !== 'enum' && s.kind !== 'string' && u !== '') { if (shared === '') shared = u; else if (shared !== u) mixed = true; }`
  + `  if (!s.row) continue;`
  + `  ensureRange(s);`
  + `  const numeric = s.kind !== 'enum' && s.kind !== 'string' && s.hasRange;`
  + `  setCell(s.row.last, s.lastLabel === '' ? '-' : s.lastLabel);`
  + `  setCell(s.row.min, numeric ? fmtValue(s.min, s.kind) : '-');`
  + `  setCell(s.row.max, numeric ? fmtValue(s.max, s.kind) : '-');`
  + `  setCell(s.row.avg, numeric ? fmtValue(s.avg, s.kind) : '-');`
  + `  setCell(s.row.delta, numeric ? fmtValue(s.max - s.min, s.kind) : '-');`
  + `  setCell(s.row.unit, u);`
  + `  if (s.row.tr) {`
  + `   const tip = numeric`
  + `    ? (s.name + '  AVG: ' + fmtValue(s.avg, s.kind) + '  \\u0394: ' + fmtValue(s.max - s.min, s.kind) + '  (' + s.len + '点)')`
  + `    : s.name;`
  + `   if (s.row.tr.title !== tip) s.row.tr.title = tip;`
  + `  }`
  + ` }`
  + ` const nextUnit = mixed ? '(単位混在)' : shared;`
  + ` if (unitBox && unitBox.textContent !== nextUnit) unitBox.textContent = nextUnit;`
  + `}`
  + `function syncSpotlightAttrs() {`
  + ` const spot = activeSpotlight();`
  + ` for (let i = 0; i < G.order.length; i += 1) {`
  + `  const s = G.series.get(G.order[i]);`
  + `  if (s && s.row && s.row.tr) s.row.tr.setAttribute('data-spotlight', spot === s.name ? 'true' : (spot ? 'dim' : 'false'));`
  + ` }`
  + `}`
  + `function toggle(name) {`
  + ` const s = G.series.get(name);`
  + ` if (!s) return;`
  + ` s.visible = !s.visible;`
  + ` if (s.li) s.li.setAttribute('data-visible', s.visible ? 'true' : 'false');`
  + ` if (!s.visible && G.spotlight === name) { G.spotlight = null; syncSpotlightAttrs(); }`
  + ` if (!s.visible && G.hoverSpotlight === name) { G.hoverSpotlight = null; syncSpotlightAttrs(); }`
  + ` schedule();`
  + `}`
  + `function toggleSpotlight(name) {`
  + ` const s = G.series.get(name);`
  + ` if (!s || !s.visible) return;`
  + ` G.spotlight = G.spotlight === name ? null : name;`
  + ` syncSpotlightAttrs();`
  + ` schedule();`
  + `}`
  + `function clearSpotlight() {`
  + ` if (G.spotlight === null && G.hoverSpotlight === null && G.hoverX === null) return;`
  + ` G.spotlight = null;`
  + ` G.hoverSpotlight = null;`
  + ` G.hoverX = null;`
  + ` syncSpotlightAttrs();`
  + ` schedule();`
  + `}`
  + `function dropSeries(names) {`
  + ` for (let i = 0; i < names.length; i += 1) G.series.delete(names[i]);`
  + ` G.order = G.order.filter((n) => G.series.has(n));`
  + ` if (G.spotlight && !G.series.has(G.spotlight)) G.spotlight = null;`
  + ` if (G.hoverSpotlight && !G.series.has(G.hoverSpotlight)) G.hoverSpotlight = null;`
  + `}`
  + `function rebuild() {`
  + ` const labels = computeDisplayLabels(G.order);`
  + ` legend.textContent = '';`
  + ` for (let i = 0; i < G.order.length; i += 1) {`
  + `  const s = G.series.get(G.order[i]);`
  + `  s.label = labels.get(s.name) || s.name;`
  + `  const li = mk('li');`
  + `  li.setAttribute('data-name', s.name);`
  + `  li.setAttribute('data-visible', s.visible ? 'true' : 'false');`
  + `  li.setAttribute('data-kind', s.kind);`
  + `  const sw = mk('span'); sw.className = 'sw'; sw.style.background = s.color;`
  + `  const nm = mk('span'); nm.className = 'nm'; nm.textContent = s.label; nm.title = s.name;`
  + `  const x = mk('button'); x.textContent = '\\u00d7'; x.title = s.name + ' を削除';`
  + `  x.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); remove(s.name); });`
  + `  li.appendChild(sw); li.appendChild(nm); li.appendChild(x);`
  + `  li.addEventListener('click', () => toggle(s.name));`
  + `  li.addEventListener('mouseenter', () => { if (s.visible && G.spotlight === null) { G.hoverSpotlight = s.name; syncSpotlightAttrs(); schedule(); } });`
  + `  li.addEventListener('mouseleave', () => { if (G.hoverSpotlight === s.name) { G.hoverSpotlight = null; syncSpotlightAttrs(); schedule(); } });`
  + `  legend.appendChild(li);`
  + `  s.li = li;`
  + ` }`
  + ` const stale = Array.prototype.slice.call(readoutBody.children).filter((el) => el.dataset && el.dataset.gen === '1');`
  + ` for (let i = 0; i < stale.length; i += 1) readoutBody.removeChild(stale[i]);`
  + ` const spot = activeSpotlight();`
  + ` for (let i = 0; i < G.order.length; i += 1) {`
  + `  const s = G.series.get(G.order[i]);`
  + `  const tr = mk('tr');`
  + `  tr.dataset.gen = '1';`
  + `  tr.setAttribute('data-name', s.name);`
  + `  tr.setAttribute('data-spotlight', spot === s.name ? 'true' : (spot ? 'dim' : 'false'));`
  + `  tr.addEventListener('click', () => toggleSpotlight(s.name));`
  + `  const cells = { tr: tr };`
  + `  const put = (key, cls, text) => { const td = mk('td'); td.className = cls; td.textContent = text; tr.appendChild(td); cells[key] = td; };`
  + `  put('n', 'n', s.label);`
  + `  if (cells.n) { cells.n.title = s.name; if (cells.n.style) cells.n.style.boxShadow = 'inset 3px 0 0 ' + s.color; }`
  + `  put('last', 'v curr', '-');`
  + `  put('min', 'v', '-');`
  + `  put('max', 'v', '-');`
  + `  put('avg', 'v', '-');`
  + `  put('delta', 'v', '-');`
  + `  put('unit', 'u', '');`
  + `  readoutBody.appendChild(tr);`
  + `  s.row = cells;`
  + ` }`
  + ` paintReadout();`
  + `}`
  + `function refreshKind(name) {`
  + ` const s = G.series.get(name);`
  + ` if (!s) return;`
  + ` s.meta = G.types.get(name) || null;`
  + ` s.kind = kindOf(s.meta);`
  + ` if (s.li) s.li.setAttribute('data-kind', s.kind);`
  + `}`
  // A trailing segment typed in the picker (`drive_target_radps[0]`) back to
  // the full paths it names. Exact full paths never reach here: the caller
  // checks those first, so this is only the segment-completion half.
  + `function expandSegment(name) {`
  + ` const keys = Array.from(G.types.keys());`
  + ` const cands = npCandidates(keys);`
  + ` const full = [];`
  + ` for (let i = 0; i < cands.length; i += 1) if (npLastSegment(cands[i]) === name) full.push(cands[i]);`
  + ` const out = [];`
  + ` const seen = Object.create(null);`
  + ` const take = (v) => { if (!seen[v]) { seen[v] = true; out.push(v); } };`
  + ` for (let i = 0; i < full.length; i += 1) {`
  + `  if (G.types.has(full[i])) { take(full[i]); continue; }`
  + `  const kids = npDescendantsOf(full[i], keys);`
  + `  for (let k = 0; k < kids.length; k += 1) take(kids[k]);`
  + ` }`
  + ` return out;`
  + `}`
  + `function onTypes(m) {`
  + ` const idx = m.index;`
  + ` if (idx && typeof idx === 'object') {`
  + `  const next = new Map();`
  + `  const keys = Object.keys(idx);`
  + `  for (let i = 0; i < keys.length; i += 1) next.set(keys[i], idx[keys[i]]);`
  + `  G.types = next;`
  + ` }`
  + ` for (let i = 0; i < G.order.length; i += 1) refreshKind(G.order[i]);`
  + ` rebuild();`
  + ` schedule();`
  + `}`
  + `function onSeries(m) {`
  + ` const arr = m.series;`
  + ` if (!Array.isArray(arr)) return;`
  // Membership is the host's call, empty list included: this panel is seeded
  // from the same list, so "empty" can only mean "the host has none left"
  // (e.g. the last series was removed from the sidebar). Ignoring it would
  // leave a line on screen that the user just deleted.
  + ` const keep = Object.create(null);`
  + ` for (let i = 0; i < arr.length; i += 1) {`
  + `  const d = arr[i];`
  + `  if (!d || typeof d.name !== 'string' || d.name === '') continue;`
  + `  const fresh = !G.series.has(d.name);`
  + `  const s = seriesFor(d.name);`
  + `  if (isValidColor(d.color)) { s.color = d.color.trim(); s.customColor = true; }`
  // visible is honoured on first sight only: the host echoes visible:true for
  // every series on every change, and re-applying it would undo a local toggle.
  + `  if (fresh && typeof d.visible === 'boolean') s.visible = d.visible;`
  + `  keep[d.name] = true;`
  + ` }`
  + ` dropSeries(G.order.filter((n) => !keep[n]));`
  + ` rebuild();`
  + ` schedule();`
  + `}`
  // The series picker is the host's QuickPick (var-pick), exactly like the
  // variable-monitor tab: the in-page datalist rendered at odd offsets and its
  // option list could not express what a group name expands to.
  + `function pickVars() {`
  + ` const query = picker ? String(picker.value === undefined || picker.value === null ? '' : picker.value) : '';`
  + ` vscode.postMessage({ kind: 'var-pick', query: query.trim() });`
  + `}`
  + `function remove(raw) {`
  + ` const name = String(raw === undefined || raw === null ? '' : raw).trim();`
  + ` if (name === '') { fail('系列名が空です'); return; }`
  + ` let hit = G.order.filter((n) => npIsUnder(n, name));`
  + ` if (hit.length === 0) {`
  + `  const seg = expandSegment(name);`
  + `  if (seg.length > 0) hit = G.order.filter((n) => { for (let i = 0; i < seg.length; i += 1) if (npIsUnder(n, seg[i])) return true; return false; });`
  + ` }`
  + ` if (hit.length === 0) { fail('未登録の系列: ' + name); return; }`
  + ` dropSeries(hit);`
  + ` rebuild();`
  + ` schedule();`
  + ` for (let i = 0; i < hit.length; i += 1) vscode.postMessage({ kind: 'graph-remove', name: hit[i] });`
  + ` clearErr();`
  + `}`
  + `function removeAll() {`
  + ` if (G.order.length === 0) { note('削除する系列がありません'); return; }`
  + ` const hit = G.order.slice();`
  + ` dropSeries(hit);`
  + ` rebuild();`
  + ` schedule();`
  + ` for (let i = 0; i < hit.length; i += 1) vscode.postMessage({ kind: 'graph-remove', name: hit[i] });`
  + ` note(hit.length + ' 件の系列を削除しました');`
  + ` clearErr();`
  + `}`
  + `function clearBuffer() {`
  + ` for (let i = 0; i < G.order.length; i += 1) {`
  + `  const s = G.series.get(G.order[i]);`
  + `  if (s) rbClear(s);`
  + ` }`
  + ` paintReadout();`
  + ` schedule();`
  + ` note('波形バッファをクリアしました');`
  + `}`
  // The host owns the archive and the save dialog; the panel only asks.
  + `function downloadCsv() {`
  + ` vscode.postMessage({ kind: 'graph-download-csv' });`
  + ` note('CSV書き出しを要求しました');`
  + `}`
  + `function syncWindowPills(ms) {`
  + ` if (winSel) winSel.value = String(ms);`
  + ` const btns = qa('[data-window-ms]');`
  + ` for (let i = 0; i < btns.length; i += 1) {`
  + `  const b = btns[i];`
  + `  const active = Number(b.getAttribute('data-window-ms')) === ms;`
  + `  b.className = active ? 'active' : '';`
  + `  b.setAttribute('aria-pressed', active ? 'true' : 'false');`
  + ` }`
  + `}`
  + `function setWindow(ms) {`
  + ` if (!(ms > 0)) return;`
  + ` G.windowMs = ms;`
  + ` syncWindowPills(ms);`
  + ` for (let i = 0; i < G.order.length; i += 1) {`
  + `  const s = G.series.get(G.order[i]);`
  + `  s.dirty = true;`
  + `  if (s.len > 0) {`
  + `   const cutoff = rbT(s, s.len - 1) - ms;`
  + `   let cut = 0;`
  + `   if (s.mono) { cut = lowerBound(s, cutoff); }`
  + `   else { while (cut < s.len && rbT(s, cut) < cutoff) cut += 1; }`
  + `   rbDrop(s, cut);`
  + `  }`
  + ` }`
  // Pruning to the window changed every min/max, so the table owes a repaint.
  + ` scheduleReadout();`
  + ` schedule();`
  + `}`
  + `function schedule() {`
  + ` if (G.queued || document.hidden) return;`
  + ` G.queued = 1;`
  + ` if (typeof requestAnimationFrame === 'function') requestAnimationFrame(frame);`
  + ` else frame();`
  + `}`
  + `function frame() { G.queued = 0; draw(); }`
  + `window.addEventListener('message', (e) => {`
  + ` const m = (e && e.data) || {};`
  + ` const k = m.kind;`
  // The host forwards only the plotted series (GraphPanelProvider.pushSamples
  // filters), so any other name that still arrives is ignored by ingest().
  + ` if (k === 'live-sample' && Array.isArray(m.samples)) {`
  + `  if (G.frozen) return;`
  + `  for (let i = 0; i < m.samples.length; i += 1) ingest(m.samples[i]);`
  + `  scheduleReadout();`
  + `  schedule();`
  + ` }`
  + ` else if (k === 'live-types') onTypes(m);`
  + ` else if (k === 'graph-series') onSeries(m);`
  + `});`
  + `window.addEventListener('resize', schedule);`
  + `if (typeof document.addEventListener === 'function') {`
  + ` document.addEventListener('visibilitychange', () => { if (!document.hidden) { scheduleReadout(); schedule(); } });`
  + `}`
  // VS Code switches themes by updating body classes (vscode-light / vscode-dark /
  // vscode-high-contrast) and CSS custom properties, not prefers-color-scheme.
  + `if (typeof MutationObserver === 'function' && document.body) {`
  + ` try {`
  + `  new MutationObserver(() => { resolveAxisText(); rebuild(); schedule(); }).observe(document.body, { attributes: true, attributeFilter: ['class'] });`
  + ` } catch (e) { /* keep the boot-time value */ }`
  + `}`
  + `if (typeof ResizeObserver === 'function' && wrap) { new ResizeObserver(schedule).observe(wrap); }`
  + `q('[data-testid="graph-add"]').addEventListener('click', () => pickVars());`
  + `q('[data-testid="graph-remove"]').addEventListener('click', () => remove(picker ? picker.value : ''));`
  + `q('[data-testid="graph-clear"]').addEventListener('click', removeAll);`
  + `const clearBufBtn = q('[data-testid="graph-clear-buffer"]');`
  + `if (clearBufBtn) clearBufBtn.addEventListener('click', clearBuffer);`
  + `q('[data-testid="graph-download-csv"]').addEventListener('click', downloadCsv);`
  + `if (winPills && typeof winPills.addEventListener === 'function') {`
  + ` winPills.addEventListener('click', (e) => {`
  + `  const t = e && e.target && typeof e.target.getAttribute === 'function' ? e.target : null;`
  + `  if (!t) return;`
  + `  const ms = parseInt(String(t.getAttribute('data-window-ms') || ''), 10);`
  + `  if (ms > 0) setWindow(ms);`
  + ` });`
  + `}`
  + `G.frozen = false; G.hoverX = null; G.yLocked = false; G.yLockMin = 0; G.yLockMax = 1; G.lastYMin = 0; G.lastYMax = 1;`
  + `const freezeBtn = q('[data-testid="graph-freeze"]');`
  + `const freezeLbl = q('[data-testid="graph-freeze-label"]');`
  + `const toggleFreeze = () => { G.frozen = !G.frozen; if (freezeLbl) freezeLbl.textContent = G.frozen ? '再開' : '一時停止'; else if (freezeBtn) freezeBtn.textContent = G.frozen ? '再開' : '一時停止'; if (freezeBtn) freezeBtn.className = G.frozen ? 'warn active' : 'warn'; note(G.frozen ? '波形を一時停止中 (Spaceで再開)' : '波形を再開しました'); schedule(); };`
  + `if (freezeBtn) freezeBtn.addEventListener('click', toggleFreeze);`
  + `const yLockBtn = q('[data-testid="graph-ylock"]');`
  + `const yLockLbl = q('[data-testid="graph-ylock-label"]');`
  + `const toggleYLock = () => { G.yLocked = !G.yLocked; if (G.yLocked) { G.yLockMin = G.lastYMin; G.yLockMax = G.lastYMax > G.lastYMin ? G.lastYMax : G.lastYMin + 1; } if (yLockLbl) yLockLbl.textContent = G.yLocked ? 'Y軸: 固定' : 'Y軸: 自動'; else if (yLockBtn) yLockBtn.textContent = G.yLocked ? 'Y軸: 固定' : 'Y軸: 自動'; if (yLockBtn) yLockBtn.className = G.yLocked ? 'active' : ''; note(G.yLocked ? 'Y軸スケールを固定しました' : 'Y軸オートスケールに戻しました'); schedule(); };`
  + `if (yLockBtn) yLockBtn.addEventListener('click', toggleYLock);`
  + `if (typeof window.addEventListener === 'function') {`
  + ` window.addEventListener('keydown', (e) => {`
  + `  if (!e || e.ctrlKey || e.metaKey || e.altKey) return;`
  + `  const tag = e.target && e.target.tagName ? String(e.target.tagName).toUpperCase() : '';`
  + `  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;`
  + `  if (e.key === ' ') { if (tag === 'BUTTON') return; if (e.preventDefault) e.preventDefault(); toggleFreeze(); }`
  + `  else if (e.key === 'y' || e.key === 'Y') { toggleYLock(); }`
  + `  else if (e.key === 'c' || e.key === 'C') { clearBuffer(); }`
  + `  else if (e.key === 'Escape') { clearSpotlight(); }`
  + `  else if (e.key >= '1' && e.key <= '5') { const ms = WINDOWS[parseInt(e.key, 10) - 1]; if (ms) setWindow(ms); }`
  + ` });`
  + `}`
  + `if (canvas && typeof canvas.addEventListener === 'function') {`
  + ` canvas.addEventListener('mousemove', (e) => { const r = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null; if (!r || !e) return; G.hoverX = e.clientX - r.left - (canvas.clientLeft || 0); schedule(); });`
  + ` canvas.addEventListener('mouseleave', () => { if (G.hoverX !== null) { G.hoverX = null; schedule(); } });`
  + ` canvas.addEventListener('wheel', (e) => { if (!e) return; if (e.preventDefault) e.preventDefault(); let cur = WINDOWS.indexOf(G.windowMs); if (cur < 0) cur = 2; const dir = e.deltaY > 0 ? 1 : (e.deltaY < 0 ? -1 : 0); if (dir === 0) return; const nextIdx = clamp(cur + dir, 0, WINDOWS.length - 1); if (nextIdx === cur) return; setWindow(WINDOWS[nextIdx]); }, { passive: false });`
  + `}`
  + `if (picker) picker.addEventListener('keydown', (e) => { if (e && e.key === 'Enter') pickVars(); });`
  + `if (winSel) winSel.addEventListener('change', () => setWindow(parseInt(winSel.value, 10)));`
  + `resolveAxisText();`
  + `if (Array.isArray(__SEED)) for (let i = 0; i < __SEED.length; i += 1) seriesFor(String(__SEED[i]));`
  + `rebuild();`
  + `schedule();`;

/** Self-contained document for a webview opened in the editor area. */
export function graphPanelHtml(
  selected: readonly string[] = [],
  nonce: string = randomBytes(16).toString("base64"),
): string {
  const safeNonce = nonce.replace(/[^A-Za-z0-9+/=_-]/g, "");
  // The seed is interpolated into a <script> block, so every character that
  // could close the block or start a tag is escaped as a JS string escape.
  const seed = JSON.stringify(selected)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  const script = GRAPH_SCRIPT
    .replace("__GRAPH_SEED__", () => seed)
    .replace("__GRAPH_WINDOWS__", () => JSON.stringify(GRAPH_WINDOW_OPTIONS))
    .replace("__MAX_POINTS__", () => String(MAX_POINTS))
    .replace("__PRUNE_BATCH__", () => String(PRUNE_BATCH))
    .replace("__DEFAULT_WINDOW_MS__", () => String(DEFAULT_WINDOW_MS));
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${safeNonce}';">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1.0">`
    + `<title>${GRAPH_PANEL_TITLE}</title>${GRAPH_CSS}</head>`
    + `<body>`
    + `<div class="hdr"><div class="brand"><h1>${GRAPH_PANEL_TITLE} <span class="ver">v${EXT_VERSION}</span></h1></div>`
    + `<div data-testid="graph-telemetry" class="telem" data-state="idle"><span class="dot"></span><span data-testid="graph-telemetry-text">IDLE · CH 0/0</span></div></div>`
    + `<div class="bar" role="toolbar" aria-label="グラフ操作">`
    + `<div class="grp"><span class="lbl">CH</span>`
    + `<input data-testid="graph-var-picker" type="text" placeholder="sys.loop_hz" aria-label="系列名（変数ピッカーの検索文字列）">`
    + `<button data-testid="graph-add" type="button" class="primary" title="変数ピッカーから系列を選ぶ">+ 追加</button>`
    + `<button data-testid="graph-remove" type="button" class="subtle" title="入力した名前を系列から削除">削除</button>`
    + `<button data-testid="graph-clear" type="button" class="subtle" title="登録中の系列をすべて削除">全削除</button></div>`
    + `<span class="sep" aria-hidden="true"></span>`
    + `<div class="grp"><span class="lbl">TIMEBASE</span>`
    + `<div data-testid="graph-window-pills" class="seg" role="group" aria-label="時間幅">`
    + GRAPH_WINDOW_OPTIONS.map((ms) =>
      `<button type="button" data-window-ms="${ms}" class="${ms === DEFAULT_WINDOW_MS ? "active" : ""}" aria-pressed="${ms === DEFAULT_WINDOW_MS ? "true" : "false"}">${ms / 1000}s</button>`).join("")
    + `</div>`
    + `<select data-testid="graph-window" class="sr-select" aria-label="時間幅">`
    + GRAPH_WINDOW_OPTIONS.map((ms) =>
      `<option value="${ms}"${ms === DEFAULT_WINDOW_MS ? " selected" : ""}>${ms / 1000}s</option>`).join("")
    + `</select></div>`
    + `<span class="sep" aria-hidden="true"></span>`
    + `<div class="grp">`
    + `<button data-testid="graph-freeze" type="button" class="warn" title="波形描画を一時停止 / 再開 (Space)"><span data-testid="graph-freeze-label">一時停止</span><kbd>Space</kbd></button>`
    + `<button data-testid="graph-ylock" type="button" title="Y軸スケールを固定 / 自動切替 (Y)"><span data-testid="graph-ylock-label">Y軸: 自動</span><kbd>Y</kbd></button>`
    + `<button data-testid="graph-clear-buffer" type="button" title="波形バッファと統計をクリア (C)">クリア<kbd>C</kbd></button>`
    + `<button data-testid="graph-download-csv" type="button" title="表示中の系列をCSVで保存">CSV</button></div>`
    + `<span data-testid="graph-y-unit" class="unit-pill"></span></div>`
    + `<div class="msgs"><p data-testid="graph-error" class="err msg" role="alert"></p><p data-testid="graph-note" class="note msg"></p></div>`
    + `<div data-testid="graph-wrap" class="wrap">`
    + `<canvas data-testid="graph-canvas"></canvas></div>`
    + `<ul data-testid="graph-selected" class="series" aria-label="系列"></ul>`
    + `<div class="read-wrap"><table data-testid="graph-readout" class="read"><thead><tr>`
    + `<th>NAME</th><th>CURR</th><th>MIN</th><th>MAX</th><th>AVG</th><th>&Delta;</th><th>UNIT</th>`
    + `</tr></thead><tbody data-testid="graph-readout-body"></tbody></table></div>`
    + `<footer><span data-testid="graph-status" class="stat"></span><span class="keys">Space: 一時停止 · Y: Y軸固定 · C: クリア · Esc: 解除 · 1-5/Wheel: 時間幅</span></footer>`
    + `<script nonce="${safeNonce}">${script}</` + `script>`
    + `</body></html>`;
}

export type GraphPanelMessageKind =
  | "graph-add"
  | "graph-remove"
  | "graph-download-csv"
  | "var-pick";

export interface GraphPanelMessage {
  readonly kind: GraphPanelMessageKind;
  /** Empty for graph-download-csv and var-pick, which carry no name. */
  readonly name: string;
  /** Only set for var-pick: the series input's text as the QuickPick seed. */
  readonly query?: string;
}

export function parseGraphPanelMessage(raw: unknown): GraphPanelMessage | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  if (r["kind"] === "graph-download-csv") {
    return { kind: "graph-download-csv", name: "" };
  }
  if (r["kind"] === "var-pick" && typeof r["query"] === "string") {
    return { kind: "var-pick", name: "", query: r["query"] };
  }
  if (r["kind"] === "graph-add" && typeof r["name"] === "string" && r["name"] !== "") {
    return { kind: "graph-add", name: r["name"] };
  }
  if (r["kind"] === "graph-remove" && typeof r["name"] === "string" && r["name"] !== "") {
    return { kind: "graph-remove", name: r["name"] };
  }
  return null;
}
