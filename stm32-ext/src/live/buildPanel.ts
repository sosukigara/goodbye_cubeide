import { randomBytes } from "node:crypto";
import type * as vscode from "vscode";
import type { BuildPanelState } from "../build/backend.js";
import { EXT_VERSION } from "../version.js";

export const BUILD_PANEL_VIEW_TYPE = "stm32ext.build";
export const BUILD_PANEL_TITLE = "STM32 Build";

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

const BUILD_CSS = `<style>`
  + `*,*::before,*::after{box-sizing:border-box}`
  + `html,body{height:100%}`
  + `body{font-family:var(--vscode-font-family,sans-serif);font-size:var(--vscode-font-size,13px);line-height:1.45;color:var(--vscode-foreground,#ccc);margin:0;padding:18px 22px;overflow:auto;background:transparent}`
  + `.wrap{max-width:960px}`
  + `.head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:4px}`
  + `h1{font-size:1.15em;font-weight:700;margin:0;padding:0 0 0 10px;border-left:3px solid var(--vscode-textLink-foreground,#3794ff);letter-spacing:.03em;display:flex;align-items:center;gap:8px}`
  + `h1 .ver{font-family:var(--vscode-editor-font-family,monospace);font-weight:500;font-size:.72em;opacity:.7;padding:1px 7px;border-radius:999px;background:rgba(127,127,127,.14)}`
  + `.sub{opacity:.68;font-size:.9em;margin:4px 0 14px}`
  + `.bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:14px}`
  + `button{font:inherit;font-weight:500;padding:6px 15px;border-radius:6px;border:1px solid rgba(127,127,127,.22);cursor:pointer;background:var(--vscode-button-secondaryBackground,#3a3d41);color:var(--vscode-button-secondaryForeground,#ccc);transition:background-color .14s ease,border-color .14s ease,filter .14s ease,transform .08s ease}`
  + `button:hover:not(:disabled){filter:brightness(1.14);border-color:rgba(127,127,127,.4)}`
  + `button:active:not(:disabled){transform:translateY(1px)}`
  + `button.primary{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);border-color:transparent}`
  + `button.primary:hover:not(:disabled){background:var(--vscode-button-hoverBackground,#1177bb);filter:none}`
  + `button:disabled{opacity:.42;cursor:not-allowed}`
  + `button:focus-visible{outline:2px solid var(--vscode-focusBorder,#007fd4);outline-offset:1px}`
  + `.status{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:0 0 10px;padding:11px 14px;background:var(--vscode-editorWidget-background,rgba(127,127,127,.07));border:1px solid var(--vscode-widget-border,rgba(127,127,127,.22));border-radius:10px}`
  + `.pill{font-weight:700;font-size:.88em;padding:2px 12px;border-radius:999px;background:rgba(127,127,127,.16);letter-spacing:.02em}`
  + `.pill.ok{color:var(--vscode-testing-iconPassed,#4fc34f);background:rgba(56,138,52,.18)}`
  + `.pill.bad{color:var(--vscode-testing-iconFailed,#f14c4c);background:rgba(241,76,76,.18)}`
  + `.pill.run{color:var(--vscode-testing-iconQueued,#e2c000);background:rgba(204,167,0,.18);animation:pulse 1.6s ease-in-out infinite}`
  + `.pill.idle{opacity:.7;font-weight:500}`
  + `@keyframes pulse{0%,100%{opacity:1}50%{opacity:.65}}`
  + `.counts{display:inline-flex;gap:6px;align-items:center}`
  + `.count-pill{font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums;font-size:.84em;font-weight:600;padding:2px 9px;border-radius:999px;border:1px solid transparent;transition:opacity .15s ease,background-color .15s ease}`
  + `.count-pill.err{color:var(--vscode-testing-iconFailed,#f14c4c);background:rgba(241,76,76,.14);border-color:rgba(241,76,76,.28)}`
  + `.count-pill.warn{color:var(--vscode-editorWarning-foreground,#cca700);background:rgba(204,167,0,.14);border-color:rgba(204,167,0,.28)}`
  + `.count-pill.zero{opacity:.45;background:rgba(127,127,127,.1);border-color:rgba(127,127,127,.16);color:inherit}`
  + `.pct,.elapsed{font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums;opacity:.88;font-weight:600;font-size:.92em}`
  + `.elapsed:empty{display:none}`
  + `.path{font-family:var(--vscode-editor-font-family,monospace);font-size:.88em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%;opacity:.72;margin-left:auto}`
  + `.path:empty{display:none}`
  + `progress{width:100%;height:7px;border-radius:999px;overflow:hidden;margin:0 0 14px;appearance:none;-webkit-appearance:none;border:none;background:rgba(127,127,127,.18)}`
  + `progress::-webkit-progress-bar{background:rgba(127,127,127,.18);border-radius:999px}`
  + `progress::-webkit-progress-value{background:var(--vscode-textLink-foreground,#3794ff);border-radius:999px;transition:width .2s ease}`
  + `progress::-moz-progress-bar{background:var(--vscode-textLink-foreground,#3794ff);border-radius:999px}`
  + `progress.ok::-webkit-progress-value{background:var(--vscode-testing-iconPassed,#4fc34f)}`
  + `progress.ok::-moz-progress-bar{background:var(--vscode-testing-iconPassed,#4fc34f)}`
  + `progress.bad::-webkit-progress-value{background:var(--vscode-testing-iconFailed,#f14c4c)}`
  + `progress.bad::-moz-progress-bar{background:var(--vscode-testing-iconFailed,#f14c4c)}`
  + `.diag-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:0 0 8px}`
  + `.filters{display:inline-flex;gap:4px;padding:3px;border-radius:8px;background:rgba(127,127,127,.09);border:1px solid rgba(127,127,127,.18)}`
  + `.filter-btn{padding:4px 11px;font-size:.86em;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--vscode-foreground,#ccc);opacity:.78}`
  + `.filter-btn:hover:not(:disabled){opacity:1;background:rgba(127,127,127,.14);filter:none;border-color:transparent}`
  + `.filter-btn.active{opacity:1;font-weight:600;background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);border-color:transparent}`
  + `.filter-btn.active:hover:not(:disabled){background:var(--vscode-button-hoverBackground,#1177bb)}`
  + `.copy-btn{padding:5px 13px;font-size:.86em;font-weight:600;border-radius:6px;display:inline-flex;align-items:center;gap:6px}`
  + `.copy-btn.has-err{background:rgba(241,76,76,.16);color:var(--vscode-testing-iconFailed,#f14c4c);border-color:rgba(241,76,76,.42)}`
  + `.copy-btn.has-err:hover:not(:disabled){background:rgba(241,76,76,.24);border-color:rgba(241,76,76,.6);filter:none}`
  + `.copy-btn.copied{color:var(--vscode-testing-iconPassed,#4fc34f);border-color:rgba(79,195,79,.45);background:rgba(56,138,52,.16)}`
  + `.diags{margin:0;padding:8px 10px;list-style:none;background:var(--vscode-editorWidget-background,rgba(127,127,127,.05));border:1px solid var(--vscode-widget-border,rgba(127,127,127,.2));border-radius:10px}`
  + `.diags:empty{display:none}`
  + `.diags li{margin:2px 0}`
  + `.diags li+li{border-top:1px solid rgba(127,127,127,.1);padding-top:2px}`
  + `.diag{display:flex;align-items:baseline;gap:8px;font-family:var(--vscode-editor-font-family,monospace);font-size:.9em;color:var(--vscode-textLink-foreground,#3794ff);text-decoration:none;padding:6px 8px;border-radius:6px;border-left:3px solid var(--vscode-testing-iconFailed,#f14c4c);transition:background-color .12s ease}`
  + `.diag:hover{background:var(--vscode-list-hoverBackground,rgba(127,127,127,.14))}`
  + `.diag:focus-visible{outline:1px solid var(--vscode-focusBorder,#007fd4)}`
  + `.diag.warn{color:var(--vscode-editorWarning-foreground,#cca700);border-left-color:var(--vscode-editorWarning-foreground,#cca700)}`
  + `.diag-tag{flex:0 0 auto;font-size:.76em;font-weight:700;padding:1px 6px;border-radius:4px;letter-spacing:.03em;background:rgba(241,76,76,.16);color:var(--vscode-testing-iconFailed,#f14c4c)}`
  + `.diag.warn .diag-tag{background:rgba(204,167,0,.18);color:var(--vscode-editorWarning-foreground,#cca700)}`
  + `.diag-loc{flex:0 1 auto;opacity:.85;white-space:nowrap}`
  + `.diag-msg{flex:1 1 auto;color:var(--vscode-foreground,#ccc);word-break:break-word}`
  + `.empty{opacity:.62;padding:6px 8px;font-size:.92em}`
  + `.more{padding:6px 8px;display:flex;align-items:center;gap:8px}`
  + `.more-btn{padding:3px 10px;font-size:.84em;font-family:var(--vscode-editor-font-family,monospace)}`
  + `.cause{white-space:pre-wrap;font-family:var(--vscode-editor-font-family,monospace);font-size:.88em;opacity:.92;margin:10px 0 0;padding:10px 12px;border-radius:8px;background:rgba(241,76,76,.09);border:1px solid rgba(241,76,76,.26);border-left:3px solid var(--vscode-testing-iconFailed,#f14c4c)}`
  + `.cause:empty{display:none}`
  + `::-webkit-scrollbar{width:10px;height:10px}`
  + `::-webkit-scrollbar-thumb{background:rgba(127,127,127,.35);border-radius:999px;border:2px solid transparent;background-clip:content-box}`
  + `::-webkit-scrollbar-track{background:transparent}`
  + `</style>`;

