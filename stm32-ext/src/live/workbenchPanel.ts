// STM32 Studio Workbench: full-width integrated embedded IDE webview combining
// top command bar, CubeIDE-parity hierarchical Struct Tree Live Expressions with
// DWARF predictive autocomplete, HiDPI live/replay oscilloscope graph with
// decoupled recording & display rates, and collapsible Build/Diagnostics + Log dock.
//
// The inlined script avoids template literals and backticks on purpose so `${`
// or `</script>` can never break the host string builder.

import { randomBytes } from "node:crypto";
import type * as vscode from "vscode";
import type { SidebarState } from "../panels/sidebar.js";
import { NAME_PATH_JS } from "./namePath.js";
import { AUTOCOMPLETE_JS } from "./autocomplete.js";
import { RECORDER_JS } from "./recorder.js";
import { EXT_VERSION } from "../version.js";

export const WORKBENCH_PANEL_VIEW_TYPE = "stm32ext.workbench";
export const WORKBENCH_PANEL_TITLE = "STM32 Studio";

export interface WorkbenchSeed extends SidebarState {
  readonly watched?: readonly string[];
  readonly failureCause?: string;
  readonly mcu?: string;
  readonly displayRateHz?: number;
}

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

const WB_CSS = `<style>`
  + `*,*::before,*::after{box-sizing:border-box}`
  + `html,body{height:100%;margin:0;padding:0;overflow:hidden}`
  + `body{font-family:var(--vscode-font-family,sans-serif);font-size:var(--vscode-font-size,13px);color:var(--vscode-foreground,#d4d4d4);background:var(--vscode-editor-background,#1e1e1e);display:flex;flex-direction:column;line-height:1.4}`
  + `button,input,select{font:inherit;color:var(--vscode-input-foreground,#d4d4d4);background:var(--vscode-input-background,#2d2d30);border:1px solid var(--vscode-input-border,rgba(127,127,127,.32));border-radius:6px;padding:4px 8px}`
  + `button{cursor:pointer;background:var(--vscode-button-secondaryBackground,#33363b);color:var(--vscode-button-secondaryForeground,#d4d4d4);border-color:rgba(127,127,127,.24);font-weight:500;transition:background-color .12s ease,border-color .12s ease,filter .12s ease}`
  + `button:hover:not(:disabled){filter:brightness(1.14);border-color:rgba(127,127,127,.45)}`
  + `button:disabled{opacity:.42;cursor:not-allowed}`
  + `button.primary{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);border-color:transparent}`
  + `button.primary:hover:not(:disabled){background:var(--vscode-button-hoverBackground,#1177bb);filter:none}`
  + `button:focus-visible,input:focus-visible,select:focus-visible,td.v:focus-visible{outline:2px solid var(--vscode-focusBorder,#007fd4);outline-offset:-1px}`
  // Top Command Bar
  + `.cmdbar{flex:0 0 auto;display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 14px;background:var(--vscode-editorWidget-background,rgba(127,127,127,.08));border-bottom:1px solid var(--vscode-widget-border,rgba(127,127,127,.24))}`
  + `.brand{display:flex;align-items:center;gap:7px;font-weight:700;font-size:1.02em;letter-spacing:.02em;padding-left:8px;border-left:3px solid var(--vscode-textLink-foreground,#3794ff)}`
  + `.brand .ver{font-family:var(--vscode-editor-font-family,monospace);font-size:.72em;font-weight:500;opacity:.7;padding:1px 6px;border-radius:999px;background:rgba(127,127,127,.16)}`
  + `.cmd-grp{display:flex;align-items:center;gap:6px;flex-wrap:wrap}`
  + `.cmd-sep{width:1px;height:20px;background:rgba(127,127,127,.26)}`
  + `.proj-sel{min-width:150px;max-width:240px;font-weight:600}`
  + `.elf-badge{font-family:var(--vscode-editor-font-family,monospace);font-size:.8em;padding:2px 8px;border-radius:999px;background:rgba(127,127,127,.14);border:1px solid rgba(127,127,127,.22);max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.88}`
  + `.live-pill{display:inline-flex;align-items:center;gap:6px;font-size:.8em;font-weight:700;padding:2px 10px;border-radius:999px;background:rgba(127,127,127,.16);border:1px solid rgba(127,127,127,.24)}`
  + `.live-pill .dot{width:8px;height:8px;border-radius:50%;background:currentColor}`
  + `.live-pill.running{color:var(--vscode-testing-iconPassed,#4fc34f);background:rgba(56,138,52,.18);border-color:rgba(79,195,79,.36)}`
  + `.live-pill.running .dot{animation:wb-pulse 1.4s ease-in-out infinite}`
  + `.live-pill.error{color:var(--vscode-testing-iconFailed,#f14c4c);background:rgba(241,76,76,.18);border-color:rgba(241,76,76,.4)}`
  + `.live-pill.paused,.live-pill.starting{color:var(--vscode-editorWarning-foreground,#cca700);background:rgba(204,167,0,.16);border-color:rgba(204,167,0,.35)}`
  + `@keyframes wb-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.85)}}`
  + `.copy-err-btn{margin-left:auto;display:inline-flex;align-items:center;gap:6px;font-weight:700;padding:5px 12px;border-radius:7px;background:rgba(127,127,127,.14);border:1px solid rgba(127,127,127,.28)}`
  + `.copy-err-btn.has-err{background:rgba(241,76,76,.18);color:var(--vscode-testing-iconFailed,#f14c4c);border-color:rgba(241,76,76,.5)}`
  + `.copy-err-btn.has-err:hover:not(:disabled){background:rgba(241,76,76,.28);filter:none}`
  + `.copy-err-btn.copied{background:rgba(56,138,52,.2);color:var(--vscode-testing-iconPassed,#4fc34f);border-color:rgba(79,195,79,.48)}`
  + `.err-badge{font-family:var(--vscode-editor-font-family,monospace);font-size:.82em;font-weight:700;padding:0 6px;border-radius:999px;background:var(--vscode-testing-iconFailed,#f14c4c);color:#fff}`
  + `.err-badge[data-zero="1"]{display:none}`
  // Main 2-column split workspace
  + `.split{flex:1 1 auto;min-height:0;display:grid;grid-template-columns:1.18fr 1fr;gap:10px;padding:10px 14px;overflow:hidden}`
  + `@media (max-width:980px){.split{grid-template-columns:1fr;overflow:auto}}`
  + `.pane{display:flex;flex-direction:column;min-height:0;background:var(--vscode-editorWidget-background,rgba(127,127,127,.05));border:1px solid var(--vscode-widget-border,rgba(127,127,127,.22));border-radius:10px;overflow:hidden}`
  + `.pane-hdr{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:7px 10px;background:rgba(127,127,127,.07);border-bottom:1px solid var(--vscode-widget-border,rgba(127,127,127,.2))}`
  + `.pane-title{font-weight:700;font-size:.88em;letter-spacing:.04em;text-transform:uppercase;opacity:.85}`
  + `.pane-bar{flex:0 0 auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 10px;border-bottom:1px solid rgba(127,127,127,.14);position:relative}`
  + `.pane-body{flex:1 1 auto;min-height:0;overflow:auto;position:relative}`
  + `.seg{display:inline-flex;gap:2px;padding:2px;border-radius:7px;background:rgba(127,127,127,.1);border:1px solid rgba(127,127,127,.2)}`
  + `.seg button{padding:2px 8px;font-size:.8em;font-weight:600;border-radius:5px;border:none;background:transparent;color:var(--vscode-foreground,#ccc);opacity:.72}`
  + `.seg button:hover{opacity:1;background:rgba(127,127,127,.14);filter:none}`
  + `.seg button.active{opacity:1;background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff)}`
  + `.mini-btn{padding:3px 8px;font-size:.8em}`
  + `label.chk{display:inline-flex;align-items:center;gap:4px;font-size:.82em;font-weight:600;cursor:pointer;user-select:none;padding:2px 8px;border-radius:6px;background:rgba(127,127,127,.1);border:1px solid rgba(127,127,127,.2)}`
  // Autocomplete dropdown
  + `.ac-wrap{position:relative;flex:1 1 180px;min-width:140px;display:flex}`
  + `.ac-wrap input{width:100%}`
  + `.ac-list{position:absolute;left:0;right:0;top:calc(100% + 3px);z-index:40;max-height:240px;overflow:auto;background:var(--vscode-editorSuggestWidget-background,#252526);border:1px solid var(--vscode-editorSuggestWidget-border,rgba(127,127,127,.45));border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.45);padding:3px}`
  + `.ac-list[data-open="0"]{display:none}`
  + `.ac-item{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px;border-radius:5px;cursor:pointer;font-family:var(--vscode-editor-font-family,monospace);font-size:.84em}`
  + `.ac-item:hover,.ac-item[data-active="1"]{background:var(--vscode-editorSuggestWidget-selectedBackground,#04395e);color:var(--vscode-editorSuggestWidget-selectedForeground,#fff)}`
  + `.ac-left{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden}`
  + `.ac-lbl{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}`
  + `.ac-right{display:flex;align-items:center;gap:6px;flex:0 0 auto;font-size:.82em;opacity:.78}`
  // Live Expressions Struct Tree Table
  + `table.vars{width:100%;border-collapse:separate;border-spacing:0;font-size:.88em;table-layout:fixed}`
  + `table.vars col.c-name{width:35%}table.vars col.c-val{width:24%}table.vars col.c-addr{width:13%}table.vars col.c-write{width:15%}table.vars col.c-ops{width:13%}`
  + `table.vars th{font-weight:700;text-align:left;font-size:.73em;text-transform:uppercase;letter-spacing:.06em;opacity:.72;padding:6px 8px;border-bottom:1px solid var(--vscode-widget-border,rgba(127,127,127,.22));background:var(--vscode-editorGroupHeader-tabsBackground,rgba(36,38,42,.96));position:sticky;top:0;z-index:2}`
  + `table.vars th.th-val,table.vars th.th-ops{text-align:right}`
  + `table.vars td{padding:3px 7px;border-bottom:1px solid rgba(127,127,127,.1);overflow:hidden;vertical-align:middle}`
  + `table.vars tbody tr:hover td{background:var(--vscode-list-hoverBackground,rgba(127,127,127,.1))}`
  + `table.vars tbody tr[data-group="1"] td{background:rgba(127,127,127,.045)}`
  + `td.n{font-family:var(--vscode-editor-font-family,monospace);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`
  + `.n-inner{display:inline-flex;align-items:center;gap:4px;max-width:100%;overflow:hidden;vertical-align:middle}`
  + `.twisty{display:inline-flex;align-items:center;justify-content:center;width:17px;height:17px;padding:0;border:none;border-radius:4px;background:transparent;color:var(--vscode-foreground,#ccc);opacity:.78;font-size:.8em;flex:0 0 auto;transition:transform .12s ease}`
  + `.twisty[aria-expanded="false"]{transform:rotate(-90deg)}`
  + `.leaf-dot{display:inline-block;width:17px;text-align:center;opacity:.3;flex:0 0 auto}`
  + `.sym-name{overflow:hidden;text-overflow:ellipsis}`
  + `tr[data-group="1"] .sym-name{font-weight:700;cursor:pointer}`
  + `.tbadge{display:inline-block;padding:0 4px;border-radius:4px;font-size:.68em;font-weight:600;flex:0 0 auto;background:rgba(127,127,127,.16);color:var(--vscode-descriptionForeground,#9aa0a6);font-family:var(--vscode-editor-font-family,monospace)}`
  + `.tbadge[data-kind="struct"]{background:rgba(78,201,176,.16);color:var(--vscode-symbolIcon-structForeground,#4ec9b0)}`
  + `.tbadge[data-kind="array"]{background:rgba(156,220,254,.16);color:var(--vscode-symbolIcon-arrayForeground,#9cdcfe)}`
  + `.tbadge[data-kind="float"]{background:rgba(76,154,255,.16);color:var(--vscode-charts-blue,#4c9aff)}`
  + `.tbadge[data-kind="bool"]{background:rgba(106,196,124,.16);color:var(--vscode-charts-green,#6ac47c)}`
  + `.tbadge[data-kind="enum"]{background:rgba(197,134,192,.18);color:var(--vscode-charts-purple,#c586c0)}`
  + `.tbadge[data-kind="bitfield"]{background:rgba(215,186,125,.18);color:var(--vscode-charts-yellow,#d7ba7d)}`
  + `td.v{font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:600;cursor:pointer}`
  + `tr[data-group="1"] td.v{font-weight:400;font-size:.86em;opacity:.82;color:var(--vscode-descriptionForeground,#9aa0a6)}`
  + `td.v[data-fmt="hex"]::before{content:"HEX";display:inline-block;font-size:.66em;font-weight:700;padding:0 4px;margin-right:5px;border-radius:3px;background:rgba(55,148,255,.22);color:var(--vscode-textLink-foreground,#3794ff)}`
  + `td.v[data-fmt="bin"]::before{content:"BIN";display:inline-block;font-size:.66em;font-weight:700;padding:0 4px;margin-right:5px;border-radius:3px;background:rgba(78,201,176,.22);color:var(--vscode-symbolIcon-structForeground,#4ec9b0)}`
  + `td.v.changed{background:rgba(76,154,255,.2)}`
  + `td.a{font-family:var(--vscode-editor-font-family,monospace);font-size:.78em;opacity:.75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`
  + `td.a.invalid{color:var(--vscode-testing-iconFailed,#f14c4c);opacity:1;font-weight:700}`
  + `td.w{white-space:nowrap}`
  + `td.w input{width:calc(100% - 26px);min-width:44px;padding:2px 5px;font-family:var(--vscode-editor-font-family,monospace);font-size:.86em}`
  + `td.w button.wgo{margin-left:2px;padding:1px 5px;font-size:.84em}`
  + `td.o{white-space:nowrap;text-align:right}`
  + `td.o button{padding:1px 5px;font-size:.82em;margin-left:2px}`
  + `tr[data-hidden="1"]{display:none}`
  + `tr[data-watched="0"]{opacity:.62}`
  + `.empty-state{margin:0;padding:22px 14px;text-align:center;opacity:.65;font-size:.9em}`
  + `.empty-state[data-hidden="1"]{display:none}`
  // Right Pane: Oscilloscope Graph & Recording Deck
  + `.rec-bar{flex:0 0 auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 10px;background:rgba(127,127,127,.06);border-bottom:1px solid rgba(127,127,127,.16);font-size:.82em}`
  + `.rec-btn{display:inline-flex;align-items:center;gap:5px;font-weight:700;padding:3px 10px;border-radius:6px}`
  + `.rec-btn.recording{background:rgba(241,76,76,.22);color:var(--vscode-testing-iconFailed,#f14c4c);border-color:rgba(241,76,76,.65);animation:wb-rec-glow 1.3s ease-in-out infinite}`
  + `@keyframes wb-rec-glow{0%,100%{box-shadow:0 0 0 0 rgba(241,76,76,.35)}50%{box-shadow:0 0 0 3px rgba(241,76,76,.14)}}`
  + `.rec-meta{font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums;opacity:.85}`
  + `.rate-lbl{display:inline-flex;align-items:center;gap:4px;opacity:.88}`
  + `.rate-lbl select{padding:2px 5px;font-size:.95em;font-family:var(--vscode-editor-font-family,monospace)}`
  + `.hz-badge{font-family:var(--vscode-editor-font-family,monospace);font-size:.9em;font-weight:700;padding:2px 7px;border-radius:999px;background:rgba(79,195,79,.16);color:var(--vscode-testing-iconPassed,#4fc34f);border:1px solid rgba(79,195,79,.32)}`
  + `.hz-badge[data-under="1"]{background:rgba(204,167,0,.2);color:var(--vscode-editorWarning-foreground,#cca700);border-color:rgba(204,167,0,.45)}`
  + `.replay-bar{flex:0 0 auto;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:5px 10px;background:rgba(55,148,255,.09);border-bottom:1px solid rgba(55,148,255,.26);font-size:.8em}`
  + `.replay-bar[data-active="0"]{display:none}`
  + `.replay-bar input[type="range"]{flex:1 1 160px;padding:0;border:none;background:transparent}`
  + `.replay-readout{font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;opacity:.92}`
  + `.scope-wrap{flex:1 1 auto;min-height:170px;position:relative;background:#111418;display:flex;flex-direction:column}`
  + `canvas.scope{width:100%;height:100%;display:block;flex:1 1 auto}`
  + `.crosshair-readout{position:absolute;top:8px;right:10px;font-family:var(--vscode-editor-font-family,monospace);font-size:.78em;padding:3px 8px;border-radius:6px;background:rgba(17,20,24,.84);border:1px solid rgba(127,127,127,.3);pointer-events:none}`
  + `.crosshair-readout:empty{display:none}`
  + `.legend-bar{flex:0 0 auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 10px;border-top:1px solid rgba(127,127,127,.18);background:rgba(127,127,127,.05)}`
  + `.chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-family:var(--vscode-editor-font-family,monospace);font-size:.8em;background:rgba(127,127,127,.14);border:1px solid rgba(127,127,127,.26)}`
  + `.chip-dot{width:8px;height:8px;border-radius:50%;flex:0 0 auto}`
  + `.chip-x{border:none;background:transparent;padding:0 2px;font-size:.95em;opacity:.7}`
  + `.chip-x:hover{opacity:1;background:transparent;filter:none}`
  + `.stats-bar{flex:0 0 auto;display:flex;gap:14px;flex-wrap:wrap;padding:5px 10px;font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums;font-size:.78em;opacity:.85;border-top:1px solid rgba(127,127,127,.14)}`
  // Bottom Collapsible Dock
  + `.dock{flex:0 0 auto;display:flex;flex-direction:column;height:195px;min-height:34px;border-top:1px solid var(--vscode-widget-border,rgba(127,127,127,.26));background:var(--vscode-panel-background,rgba(127,127,127,.06))}`
  + `.dock[data-collapsed="1"]{height:36px}`
  + `.dock[data-collapsed="1"] .dock-body{display:none}`
  + `.dock-hdr{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 12px;border-bottom:1px solid rgba(127,127,127,.18);background:rgba(127,127,127,.07)}`
  + `.dock-tabs{display:inline-flex;gap:4px}`
  + `.dock-tab{padding:3px 11px;font-size:.84em;font-weight:600;border-radius:6px;border:1px solid transparent;background:transparent;opacity:.75}`
  + `.dock-tab.active{opacity:1;background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff)}`
  + `.dock-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden}`
  + `.dock-pane{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;padding:8px 12px;overflow:auto}`
  + `.dock-pane[data-active="0"]{display:none}`
  + `.build-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:6px}`
  + `.pill{font-weight:700;font-size:.82em;padding:2px 10px;border-radius:999px;background:rgba(127,127,127,.16)}`
  + `.pill.ok{color:var(--vscode-testing-iconPassed,#4fc34f);background:rgba(56,138,52,.18)}`
  + `.pill.bad{color:var(--vscode-testing-iconFailed,#f14c4c);background:rgba(241,76,76,.18)}`
  + `.pill.run{color:var(--vscode-editorWarning-foreground,#cca700);background:rgba(204,167,0,.18)}`
  + `progress{flex:1 1 160px;height:6px;border-radius:999px;overflow:hidden;appearance:none;-webkit-appearance:none;border:none;background:rgba(127,127,127,.2)}`
  + `progress::-webkit-progress-value{background:var(--vscode-textLink-foreground,#3794ff)}`
  + `.cause-banner{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:7px 10px;margin-bottom:6px;border-radius:7px;background:rgba(241,76,76,.1);border:1px solid rgba(241,76,76,.32);border-left:3px solid var(--vscode-testing-iconFailed,#f14c4c);font-family:var(--vscode-editor-font-family,monospace);font-size:.85em}`
  + `.cause-banner[data-empty="1"]{display:none}`
  + `.cause-text{white-space:pre-wrap;flex:1 1 auto;margin:0}`
  + `.diag-list{list-style:none;margin:0;padding:0}`
  + `.diag-item{display:flex;align-items:baseline;gap:8px;width:100%;text-align:left;padding:4px 8px;margin:2px 0;border-radius:5px;border:none;border-left:3px solid var(--vscode-testing-iconFailed,#f14c4c);background:rgba(127,127,127,.06);font-family:var(--vscode-editor-font-family,monospace);font-size:.85em}`
  + `.diag-item.warn{border-left-color:var(--vscode-editorWarning-foreground,#cca700)}`
  + `.diag-loc{color:var(--vscode-textLink-foreground,#4c9aff);white-space:nowrap}`
  + `.log-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:6px}`
  + `.log-view{flex:1 1 auto;min-height:0;overflow:auto;font-family:var(--vscode-editor-font-family,monospace);font-size:.83em;background:rgba(0,0,0,.22);border:1px solid rgba(127,127,127,.2);border-radius:7px;padding:6px 8px}`
  + `.log-line{white-space:pre-wrap;word-break:break-word;padding:1px 4px;border-radius:3px}`
  + `.log-line.err{color:var(--vscode-testing-iconFailed,#f14c4c);background:rgba(241,76,76,.09)}`
  + `.log-line.warn{color:var(--vscode-editorWarning-foreground,#cca700);background:rgba(204,167,0,.08)}`
  + `</style>`;