const BUILD_SCRIPT = `var __SEED = __BUILD_SEED__;`
  + `const vscode = acquireVsCodeApi();`
  + `const q = (s) => document.querySelector(s);`
  + `const pill = q('[data-testid="build-pill"]');`
  + `const pct = q('[data-testid="build-pct"]');`
  + `const bar = q('[data-testid="build-bar"]');`
  + `const elf = q('[data-testid="build-elf"]');`
  + `const elapsed = q('[data-testid="build-elapsed"]');`
  + `const errCountEl = q('[data-testid="build-err-count"]');`
  + `const warnCountEl = q('[data-testid="build-warn-count"]');`
  + `const diags = q('[data-testid="build-diags"]');`
  + `const cause = q('[data-testid="build-cause"]');`
  + `const runBtn = q('[data-testid="build-run"]');`
  + `const flashBtn = q('[data-testid="build-flash"]');`
  + `const copyBtn = q('[data-testid="build-copy"]');`
  + `const filterBtns = Array.from(document.querySelectorAll('[data-filter]'));`
  + `const DIAG_CAP = 100;`
  + `let lastState = null;`
  + `let activeFilter = 'all';`
  + `let showAllDiags = false;`
  + `let copyTimer = null;`
  + `try {`
  + ` const saved = typeof vscode.getState === 'function' ? vscode.getState() : null;`
  + ` if (saved && (saved.activeFilter === 'all' || saved.activeFilter === 'error' || saved.activeFilter === 'warning')) activeFilter = saved.activeFilter;`
  + `} catch (_) {}`
  + `function saveUiState() {`
  + ` try { if (typeof vscode.setState === 'function') vscode.setState({ activeFilter: activeFilter }); } catch (_) {}`
  + `}`
  + `function clampPercent(v) {`
  + ` const n = Number(v);`
  + ` if (!isFinite(n)) return 0;`
  + ` if (n < 0) return 0;`
  + ` if (n > 100) return 100;`
  + ` return Math.round(n);`
  + `}`
  + `function getFilteredDiags(list) {`
  + ` if (activeFilter === 'error') return list.filter((d) => d.kind !== 'warning');`
  + ` if (activeFilter === 'warning') return list.filter((d) => d.kind === 'warning');`
  + ` return list;`
  + `}`
  + `function syncFilterButtons() {`
  + ` for (let i = 0; i < filterBtns.length; i += 1) {`
  + `  const btn = filterBtns[i];`
  + `  const on = btn.getAttribute('data-filter') === activeFilter;`
  + `  if (btn.classList && typeof btn.classList.toggle === 'function') btn.classList.toggle('active', on);`
  + `  btn.setAttribute('aria-pressed', on ? 'true' : 'false');`
  + ` }`
  + `}`
  + `function hasCopyableLog(state) {`
  + ` const list = (state && Array.isArray(state.diagnostics)) ? state.diagnostics : [];`
  + ` const fc = (state && typeof state.failureCause === 'string') ? state.failureCause.trim() : '';`
  + ` return getFilteredDiags(list).length > 0 || fc !== '';`
  + `}`
  + `function renderDiags(state) {`
  + ` const st = (state && state.status) || 'idle';`
  + ` const list = (state && Array.isArray(state.diagnostics)) ? state.diagnostics : [];`
  + ` const filtered = getFilteredDiags(list);`
  + ` const fc = (state && typeof state.failureCause === 'string') ? state.failureCause.trim() : '';`
  + ` const hasErr = fc !== '' || list.some((d) => d.kind !== 'warning');`
  + ` if (copyBtn) {`
  + `  copyBtn.disabled = !hasCopyableLog(state);`
  + `  if (copyBtn.classList && typeof copyBtn.classList.toggle === 'function') copyBtn.classList.toggle('has-err', hasErr);`
  + ` }`
  + ` if (!diags) return;`
  + ` diags.textContent = '';`
  + ` if (list.length === 0) {`
  + `  const li = document.createElement('li'); li.className = 'empty'; li.textContent = st === 'failed' ? '診断なし' : 'エラーはありません'; diags.appendChild(li);`
  + `  return;`
  + ` }`
  + ` if (filtered.length === 0) {`
  + `  const li = document.createElement('li'); li.className = 'empty';`
  + `  li.textContent = activeFilter === 'error' ? 'エラーはありません' : '警告はありません';`
  + `  diags.appendChild(li);`
  + `  return;`
  + ` }`
  + ` const limit = showAllDiags ? filtered.length : Math.min(filtered.length, DIAG_CAP);`
  + ` for (let i = 0; i < limit; i += 1) {`
  + `  const d = filtered[i];`
  + `  const isWarn = d.kind === 'warning';`
  + `  const li = document.createElement('li');`
  + `  const a = document.createElement('a');`
  + `  a.className = isWarn ? 'diag warn' : 'diag';`
  + `  a.href = 'command:stm32ext.openBuildDiag?' + encodeURIComponent(JSON.stringify([{ file: d.file, line: d.line, col: d.col }]));`
  + `  const tag = document.createElement('span'); tag.className = 'diag-tag'; tag.textContent = isWarn ? 'WARN' : 'ERR';`
  + `  const loc = document.createElement('span'); loc.className = 'diag-loc'; loc.textContent = d.file + ':' + d.line + ':' + d.col;`
  + `  const msg = document.createElement('span'); msg.className = 'diag-msg'; msg.textContent = d.message;`
  + `  a.appendChild(tag); a.appendChild(loc); a.appendChild(msg);`
  + `  li.appendChild(a); diags.appendChild(li);`
  + ` }`
  + ` if (!showAllDiags && filtered.length > DIAG_CAP) {`
  + `  const li = document.createElement('li'); li.className = 'more';`
  + `  const btn = document.createElement('button');`
  + `  btn.type = 'button';`
  + `  btn.className = 'more-btn';`
  + `  btn.setAttribute('data-testid', 'build-show-all');`
  + `  btn.textContent = '他 ' + (filtered.length - DIAG_CAP) + ' 件をすべて表示';`
  + `  btn.addEventListener('click', () => { showAllDiags = true; renderDiags(lastState); });`
  + `  li.appendChild(btn); diags.appendChild(li);`
  + ` }`
  + `}`
  + `function paintProgress(progress) {`
  + ` if (!progress || progress.percent === null || progress.percent === undefined) return;`
  + ` const p = clampPercent(progress.percent);`
  + ` if (pct) pct.textContent = p + '%';`
  + ` if (bar) bar.value = p;`
  + `}`
  + `function paintState(state) {`
  + ` const st = (state && state.status) || 'idle';`
  + ` const label = st === 'ok' ? '成功' : st === 'failed' ? '失敗' : st === 'running' ? 'ビルド中' : '待機';`
  + ` if (pill) { pill.textContent = label; pill.className = 'pill ' + (st === 'ok' ? 'ok' : st === 'failed' ? 'bad' : st === 'running' ? 'run' : 'idle'); }`
  + ` let p = 0;`
  + ` if (state && state.buildPercent !== undefined && state.buildPercent !== null) p = clampPercent(state.buildPercent);`
  + ` else if (st === 'ok') p = 100;`
  + ` if (pct) pct.textContent = p + '%';`
  + ` if (bar) { bar.value = p; bar.className = st === 'ok' ? 'ok' : st === 'failed' ? 'bad' : ''; }`
  + ` const ep = (state && state.elfPath) || '';`
  + ` if (elf) { elf.textContent = ep; elf.title = ep; }`
  + ` if (elapsed) elapsed.textContent = (state && state.elapsedMs !== undefined && state.elapsedMs !== null) ? (state.elapsedMs / 1000).toFixed(1) + 's' : '';`
  + ` const list = (state && Array.isArray(state.diagnostics)) ? state.diagnostics : [];`
  + ` let errCount = 0; let warnCount = 0;`
  + ` for (let i = 0; i < list.length; i += 1) {`
  + `  if (list[i].kind === 'warning') warnCount += 1; else errCount += 1;`
  + ` }`
  + ` if (errCountEl) { errCountEl.textContent = 'エラー ' + errCount; errCountEl.className = 'count-pill err' + (errCount === 0 ? ' zero' : ''); }`
  + ` if (warnCountEl) { warnCountEl.textContent = '警告 ' + warnCount; warnCountEl.className = 'count-pill warn' + (warnCount === 0 ? ' zero' : ''); }`
  + ` syncFilterButtons();`
  + ` renderDiags(state);`
  + ` if (cause) cause.textContent = (state && state.failureCause) || '';`
  + ` const busy = st === 'running';`
  + ` if (runBtn) runBtn.disabled = busy;`
  + ` if (flashBtn) flashBtn.disabled = busy;`
  + `}`
  + `function fallbackCopy(text) {`
  + ` const ta = document.createElement('textarea');`
  + ` ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';`
  + ` document.body.appendChild(ta); ta.focus(); ta.select();`
  + ` try { document.execCommand('copy'); } catch (_) {}`
  + ` document.body.removeChild(ta);`
  + `}`
  + `function copyDiagnostics() {`
  + ` const list = (lastState && Array.isArray(lastState.diagnostics)) ? lastState.diagnostics : [];`
  + ` const filtered = getFilteredDiags(list);`
  + ` const fc = (lastState && typeof lastState.failureCause === 'string') ? lastState.failureCause.trim() : '';`
  + ` if (filtered.length === 0 && fc === '') return;`
  + ` const sections = [];`
  + ` if (fc !== '') sections.push('=== Failure Cause ===\\n' + fc);`
  + ` if (filtered.length > 0) {`
  + `  const lines = filtered.map((d) => d.file + ':' + d.line + ':' + d.col + ' [' + (d.kind === 'warning' ? 'warning' : 'error') + '] ' + d.message);`
  + `  sections.push('=== Diagnostics (' + filtered.length + ') ===\\n' + lines.join('\\n'));`
  + ` }`
  + ` const text = sections.join('\\n\\n');`
  + ` const done = () => {`
  + `  if (!copyBtn) return;`
  + `  copyBtn.textContent = 'コピー完了 ✓';`
  + `  if (copyBtn.classList && typeof copyBtn.classList.add === 'function') copyBtn.classList.add('copied');`
  + `  if (copyTimer && typeof clearTimeout === 'function') clearTimeout(copyTimer);`
  + `  if (typeof setTimeout === 'function') copyTimer = setTimeout(() => { copyBtn.textContent = 'エラーログをコピー'; if (copyBtn.classList && typeof copyBtn.classList.remove === 'function') copyBtn.classList.remove('copied'); copyTimer = null; }, 1800);`
  + ` };`
  + ` if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {`
  + `  navigator.clipboard.writeText(text).then(done, () => { fallbackCopy(text); done(); });`
  + ` } else { fallbackCopy(text); done(); }`
  + `}`
  + `for (let i = 0; i < filterBtns.length; i += 1) {`
  + ` filterBtns[i].addEventListener('click', (e) => {`
  + `  const f = e.currentTarget && e.currentTarget.getAttribute('data-filter');`
  + `  if (f === 'all' || f === 'error' || f === 'warning') { activeFilter = f; showAllDiags = false; saveUiState(); syncFilterButtons(); renderDiags(lastState); }`
  + ` });`
  + `}`
  + `if (copyBtn) copyBtn.addEventListener('click', copyDiagnostics);`
  + `if (runBtn) runBtn.addEventListener('click', () => vscode.postMessage({ kind: 'build-run' }));`
  + `if (flashBtn) flashBtn.addEventListener('click', () => vscode.postMessage({ kind: 'build-flash' }));`
  + `window.addEventListener('message', (e) => {`
  + ` const m = (e && e.data) || {};`
  + ` if (m.kind === 'build-state' && m.state) { lastState = m.state; showAllDiags = false; paintState(lastState); }`
  + ` else if (m.kind === 'build-progress') paintProgress(m);`
  + `});`
  + `if (__SEED && __SEED.state) { lastState = __SEED.state; paintState(lastState); }`;