const WB_SCRIPT = `var __SEED = __WB_SEED__;`
  + NAME_PATH_JS
  + AUTOCOMPLETE_JS
  + RECORDER_JS
  + `const vscode = acquireVsCodeApi();`
  + `const q = (s) => document.querySelector(s);`
  + `const mk = (t) => document.createElement(t);`
  + `const TRACE_COLORS = ['#4c9aff', '#4ec9b0', '#f59e0b', '#c586c0', '#f14c4c', '#6ac47c', '#38bdf8', '#fb7185'];`
  + `const S = {`
  + ` projects: [],`
  + ` selectedDir: '',`
  + ` buildStatus: 'idle',`
  + ` buildPercent: 0,`
  + ` diagnostics: [],`
  + ` failureCause: '',`
  + ` elfPath: '',`
  + ` mcu: '',`
  + ` flashProgress: '',`
  + ` flashResult: '',`
  + ` liveState: 'idle',`
  + ` liveConnected: false,`
  + ` liveError: '',`
  + ` types: new Map(),`
  + ` treeMeta: new Map(),`
  + ` addrs: new Map(),`
  + ` order: [],`
  + ` watched: Object.create(null),`
  + ` last: new Map(),`
  + ` decoded: new Map(),`
  + ` collapsed: Object.create(null),`
  + ` format: Object.create(null),`
  + ` globalFormat: 'dec',`
  + ` onlyWatched: true,`
  + ` varQuery: '',`
  + ` graphSeries: [],`
  + ` graphSeriesSet: Object.create(null),`
  + ` graphBuf: new Map(),`
  + ` timebaseSec: 10,`
  + ` graphFreeze: false,`
  + ` graphYLock: false,`
  + ` lockedRange: null,`
  + ` hoverX: null,`
  + ` recordRateHz: 100,`
  + ` displayRateHz: 100,`
  + ` actualHz: 0,`
  + ` sampleTs: [],`
  + ` recording: false,`
  + ` recStartMs: 0,`
  + ` recColumns: [],`
  + ` recColSet: Object.create(null),`
  + ` recFrames: [],`
  + ` graphMode: 'live',`
  + ` replayCursorIdx: -1,`
  + ` replayZoom: 1,`
  + ` replayPan: 0,`
  + ` logs: [],`
  + ` logFilter: 'all',`
  + ` logQuery: '',`
  + ` dockTab: 'build',`
  + ` dockCollapsed: false`
  + `};`
  + `const MAX_LOGS = 2000;`
  + `const MAX_POINTS = 6000;`
  + `const MAX_REC_FRAMES = 600000;`
  + `const F_BUF = new ArrayBuffer(8), F_U8 = new Uint8Array(F_BUF), F_DV = new DataView(F_BUF);`
  + `const UTF8_DEC = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;`
  + `const projSel = q('[data-testid="wb-project"]');`
  + `const projRefreshBtn = q('[data-testid="wb-project-refresh"]');`
  + `const elfBadge = q('[data-testid="wb-elf"]');`
  + `const livePill = q('[data-testid="wb-live-pill"]');`
  + `const buildBtn = q('[data-testid="wb-build"]');`
  + `const buildFlashBtn = q('[data-testid="wb-build-flash"]');`
  + `const flashBtn = q('[data-testid="wb-flash"]');`
  + `const liveToggleBtn = q('[data-testid="wb-live-toggle"]');`
  + `const livePauseBtn = q('[data-testid="wb-live-pause"]');`
  + `const liveReconnectBtn = q('[data-testid="wb-live-reconnect"]');`
  + `const diagnoseBtn = q('[data-testid="wb-diagnose"]');`
  + `const copyErrBtn = q('[data-testid="wb-copy-error"]');`
  + `const errBadge = q('[data-testid="wb-error-badge"]');`
  + `const varPicker = q('[data-testid="wb-var-picker"]');`
  + `const acListEl = q('[data-testid="wb-ac-list"]');`
  + `const varAddBtn = q('[data-testid="wb-var-add"]');`
  + `const varSearch = q('[data-testid="wb-var-search"]');`
  + `const onlyWatchedChk = q('[data-testid="wb-only-watched"]');`
  + `const expandAllBtn = q('[data-testid="wb-expand-all"]');`
  + `const collapseAllBtn = q('[data-testid="wb-collapse-all"]');`
  + `const fmtBtns = [q('[data-testid="wb-fmt-dec"]'), q('[data-testid="wb-fmt-hex"]'), q('[data-testid="wb-fmt-bin"]')].filter(Boolean);`
  + `const varTbody = q('[data-testid="wb-var-rows"]');`
  + `const varEmpty = q('[data-testid="wb-var-empty"]');`
  + `const canvas = q('[data-testid="wb-canvas"]');`
  + `const crosshairEl = q('[data-testid="wb-crosshair"]');`
  + `const legendEl = q('[data-testid="wb-legend"]');`
  + `const statsEl = q('[data-testid="wb-stats"]');`
  + `const tbBtns = Array.from(document.querySelectorAll('[data-tb]'));`
  + `const freezeBtn = q('[data-testid="wb-graph-freeze"]');`
  + `const yLockBtn = q('[data-testid="wb-graph-ylock"]');`
  + `const graphClearBtn = q('[data-testid="wb-graph-clear"]');`
  + `const graphCsvBtn = q('[data-testid="wb-graph-csv"]');`
  + `const recToggleBtn = q('[data-testid="wb-rec-toggle"]');`
  + `const recMetaEl = q('[data-testid="wb-rec-meta"]');`
  + `const recRateSel = q('[data-testid="wb-rec-rate"]');`
  + `const dispRateSel = q('[data-testid="wb-disp-rate"]');`
  + `const actualHzEl = q('[data-testid="wb-actual-hz"]');`
  + `const modeLiveBtn = q('[data-testid="wb-mode-live"]');`
  + `const modeReplayBtn = q('[data-testid="wb-mode-replay"]');`
  + `const recExportBtn = q('[data-testid="wb-rec-export-csv"]');`
  + `const recImportBtn = q('[data-testid="wb-rec-import-csv"]');`
  + `const graphPopoutBtn = q('[data-testid="wb-graph-popout"]');`
  + `const replayBarEl = q('[data-testid="wb-replay-bar"]');`
  + `const replayScrubEl = q('[data-testid="wb-replay-scrub"]');`
  + `const replayZInBtn = q('[data-testid="wb-replay-zin"]');`
  + `const replayZOutBtn = q('[data-testid="wb-replay-zout"]');`
  + `const replayZResetBtn = q('[data-testid="wb-replay-zreset"]');`
  + `const replayReadoutEl = q('[data-testid="wb-replay-readout"]');`
  + `const dockEl = q('[data-testid="wb-dock"]');`
  + `const dockToggleBtn = q('[data-testid="wb-dock-toggle"]');`
  + `const tabBuildBtn = q('[data-testid="wb-tab-build"]');`
  + `const tabLogBtn = q('[data-testid="wb-tab-log"]');`
  + `const paneBuild = q('[data-testid="wb-pane-build"]');`
  + `const paneLog = q('[data-testid="wb-pane-log"]');`
  + `const buildPill = q('[data-testid="wb-build-pill"]');`
  + `const buildPct = q('[data-testid="wb-build-pct"]');`
  + `const buildBar = q('[data-testid="wb-build-bar"]');`
  + `const flashProgEl = q('[data-testid="wb-flash-progress"]');`
  + `const causeBanner = q('[data-testid="wb-failure-banner"]');`
  + `const causeText = q('[data-testid="wb-failure-cause"]');`
  + `const causeCopyBtn = q('[data-testid="wb-cause-copy"]');`
  + `const diagListEl = q('[data-testid="wb-diags"]');`
  + `const logAllBtn = q('[data-testid="wb-log-all"]');`
  + `const logErrBtn = q('[data-testid="wb-log-errors"]');`
  + `const logSearch = q('[data-testid="wb-log-search"]');`
  + `const logCopyErrBtn = q('[data-testid="wb-log-copy-errors"]');`
  + `const logCopyAllBtn = q('[data-testid="wb-log-copy-all"]');`
  + `const logClearBtn = q('[data-testid="wb-log-clear"]');`
  + `const logView = q('[data-testid="wb-log-list"]');`
  // Error reporting helpers
  + `function isErrorLine(line) {`
  + ` return /\\b(error|fatal|failed|exception|panic|undefined reference)\\b|エラー|失敗/i.test(String(line || ''));`
  + `}`
  + `function isWarnLine(line) {`
  + ` return /\\b(warn|warning)\\b|警告/i.test(String(line || ''));`
  + `}`
  + `function buildErrorReport() {`
  + ` const sections = [];`
  + ` if (S.failureCause && S.failureCause.trim() !== '') sections.push('=== Build Failure Cause ===\\n' + S.failureCause.trim());`
  + ` const errDiags = S.diagnostics.filter((d) => d && d.kind !== 'warning');`
  + ` if (errDiags.length > 0) {`
  + `  sections.push('=== Compiler / Linker Errors (' + errDiags.length + ') ===\\n' + errDiags.map((d) => d.file + ':' + d.line + ':' + d.col + ' [error] ' + d.message).join('\\n'));`
  + ` }`
  + ` if (S.flashResult && isErrorLine(S.flashResult)) sections.push('=== Flash Error ===\\n' + S.flashResult);`
  + ` if (S.liveState === 'error' || S.liveError) sections.push('=== Live Monitor Error ===\\n' + (S.liveError || 'Live state: error'));`
  + ` const errLogs = S.logs.filter((l) => isErrorLine(l));`
  + ` if (errLogs.length > 0) sections.push('=== Error Log Lines (' + errLogs.length + ') ===\\n' + errLogs.slice(-80).join('\\n'));`
  + ` return sections.join('\\n\\n');`
  + `}`
  + `function countErrors() {`
  + ` let n = 0;`
  + ` for (let i = 0; i < S.diagnostics.length; i += 1) if (S.diagnostics[i] && S.diagnostics[i].kind !== 'warning') n += 1;`
  + ` if (S.buildStatus === 'failed' && n === 0) n += 1;`
  + ` if (S.flashResult && isErrorLine(S.flashResult)) n += 1;`
  + ` if (S.liveState === 'error') n += 1;`
  + ` for (let i = 0; i < S.logs.length; i += 1) if (isErrorLine(S.logs[i])) n += 1;`
  + ` return n;`
  + `}`
  + `function syncErrorButton() {`
  + ` const cnt = countErrors();`
  + ` const hasErr = cnt > 0 || (S.failureCause && S.failureCause.trim() !== '');`
  + ` if (copyErrBtn && copyErrBtn.classList && typeof copyErrBtn.classList.toggle === 'function') copyErrBtn.classList.toggle('has-err', !!hasErr);`
  + ` if (errBadge) { errBadge.textContent = String(cnt); errBadge.setAttribute('data-zero', cnt > 0 ? '0' : '1'); }`
  + `}`
  + `function fallbackCopy(text) {`
  + ` if (!document.body || typeof document.createElement !== 'function') return;`
  + ` const ta = mk('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';`
  + ` document.body.appendChild(ta); if (ta.focus) ta.focus(); if (ta.select) ta.select();`
  + ` try { if (typeof document.execCommand === 'function') document.execCommand('copy'); } catch (_) {}`
  + ` if (document.body.removeChild) document.body.removeChild(ta);`
  + `}`
  + `function copyTextWithFeedback(text, btn, defaultLabel, alsoPostHost) {`
  + ` if (!text || text.trim() === '') return;`
  + ` if (alsoPostHost) vscode.postMessage({ kind: 'copy-error-log', text: text });`
  + ` const done = () => {`
  + `  if (!btn) return;`
  + `  btn.textContent = 'コピー完了 ✓';`
  + `  if (btn.classList && typeof btn.classList.add === 'function') btn.classList.add('copied');`
  + `  if (typeof setTimeout === 'function') {`
  + `   setTimeout(() => {`
  + `    btn.textContent = defaultLabel;`
  + `    if (btn.classList && typeof btn.classList.remove === 'function') btn.classList.remove('copied');`
  + `    if (btn === copyErrBtn && errBadge) { btn.appendChild(document.createTextNode(' ')); btn.appendChild(errBadge); }`
  + `   }, 1800);`
  + `  }`
  + ` };`
  + ` if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {`
  + `  navigator.clipboard.writeText(text).then(done, () => { fallbackCopy(text); done(); });`
  + ` } else { fallbackCopy(text); done(); }`
  + `}`
  // Value decoding + struct tree (CubeIDE parity)
  + `const kindOf = (m) => (m && typeof m.kind === 'string' && m.kind !== '' ? m.kind : 'scalar');`
  + `function typeBadge(m) {`
  + ` if (!m) return '';`
  + ` const k = kindOf(m);`
  + ` if (k === 'bitfield' || (typeof m.bitSize === 'number' && m.bitSize > 0)) return 'bit';`
  + ` if (k === 'bool') return 'bool';`
  + ` if (k === 'enum') return 'enum';`
  + ` if (k === 'string') return 'str';`
  + ` if (k === 'float') return m.size === 8 ? 'f64' : 'f32';`
  + ` if (k === 'scalar') { const b = (typeof m.size === 'number' && m.size > 0) ? m.size * 8 : 0; return b > 0 ? ((m.signed ? 'i' : 'u') + b) : (m.type || 'num'); }`
  + ` return k;`
  + `}`
  + `function formatBinary(big, bits) {`
  + ` const w = bits > 0 ? bits : 8;`
  + ` let s = BigInt.asUintN(w, big).toString(2);`
  + ` const pad = w <= 8 ? 8 : (w <= 16 ? 16 : (w <= 32 ? 32 : w));`
  + ` while (s.length < pad) s = '0' + s;`
  + ` let out = '';`
  + ` for (let i = 0; i < s.length; i += 1) { if (i > 0 && (s.length - i) % 4 === 0) out += '_'; out += s.charAt(i); }`
  + ` return '0b' + out;`
  + `}`
  + `function bytesOf(big, size) {`
  + ` const out = size <= 8 ? F_U8.subarray(0, size) : new Uint8Array(size);`
  + ` let rest = big;`
  + ` for (let i = 0; i < size; i += 1) { out[i] = Number(rest & 255n); rest = rest >> 8n; }`
  + ` return out;`
  + `}`
  + `function decodeLeaf(name, raw) {`
  + ` const meta = S.types.get(name) || null;`
  + ` const kind = kindOf(meta);`
  + ` const str = String(raw === undefined || raw === null ? '' : raw).trim();`
  + ` const hex = /^0x([0-9a-fA-F]+)$/.exec(str);`
  + ` if (!hex) { const num = Number(str); return { label: str === '' ? '-' : str, bin: str, num: isFinite(num) ? num : NaN }; }`
  + ` const digits = hex[1].length;`
  + ` const size = (meta && typeof meta.size === 'number' && meta.size > 0) ? meta.size : (digits >> 1);`
  + ` const isBf = kind === 'bitfield' || (meta && typeof meta.bitSize === 'number' && meta.bitSize > 0);`
  + ` let big = 0n;`
  + ` try { big = BigInt('0x' + hex[1]); } catch (_) { return { label: str, bin: str, num: NaN }; }`
  + ` if (kind === 'string') {`
  + `  const b = bytesOf(big, size || 1);`
  + `  let end = b.length; for (let i = 0; i < b.length; i += 1) { if (b[i] === 0) { end = i; break; } }`
  + `  const txt = UTF8_DEC ? UTF8_DEC.decode(b.subarray(0, end)) : str;`
  + `  return { label: txt || '(空)', bin: txt || '(空)', num: NaN };`
  + ` }`
  + ` if (isBf) {`
  + `  const w = Number(meta && meta.bitSize > 0 ? meta.bitSize : digits * 4);`
  + `  const at = BigInt(meta && typeof meta.bitOffset === 'number' ? meta.bitOffset : 0);`
  + `  const raw2 = (big >> at) & ((1n << BigInt(w)) - 1n);`
  + `  const sv = (meta && meta.signed) ? BigInt.asIntN(w, raw2) : raw2;`
  + `  return { label: sv.toString(10), bin: formatBinary(raw2, w), num: Number(sv) };`
  + ` }`
  + ` if (kind === 'bool') { const b = big !== 0n; return { label: b ? 'true' : 'false', bin: b ? '0b1' : '0b0', num: b ? 1 : 0 }; }`
  + ` if (kind === 'float' && (size === 4 || size === 8)) {`
  + `  bytesOf(big, size);`
  + `  const f = size === 4 ? F_DV.getFloat32(0, true) : F_DV.getFloat64(0, true);`
  + `  return { label: f.toPrecision(6), bin: formatBinary(big, size * 8), num: f };`
  + ` }`
  + ` if (kind === 'enum') {`
  + `  const en = (meta && Array.isArray(meta.enumerators)) ? meta.enumerators : [];`
  + `  const bits = (size || 1) * 8;`
  + `  const want = BigInt.asUintN(bits, big);`
  + `  for (let i = 0; i < en.length; i += 1) if (BigInt.asUintN(bits, BigInt(en[i].value)) === want) return { label: String(en[i].name) + ' (' + en[i].value + ')', bin: formatBinary(want, bits), num: Number(en[i].value) };`
  + `  const sv = (meta && meta.signed) ? BigInt.asIntN(bits, want) : want;`
  + `  return { label: sv.toString(10) + ' (unknown)', bin: formatBinary(want, bits), num: Number(sv) };`
  + ` }`
  + ` const bits = (size || 4) * 8;`
  + ` const sv = (meta && meta.signed) ? BigInt.asIntN(bits, big) : big;`
  + ` return { label: sv.toString(10), bin: formatBinary(big, bits), num: Number(sv) };`
  + `}`
  + `function formatOf(name) { const f = S.format[name]; return (f === 'dec' || f === 'hex' || f === 'bin') ? f : S.globalFormat; }`
  + `function nextFormat(c) { return c === 'dec' ? 'hex' : (c === 'hex' ? 'bin' : 'dec'); }`
  + `function ingestTree(node, parentPath, seq) {`
  + ` if (!node) return;`
  + ` if (Array.isArray(node)) { for (let i = 0; i < node.length; i += 1) ingestTree(node[i], parentPath, seq); return; }`
  + ` if (typeof node !== 'object') return;`
  + ` const rn = typeof node.name === 'string' ? node.name : '';`
  + ` let path = typeof node.path === 'string' && node.path !== '' ? node.path : '';`
  + ` if (path === '' && rn !== '') path = parentPath === '' ? rn : (rn.charAt(0) === '[' ? parentPath + rn : parentPath + '.' + rn);`
  + ` if (path !== '') {`
  + `  seq.n += 1;`
  + `  const addr = typeof node.address === 'string' ? node.address : '';`
  + `  if (addr !== '') S.addrs.set(path, addr);`
  + `  S.treeMeta.set(path, { type: typeof node.type === 'string' ? node.type : '', kind: typeof node.kind === 'string' ? node.kind : '', address: addr, order: seq.n });`
  + ` }`
  + ` if (Array.isArray(node.children)) for (let i = 0; i < node.children.length; i += 1) ingestTree(node.children[i], path, seq);`
  + `}`
  + `let treeRoots = [];`
  + `let nodeMap = new Map();`
  + `let acEntries = [];`
  + `let acItems = [];`
  + `let acIdx = -1;`
  + `const rowIndex = new Map();`
  + `function relLabel(path, parent) {`
  + ` if (parent === '') return path;`
  + ` if (path.indexOf(parent + '.') === 0) return path.slice(parent.length + 1);`
  + ` if (path.indexOf(parent + '[') === 0) return path.slice(parent.length);`
  + ` return path;`
  + `}`
  + `function buildTree() {`
  + ` const map = new Map(); const roots = []; const leafSet = Object.create(null); const wIdx = Object.create(null);`
  + ` for (let i = 0; i < S.order.length; i += 1) { wIdx[S.order[i]] = i; leafSet[S.order[i]] = true; }`
  + ` S.types.forEach((_, k) => { if (!npIsNoise(k)) leafSet[k] = true; });`
  + ` const leaves = Object.keys(leafSet);`
  + ` function ensure(path, parent, isLeaf) {`
  + `  let nd = map.get(path);`
  + `  if (!nd) {`
  + `   const tm = S.treeMeta.get(path) || null;`
  + `   const meta = S.types.get(path) || null;`
  + `   const depth = parent === '' ? 0 : (map.get(parent) ? map.get(parent).depth + 1 : 0);`
  + `   const addr = (tm && tm.address) || S.addrs.get(path) || '';`
  + `   nd = { path: path, parent: parent, label: relLabel(path, parent), depth: depth, isGroup: !isLeaf, groupKind: tm && tm.kind ? tm.kind : 'struct', typeName: (tm && tm.type) || (meta && meta.type) || '', address: addr, order: tm ? tm.order : -1, children: [], childSet: Object.create(null), leafCount: 0, watchedCount: 0, minW: 1e9 };`
  + `   map.set(path, nd);`
  + `   if (parent === '') roots.push(nd);`
  + `   else { const p = map.get(parent); if (p && !p.childSet[path]) { p.childSet[path] = true; p.children.push(nd); p.isGroup = true; } }`
  + `  } else if (!isLeaf) nd.isGroup = true;`
  + `  return nd;`
  + ` }`
  + ` for (let i = 0; i < leaves.length; i += 1) {`
  + `  const ancs = npAncestorsOf(leaves[i]); let prev = '';`
  + `  for (let k = 0; k < ancs.length; k += 1) { ensure(ancs[k], prev, false); prev = ancs[k]; }`
  + `  ensure(leaves[i], prev, true);`
  + ` }`
  + ` function fin(nd) {`
  + `  if (!nd.isGroup || nd.children.length === 0) { nd.isGroup = false; nd.leafCount = 1; nd.watchedCount = S.watched[nd.path] ? 1 : 0; nd.minW = S.watched[nd.path] ? (wIdx[nd.path] !== undefined ? wIdx[nd.path] : 1e8) : 1e9; return; }`
  + `  let lc = 0, wc = 0, mw = 1e9, allB = true;`
  + `  for (let i = 0; i < nd.children.length; i += 1) { const c = nd.children[i]; fin(c); lc += c.leafCount; wc += c.watchedCount; if (c.minW < mw) mw = c.minW; if (c.label.charAt(0) !== '[') allB = false; }`
  + `  nd.leafCount = lc; nd.watchedCount = wc; nd.minW = mw;`
  + `  if (allB && nd.children.length > 0) nd.groupKind = 'array'; else if (nd.groupKind !== 'array') nd.groupKind = 'struct';`
  + `  if (nd.typeName === '') nd.typeName = nd.groupKind === 'array' ? ('[' + nd.children.length + ']') : 'struct';`
  + `  nd.children.sort((a, b) => (a.order >= 0 && b.order >= 0 && a.order !== b.order) ? (a.order - b.order) : npComparePath(a.path, b.path));`
  + ` }`
  + ` for (let i = 0; i < roots.length; i += 1) fin(roots[i]);`
  + ` roots.sort((a, b) => { const wa = a.watchedCount > 0 ? 0 : 1, wb = b.watchedCount > 0 ? 0 : 1; if (wa !== wb) return wa - wb; if (wa === 0 && a.minW !== b.minW) return a.minW - b.minW; return npComparePath(a.path, b.path); });`
  + ` treeRoots = roots; nodeMap = map;`
  + ` acEntries = [];`
  + ` map.forEach((nd) => {`
  + `  const meta = S.types.get(nd.path) || null;`
  + `  acEntries.push({ path: nd.path, type: nd.typeName || (meta && meta.type) || '', kind: nd.isGroup ? nd.groupKind : kindOf(meta), address: nd.address || S.addrs.get(nd.path) || '', isGroup: nd.isGroup });`
  + ` });`
  + `}`
  // DWARF Predictive Autocomplete UI
  + `function closeAc() {`
  + ` acItems = []; acIdx = -1;`
  + ` if (acListEl) { acListEl.setAttribute('data-open', '0'); acListEl.textContent = ''; }`
  + `}`
  + `function renderAc() {`
  + ` if (!acListEl) return;`
  + ` acListEl.textContent = '';`
  + ` if (acItems.length === 0) { acListEl.setAttribute('data-open', '0'); return; }`
  + ` for (let i = 0; i < acItems.length; i += 1) {`
  + `  const it = acItems[i];`
  + `  const row = mk('div'); row.className = 'ac-item'; row.setAttribute('role', 'option'); row.setAttribute('data-ac-idx', String(i));`
  + `  row.setAttribute('data-active', i === acIdx ? '1' : '0');`
  + `  const left = mk('span'); left.className = 'ac-left';`
  + `  const lb = mk('span'); lb.className = 'ac-lbl'; lb.textContent = it.insertText;`
  + `  const bd = mk('span'); bd.className = 'tbadge'; bd.setAttribute('data-kind', it.kind || 'scalar'); bd.textContent = it.type || it.kind || 'var';`
  + `  left.appendChild(lb); left.appendChild(bd);`
  + `  const right = mk('span'); right.className = 'ac-right'; right.textContent = it.address || (it.isGroup ? 'struct' : '');`
  + `  row.appendChild(left); row.appendChild(right); acListEl.appendChild(row);`
  + ` }`
  + ` acListEl.setAttribute('data-open', '1');`
  + `}`
  + `function refreshAc() {`
  + ` if (!varPicker || acEntries.length === 0) { closeAc(); return; }`
  + ` const raw = String(varPicker.value || '');`
  + ` if (raw.trim() === '') { closeAc(); return; }`
  + ` acItems = acSuggest(raw, acEntries, 20);`
  + ` acIdx = acItems.length > 0 ? 0 : -1;`
  + ` renderAc();`
  + `}`
  + `function acceptAc(idx, commitLeaf) {`
  + ` if (idx < 0 || idx >= acItems.length || !varPicker) return false;`
  + ` const it = acItems[idx];`
  + ` if (it.isGroup && !commitLeaf) {`
  + `  const sep = it.insertText.indexOf('->') >= 0 ? '->' : '.';`
  + `  varPicker.value = it.insertText + sep;`
  + `  refreshAc();`
  + `  if (typeof varPicker.focus === 'function') varPicker.focus();`
  + `  return true;`
  + ` }`
  + ` varPicker.value = it.insertText;`
  + ` closeAc();`
  + ` if (commitLeaf) {`
  + `  const norm = acNormalizeExpr(it.insertText);`
  + `  addVarOrGroup(norm);`
  + `  varPicker.value = '';`
  + ` }`
  + ` return true;`
  + `}`
  + `function groupPreview(nd) {`
  + ` const lim = nd.children.length < 3 ? nd.children.length : 3;`
  + ` const parts = [];`
  + ` for (let i = 0; i < lim; i += 1) {`
  + `  const c = nd.children[i];`
  + `  const v = c.isGroup ? (c.groupKind === 'array' ? '[…]' : '{…}') : (S.decoded.has(c.path) ? S.decoded.get(c.path) : '-');`
  + `  parts.push(nd.groupKind === 'array' ? v : (c.label + ': ' + v));`
  + ` }`
  + ` const more = nd.children.length > lim ? (', … +' + (nd.children.length - lim)) : '';`
  + ` return nd.groupKind === 'array' ? ('[' + parts.join(', ') + more + ']') : ('{ ' + parts.join(', ') + more + ' }');`
  + `}`
  + `function indentStyle(d) {`
  + ` const px = 8 + d * 15;`
  + ` return d <= 0 ? ('padding-left:' + px + 'px') : ('padding-left:' + px + 'px;background-image:repeating-linear-gradient(to right,transparent 0,transparent 14px,rgba(127,127,127,.2) 14px,rgba(127,127,127,.2) 15px);background-size:' + (d * 15) + 'px 100%;background-position:8px 0;background-repeat:no-repeat');`
  + `}`
  + `function findWriteInput(tr) {`
  + ` for (let i = 0; i < tr.children.length; i += 1) {`
  + `  const td = tr.children[i];`
  + `  if (td && td.className === 'w' && td.children && td.children[0]) return td.children[0];`
  + ` }`
  + ` return null;`
  + `}`
  + `function mkVarRow(nd) {`
  + ` const tr = mk('tr');`
  + ` tr.setAttribute('data-name', nd.path);`
  + ` tr.setAttribute('data-group', nd.isGroup ? '1' : '0');`
  + ` tr.setAttribute('data-depth', String(nd.depth));`
  + ` tr.setAttribute('data-watched', (nd.isGroup ? nd.watchedCount > 0 : !!S.watched[nd.path]) ? '1' : '0');`
  + ` if (nd.isGroup) tr.setAttribute('aria-expanded', S.collapsed[nd.path] ? 'false' : 'true');`
  + ` const n = mk('td'); n.className = 'n'; n.title = nd.path + (nd.typeName ? (' : ' + nd.typeName) : ''); n.setAttribute('style', indentStyle(nd.depth));`
  + ` const inner = mk('span'); inner.className = 'n-inner';`
  + ` if (nd.isGroup) {`
  + `  const tw = mk('button'); tw.className = 'twisty'; tw.setAttribute('type', 'button'); tw.setAttribute('data-action', 'toggle'); tw.setAttribute('aria-expanded', S.collapsed[nd.path] ? 'false' : 'true'); tw.textContent = S.collapsed[nd.path] ? '▸' : '▾';`
  + `  const sn = mk('span'); sn.className = 'sym-name'; sn.setAttribute('data-action', 'toggle'); sn.textContent = nd.label;`
  + `  const bd = mk('span'); bd.className = 'tbadge'; bd.setAttribute('data-kind', nd.groupKind); bd.textContent = nd.typeName;`
  + `  inner.appendChild(tw); inner.appendChild(sn); inner.appendChild(bd);`
  + ` } else {`
  + `  const dot = mk('span'); dot.className = 'leaf-dot'; dot.textContent = '·';`
  + `  const sn = mk('span'); sn.className = 'sym-name'; sn.textContent = nd.label;`
  + `  inner.appendChild(dot); inner.appendChild(sn);`
  + `  const meta = S.types.get(nd.path) || null; const tb = typeBadge(meta);`
  + `  if (tb) { const bd = mk('span'); bd.className = 'tbadge'; bd.setAttribute('data-kind', kindOf(meta)); bd.textContent = tb; inner.appendChild(bd); }`
  + ` }`
  + ` n.appendChild(inner);`
  + ` const v = mk('td'); v.className = 'v';`
  + ` if (nd.isGroup) { v.setAttribute('data-action', 'toggle'); v.textContent = groupPreview(nd); }`
  + ` else { v.setAttribute('tabindex', '0'); v.setAttribute('role', 'button'); v.setAttribute('data-action', 'fmt'); v.textContent = '-'; }`
  + ` const a = mk('td'); a.className = 'a';`
  + ` const addrStr = nd.address || S.addrs.get(nd.path) || '';`
  + ` if (addrStr !== '' && !acIsValidMcuAddress(addrStr)) { a.className = 'a invalid'; a.textContent = '<invalid ptr>'; a.title = addrStr; }`
  + ` else { a.textContent = addrStr || '—'; a.title = addrStr; }`
  + ` const w = mk('td'); w.className = 'w';`
  + ` if (nd.isGroup) { w.textContent = '—'; } else {`
  + `  const inp = mk('input'); inp.setAttribute('type', 'text'); inp.setAttribute('data-action', 'write-input'); inp.setAttribute('aria-label', nd.path + ' 書込');`
  + `  const wgo = mk('button'); wgo.className = 'wgo'; wgo.setAttribute('type', 'button'); wgo.setAttribute('data-action', 'write-go'); wgo.textContent = '↵';`
  + `  w.appendChild(inp); w.appendChild(wgo);`
  + ` }`
  + ` const o = mk('td'); o.className = 'o';`
  + ` const add = mk('button'); add.setAttribute('type', 'button'); add.setAttribute('data-action', 'add'); add.textContent = '+'; add.title = '監視に追加';`
  + ` const del = mk('button'); del.setAttribute('type', 'button'); del.setAttribute('data-action', 'remove'); del.textContent = 'x'; del.title = '監視から除外';`
  + ` const plt = mk('button'); plt.setAttribute('type', 'button'); plt.setAttribute('data-action', 'plot'); plt.textContent = '📈'; plt.title = 'グラフに追加';`
  + ` o.appendChild(add); o.appendChild(del); o.appendChild(plt);`
  + ` tr.appendChild(n); tr.appendChild(v); tr.appendChild(a); tr.appendChild(w); tr.appendChild(o);`
  + ` return tr;`
  + `}`
  + `function paintVarRow(tr) {`
  + ` const name = tr.getAttribute('data-name') || '';`
  + ` const vcell = tr.children[1];`
  + ` if (tr.getAttribute('data-group') === '1') { const nd = nodeMap.get(name); if (nd) vcell.textContent = groupPreview(nd); return; }`
  + ` const raw = S.last.has(name) ? S.last.get(name) : '';`
  + ` const fmt = formatOf(name);`
  + ` const d = decodeLeaf(name, raw);`
  + ` const txt = raw === '' ? '-' : (fmt === 'hex' ? String(raw) : (fmt === 'bin' ? d.bin : d.label));`
  + ` const prev = S.decoded.get(name);`
  + ` S.decoded.set(name, txt);`
  + ` if (vcell.textContent !== txt) {`
  + `  vcell.textContent = txt;`
  + `  if (prev !== undefined && prev !== txt && vcell.classList && typeof vcell.classList.add === 'function') {`
  + `   vcell.classList.add('changed');`
  + `   if (typeof setTimeout === 'function') setTimeout(() => { if (vcell.classList) vcell.classList.remove('changed'); }, 260);`
  + `  }`
  + ` }`
  + ` vcell.setAttribute('data-fmt', fmt);`
  + ` const acell = tr.children[2];`
  + ` const addrStr = S.addrs.get(name) || '';`
  + ` if (acell && addrStr !== '') {`
  + `  if (!acIsValidMcuAddress(addrStr)) { acell.className = 'a invalid'; acell.textContent = '<invalid ptr>'; acell.title = addrStr; }`
  + `  else if (acell.textContent !== addrStr) { acell.className = 'a'; acell.textContent = addrStr; acell.title = addrStr; }`
  + ` }`
  + `}`
  + `function applyVarFilter() {`
  + ` if (!varTbody) return;`
  + ` const filt = S.varQuery.trim().toLowerCase();`
  + ` const forceShow = Object.create(null);`
  + ` if (filt !== '') {`
  + `  nodeMap.forEach((nd, path) => {`
  + `   if (path.toLowerCase().indexOf(filt) >= 0 || nd.label.toLowerCase().indexOf(filt) >= 0 || (nd.typeName && nd.typeName.toLowerCase().indexOf(filt) >= 0)) {`
  + `    forceShow[path] = true;`
  + `    const ancs = npAncestorsOf(path); for (let i = 0; i < ancs.length; i += 1) forceShow[ancs[i]] = true;`
  + `   }`
  + `  });`
  + ` }`
  + ` let vis = 0;`
  + ` const kids = varTbody.children;`
  + ` for (let i = 0; i < kids.length; i += 1) {`
  + `  const tr = kids[i]; const name = tr.getAttribute('data-name') || '';`
  + `  const hideW = S.onlyWatched && tr.getAttribute('data-watched') !== '1';`
  + `  let hideS = false, hideC = false;`
  + `  if (filt !== '') hideS = !forceShow[name];`
  + `  else {`
  + `   const ancs = npAncestorsOf(name);`
  + `   for (let k = 0; k < ancs.length; k += 1) if (S.collapsed[ancs[k]]) { hideC = true; break; }`
  + `   const chunkKey = tr.getAttribute('data-chunk');`
  + `   if (!hideC && chunkKey && S.collapsed[chunkKey]) hideC = true;`
  + `  }`
  + `  const h = hideW || hideS || hideC;`
  + `  tr.setAttribute('data-hidden', h ? '1' : '0');`
  + `  if (!h) vis += 1;`
  + ` }`
  + ` if (varEmpty) {`
  + `  if (kids.length === 0) { varEmpty.textContent = '変数がありません。ELF を読み込むか、上の入力欄から構造体・変数を追加してください。'; varEmpty.setAttribute('data-hidden', '0'); }`
  + `  else if (vis === 0) { varEmpty.textContent = '条件に一致する変数がありません。'; varEmpty.setAttribute('data-hidden', '0'); }`
  + `  else varEmpty.setAttribute('data-hidden', '1');`
  + ` }`
  + `}`
  + `function mkChunkRow(parentPath, startIdx, endIdx, depth) {`
  + ` const key = parentPath + '.__chunk_' + startIdx + '_' + endIdx;`
  + ` if (S.collapsed[key] === undefined) S.collapsed[key] = true;`
  + ` const tr = mk('tr');`
  + ` tr.setAttribute('data-name', key);`
  + ` tr.setAttribute('data-group', '1');`
  + ` tr.setAttribute('data-chunk-hdr', '1');`
  + ` tr.setAttribute('data-depth', String(depth));`
  + ` tr.setAttribute('data-watched', '1');`
  + ` tr.setAttribute('aria-expanded', S.collapsed[key] ? 'false' : 'true');`
  + ` const n = mk('td'); n.className = 'n'; n.setAttribute('style', indentStyle(depth));`
  + ` const inner = mk('span'); inner.className = 'n-inner';`
  + ` const tw = mk('button'); tw.className = 'twisty'; tw.setAttribute('type', 'button'); tw.setAttribute('data-action', 'toggle'); tw.setAttribute('aria-expanded', S.collapsed[key] ? 'false' : 'true'); tw.textContent = S.collapsed[key] ? '▸' : '▾';`
  + ` const sn = mk('span'); sn.className = 'sym-name'; sn.setAttribute('data-action', 'toggle'); sn.textContent = '[' + startIdx + '..' + endIdx + ']';`
  + ` const bd = mk('span'); bd.className = 'tbadge'; bd.setAttribute('data-kind', 'array'); bd.textContent = (endIdx - startIdx + 1) + ' items';`
  + ` inner.appendChild(tw); inner.appendChild(sn); inner.appendChild(bd); n.appendChild(inner);`
  + ` const v = mk('td'); v.className = 'v'; v.setAttribute('data-action', 'toggle'); v.textContent = '展開して表示';`
  + ` const a = mk('td'); a.className = 'a'; a.textContent = '—';`
  + ` const w = mk('td'); w.className = 'w'; w.textContent = '—';`
  + ` const o = mk('td'); o.className = 'o';`
  + ` tr.appendChild(n); tr.appendChild(v); tr.appendChild(a); tr.appendChild(w); tr.appendChild(o);`
  + ` return { key: key, tr: tr };`
  + `}`
  + `function rebuildVars() {`
  + ` if (!varTbody) return;`
  + ` rowIndex.clear(); varTbody.textContent = '';`
  + ` buildTree();`
  + ` function walk(nd, chunkKey) {`
  + `  if (S.onlyWatched && (nd.isGroup ? nd.watchedCount === 0 : !S.watched[nd.path])) return;`
  + `  const tr = mkVarRow(nd);`
  + `  if (chunkKey) tr.setAttribute('data-chunk', chunkKey);`
  + `  rowIndex.set(nd.path, tr); varTbody.appendChild(tr); paintVarRow(tr);`
  + `  if (nd.isGroup) {`
  + `   if (nd.groupKind === 'array' && nd.children.length > 32) {`
  + `    for (let s = 0; s < nd.children.length; s += 16) {`
  + `     const e = Math.min(nd.children.length - 1, s + 15);`
  + `     const ch = mkChunkRow(nd.path, s, e, nd.depth + 1);`
  + `     rowIndex.set(ch.key, ch.tr); varTbody.appendChild(ch.tr);`
  + `     for (let k = s; k <= e; k += 1) walk(nd.children[k], ch.key);`
  + `    }`
  + `   } else {`
  + `    for (let i = 0; i < nd.children.length; i += 1) walk(nd.children[i], chunkKey);`
  + `   }`
  + `  }`
  + ` }`
  + ` for (let i = 0; i < treeRoots.length; i += 1) walk(treeRoots[i], '');`
  + ` applyVarFilter();`
  + `}`
  + `function toggleGroup(name) {`
  + ` if (S.collapsed[name]) delete S.collapsed[name]; else S.collapsed[name] = true;`
  + ` const tr = rowIndex.get(name);`
  + ` if (tr) {`
  + `  const col = !!S.collapsed[name];`
  + `  tr.setAttribute('aria-expanded', col ? 'false' : 'true');`
  + `  const tw = tr.children[0] && tr.children[0].children[0] && tr.children[0].children[0].children[0];`
  + `  if (tw) { tw.setAttribute('aria-expanded', col ? 'false' : 'true'); tw.textContent = col ? '▸' : '▾'; }`
  + ` }`
  + ` applyVarFilter();`
  + `}`
  + `function addVarOrGroup(name) {`
  + ` const norm = acNormalizeExpr(name);`
  + ` const nd = nodeMap.get(norm);`
  + ` if (nd && nd.isGroup) {`
  + `  const stack = [nd];`
  + `  while (stack.length > 0) {`
  + `   const cur = stack.pop();`
  + `   if (!cur.isGroup) { if (!S.watched[cur.path]) { S.watched[cur.path] = true; S.order.push(cur.path); vscode.postMessage({ kind: 'var-add', name: cur.path }); } }`
  + `   else for (let i = cur.children.length - 1; i >= 0; i -= 1) stack.push(cur.children[i]);`
  + `  }`
  + `  rebuildVars(); return;`
  + ` }`
  + ` if (norm !== '' && !S.watched[norm]) { S.watched[norm] = true; S.order.push(norm); vscode.postMessage({ kind: 'var-add', name: norm }); rebuildVars(); }`
  + `}`
  + `function removeVarOrGroup(name) {`
  + ` if (S.watched[name]) { delete S.watched[name]; S.order = S.order.filter((n) => n !== name); vscode.postMessage({ kind: 'var-remove', name: name }); rebuildVars(); return; }`
  + ` const desc = npDescendantsOf(name, S.order);`
  + ` if (desc.length > 0) {`
  + `  const drop = Object.create(null);`
  + `  for (let i = 0; i < desc.length; i += 1) { delete S.watched[desc[i]]; drop[desc[i]] = true; vscode.postMessage({ kind: 'var-remove', name: desc[i] }); }`
  + `  S.order = S.order.filter((n) => !drop[n]); rebuildVars();`
  + ` }`
  + `}`
  // Recording & Replay helpers
  + `function formatElapsed(ms) {`
  + ` const s = Math.max(0, ms / 1000);`
  + ` const m = Math.floor(s / 60);`
  + ` const rem = s - m * 60;`
  + ` return (m < 10 ? '0' : '') + m + ':' + (rem < 10 ? '0' : '') + rem.toFixed(1);`
  + `}`
  + `function syncRecUi() {`
  + ` if (recToggleBtn) {`
  + `  recToggleBtn.textContent = S.recording ? '■ 録画停止' : '● 録画開始';`
  + `  if (recToggleBtn.classList) recToggleBtn.classList.toggle('recording', S.recording);`
  + `  recToggleBtn.setAttribute('aria-pressed', S.recording ? 'true' : 'false');`
  + ` }`
  + ` if (recMetaEl) {`
  + `  if (S.recording) {`
  + `   const el = S.recFrames.length > 0 ? S.recFrames[S.recFrames.length - 1].tMs : Math.max(0, Date.now() - S.recStartMs);`
  + `   recMetaEl.textContent = 'REC ' + formatElapsed(el) + ' · ' + S.recFrames.length + ' pts';`
  + `  } else if (S.recFrames.length > 0) {`
  + `   const dur = S.recFrames[S.recFrames.length - 1].tMs;`
  + `   recMetaEl.textContent = '録画済 ' + formatElapsed(dur) + ' · ' + S.recFrames.length + ' pts';`
  + `  } else { recMetaEl.textContent = '未録画'; }`
  + ` }`
  + ` if (actualHzEl) {`
  + `  actualHzEl.textContent = S.actualHz > 0 ? ('実測 ' + S.actualHz.toFixed(1) + ' Hz') : '実測 — Hz';`
  + `  const under = S.actualHz > 0 && S.actualHz < S.recordRateHz * 0.85;`
  + `  actualHzEl.setAttribute('data-under', under ? '1' : '0');`
  + ` }`
  + ` if (modeLiveBtn && modeLiveBtn.classList) modeLiveBtn.classList.toggle('active', S.graphMode === 'live');`
  + ` if (modeReplayBtn && modeReplayBtn.classList) modeReplayBtn.classList.toggle('active', S.graphMode === 'replay');`
  + ` if (replayBarEl) replayBarEl.setAttribute('data-active', S.graphMode === 'replay' ? '1' : '0');`
  + ` if (replayScrubEl) {`
  + `  const mx = Math.max(0, S.recFrames.length - 1);`
  + `  replayScrubEl.max = String(mx);`
  + `  if (S.replayCursorIdx < 0 || S.replayCursorIdx > mx) S.replayCursorIdx = mx;`
  + `  replayScrubEl.value = String(S.replayCursorIdx);`
  + ` }`
  + ` if (replayReadoutEl) {`
  + `  if (S.graphMode === 'replay' && S.recFrames.length > 0 && S.replayCursorIdx >= 0 && S.replayCursorIdx < S.recFrames.length) {`
  + `   const fr = S.recFrames[S.replayCursorIdx];`
  + `   const parts = ['t=' + fr.tMs.toFixed(1) + 'ms'];`
  + `   const lim = Math.min(S.recColumns.length, 6);`
  + `   for (let i = 0; i < lim; i += 1) { const k = S.recColumns[i]; if (fr.values[k] !== undefined) parts.push(k + '=' + fr.values[k]); }`
  + `   if (S.recColumns.length > lim) parts.push('… +' + (S.recColumns.length - lim));`
  + `   replayReadoutEl.textContent = parts.join('  ');`
  + `  } else { replayReadoutEl.textContent = S.recFrames.length === 0 ? '録画データなし' : ''; }`
  + ` }`
  + `}`
  + `function startRecording() {`
  + ` S.recording = true;`
  + ` S.recStartMs = Date.now();`
  + ` S.recColumns = [];`
  + ` S.recColSet = Object.create(null);`
  + ` S.recFrames = [];`
  + ` for (let i = 0; i < S.graphSeries.length; i += 1) { const c = S.graphSeries[i]; if (!S.recColSet[c]) { S.recColSet[c] = true; S.recColumns.push(c); } }`
  + ` for (let i = 0; i < S.order.length; i += 1) { const c = S.order[i]; if (!S.recColSet[c]) { S.recColSet[c] = true; S.recColumns.push(c); } }`
  + ` S.graphMode = 'live';`
  + ` syncRecUi(); drawGraph();`
  + `}`
  + `function stopRecording() {`
  + ` S.recording = false;`
  + ` if (S.recFrames.length > 0) { S.graphMode = 'replay'; S.replayCursorIdx = S.recFrames.length - 1; S.replayZoom = 1; S.replayPan = 0; }`
  + ` syncRecUi(); drawGraph();`
  + `}`
  // Oscilloscope Graph Engine (Live + Replay)
  + `function renderLegend() {`
  + ` const gset = Object.create(null);`
  + ` for (let i = 0; i < S.graphSeries.length; i += 1) gset[S.graphSeries[i]] = true;`
  + ` S.graphSeriesSet = gset;`
  + ` if (!legendEl) return;`
  + ` legendEl.textContent = '';`
  + ` if (S.graphSeries.length === 0) {`
  + `  const sp = mk('span'); sp.style.opacity = '0.6'; sp.style.fontSize = '.82em'; sp.textContent = '左のツリーで 📈 を押すと波形を表示します';`
  + `  legendEl.appendChild(sp); return;`
  + ` }`
  + ` for (let i = 0; i < S.graphSeries.length; i += 1) {`
  + `  const nm = S.graphSeries[i]; const col = TRACE_COLORS[i % TRACE_COLORS.length];`
  + `  const chip = mk('span'); chip.className = 'chip';`
  + `  const dot = mk('span'); dot.className = 'chip-dot'; dot.style.background = col;`
  + `  const lb = mk('span'); lb.textContent = nm;`
  + `  const x = mk('button'); x.className = 'chip-x'; x.setAttribute('type', 'button'); x.setAttribute('data-rm-series', nm); x.textContent = '×'; x.title = nm + ' をグラフから除外';`
  + `  chip.appendChild(dot); chip.appendChild(lb); chip.appendChild(x); legendEl.appendChild(chip);`
  + ` }`
  + `}`
  + `function drawGraph() {`
  + ` if (!canvas || typeof canvas.getContext !== 'function') return;`
  + ` const ctx = canvas.getContext('2d');`
  + ` if (!ctx) return;`
  + ` const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? window.devicePixelRatio : 1;`
  + ` const cw = canvas.clientWidth || 480; const ch = canvas.clientHeight || 240;`
  + ` if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) { canvas.width = Math.round(cw * dpr); canvas.height = Math.round(ch * dpr); }`
  + ` ctx.setTransform(dpr, 0, 0, dpr, 0, 0);`
  + ` ctx.fillStyle = '#111418'; ctx.fillRect(0, 0, cw, ch);`
  + ` const padL = 48, padR = 12, padT = 12, padB = 22;`
  + ` const pw = Math.max(10, cw - padL - padR), ph = Math.max(10, ch - padT - padB);`
  + ` ctx.strokeStyle = 'rgba(127,127,127,0.18)'; ctx.lineWidth = 1;`
  + ` for (let i = 0; i <= 4; i += 1) { const y = padT + (ph * i) / 4; ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + pw, y); ctx.stroke(); }`
  + ` for (let i = 0; i <= 5; i += 1) { const x = padL + (pw * i) / 5; ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke(); }`
  + ` if (S.graphMode === 'replay') {`
  + `  const frames = S.recFrames;`
  + `  const series = S.graphSeries.length > 0 ? S.graphSeries : S.recColumns.slice(0, 6);`
  + `  if (frames.length === 0 || series.length === 0) { if (statsEl) statsEl.textContent = 'REPLAY: 録画データなし'; return; }`
  + `  const totalSpan = Math.max(1, frames[frames.length - 1].tMs - frames[0].tMs);`
  + `  const viewSpan = totalSpan / Math.max(1, S.replayZoom);`
  + `  const tMin = frames[0].tMs + Math.max(0, Math.min(1, S.replayPan)) * Math.max(0, totalSpan - viewSpan);`
  + `  const tMax = tMin + viewSpan;`
  + `  let yMin = Infinity, yMax = -Infinity; const statParts = [];`
  + `  for (let s = 0; s < series.length; s += 1) {`
  + `   const nm = series[s]; let mn = Infinity, mx = -Infinity, sum = 0, cnt = 0, lastV = NaN;`
  + `   for (let i = 0; i < frames.length; i += 1) {`
  + `    const fr = frames[i]; if (fr.tMs < tMin || fr.tMs > tMax) continue;`
  + `    const v = Number(fr.values[nm]); if (!isFinite(v)) continue;`
  + `    if (v < mn) mn = v; if (v > mx) mx = v; sum += v; cnt += 1; lastV = v;`
  + `    if (v < yMin) yMin = v; if (v > yMax) yMax = v;`
  + `   }`
  + `   if (cnt > 0) statParts.push(nm + ' MIN:' + mn.toPrecision(4) + ' MAX:' + mx.toPrecision(4) + ' AVG:' + (sum / cnt).toPrecision(4));`
  + `  }`
  + `  if (statsEl) statsEl.textContent = statParts.length > 0 ? ('REPLAY  ' + statParts.join('  |  ')) : 'REPLAY: 数値データなし';`
  + `  if (!isFinite(yMin) || !isFinite(yMax)) { yMin = -1; yMax = 1; }`
  + `  if (yMin === yMax) { yMin -= 1; yMax += 1; }`
  + `  for (let s = 0; s < series.length; s += 1) {`
  + `   const nm = series[s]; ctx.strokeStyle = TRACE_COLORS[s % TRACE_COLORS.length]; ctx.lineWidth = 1.8; ctx.beginPath(); let started = false;`
  + `   for (let i = 0; i < frames.length; i += 1) {`
  + `    const fr = frames[i]; if (fr.tMs < tMin || fr.tMs > tMax) continue;`
  + `    const v = Number(fr.values[nm]); if (!isFinite(v)) continue;`
  + `    const x = padL + ((fr.tMs - tMin) / viewSpan) * pw;`
  + `    const y = padT + ph - ((v - yMin) / (yMax - yMin)) * ph;`
  + `    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);`
  + `   }`
  + `   ctx.stroke();`
  + `  }`
  + `  if (S.replayCursorIdx >= 0 && S.replayCursorIdx < frames.length) {`
  + `   const cFr = frames[S.replayCursorIdx];`
  + `   if (cFr.tMs >= tMin && cFr.tMs <= tMax) {`
  + `    const cx = padL + ((cFr.tMs - tMin) / viewSpan) * pw;`
  + `    ctx.strokeStyle = '#3794ff'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(cx, padT); ctx.lineTo(cx, padT + ph); ctx.stroke();`
  + `   }`
  + `  }`
  + `  return;`
  + ` }`
  + ` const nowMs = Date.now(); const winMs = S.timebaseSec * 1000; const tMin = nowMs - winMs;`
  + ` let yMin = Infinity, yMax = -Infinity;`
  + ` const statParts = [];`
  + ` for (let s = 0; s < S.graphSeries.length; s += 1) {`
  + `  const nm = S.graphSeries[s]; const pts = S.graphBuf.get(nm) || [];`
  + `  let mn = Infinity, mx = -Infinity, sum = 0, cnt = 0, lastV = NaN;`
  + `  for (let i = 0; i < pts.length; i += 1) {`
  + `   if (pts[i].t < tMin) continue;`
  + `   const v = pts[i].v; if (!isFinite(v)) continue;`
  + `   if (v < mn) mn = v; if (v > mx) mx = v; sum += v; cnt += 1; lastV = v;`
  + `   if (v < yMin) yMin = v; if (v > yMax) yMax = v;`
  + `  }`
  + `  if (cnt > 0) statParts.push(nm + ' CURR:' + lastV.toPrecision(4) + ' MIN:' + mn.toPrecision(4) + ' MAX:' + mx.toPrecision(4) + ' AVG:' + (sum / cnt).toPrecision(4));`
  + ` }`
  + ` if (statsEl) statsEl.textContent = statParts.length > 0 ? statParts.join('  |  ') : 'CURR: —  MIN: —  MAX: —  AVG: —';`
  + ` if (!isFinite(yMin) || !isFinite(yMax)) { yMin = -1; yMax = 1; }`
  + ` if (yMin === yMax) { yMin -= 1; yMax += 1; }`
  + ` if (S.graphYLock && S.lockedRange) { yMin = S.lockedRange[0]; yMax = S.lockedRange[1]; } else if (S.graphYLock) { S.lockedRange = [yMin, yMax]; }`
  + ` if (yMin < 0 && yMax > 0) {`
  + `  const zy = padT + ph - ((0 - yMin) / (yMax - yMin)) * ph;`
  + `  ctx.strokeStyle = 'rgba(255,255,255,0.28)'; ctx.beginPath(); ctx.moveTo(padL, zy); ctx.lineTo(padL + pw, zy); ctx.stroke();`
  + ` }`
  + ` for (let s = 0; s < S.graphSeries.length; s += 1) {`
  + `  const nm = S.graphSeries[s]; const pts = S.graphBuf.get(nm) || [];`
  + `  ctx.strokeStyle = TRACE_COLORS[s % TRACE_COLORS.length]; ctx.lineWidth = 1.8; ctx.beginPath(); let started = false;`
  + `  for (let i = 0; i < pts.length; i += 1) {`
  + `   if (pts[i].t < tMin) continue;`
  + `   const x = padL + ((pts[i].t - tMin) / winMs) * pw;`
  + `   const y = padT + ph - ((pts[i].v - yMin) / (yMax - yMin)) * ph;`
  + `   if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);`
  + `  }`
  + `  ctx.stroke();`
  + ` }`
  + ` if (S.hoverX !== null && S.hoverX >= padL && S.hoverX <= padL + pw) {`
  + `  ctx.strokeStyle = 'rgba(255,255,255,0.45)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(S.hoverX, padT); ctx.lineTo(S.hoverX, padT + ph); ctx.stroke();`
  + ` }`
  + `}`
  // Top bar + Build & Log Dock rendering
  + `function renderHeader() {`
  + ` if (projSel) {`
  + `  projSel.textContent = '';`
  + `  if (S.projects.length === 0) { const o = mk('option'); o.value = ''; o.textContent = '(プロジェクト未検出)'; projSel.appendChild(o); }`
  + `  else for (let i = 0; i < S.projects.length; i += 1) { const pr = S.projects[i]; const o = mk('option'); o.value = pr.dir; o.textContent = pr.name; if (pr.dir === S.selectedDir) o.selected = true; projSel.appendChild(o); }`
  + ` }`
  + ` if (elfBadge) { const parts = []; if (S.mcu) parts.push(S.mcu); if (S.elfPath) parts.push(S.elfPath.split('/').pop()); elfBadge.textContent = parts.length > 0 ? parts.join(' · ') : 'ELF 未設定'; elfBadge.title = S.elfPath || ''; }`
  + ` if (livePill) {`
  + `  const st = S.liveState || (S.liveConnected ? 'running' : 'idle');`
  + `  const lbl = st === 'running' ? 'LIVE 監視中' : st === 'paused' ? '一時停止' : st === 'starting' ? '接続中…' : st === 'error' ? 'LIVE エラー' : '待機';`
  + `  livePill.className = 'live-pill ' + st;`
  + `  livePill.textContent = ''; const dot = mk('span'); dot.className = 'dot'; livePill.appendChild(dot); livePill.appendChild(document.createTextNode(lbl));`
  + ` }`
  + ` if (liveToggleBtn) liveToggleBtn.textContent = (S.liveState === 'running' || S.liveState === 'paused' || S.liveConnected) ? '監視停止' : '監視開始';`
  + ` if (livePauseBtn) livePauseBtn.textContent = S.liveState === 'paused' ? '再開' : '一時停止';`
  + ` syncErrorButton();`
  + `}`
  + `function renderBuildDock() {`
  + ` const st = S.buildStatus || 'idle';`
  + ` const lbl = st === 'ok' ? '成功' : st === 'failed' ? '失敗' : st === 'running' ? 'ビルド中' : '待機';`
  + ` if (buildPill) { buildPill.textContent = lbl; buildPill.className = 'pill ' + (st === 'ok' ? 'ok' : st === 'failed' ? 'bad' : st === 'running' ? 'run' : ''); }`
  + ` if (buildPct) buildPct.textContent = S.buildPercent + '%';`
  + ` if (buildBar) buildBar.value = S.buildPercent;`
  + ` if (flashProgEl) flashProgEl.textContent = S.flashProgress || S.flashResult || '';`
  + ` if (causeBanner && causeText) {`
  + `  const fc = (S.failureCause || '').trim();`
  + `  causeText.textContent = fc;`
  + `  causeBanner.setAttribute('data-empty', fc === '' ? '1' : '0');`
  + ` }`
  + ` if (diagListEl) {`
  + `  diagListEl.textContent = '';`
  + `  if (S.diagnostics.length === 0) { const li = mk('li'); li.style.opacity = '.6'; li.textContent = '診断はありません'; diagListEl.appendChild(li); }`
  + `  else for (let i = 0; i < S.diagnostics.length && i < 200; i += 1) {`
  + `   const d = S.diagnostics[i]; const li = mk('li');`
  + `   const btn = mk('button'); btn.setAttribute('type', 'button'); btn.className = d.kind === 'warning' ? 'diag-item warn' : 'diag-item';`
  + `   btn.setAttribute('data-diag-idx', String(i));`
  + `   const loc = mk('span'); loc.className = 'diag-loc'; loc.textContent = d.file + ':' + d.line + ':' + d.col;`
  + `   const msg = mk('span'); msg.textContent = d.message;`
  + `   btn.appendChild(loc); btn.appendChild(msg); li.appendChild(btn); diagListEl.appendChild(li);`
  + `  }`
  + ` }`
  + ` syncErrorButton();`
  + `}`
  + `function renderLogs() {`
  + ` if (!logView) return;`
  + ` logView.textContent = '';`
  + ` const fq = S.logQuery.trim().toLowerCase();`
  + ` for (let i = 0; i < S.logs.length; i += 1) {`
  + `  const line = S.logs[i];`
  + `  const err = isErrorLine(line);`
  + `  if (S.logFilter === 'error' && !err) continue;`
  + `  if (fq !== '' && line.toLowerCase().indexOf(fq) < 0) continue;`
  + `  const div = mk('div'); div.className = err ? 'log-line err' : (isWarnLine(line) ? 'log-line warn' : 'log-line');`
  + `  div.textContent = line; logView.appendChild(div);`
  + ` }`
  + ` if (typeof logView.scrollHeight === 'number') logView.scrollTop = logView.scrollHeight;`
  + ` syncErrorButton();`
  + `}`
  + `function syncDockTabs() {`
  + ` if (tabBuildBtn && tabBuildBtn.classList) tabBuildBtn.classList.toggle('active', S.dockTab === 'build');`
  + ` if (tabLogBtn && tabLogBtn.classList) tabLogBtn.classList.toggle('active', S.dockTab === 'log');`
  + ` if (paneBuild) paneBuild.setAttribute('data-active', S.dockTab === 'build' ? '1' : '0');`
  + ` if (paneLog) paneLog.setAttribute('data-active', S.dockTab === 'log' ? '1' : '0');`
  + `}`
  // Decoupled Display-Rate Flush
  + `const dirty = Object.create(null);`
  + `let paintQueued = false;`
  + `let lastFlushMs = 0;`
  + `let lastRecUiMs = 0;`
  + `function flushSamples() {`
  + ` paintQueued = false;`
  + ` const now = Date.now();`
  + ` lastFlushMs = now;`
  + ` const names = Object.keys(dirty);`
  + ` const dGroups = Object.create(null);`
  + ` for (let i = 0; i < names.length; i += 1) {`
  + `  const nm = names[i]; delete dirty[nm];`
  + `  const tr = rowIndex.get(nm); if (tr) paintVarRow(tr);`
  + `  const ancs = npAncestorsOf(nm); for (let k = 0; k < ancs.length; k += 1) dGroups[ancs[k]] = true;`
  + ` }`
  + ` const gs = Object.keys(dGroups);`
  + ` for (let i = 0; i < gs.length; i += 1) { const gtr = rowIndex.get(gs[i]); if (gtr) paintVarRow(gtr); }`
  + ` if (S.recording || (now - lastRecUiMs) >= 250) { lastRecUiMs = now; syncRecUi(); }`
  + ` if (!S.graphFreeze && S.graphMode === 'live' && S.graphSeries.length > 0) drawGraph();`
  + `}`
  + `function scheduleFlush() {`
  + ` if (paintQueued) return;`
  + ` paintQueued = true;`
  + ` const minInterval = Math.max(10, Math.round(1000 / recClampHz(S.displayRateHz, 100, 1, 240)));`
  + ` const wait = Math.max(0, lastFlushMs + minInterval - Date.now());`
  + ` if (typeof requestAnimationFrame === 'function') {`
  + `  if (wait > 4 && typeof setTimeout === 'function') { setTimeout(() => requestAnimationFrame(flushSamples), wait); }`
  + `  else { requestAnimationFrame(flushSamples); }`
  + `  return;`
  + ` }`
  + ` flushSamples();`
  + `}`
  + `function onSamples(arr) {`
  + ` const now = Date.now();`
  + ` S.sampleTs.push(now);`
  + ` if (S.sampleTs.length > 600) S.sampleTs.shift();`
  + ` S.actualHz = recComputeActualHz(S.sampleTs, 1000);`
  + ` const recSnap = S.recording ? Object.create(null) : null;`
  + ` const gset = S.graphSeriesSet;`
  + ` for (let i = 0; i < arr.length; i += 1) {`
  + `  const sm = arr[i]; if (!sm || typeof sm.name !== 'string' || sm.name === '') continue;`
  + `  const raw = String(sm.value === undefined || sm.value === null ? '' : sm.value);`
  + `  if (typeof sm.address === 'string' && sm.address !== '') S.addrs.set(sm.name, sm.address);`
  + `  S.last.set(sm.name, raw); dirty[sm.name] = true;`
  + `  const wantPlot = !S.graphFreeze && gset[sm.name] === true;`
  + `  if (wantPlot || recSnap) {`
  + `   const dec = decodeLeaf(sm.name, raw);`
  + `   if (wantPlot && isFinite(dec.num)) {`
  + `    let buf = S.graphBuf.get(sm.name); if (!buf) { buf = []; S.graphBuf.set(sm.name, buf); }`
  + `    buf.push({ t: now, v: dec.num }); if (buf.length > MAX_POINTS) buf.shift();`
  + `   }`
  + `   if (recSnap) {`
  + `    if (!S.recColSet[sm.name]) { S.recColSet[sm.name] = true; S.recColumns.push(sm.name); }`
  + `    recSnap[sm.name] = isFinite(dec.num) ? dec.num : dec.label;`
  + `   }`
  + `  }`
  + ` }`
  + ` if (recSnap && S.recFrames.length < MAX_REC_FRAMES) {`
  + `  for (let i = 0; i < S.recColumns.length; i += 1) {`
  + `   const c = S.recColumns[i];`
  + `   if (recSnap[c] === undefined && S.last.has(c)) {`
  + `    const d2 = decodeLeaf(c, S.last.get(c));`
  + `    recSnap[c] = isFinite(d2.num) ? d2.num : d2.label;`
  + `   }`
  + `  }`
  + `  S.recFrames.push({ tMs: Math.max(0, now - S.recStartMs), values: recSnap });`
  + ` }`
  + ` scheduleFlush();`
  + `}`
  + `function applyBootstrap(st) {`
  + ` if (!st || typeof st !== 'object') return;`
  + ` if (Array.isArray(st.projects)) S.projects = st.projects;`
  + ` if (typeof st.selectedDir === 'string') S.selectedDir = st.selectedDir;`
  + ` if (typeof st.buildStatus === 'string') S.buildStatus = st.buildStatus;`
  + ` if (typeof st.buildPercent === 'number') S.buildPercent = st.buildPercent;`
  + ` if (Array.isArray(st.diagnostics)) S.diagnostics = st.diagnostics;`
  + ` if (typeof st.failureCause === 'string') S.failureCause = st.failureCause;`
  + ` if (typeof st.elfPath === 'string') S.elfPath = st.elfPath;`
  + ` if (typeof st.mcu === 'string') S.mcu = st.mcu;`
  + ` if (typeof st.flashProgress === 'string') S.flashProgress = st.flashProgress;`
  + ` if (typeof st.flashResult === 'string') S.flashResult = st.flashResult;`
  + ` if (typeof st.liveState === 'string') S.liveState = st.liveState;`
  + ` if (typeof st.liveConnected === 'boolean') S.liveConnected = st.liveConnected;`
  + ` if (typeof st.liveHz === 'number' && st.liveHz > 0) S.recordRateHz = recClampHz(st.liveHz, 100, 1, 1000);`
  + ` if (typeof st.displayRateHz === 'number' && st.displayRateHz > 0) S.displayRateHz = recClampHz(st.displayRateHz, 100, 1, 240);`
  + ` if (recRateSel) recRateSel.value = String(S.recordRateHz);`
  + ` if (dispRateSel) dispRateSel.value = String(S.displayRateHz);`
  + ` if (Array.isArray(st.graphSeries)) { S.graphSeries = st.graphSeries.slice(); renderLegend(); drawGraph(); }`
  + ` if (Array.isArray(st.watched)) { S.watched = Object.create(null); S.order = []; for (let i = 0; i < st.watched.length; i += 1) { const w = String(st.watched[i]); if (w && !S.watched[w]) { S.watched[w] = true; S.order.push(w); } } rebuildVars(); }`
  + ` if (typeof st.logTail === 'string' && st.logTail !== '') { S.logs = st.logTail.split(/\\r?\\n/).filter((l) => l !== '').slice(-MAX_LOGS); renderLogs(); }`
  + ` renderHeader(); renderBuildDock(); syncRecUi();`
  + `}`
  // Event wiring
  + `if (projSel) projSel.addEventListener('change', () => { S.selectedDir = projSel.value; vscode.postMessage({ kind: 'project-select', dir: projSel.value }); });`
  + `if (projRefreshBtn) projRefreshBtn.addEventListener('click', () => vscode.postMessage({ kind: 'project-refresh' }));`
  + `if (buildBtn) buildBtn.addEventListener('click', () => vscode.postMessage({ kind: 'build-run' }));`
  + `if (buildFlashBtn) buildFlashBtn.addEventListener('click', () => vscode.postMessage({ kind: 'build-flash' }));`
  + `if (flashBtn) flashBtn.addEventListener('click', () => vscode.postMessage({ kind: 'flash' }));`
  + `if (liveToggleBtn) liveToggleBtn.addEventListener('click', () => { const active = S.liveState === 'running' || S.liveState === 'paused' || S.liveConnected; vscode.postMessage({ kind: active ? 'live-stop' : 'live-start' }); });`
  + `if (livePauseBtn) livePauseBtn.addEventListener('click', () => vscode.postMessage({ kind: S.liveState === 'paused' ? 'live-resume' : 'live-pause' }));`
  + `if (liveReconnectBtn) liveReconnectBtn.addEventListener('click', () => vscode.postMessage({ kind: 'live-reconnect' }));`
  + `if (diagnoseBtn) diagnoseBtn.addEventListener('click', () => vscode.postMessage({ kind: 'diagnose' }));`
  + `if (copyErrBtn) copyErrBtn.addEventListener('click', () => copyTextWithFeedback(buildErrorReport(), copyErrBtn, 'エラーログをコピー', true));`
  + `if (causeCopyBtn) causeCopyBtn.addEventListener('click', () => copyTextWithFeedback(buildErrorReport(), causeCopyBtn, 'エラーログをコピー', true));`
  + `if (varAddBtn) varAddBtn.addEventListener('click', () => {`
  + ` const v = varPicker ? acNormalizeExpr(varPicker.value || '') : '';`
  + ` closeAc();`
  + ` if (v !== '' && (nodeMap.has(v) || S.types.has(v))) { addVarOrGroup(v); if (varPicker) varPicker.value = ''; return; }`
  + ` vscode.postMessage({ kind: 'var-pick', query: v });`
  + `});`
  + `if (varPicker) {`
  + ` varPicker.addEventListener('input', () => refreshAc());`
  + ` varPicker.addEventListener('focus', () => refreshAc());`
  + ` varPicker.addEventListener('blur', () => { if (typeof setTimeout === 'function') setTimeout(closeAc, 120); else closeAc(); });`
  + ` varPicker.addEventListener('keydown', (e) => {`
  + `  if (!e) return;`
  + `  if (e.key === 'ArrowDown' && acItems.length > 0) { if (e.preventDefault) e.preventDefault(); acIdx = (acIdx + 1) % acItems.length; renderAc(); return; }`
  + `  if (e.key === 'ArrowUp' && acItems.length > 0) { if (e.preventDefault) e.preventDefault(); acIdx = (acIdx - 1 + acItems.length) % acItems.length; renderAc(); return; }`
  + `  if (e.key === 'Tab' && acItems.length > 0 && acIdx >= 0) { if (e.preventDefault) e.preventDefault(); acceptAc(acIdx, false); return; }`
  + `  if (e.key === 'Escape') { closeAc(); return; }`
  + `  if (e.key === 'Enter') {`
  + `   if (acItems.length > 0 && acIdx >= 0) { const norm = acNormalizeExpr(varPicker.value || ''); if (acItems[acIdx].path !== norm) { if (e.preventDefault) e.preventDefault(); acceptAc(acIdx, true); return; } }`
  + `   if (varAddBtn) varAddBtn.click();`
  + `  }`
  + ` });`
  + `}`
  + `if (acListEl) {`
  + ` acListEl.addEventListener('mousedown', (e) => {`
  + `  let cur = e && e.target;`
  + `  while (cur && cur !== acListEl) {`
  + `   const idx = cur.getAttribute && cur.getAttribute('data-ac-idx');`
  + `   if (idx !== null && idx !== undefined) { if (e && e.preventDefault) e.preventDefault(); acceptAc(Number(idx), !acItems[Number(idx)]?.isGroup); return; }`
  + `   cur = cur.parentNode;`
  + `  }`
  + ` });`
  + `}`
  + `if (varSearch) varSearch.addEventListener('input', () => { S.varQuery = varSearch.value || ''; applyVarFilter(); });`
  + `if (onlyWatchedChk) onlyWatchedChk.addEventListener('change', () => { S.onlyWatched = !!onlyWatchedChk.checked; rebuildVars(); });`
  + `if (expandAllBtn) expandAllBtn.addEventListener('click', () => { S.collapsed = Object.create(null); rebuildVars(); });`
  + `if (collapseAllBtn) collapseAllBtn.addEventListener('click', () => { nodeMap.forEach((nd, p) => { if (nd.isGroup) S.collapsed[p] = true; }); rebuildVars(); });`
  + `for (let i = 0; i < fmtBtns.length; i += 1) {`
  + ` fmtBtns[i].addEventListener('click', (e) => {`
  + `  const f = e && e.currentTarget && e.currentTarget.getAttribute('data-fmt');`
  + `  if (f === 'dec' || f === 'hex' || f === 'bin') { S.globalFormat = f; S.format = Object.create(null); for (let j = 0; j < fmtBtns.length; j += 1) if (fmtBtns[j].classList) fmtBtns[j].classList.toggle('active', fmtBtns[j].getAttribute('data-fmt') === f); rowIndex.forEach((tr) => paintVarRow(tr)); }`
  + ` });`
  + `}`
  + `if (varTbody) {`
  + ` varTbody.addEventListener('click', (e) => {`
  + `  let cur = e && e.target, actEl = null, tr = null;`
  + `  while (cur && cur !== varTbody) { if (!actEl && cur.getAttribute && cur.getAttribute('data-action')) actEl = cur; if (cur.tagName === 'TR') { tr = cur; break; } cur = cur.parentNode; }`
  + `  if (!tr || !actEl) return;`
  + `  const nm = tr.getAttribute('data-name') || ''; const act = actEl.getAttribute('data-action');`
  + `  if (act === 'toggle') toggleGroup(nm);`
  + `  else if (act === 'fmt') { S.format[nm] = nextFormat(formatOf(nm)); paintVarRow(tr); const ancs = npAncestorsOf(nm); for (let i = 0; i < ancs.length; i += 1) { const g = rowIndex.get(ancs[i]); if (g) paintVarRow(g); } }`
  + `  else if (act === 'write-go') { const inp = findWriteInput(tr); if (inp && String(inp.value || '').trim() !== '') vscode.postMessage({ kind: 'var-write', name: nm, value: String(inp.value).trim() }); }`
  + `  else if (act === 'add') addVarOrGroup(nm);`
  + `  else if (act === 'remove') removeVarOrGroup(nm);`
  + `  else if (act === 'plot') { vscode.postMessage({ kind: 'var-plot', name: nm }); if (S.graphSeries.indexOf(nm) < 0 && !nodeMap.get(nm)?.isGroup) { S.graphSeries.push(nm); renderLegend(); drawGraph(); } }`
  + ` });`
  + ` varTbody.addEventListener('keydown', (e) => {`
  + `  if (!e || !e.target) return;`
  + `  let cur = e.target, actEl = null, tr = null;`
  + `  while (cur && cur !== varTbody) { if (!actEl && cur.getAttribute && cur.getAttribute('data-action')) actEl = cur; if (cur.tagName === 'TR') { tr = cur; break; } cur = cur.parentNode; }`
  + `  if (!tr || !actEl) return;`
  + `  const nm = tr.getAttribute('data-name') || ''; const act = actEl.getAttribute('data-action');`
  + `  if (act === 'write-input' && e.key === 'Enter' && String(actEl.value || '').trim() !== '') vscode.postMessage({ kind: 'var-write', name: nm, value: String(actEl.value).trim() });`
  + `  else if (act === 'fmt' && (e.key === 'Enter' || e.key === ' ')) { S.format[nm] = nextFormat(formatOf(nm)); paintVarRow(tr); }`
  + ` });`
  + `}`
  // Recording & Graph toolbar events
  + `if (recToggleBtn) recToggleBtn.addEventListener('click', () => { if (S.recording) stopRecording(); else startRecording(); });`
  + `if (recRateSel) recRateSel.addEventListener('change', () => { S.recordRateHz = recClampHz(recRateSel.value, 100, 1, 1000); syncRecUi(); vscode.postMessage({ kind: 'live-set-rate', hz: S.recordRateHz }); });`
  + `if (dispRateSel) dispRateSel.addEventListener('change', () => { S.displayRateHz = recClampHz(dispRateSel.value, 100, 1, 240); syncRecUi(); });`
  + `if (modeLiveBtn) modeLiveBtn.addEventListener('click', () => { S.graphMode = 'live'; syncRecUi(); drawGraph(); });`
  + `if (modeReplayBtn) modeReplayBtn.addEventListener('click', () => { S.graphMode = 'replay'; syncRecUi(); drawGraph(); });`
  + `if (recExportBtn) recExportBtn.addEventListener('click', () => { if (S.recFrames.length === 0) return; const csv = recToCsv(S.recColumns, S.recFrames); vscode.postMessage({ kind: 'rec-export-csv', csv: csv, suggestedName: 'stm32-recording.csv' }); });`
  + `if (recImportBtn) recImportBtn.addEventListener('click', () => vscode.postMessage({ kind: 'rec-import-csv' }));`
  + `if (graphPopoutBtn) graphPopoutBtn.addEventListener('click', () => vscode.postMessage({ kind: 'graph-popout' }));`
  + `if (replayScrubEl) replayScrubEl.addEventListener('input', () => { S.replayCursorIdx = Math.max(0, Math.min(S.recFrames.length - 1, Number(replayScrubEl.value) || 0)); syncRecUi(); drawGraph(); });`
  + `if (replayZInBtn) replayZInBtn.addEventListener('click', () => { S.replayZoom = Math.min(32, S.replayZoom * 2); drawGraph(); });`
  + `if (replayZOutBtn) replayZOutBtn.addEventListener('click', () => { S.replayZoom = Math.max(1, S.replayZoom / 2); if (S.replayZoom <= 1) S.replayPan = 0; drawGraph(); });`
  + `if (replayZResetBtn) replayZResetBtn.addEventListener('click', () => { S.replayZoom = 1; S.replayPan = 0; drawGraph(); });`
  + `for (let i = 0; i < tbBtns.length; i += 1) {`
  + ` tbBtns[i].addEventListener('click', (e) => {`
  + `  const sec = Number(e && e.currentTarget && e.currentTarget.getAttribute('data-tb'));`
  + `  if (isFinite(sec) && sec > 0) { S.timebaseSec = sec; for (let j = 0; j < tbBtns.length; j += 1) if (tbBtns[j].classList) tbBtns[j].classList.toggle('active', Number(tbBtns[j].getAttribute('data-tb')) === sec); drawGraph(); }`
  + ` });`
  + `}`
  + `if (freezeBtn) freezeBtn.addEventListener('click', () => { S.graphFreeze = !S.graphFreeze; if (freezeBtn.classList) freezeBtn.classList.toggle('active', S.graphFreeze); freezeBtn.setAttribute('aria-pressed', S.graphFreeze ? 'true' : 'false'); });`
  + `if (yLockBtn) yLockBtn.addEventListener('click', () => { S.graphYLock = !S.graphYLock; if (!S.graphYLock) S.lockedRange = null; if (yLockBtn.classList) yLockBtn.classList.toggle('active', S.graphYLock); yLockBtn.setAttribute('aria-pressed', S.graphYLock ? 'true' : 'false'); drawGraph(); });`
  + `if (graphClearBtn) graphClearBtn.addEventListener('click', () => { S.graphBuf.clear(); drawGraph(); });`
  + `if (graphCsvBtn) graphCsvBtn.addEventListener('click', () => { if (S.recFrames.length > 0) { vscode.postMessage({ kind: 'rec-export-csv', csv: recToCsv(S.recColumns, S.recFrames), suggestedName: 'stm32-recording.csv' }); } else { vscode.postMessage({ kind: 'graph-download-csv' }); } });`
  + `if (legendEl) legendEl.addEventListener('click', (e) => {`
  + ` const rm = e && e.target && e.target.getAttribute && e.target.getAttribute('data-rm-series');`
  + ` if (rm) { S.graphSeries = S.graphSeries.filter((n) => n !== rm); vscode.postMessage({ kind: 'graph-remove', name: rm }); renderLegend(); drawGraph(); }`
  + `});`
  + `if (canvas) {`
  + ` canvas.addEventListener('mousemove', (e) => { if (!e || typeof canvas.getBoundingClientRect !== 'function') return; const r = canvas.getBoundingClientRect(); S.hoverX = e.clientX - r.left; if (crosshairEl) crosshairEl.textContent = 't: -' + ((1 - Math.max(0, Math.min(1, (S.hoverX - 48) / Math.max(1, r.width - 60)))) * S.timebaseSec).toFixed(2) + 's'; drawGraph(); });`
  + ` canvas.addEventListener('mouseleave', () => { S.hoverX = null; if (crosshairEl) crosshairEl.textContent = ''; drawGraph(); });`
  + `}`
  + `if (dockToggleBtn && dockEl) dockToggleBtn.addEventListener('click', () => { S.dockCollapsed = !S.dockCollapsed; dockEl.setAttribute('data-collapsed', S.dockCollapsed ? '1' : '0'); dockToggleBtn.textContent = S.dockCollapsed ? '▲ 展開' : '▼ 折畳'; });`
  + `if (tabBuildBtn) tabBuildBtn.addEventListener('click', () => { S.dockTab = 'build'; syncDockTabs(); });`
  + `if (tabLogBtn) tabLogBtn.addEventListener('click', () => { S.dockTab = 'log'; syncDockTabs(); });`
  + `if (diagListEl) diagListEl.addEventListener('click', (e) => {`
  + ` let cur = e && e.target; while (cur && cur !== diagListEl) { const idx = cur.getAttribute && cur.getAttribute('data-diag-idx'); if (idx !== null && idx !== undefined) { const d = S.diagnostics[Number(idx)]; if (d) vscode.postMessage({ kind: 'open-diag', file: d.file, line: d.line, col: d.col }); return; } cur = cur.parentNode; }`
  + `});`
  + `if (logAllBtn) logAllBtn.addEventListener('click', () => { S.logFilter = 'all'; if (logAllBtn.classList) logAllBtn.classList.add('active'); if (logErrBtn && logErrBtn.classList) logErrBtn.classList.remove('active'); renderLogs(); });`
  + `if (logErrBtn) logErrBtn.addEventListener('click', () => { S.logFilter = 'error'; if (logErrBtn.classList) logErrBtn.classList.add('active'); if (logAllBtn && logAllBtn.classList) logAllBtn.classList.remove('active'); renderLogs(); });`
  + `if (logSearch) logSearch.addEventListener('input', () => { S.logQuery = logSearch.value || ''; renderLogs(); });`
  + `if (logCopyErrBtn) logCopyErrBtn.addEventListener('click', () => { const errs = S.logs.filter((l) => isErrorLine(l)); copyTextWithFeedback(errs.join('\\n') || buildErrorReport(), logCopyErrBtn, 'エラーのみコピー', true); });`
  + `if (logCopyAllBtn) logCopyAllBtn.addEventListener('click', () => copyTextWithFeedback(S.logs.join('\\n'), logCopyAllBtn, '全ログコピー', false));`
  + `if (logClearBtn) logClearBtn.addEventListener('click', () => { S.logs = []; renderLogs(); vscode.postMessage({ kind: 'log-clear' }); });`
  // Host message bus
  + `window.addEventListener('message', (e) => {`
  + ` const m = (e && e.data) || {}; const k = m.kind;`
  + ` if (k === 'live-bootstrap' && m.state) applyBootstrap(m.state);`
  + ` else if (k === 'live-types') { S.treeMeta = new Map(); const seq = { n: 0 }; if (m.tree) ingestTree(m.tree, '', seq); if (Array.isArray(m.roots)) ingestTree(m.roots, '', seq); S.types = new Map(); if (m.index && typeof m.index === 'object') { const ks = Object.keys(m.index); for (let i = 0; i < ks.length; i += 1) S.types.set(ks[i], m.index[ks[i]]); } S.decoded.clear(); rebuildVars(); }`
  + ` else if (k === 'live-catalog' && Array.isArray(m.roots)) { ingestTree(m.roots, '', { n: S.treeMeta.size }); rebuildVars(); }`
  + ` else if (k === 'live-watchlist' && Array.isArray(m.names)) { S.watched = Object.create(null); S.order = []; for (let i = 0; i < m.names.length; i += 1) { const n = String(m.names[i]); if (n && !S.watched[n]) { S.watched[n] = true; S.order.push(n); } } rebuildVars(); }`
  + ` else if (k === 'live-sample' && Array.isArray(m.samples)) onSamples(m.samples);`
  + ` else if (k === 'live-status') { if (typeof m.state === 'string') S.liveState = m.state; if (m.state === 'error' && typeof m.text === 'string') S.liveError = m.text; else if (m.state === 'running') S.liveError = ''; S.liveConnected = S.liveState === 'running' || S.liveState === 'paused'; renderHeader(); }`
  + ` else if (k === 'build-state' && m.state) { const bs = m.state; S.buildStatus = bs.status || 'idle'; S.buildPercent = typeof bs.buildPercent === 'number' ? bs.buildPercent : (S.buildStatus === 'ok' ? 100 : 0); S.diagnostics = Array.isArray(bs.diagnostics) ? bs.diagnostics : []; S.failureCause = bs.failureCause || ''; if (bs.elfPath) S.elfPath = bs.elfPath; renderHeader(); renderBuildDock(); }`
  + ` else if (k === 'build-progress') { if (typeof m.percent === 'number') { S.buildPercent = Math.max(0, Math.min(100, Math.round(m.percent))); if (buildPct) buildPct.textContent = S.buildPercent + '%'; if (buildBar) buildBar.value = S.buildPercent; } }`
  + ` else if (k === 'flash-progress') { S.flashProgress = typeof m.phase === 'string' ? m.phase : (typeof m.text === 'string' ? m.text : (typeof m.message === 'string' ? m.message : '')); if (typeof m.result === 'string') S.flashResult = m.result; renderHeader(); renderBuildDock(); }`
  + ` else if (k === 'graph-series') { if (Array.isArray(m.names)) { S.graphSeries = m.names.slice(); } else if (Array.isArray(m.series)) { S.graphSeries = m.series.map((x) => (x && typeof x.name === 'string' ? x.name : '')).filter(Boolean); } renderLegend(); drawGraph(); }`
  + ` else if (k === 'rec-loaded-csv' && Array.isArray(m.columns) && Array.isArray(m.frames)) { S.recording = false; S.recColumns = m.columns.slice(); S.recColSet = Object.create(null); for (let i = 0; i < S.recColumns.length; i += 1) S.recColSet[S.recColumns[i]] = true; S.recFrames = m.frames.slice(); S.graphMode = 'replay'; S.replayCursorIdx = Math.max(0, S.recFrames.length - 1); S.replayZoom = 1; S.replayPan = 0; syncRecUi(); drawGraph(); }`
  + ` else if (k === 'log-line' && typeof m.line === 'string') { S.logs.push(m.line); if (S.logs.length > MAX_LOGS) S.logs.shift(); renderLogs(); }`
  + ` else if (k === 'log-append' && Array.isArray(m.lines)) { if (m.lines.length === 0) { S.logs = []; } else { for (let i = 0; i < m.lines.length; i += 1) { S.logs.push(String(m.lines[i])); if (S.logs.length > MAX_LOGS) S.logs.shift(); } } renderHeader(); renderLogs(); }`
  + ` else if (k === 'log-clear') { S.logs = []; renderLogs(); }`
  + `});`
  + `applyBootstrap(__SEED);`
  + `syncDockTabs();`
  + `renderLegend();`
  + `syncRecUi();`
  + `drawGraph();`;