export interface BuildPanelSeed {
  readonly state: BuildPanelSnapshot;
}

export interface BuildPanelSnapshot {
  readonly status: string;
  readonly buildPercent: number;
  readonly elfPath: string;
  readonly elapsedMs?: number;
  readonly diagnostics: readonly {
    readonly kind: string; readonly file: string;
    readonly line: number; readonly col: number; readonly message: string;
  }[];
  readonly failureCause?: string;
}

export function buildPanelHtml(seed: BuildPanelSeed, nonce: string = makeNonce()): string {
  const safeNonce = escapeHtml(nonce);
  const encoded = JSON.stringify(seed)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const script = BUILD_SCRIPT.replace("__BUILD_SEED__", () => encoded);
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${safeNonce}';">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1.0">`
    + `<title>${escapeHtml(BUILD_PANEL_TITLE)}</title>${BUILD_CSS}</head>`
    + `<body><div class="wrap">`
    + `<div class="head"><h1>${escapeHtml(BUILD_PANEL_TITLE)} <span class="ver">v${escapeHtml(EXT_VERSION)}</span></h1></div>`
    + `<p class="sub">Ninja + ccache ビルド。エラーはクリックでジャンプします。</p>`
    + `<div class="bar" role="toolbar" aria-label="ビルド操作">`
    + `<button data-testid="build-run" type="button" title="Ninja でビルド">ビルド</button>`
    + `<button data-testid="build-flash" type="button" class="primary" title="ビルドして書込">ビルドして書込</button>`
    + `</div>`
    + `<p class="status" aria-live="polite"><span class="pill idle" data-testid="build-pill">待機</span>`
    + `<span class="pct" data-testid="build-pct">0%</span>`
    + `<span class="counts">`
    + `<span class="count-pill err zero" data-testid="build-err-count">エラー 0</span>`
    + `<span class="count-pill warn zero" data-testid="build-warn-count">警告 0</span>`
    + `</span>`
    + `<span class="elapsed" data-testid="build-elapsed"></span>`
    + `<span class="path" data-testid="build-elf"></span></p>`
    + `<progress max="100" value="0" data-testid="build-bar"></progress>`
    + `<div class="diag-bar">`
    + `<div class="filters" role="group" aria-label="診断フィルタ">`
    + `<button type="button" class="filter-btn active" data-testid="build-filter-all" data-filter="all" aria-pressed="true">すべて</button>`
    + `<button type="button" class="filter-btn" data-testid="build-filter-error" data-filter="error" aria-pressed="false">エラーのみ</button>`
    + `<button type="button" class="filter-btn" data-testid="build-filter-warning" data-filter="warning" aria-pressed="false">警告のみ</button>`
    + `</div>`
    + `<button type="button" class="copy-btn" data-testid="build-copy" title="失敗原因と表示中の診断をクリップボードにコピー" disabled>エラーログをコピー</button>`
    + `</div>`
    + `<ul class="diags" data-testid="build-diags"></ul>`
    + `<p class="cause" data-testid="build-cause" aria-live="polite"></p>`
    + `</div>`
    + `<script nonce="${safeNonce}">${script}</` + `script>`
    + `</body></html>`;
}

export type BuildTabMessageKind = "build-run" | "build-flash";

export function parseBuildPanelMessage(raw: unknown): BuildTabMessageKind | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const kind = (raw as Record<string, unknown>)["kind"];
  return kind === "build-run" || kind === "build-flash" ? kind : null;
}

let postTarget: vscode.Webview | undefined;

export function mountBuildPanel(webview: vscode.Webview, seed: BuildPanelSeed): void {
  postTarget = webview;
  webview.options = { enableScripts: true, enableCommandUris: ["stm32ext.openBuildDiag"] };
  webview.html = buildPanelHtml(seed);
}

export function unmountBuildPanel(webview: vscode.Webview): void {
  if (postTarget === webview) {
    postTarget = undefined;
  }
}

export function pushBuildPanelMessage(msg: unknown): void {
  if (postTarget !== undefined) {
    void postTarget.postMessage(msg);
  }
}