export function workbenchPanelHtml(seed: WorkbenchSeed, nonce: string = makeNonce()): string {
  const safeNonce = escapeHtml(nonce);
  const encoded = JSON.stringify(seed)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const script = WB_SCRIPT.replace("__WB_SEED__", () => encoded);
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${safeNonce}';">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1.0">`
    + `<title>${escapeHtml(WORKBENCH_PANEL_TITLE)}</title>${WB_CSS}</head>`
    + `<body>`
    // Top Command Bar
    + `<header class="cmdbar" role="toolbar" aria-label="STM32 Studio コマンドバー">`
    + `<div class="brand">${escapeHtml(WORKBENCH_PANEL_TITLE)} <span class="ver">v${escapeHtml(EXT_VERSION)}</span></div>`
    + `<div class="cmd-grp">`
    + `<select data-testid="wb-project" class="proj-sel" aria-label="プロジェクト選択"></select>`
    + `<button data-testid="wb-project-refresh" type="button" title="プロジェクトを再検索">↻</button>`
    + `<span data-testid="wb-elf" class="elf-badge">ELF 未設定</span>`
    + `<span data-testid="wb-live-pill" class="live-pill idle"><span class="dot"></span>待機</span>`
    + `</div>`
    + `<span class="cmd-sep" aria-hidden="true"></span>`
    + `<div class="cmd-grp">`
    + `<button data-testid="wb-build" type="button">ビルド</button>`
    + `<button data-testid="wb-build-flash" type="button" class="primary">ビルド&amp;書込</button>`
    + `<button data-testid="wb-flash" type="button">書込</button>`
    + `<button data-testid="wb-live-toggle" type="button">監視開始</button>`
    + `<button data-testid="wb-live-pause" type="button">一時停止</button>`
    + `<button data-testid="wb-live-reconnect" type="button">再接続</button>`
    + `<button data-testid="wb-diagnose" type="button">診断</button>`
    + `</div>`
    + `<button data-testid="wb-copy-error" type="button" class="copy-err-btn" title="ビルド・書込・監視・ログのエラーをまとめてコピー">エラーログをコピー <span data-testid="wb-error-badge" class="err-badge" data-zero="1">0</span></button>`
    + `</header>`
    // Main 2-Column Split Workspace
    + `<main class="split">`
    // Left Pane: Live Expressions (CubeIDE Parity + DWARF Autocomplete)
    + `<section class="pane" aria-label="Live Expressions">`
    + `<div class="pane-hdr"><span class="pane-title">Live Expressions</span>`
    + `<div class="cmd-grp">`
    + `<button data-testid="wb-expand-all" class="mini-btn" type="button">全展開</button>`
    + `<button data-testid="wb-collapse-all" class="mini-btn" type="button">全折畳</button>`
    + `<div class="seg" role="group" aria-label="表示基数">`
    + `<button data-testid="wb-fmt-dec" data-fmt="dec" type="button" class="active">Dec</button>`
    + `<button data-testid="wb-fmt-hex" data-fmt="hex" type="button">Hex</button>`
    + `<button data-testid="wb-fmt-bin" data-fmt="bin" type="button">Bin</button>`
    + `</div></div></div>`
    + `<div class="pane-bar">`
    + `<div class="ac-wrap">`
    + `<input data-testid="wb-var-picker" type="text" autocomplete="off" placeholder="変数 / 構造体式 (例: motor.pid / p_motor-> / arr[0].)" aria-label="変数または構造体式" aria-autocomplete="list">`
    + `<div data-testid="wb-ac-list" class="ac-list" role="listbox" data-open="0"></div>`
    + `</div>`
    + `<button data-testid="wb-var-add" type="button" class="primary mini-btn">追加</button>`
    + `<input data-testid="wb-var-search" type="text" placeholder="フィルタ…" aria-label="変数を検索" style="flex:0.8 1 100px">`
    + `<label class="chk"><input data-testid="wb-only-watched" type="checkbox" checked>監視中のみ</label>`
    + `</div>`
    + `<div class="pane-body">`
    + `<table class="vars" role="treegrid"><colgroup><col class="c-name"><col class="c-val"><col class="c-addr"><col class="c-write"><col class="c-ops"></colgroup>`
    + `<thead><tr><th>式 / 構造体</th><th class="th-val">値 / プレビュー</th><th>アドレス</th><th>書込</th><th class="th-ops">操作</th></tr></thead>`
    + `<tbody data-testid="wb-var-rows"></tbody></table>`
    + `<p data-testid="wb-var-empty" class="empty-state" data-hidden="1"></p>`
    + `</div></section>`
    // Right Pane: Live Oscilloscope Graph + Recording Deck
    + `<section class="pane" aria-label="Live Oscilloscope Graph">`
    + `<div class="pane-hdr"><span class="pane-title">Live Oscilloscope</span>`
    + `<div class="cmd-grp">`
    + `<div class="seg" role="group" aria-label="時間軸">`
    + `<button data-testid="wb-tb-1" data-tb="1" type="button">1s</button>`
    + `<button data-testid="wb-tb-5" data-tb="5" type="button">5s</button>`
    + `<button data-testid="wb-tb-10" data-tb="10" type="button" class="active">10s</button>`
    + `<button data-testid="wb-tb-30" data-tb="30" type="button">30s</button>`
    + `<button data-testid="wb-tb-60" data-tb="60" type="button">60s</button>`
    + `</div>`
    + `<button data-testid="wb-graph-freeze" class="mini-btn" type="button" aria-pressed="false">Freeze</button>`
    + `<button data-testid="wb-graph-ylock" class="mini-btn" type="button" aria-pressed="false">Y-Lock</button>`
    + `<button data-testid="wb-graph-clear" class="mini-btn" type="button">Clear</button>`
    + `<button data-testid="wb-graph-csv" class="mini-btn" type="button">CSV</button>`
    + `<button data-testid="wb-graph-popout" class="mini-btn" type="button" title="グラフを右分割タブに分離">別タブ分離</button>`
    + `</div></div>`
    // Recording Toolbar
    + `<div class="rec-bar" role="toolbar" aria-label="録画とレート設定">`
    + `<button data-testid="wb-rec-toggle" type="button" class="rec-btn" aria-pressed="false">● 録画開始</button>`
    + `<span data-testid="wb-rec-meta" class="rec-meta">未録画</span>`
    + `<label class="rate-lbl">録画<select data-testid="wb-rec-rate" aria-label="録画レート">`
    + `<option value="10">10 Hz</option><option value="20">20 Hz</option><option value="50">50 Hz</option><option value="100" selected>100 Hz</option><option value="200">200 Hz</option><option value="500">500 Hz</option>`
    + `</select></label>`
    + `<label class="rate-lbl">表示<select data-testid="wb-disp-rate" aria-label="表示レート">`
    + `<option value="10">10 Hz</option><option value="20">20 Hz</option><option value="30">30 Hz</option><option value="60">60 Hz</option><option value="100" selected>100 Hz</option>`
    + `</select></label>`
    + `<span data-testid="wb-actual-hz" class="hz-badge" data-under="0">実測 — Hz</span>`
    + `<div class="seg" role="group" aria-label="グラフモード">`
    + `<button data-testid="wb-mode-live" type="button" class="active">LIVE</button>`
    + `<button data-testid="wb-mode-replay" type="button">REPLAY</button>`
    + `</div>`
    + `<button data-testid="wb-rec-export-csv" class="mini-btn" type="button">CSV 書き出し</button>`
    + `<button data-testid="wb-rec-import-csv" class="mini-btn" type="button">CSV 読み込み</button>`
    + `</div>`
    // Replay Scrubber Bar
    + `<div data-testid="wb-replay-bar" class="replay-bar" data-active="0">`
    + `<input data-testid="wb-replay-scrub" type="range" min="0" max="0" value="0" aria-label="リプレイシーク">`
    + `<button data-testid="wb-replay-zin" class="mini-btn" type="button" title="ズームイン">+</button>`
    + `<button data-testid="wb-replay-zout" class="mini-btn" type="button" title="ズームアウト">−</button>`
    + `<button data-testid="wb-replay-zreset" class="mini-btn" type="button">全体</button>`
    + `<span data-testid="wb-replay-readout" class="replay-readout"></span>`
    + `</div>`
    + `<div class="scope-wrap">`
    + `<canvas data-testid="wb-canvas" class="scope"></canvas>`
    + `<div data-testid="wb-crosshair" class="crosshair-readout"></div>`
    + `</div>`
    + `<div data-testid="wb-legend" class="legend-bar"></div>`
    + `<div data-testid="wb-stats" class="stats-bar">CURR: —  MIN: —  MAX: —  AVG: —</div>`
    + `</section>`
    + `</main>`
    // Bottom Collapsible Dock
    + `<section data-testid="wb-dock" class="dock" data-collapsed="0" aria-label="ビルドとログ">`
    + `<div class="dock-hdr">`
    + `<div class="dock-tabs" role="tablist">`
    + `<button data-testid="wb-tab-build" type="button" class="dock-tab active" role="tab">ビルド &amp; 診断</button>`
    + `<button data-testid="wb-tab-log" type="button" class="dock-tab" role="tab">ログ &amp; エラー</button>`
    + `</div>`
    + `<button data-testid="wb-dock-toggle" class="mini-btn" type="button">▼ 折畳</button>`
    + `</div>`
    + `<div class="dock-body">`
    + `<div data-testid="wb-pane-build" class="dock-pane" data-active="1">`
    + `<div class="build-row">`
    + `<span data-testid="wb-build-pill" class="pill">待機</span>`
    + `<span data-testid="wb-build-pct">0%</span>`
    + `<progress data-testid="wb-build-bar" max="100" value="0"></progress>`
    + `<span data-testid="wb-flash-progress" style="opacity:.78;font-size:.86em"></span>`
    + `</div>`
    + `<div data-testid="wb-failure-banner" class="cause-banner" data-empty="1">`
    + `<p data-testid="wb-failure-cause" class="cause-text"></p>`
    + `<button data-testid="wb-cause-copy" type="button" class="mini-btn">エラーログをコピー</button>`
    + `</div>`
    + `<ul data-testid="wb-diags" class="diag-list"></ul>`
    + `</div>`
    + `<div data-testid="wb-pane-log" class="dock-pane" data-active="0">`
    + `<div class="log-bar">`
    + `<div class="seg"><button data-testid="wb-log-all" type="button" class="active">すべて</button><button data-testid="wb-log-errors" type="button">エラーのみ</button></div>`
    + `<input data-testid="wb-log-search" type="text" placeholder="ログを検索…" aria-label="ログを検索" style="flex:1 1 140px">`
    + `<button data-testid="wb-log-copy-errors" type="button" class="mini-btn">エラーのみコピー</button>`
    + `<button data-testid="wb-log-copy-all" type="button" class="mini-btn">全ログコピー</button>`
    + `<button data-testid="wb-log-clear" type="button" class="mini-btn">消去</button>`
    + `</div>`
    + `<div data-testid="wb-log-list" class="log-view"></div>`
    + `</div>`
    + `</div></section>`
    + `<script nonce="${safeNonce}">${script}</` + `script>`
    + `</body></html>`;
}

let postTarget: vscode.Webview | undefined;

export function mountWorkbenchPanel(webview: vscode.Webview, seed: WorkbenchSeed): void {
  postTarget = webview;
  webview.options = { enableScripts: true };
  webview.html = workbenchPanelHtml(seed);
}

export function unmountWorkbenchPanel(webview: vscode.Webview): void {
  if (postTarget === webview) {
    postTarget = undefined;
  }
}

export function pushWorkbenchMessage(msg: unknown): void {
  if (postTarget !== undefined) {
    void postTarget.postMessage(msg);
  }
}
