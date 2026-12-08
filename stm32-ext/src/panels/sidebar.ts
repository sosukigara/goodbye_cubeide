// Single stacked sidebar. One webview view carries every function, so the
// activity-bar icon is the only click needed to build, flash, watch and edit
// values. Sections are label-only: no guide paragraphs, no parentheticals.
// Pure string builders so vitest asserts structure without vscode.
//
// Rendering contract (spec §3.3): the host writes `webview.html` ONCE and then
// only ever posts messages. Every post lands in `SIDEBAR_SCRIPT`, which must
// therefore update the DOM in place — no `innerHTML`, no re-parse. A host that
// re-sends `live-bootstrap` still converges, because bootstrap re-applies state
// idempotently instead of re-rendering the page.

import { randomBytes } from "node:crypto";
import type { GccDiagnostic } from "../build/backend.js";
import type { DiscoveredProject } from "../project/discover.js";
import { NAME_PATH_JS } from "../live/namePath.js";

export interface SidebarSection {
  readonly id: "project" | "build" | "flash" | "live" | "graph" | "log";
  readonly title: string;
}

export const SIDEBAR_SECTIONS: readonly SidebarSection[] = [
  { id: "project", title: "プロジェクト" },
  { id: "build", title: "ビルド" },
  { id: "flash", title: "書き込み" },
  { id: "live", title: "変数" },
  { id: "graph", title: "グラフ" },
  { id: "log", title: "ログ" },
];

/** Log lines retained in the webview before the oldest are dropped. */
export const SIDEBAR_LOG_MAX_LINES = 2000;

export type SidebarLiveState = "idle" | "starting" | "running" | "paused" | "error";

export interface SidebarState {
  readonly projects: readonly DiscoveredProject[];
  readonly selectedDir: string | undefined;
  readonly buildStatus: "idle" | "running" | "ok" | "failed";
  readonly buildPercent: number;
  readonly diagnostics: readonly GccDiagnostic[];
  readonly elfPath: string;
  readonly flashProgress: string;
  readonly flashResult: string;
  readonly liveHz: number;
  readonly liveConnected: boolean;
  readonly liveState?: SidebarLiveState;
  readonly liveSource: string;
  readonly liveDrop: string;
  readonly unresolved: readonly string[];
  readonly graphSeries: readonly string[];
  readonly logTail: string;
}

export const SIDEBAR_PANEL_DEFAULT_STATE: SidebarState = {
  projects: [],
  selectedDir: undefined,
  buildStatus: "idle",
  buildPercent: 0,
  diagnostics: [],
  elfPath: "",
  flashProgress: "",
  flashResult: "",
  liveHz: 100,
  liveConnected: false,
  liveSource: "",
  liveDrop: "",
  unresolved: [],
  graphSeries: [],
  logTail: "",
};

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function basenameOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

function initialLiveState(s: SidebarState): SidebarLiveState {
  if (s.liveState !== undefined) return s.liveState;
  return s.liveConnected ? "running" : "idle";
}

function heroHeader(s: SidebarState): string {
  const projName = s.selectedDir
    ? (s.projects.find((p) => p.dir === s.selectedDir)?.name ?? basenameOf(s.selectedDir))
    : "未選択";
  const mcuBadge = s.elfPath !== "" ? basenameOf(s.elfPath) : "ELF なし";
  const ls = initialLiveState(s);
  const dotCls = ls === "running" ? "ok" : ls === "error" ? "bad" : ls === "idle" ? "idle" : "run";
  const liveLabel = ls === "running" ? "監視中" : ls === "paused" ? "一時停止"
    : ls === "starting" ? "接続中" : ls === "error" ? "エラー" : "停止";
  return `<header class="hero" data-testid="hero-header">`
    + `<div class="hero-top">`
    + `<div class="hero-id">`
    + `<span class="hero-dot ${dotCls}" data-testid="hero-live-dot" title="${liveLabel}"></span>`
    + `<span class="hero-proj" data-testid="hero-project" title="${esc(s.selectedDir ?? "")}">${esc(projName)}</span>`
    + `</div>`
    + `<span class="hero-mcu" data-testid="hero-mcu" title="${esc(s.elfPath)}">${esc(mcuBadge)}</span>`
    + `</div>`
    + `<div class="qa-bar" data-testid="quick-actions" role="toolbar" aria-label="クイック操作">`
    + `<button class="qa-btn" data-testid="qa-build" title="Ninja でビルド">ビルド</button>`
    + `<button class="qa-btn primary" data-testid="qa-build-flash" title="ビルドして書き込み">ビルド&amp;書込</button>`
    + `<button class="qa-btn" data-testid="qa-live-toggle" title="監視を開始または停止">${ls === "running" || ls === "paused" ? "監視停止" : "監視開始"}</button>`
    + `</div>`
    + `<a class="btn studio-open full" data-testid="workbench-open" role="button" href="command:stm32ext.openWorkbench">STM32 Studio を開く（フル画面）</a>`
    + `</header>`;
}

function projectSection(s: SidebarState): string {
  const empty = `<p class="empty-box" data-testid="project-empty"${s.projects.length === 0 ? "" : " hidden"}>.cproject なし — 対象フォルダを開いて「再検出」</p>`;
  const rows = s.projects.map((p) => {
    const sel = p.dir === s.selectedDir;
    return `<button class="row${sel ? " on" : ""}" data-testid="project-select" `
      + `data-dir="${esc(p.dir)}" title="${esc(p.dir)}">${esc(p.name)}</button>`;
  }).join("");
  return `<div class="rows" data-testid="project-rows">${rows}</div>${empty}`
    + `<button data-testid="project-refresh" title="プロジェクトを再検出">再検出</button>`;
}

function buildSection(s: SidebarState): string {
  const pill = s.buildStatus === "ok" ? "ok" : s.buildStatus === "failed" ? "bad"
    : s.buildStatus === "running" ? "run" : "idle";
  const label = s.buildStatus === "ok" ? "成功" : s.buildStatus === "failed" ? "失敗"
    : s.buildStatus === "running" ? "ビルド中" : "待機";
  const errDiags = s.diagnostics.filter((d) => d.kind === "error");
  const hasBuildErr = s.buildStatus === "failed" || errDiags.length > 0;
  const diag = errDiags.slice(0, 50).map((d) => {
    const payload = encodeURIComponent(JSON.stringify([{ file: d.file, line: d.line, col: d.col }]));
    const tip = d.message ? `${d.file}:${d.line}:${d.col} — ${d.message}` : `${d.file}:${d.line}:${d.col}`;
    return `<a class="diag" href="command:stm32ext.openBuildDiag?${payload}" title="${esc(tip)}">`
      + `${esc(d.file)}:${d.line}:${d.col}</a>`;
  }).join("");
  return `<div class="ctrls">`
    + `<button data-testid="build-run" title="Ninja でビルド">ビルド</button>`
    + `<button data-testid="build-flash" class="primary" title="ビルドして書き込み">ビルドして書込</button>`
    + `<button data-testid="build-copy-error" class="copy-err" title="ビルドのエラーログをコピー"${hasBuildErr ? "" : " hidden"}>エラーログをコピー</button>`
    + `</div>`
    + `<p class="status"><span class="pill ${pill}" data-testid="build-pill">${label}</span>`
    + `<span class="pct" data-testid="build-pct">${s.buildPercent}%</span>`
    + `<span class="path" data-testid="build-elf" title="${esc(s.elfPath)}">${s.elfPath !== "" ? esc(basenameOf(s.elfPath)) : ""}</span>`
    + `</p><progress max="100" value="${s.buildPercent}" data-testid="build-bar"></progress>`
    + `<p class="why" data-testid="build-why"></p>`
    + `<div class="diags" data-testid="build-diags">${diag}</div>`;
}

function flashSection(s: SidebarState): string {
  const dupResult = s.flashResult !== "" && s.flashResult === s.flashProgress ? "" : s.flashResult;
  const hasFlashErr = s.flashProgress.startsWith("書き込み失敗")
    || s.flashProgress === "failed"
    || s.flashProgress === "error"
    || dupResult !== "";
  return `<div class="ctrls">`
    + `<button data-testid="flash-start" class="primary" title="ELF を書き込み">書込</button>`
    + `<button data-testid="flash-retry" title="ビルドからやり直す" hidden>再試行</button>`
    + `<button data-testid="flash-copy-error" class="copy-err" title="書き込みエラーログをコピー"${hasFlashErr ? "" : " hidden"}>エラーログをコピー</button>`
    + `</div>`
    + `<progress max="100" value="0" data-testid="flash-bar" hidden></progress>`
    + `<div class="io">`
    + `<p class="busy" data-testid="flash-progress">${esc(s.flashProgress)}</p>`
    + `<p class="result" data-testid="flash-result">${esc(dupResult)}</p>`
    + `<p class="why" data-testid="flash-why"></p></div>`;
}

function liveSection(s: SidebarState): string {
  const ls = initialLiveState(s);
  const dot = ls === "running" ? "ok" : ls === "error" ? "bad" : ls === "idle" ? "idle" : "run";
  const dotText = ls === "running" ? "監視中" : ls === "paused" ? "一時停止"
    : ls === "starting" ? "接続中" : ls === "error" ? "エラー" : "停止";
  return `<p class="status"><span class="pill ${dot}" data-testid="live-state" data-state="${ls}">${dotText}</span>`
    + `<span class="path" data-testid="live-source" title="${esc(s.liveSource)}">${s.liveSource !== "" ? esc(basenameOf(s.liveSource)) : ""}</span>`
    + `<span class="pct" data-testid="live-hz">${s.liveHz}Hz</span>`
    + `<span class="drop" data-testid="live-drop-rate" aria-live="polite">${esc(s.liveDrop)}</span>`
    + `</p>`
    + `<div class="ctrls">`
    + `<button data-testid="live-start" class="primary" title="監視を開始">監視開始</button>`
    + `<button data-testid="live-stop" title="監視を停止">停止</button>`
    + `<button data-testid="live-pause-toggle" title="一時停止と再開を切り替える">${ls === "paused" ? "再開" : "一時停止"}</button>`
    + `<button data-testid="live-reconnect" title="プローブを取り直して再開">再接続</button>`
    + `<button data-testid="live-add-watch" title="一覧から変数を追加">変数追加</button>`
    + `<button data-testid="live-export-csv" title="監視履歴を CSV で保存">CSV</button>`
    + `</div>`
    + `<div class="watch-box" data-testid="live-watch-box">`
    + `<div class="watch-hdr"><span class="watch-title">監視ツリー</span><span class="badge" data-testid="live-watch-count">0</span></div>`
    + `<ul class="watch-tree" data-testid="live-watch-tree" role="tree" aria-label="監視中の変数と構造体">`
    + `<li class="empty-box" data-testid="live-watch-empty">監視中の変数がありません</li>`
    + `</ul>`
    + `</div>`
    + `<a class="btn primary full" data-testid="variable-open" role="button" href="command:stm32ext.showVariables">変数をタブで開く</a>`
    + `<p class="why" data-testid="live-why"></p>`
    // The host routes every user-facing failure reason through live-status
    // (text + optional detail). The pill is for the state word only, so a
    // reason can never be overwritten by it.
    + `<p class="msg" data-testid="live-status-text" role="status" aria-live="polite"></p>`
    + `<p class="detail" data-testid="live-detail"></p>`
    + `<button data-testid="live-copy-error" class="copy-err" title="Live エラーログをコピー"${ls === "error" ? "" : " hidden"}>エラーログをコピー</button>`;
}

function graphSection(s: SidebarState): string {
  const rows = s.graphSeries.map((n) =>
    `<li data-name="${esc(n)}" data-visible="1"><span class="dot"></span>`
    + `<span class="nm" title="${esc(n)}">${esc(n)}</span><span class="vv">—</span><span class="st">表示</span>`
    + `<button class="rm-s" title="${esc(n)} をグラフから削除">\u00d7</button></li>`).join("");
  return `<a class="btn primary full" data-testid="graph-open" role="button" href="command:stm32ext.showGraph">グラフを開く</a>`
    // An entry field, not a mirror of the list below: it is never seeded with the
    // plotted names, so a caret edit cannot splice a half-typed name onto one of
    // them and post the concatenation as a new series.
    + `<input data-testid="graph-input" type="text" list="graph-name-list" placeholder="系列名・構造体名を入力" aria-label="系列の変数名（入力して追加・削除）" title="変数名や構造体名を入力して追加・削除（空のまま「追加」で一覧から選択）">`
    + `<datalist id="graph-name-list" data-testid="graph-names"></datalist>`
    + `<div class="ctrls">`
    + `<button data-testid="graph-add" title="一覧から系列を選ぶ">追加</button>`
    + `<button data-testid="graph-remove" title="入力した系列名・構造体をグラフから削除">削除</button>`
    + `</div>`
    + `<p class="why" data-testid="graph-why"></p>`
    // The action answer, same role the live section gives live-status-text:
    // graph-why is the gate's own line and flushWhy() owns it. `msg` is what
    // collapses the line while it is empty (p.msg:empty), so the section does
    // not carry a permanent gap.
    + `<p class="note msg" data-testid="graph-note" role="status" aria-live="polite"></p>`
    + `<ul class="series" data-testid="graph-series" role="list" aria-label="登録中の系列">`
    + (rows !== "" ? rows : `<li class="empty-box">系列がありません</li>`)
    + `</ul>`;
}

function logSection(s: SidebarState): string {
  const hasLog = s.logTail.trim() !== "";
  return `<div class="ctrls">`
    + `<input data-testid="log-filter" type="text" placeholder="ログを絞り込み" value="">`
    + `<button data-testid="log-copy" title="表示中のログをクリップボードへコピー"${hasLog ? "" : " disabled"}>コピー</button>`
    + `<button data-testid="log-copy-errors" class="copy-err" title="エラー行だけを抽出してコピー"${hasLog ? "" : " disabled"}>エラーのみコピー</button>`
    + `<button data-testid="log-clear" title="ログを消去">消去</button>`
    + `<label class="chk"><input data-testid="log-autoscroll" type="checkbox" checked>自動スクロール</label>`
    + `</div>`
    + `<a class="diag" data-testid="log-open" href="command:stm32ext.showLog">出力チャネルを開く</a>`
    + `<pre data-testid="log-tail">${esc(s.logTail.slice(-4000))}</pre>`;
}

export function renderSidebar(
  state: SidebarState = SIDEBAR_PANEL_DEFAULT_STATE,
  fontPxRaw = 15,
  nonceRaw?: string,
): string {
  const body: Record<SidebarSection["id"], string> = {
    project: projectSection(state),
    build: buildSection(state),
    flash: flashSection(state),
    live: liveSection(state),
    graph: graphSection(state),
    log: logSection(state),
  };
  const sections = SIDEBAR_SECTIONS.map((s, i) =>
    `<section data-section="${s.id}"><h2 tabindex="0" role="button" aria-expanded="true"><span class="step" aria-hidden="true">${i + 1}</span>${s.title}<span class="chev" aria-hidden="true">▾</span></h2>${body[s.id]}</section>`).join("");
  // fontPx is a pure presentation input: the host passes stm32ext.uiFontPx so
  // the size is user-adjustable, and every fixed column in the CSS is derived
  // from it. It is a parameter rather than a global read so the HTML stays a
  // pure function and stays testable without a vscode mock.
  // Number.isFinite FIRST: Math.max(12, Math.round(NaN)) is NaN, which would
  // emit `--stm32ext-ui-font:NaNpx` and silently invalidate every width
  // derived from it — the columns would collapse with no visible error.
  const fontPx = Number.isFinite(fontPxRaw)
    ? Math.min(16, Math.max(12, Math.round(fontPxRaw)))
    : 15;
  const nonce = nonceRaw !== undefined && nonceRaw !== ""
    ? nonceRaw
    : randomBytes(16).toString("base64");
  const safeNonce = esc(nonce);
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1.0">`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${safeNonce}';">`
    + `<title>STM32</title><style>:root{--stm32ext-ui-font:${fontPx}px}</style>${SIDEBAR_CSS}</head>`
    + `<body>${heroHeader(state)}`
    + `<nav class="launch" aria-label="パネル">`
    + `<a class="btn primary" data-testid="launch-build" role="button" href="command:stm32ext.showBuild"><span class="ic" aria-hidden="true">⚙</span>ビルドタブ</a>`
    + `<a class="btn" data-testid="launch-variables" role="button" href="command:stm32ext.showVariables"><span class="ic" aria-hidden="true">⊞</span>変数タブ</a>`
    + `<a class="btn" data-testid="launch-graph" role="button" href="command:stm32ext.showGraph"><span class="ic" aria-hidden="true">∿</span>グラフタブ</a>`
    + `<a class="btn" data-testid="launch-flash" role="button" href="command:stm32ext.flash"><span class="ic" aria-hidden="true">⚡</span>書込</a>`
    + `</nav>${sections}`
    + `<script nonce="${safeNonce}">${SIDEBAR_SCRIPT}</script>`
    + `</body></html>`;
}

export const SIDEBAR_CSS = `<style>`
  // NB: keep this above renderSidebar so the <style> block is a plain
  // constant — a stray `</script>` anywhere would truncate the page.
  // --stm32ext-ui-font is the ONLY font size, deliberately. One source, so the
  // columns can never disagree with the text.
  + `*,*::before,*::after{box-sizing:border-box}`
  + `body{font-family:var(--vscode-font-family,sans-serif);font-size:var(--stm32ext-ui-font,15px);color:var(--vscode-foreground,#ccc);margin:0;padding:10px 10px 28px;line-height:1.45}`
  // Top Command Center Hero Header
  + `.hero{background:var(--vscode-sideBarSectionHeader-background,rgba(127,127,127,.1));border:1px solid var(--vscode-contrastBorder,var(--vscode-panel-border,rgba(127,127,127,.26)));border-radius:10px;padding:9px 10px;margin:0 0 10px}`
  + `.hero-top{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 8px}`
  + `.hero-id{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto}`
  + `.hero-dot{width:8px;height:8px;border-radius:999px;flex:0 0 auto;background:rgba(127,127,127,.5)}`
  + `.hero-dot.ok{background:var(--vscode-testing-iconPassed,#4fc34f);box-shadow:0 0 0 2px rgba(79,195,79,.22)}`
  + `.hero-dot.bad{background:var(--vscode-testing-iconFailed,#f14c4c)}`
  + `.hero-dot.run{background:var(--vscode-testing-iconQueued,#e2c000)}`
  + `.hero-proj{font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}`
  + `.hero-mcu{flex:0 1 auto;max-width:46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--vscode-editor-font-family,monospace);font-size:.82em;padding:1px 7px;border-radius:999px;background:var(--vscode-badge-background,rgba(127,127,127,.2));color:var(--vscode-badge-foreground,var(--vscode-foreground,#ccc));border:1px solid var(--vscode-contrastBorder,transparent)}`
  + `.qa-bar{display:grid;grid-template-columns:1fr 1.25fr 1fr;gap:6px}`
  + `.qa-btn{margin:0;padding:6px 6px;min-height:30px;font-size:.88em;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:center}`
  + `a.btn.studio-open{margin:7px 0 0;padding:7px 10px;border-radius:8px;font-weight:700;font-size:.9em;letter-spacing:.02em;background:linear-gradient(135deg,rgba(45,212,191,.18),rgba(55,148,255,.22));color:var(--vscode-foreground,#fff);border:1px solid var(--vscode-contrastBorder,var(--vscode-textLink-foreground,#3794ff))}`
  + `a.btn.studio-open:hover{background:linear-gradient(135deg,rgba(45,212,191,.28),rgba(55,148,255,.32))}`
  + `button.copy-err{background:rgba(241,76,76,.14);color:var(--vscode-testing-iconFailed,#f14c4c);border:1px solid var(--vscode-contrastBorder,rgba(241,76,76,.35));font-size:.88em;font-weight:600}`
  + `button.copy-err:hover:not(:disabled){background:rgba(241,76,76,.24)}`
  // Segmented Tab Launcher
  + `.launch{display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:0 0 10px}`
  + `.launch a.btn{display:flex;align-items:center;justify-content:center;gap:5px;margin:0;text-align:center;padding:7px 6px;border-radius:8px;border:1px solid var(--vscode-contrastBorder,var(--vscode-panel-border,rgba(127,127,127,.28)));background:var(--vscode-editorWidget-background,rgba(127,127,127,.08));color:var(--vscode-foreground,#ccc);font-weight:600;font-size:.9em;letter-spacing:.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:background .12s ease,border-color .12s ease}`
  + `.launch a.btn .ic{opacity:.82;font-size:.95em;flex:0 0 auto}`
  + `.launch a.btn:hover{background:var(--vscode-list-hoverBackground,rgba(127,127,127,.18));border-color:var(--vscode-focusBorder,var(--vscode-textLink-foreground,#3794ff))}`
  + `.launch a.btn.primary{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);border-color:var(--vscode-contrastBorder,transparent)}`
  + `.launch a.btn.primary:hover{background:var(--vscode-button-hoverBackground,#1177bb)}`
  // Sections
  + `section{background:var(--vscode-editorWidget-background,rgba(127,127,127,.06));border:1px solid var(--vscode-contrastBorder,var(--vscode-panel-border,rgba(127,127,127,.22)));border-radius:10px;padding:10px 11px 11px;margin:0 0 10px}`
  + `h2{font-size:.82em;font-weight:700;margin:0 0 8px;letter-spacing:.08em;opacity:.92;display:flex;align-items:center;gap:7px;cursor:pointer;user-select:none;border-radius:6px;padding:2px 2px}`
  + `h2:focus-visible{outline:1px solid var(--vscode-focusBorder,#007fd4);outline-offset:2px}`
  + `h2::after{content:"";flex:1 1 auto;height:1px;background:var(--vscode-panel-border,rgba(127,127,127,.25))}`
  + `h2 .chev{font-size:.9em;opacity:.65;transition:transform .14s ease}`
  + `section[data-collapsed="1"] h2{margin-bottom:0}`
  + `section[data-collapsed="1"] h2 .chev{transform:rotate(-90deg)}`
  + `section[data-collapsed="1"] > :not(h2){display:none}`
  + `.rm-s{margin:0;padding:0 6px;min-height:20px;line-height:1.2;font-size:.85em;border-radius:999px;background:transparent;color:inherit;opacity:.65;flex:0 0 auto}`
  + `.rm-s:hover{opacity:1;background:rgba(241,76,76,.22);color:var(--vscode-testing-iconFailed,#f14c4c)}`
  + `.step{display:inline-flex;align-items:center;justify-content:center;min-width:1.45em;height:1.45em;padding:0 .35em;border-radius:999px;background:var(--vscode-badge-background,#0e639c);color:var(--vscode-badge-foreground,#fff);font-size:.84em;font-weight:700;line-height:1}`
  + `.badge{display:inline-flex;align-items:center;justify-content:center;min-width:1.4em;padding:0 6px;border-radius:999px;background:var(--vscode-badge-background,#0e639c);color:var(--vscode-badge-foreground,#fff);font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums;font-size:.8em;font-weight:700}`
  + `a.btn{display:inline-block;margin:0 4px 4px 0;padding:5px 12px;border-radius:6px;border:1px solid var(--vscode-contrastBorder,transparent);background:var(--vscode-button-secondaryBackground,#3a3d41);color:var(--vscode-button-secondaryForeground,#ccc);text-decoration:none;text-align:center;transition:background .12s ease}`
  + `a.btn:hover{background:var(--vscode-button-secondaryHoverBackground,rgba(127,127,127,.28))}`
  + `a.btn.primary{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff)}`
  + `a.btn.primary:hover{background:var(--vscode-button-hoverBackground,#1177bb)}`
  + `a.btn.full{display:block;width:100%;margin:6px 0 4px}`
  + `.ctrls{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 4px}`
  // Tap target: 28px, so every section control clears the platform minimum.
  + `button{font:inherit;margin:0;padding:5px 10px;min-height:28px;border-radius:6px;border:1px solid var(--vscode-contrastBorder,transparent);background:var(--vscode-button-secondaryBackground,#3a3d41);color:var(--vscode-button-secondaryForeground,#ccc);cursor:pointer;transition:background .12s ease}`
  + `button:hover:not(:disabled){background:var(--vscode-button-secondaryHoverBackground,rgba(127,127,127,.28))}`
  + `button:disabled{opacity:.45;cursor:default}`
  + `button.primary{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff)}`
  + `button.primary:hover:not(:disabled){background:var(--vscode-button-hoverBackground,#1177bb)}`
  + `button.row{display:block;width:100%;text-align:left;background:transparent;border:1px solid transparent;padding:4px 7px;border-radius:6px;margin:0 0 2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`
  + `button.row:hover{background:var(--vscode-list-hoverBackground,rgba(127,127,127,.14))}`
  + `button.row.on{font-weight:700;background:var(--vscode-list-activeSelectionBackground,rgba(127,127,127,.16));box-shadow:inset 2px 0 0 var(--vscode-textLink-foreground,#3794ff)}`
  + `.rows{margin-bottom:6px}`
  + `p{margin:3px 0}`
  + `.empty,.warn{opacity:.7}`
  + `.empty-box{opacity:.72;font-size:.9em;padding:7px 9px;border-radius:7px;border:1px dashed var(--vscode-panel-border,rgba(127,127,127,.3));background:rgba(127,127,127,.04);text-align:center;list-style:none}`
  + `.why{opacity:.75;font-size:.9em;min-height:1em}`
  + `.note{opacity:.88;font-size:.92em}`
  + `.msg{margin:3px 0;font-size:.93em}`
  + `p.msg:empty, p.detail:empty{display:none}`
  + `.detail{margin:2px 0 3px;opacity:.78;font-size:.9em;white-space:pre-wrap}`
  + `.status{display:flex;gap:7px;align-items:center;flex-wrap:wrap;margin:6px 0}`
  + `.pill{font-weight:700;font-size:.84em;padding:2px 9px;border-radius:999px;background:rgba(127,127,127,.16);border:1px solid var(--vscode-contrastBorder,transparent)}`
  + `@keyframes stm32pulse{0%,100%{opacity:1}50%{opacity:.55}}`
  + `.pill.ok{color:var(--vscode-testing-iconPassed,#4fc34f);background:rgba(56,138,52,.18);box-shadow:0 0 0 1px rgba(79,195,79,.28)}`
  + `.pill.bad{color:var(--vscode-testing-iconFailed,#f14c4c);background:rgba(241,76,76,.16)}`
  + `.pill.run{color:var(--vscode-testing-iconQueued,#e2c000);background:rgba(204,167,0,.16)}`
  + `.pill.idle{opacity:.7;font-weight:400}`
  + `@media (prefers-reduced-motion: no-preference){.pill.run,.hero-dot.run{animation:stm32pulse 1.4s ease-in-out infinite}button:active:not(:disabled),a.btn:active{transform:translateY(1px)}}`
  + `.pct,.drop,.path{font-family:var(--vscode-editor-font-family,monospace);font-variant-numeric:tabular-nums;opacity:.82;font-size:.92em}`
  + `.path{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`
  + `progress{width:100%;height:5px;border-radius:999px;overflow:hidden;margin:3px 0}`
  + `progress::-webkit-progress-bar{background:rgba(127,127,127,.18);border-radius:999px}`
  + `progress::-webkit-progress-value{background:var(--vscode-progressBar-background,var(--vscode-textLink-foreground,#3794ff));border-radius:999px}`
  + `progress::-moz-progress-bar{background:var(--vscode-progressBar-background,var(--vscode-textLink-foreground,#3794ff));border-radius:999px}`
  + `.diags{margin-top:4px;max-height:120px;overflow:auto}`
  + `.diag{display:block;font-family:var(--vscode-editor-font-family,monospace);font-size:.88em;color:var(--vscode-textLink-foreground,#3794ff);text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 0}`
  + `.diag:hover{text-decoration:underline}`
  + `.busy{opacity:.78}.result{white-space:pre-wrap}`
  + `label.chk{display:inline-flex;align-items:center;gap:4px;font-size:.88em;opacity:.84;margin:0 2px}`
  + `label.chk input{width:auto;margin:0}`
  + `input{background:var(--vscode-input-background,#3c3c3c);color:var(--vscode-input-foreground,#ccc);border:1px solid var(--vscode-contrastBorder,var(--vscode-input-border,rgba(128,128,128,.35)));border-radius:6px;padding:5px 7px;font:inherit;width:100%;margin:2px 0}`
  + `input:focus{border-color:var(--vscode-focusBorder,#007fd4);outline:none}`
  // Inline Live Watch Struct Tree
  + `.watch-box{margin:7px 0 4px}`
  + `.watch-hdr{display:flex;align-items:center;justify-content:space-between;margin:0 0 4px}`
  + `.watch-title{font-size:.82em;font-weight:700;opacity:.78;letter-spacing:.04em}`
  + `ul.watch-tree{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px;max-height:240px;overflow:auto}`
  + `.wt-row{display:flex;align-items:center;gap:5px;font-family:var(--vscode-editor-font-family,monospace);font-size:.9em;padding:3px 6px;padding-left:calc(6px + var(--depth,0) * 12px);border-radius:5px;background:rgba(127,127,127,.06);border:1px solid var(--vscode-contrastBorder,rgba(127,127,127,.14))}`
  + `.wt-group{cursor:pointer;user-select:none;font-weight:600;background:rgba(127,127,127,.11)}`
  + `.wt-group:hover{background:var(--vscode-list-hoverBackground,rgba(127,127,127,.18))}`
  + `.wt-chev{flex:0 0 auto;width:1em;text-align:center;opacity:.75;font-size:.9em}`
  + `.wt-nm{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`
  + `.wt-meta{flex:0 1 auto;max-width:44%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.7;font-size:.84em;font-weight:400}`
  + `.wt-val{flex:0 0 auto;max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums;font-weight:600;color:var(--vscode-charts-green,var(--vscode-textPreformat-foreground,inherit))}`
  + `.wt-plot{flex:0 0 auto;min-height:20px;padding:0 5px;font-size:.8em;border-radius:4px;background:transparent;opacity:.65}`
  + `.wt-plot:hover{opacity:1;background:rgba(127,127,127,.22)}`
  + `.wt-plot.on{opacity:1;color:var(--vscode-textLink-foreground,#3794ff);background:rgba(55,148,255,.16)}`
  // Graph Series List
  + `ul.series{list-style:none;margin:6px 0 0;padding:0;display:flex;flex-direction:column;gap:4px}`
  + `ul.series li{display:flex;gap:6px;align-items:center;font-family:var(--vscode-editor-font-family,monospace);font-size:.92em;padding:4px 7px;background:rgba(127,127,127,.08);border:1px solid var(--vscode-contrastBorder,rgba(127,127,127,.18));border-radius:6px}`
  + `ul.series li.empty-box{display:block;font-family:var(--vscode-font-family,sans-serif)}`
  + `ul.series li[data-visible="0"]{opacity:.5}`
  + `.dot{width:9px;height:9px;border-radius:3px;flex:0 0 auto;background:var(--vscode-textLink-foreground,#3794ff)}`
  + `.nm{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`
  + `.vv{flex:0 0 auto;font-variant-numeric:tabular-nums;font-weight:600}`
  + `.st{flex:0 0 auto;opacity:.75;font-size:.84em;padding:1px 7px;border-radius:999px;background:rgba(127,127,127,.16)}`
  + `pre{background:rgba(127,127,127,.08);border:1px solid var(--vscode-contrastBorder,rgba(127,127,127,.18));border-radius:8px;padding:8px;overflow:auto;max-height:150px;font-family:var(--vscode-editor-font-family,monospace);font-size:.86em;margin:4px 0 0}`
  + `button:focus-visible,input:focus-visible,a.btn:focus-visible,.wt-group:focus-visible{outline:1px solid var(--vscode-focusBorder,#007fd4);outline-offset:1px}`
  + `::-webkit-scrollbar{width:8px;height:8px}`
  + `::-webkit-scrollbar-thumb{background:rgba(127,127,127,.35);border-radius:999px;border:2px solid transparent;background-clip:content-box}`
  + `::-webkit-scrollbar-track{background:transparent}`
  // Narrow sidebar responsive layout (240px–280px)
  + `@media (max-width:280px){body{padding:8px 8px 24px}.hero{padding:7px 8px}.qa-bar{gap:4px}.qa-btn{padding:5px 4px;font-size:.84em}.launch{gap:4px}.launch a.btn{padding:6px 4px;font-size:.86em;gap:3px}section{padding:8px 9px 10px}ul.series li{gap:5px;padding:4px 6px}.st{display:none}}`
  + `</style>`;

// The webview program. Kept as an array of lines (not one concatenated blob)
// so it stays reviewable; joined with newlines at module load.
export const SIDEBAR_SCRIPT: string = [
  "const vscode = acquireVsCodeApi();",
  "const q = (s) => document.querySelector(s);",
  "const el = (id) => q('[data-testid=\"' + id + '\"]');",
  "const qa = (s) => Array.prototype.slice.call(document.querySelectorAll(s));",
  "const setText = (node, t) => { if (node && node.textContent !== t) node.textContent = t; };",
  "const LOG_MAX = " + SIDEBAR_LOG_MAX_LINES + ";",
  // Shared hierarchy logic (src/live/namePath.js): one definition of `.`/`[`
  // boundaries for host and panels.
  ...NAME_PATH_JS.split("\n"),
  "const MAX_OPTIONS = 5000;",
  "",
  "// ------------------------------------------------------------------ decode",
  "// spec 3.4. One place, reused by the inline watch tree and graph series.",
  "const HEX = /^\\s*0x([0-9a-fA-F]+)\\s*$/;",
  "const F_BUF = new ArrayBuffer(8), F_U8 = new Uint8Array(F_BUF), F_DV = new DataView(F_BUF);",
  "const UTF8_DEC = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;",
  "const rawHex = (s) => { const m = HEX.exec(String(s)); return m ? '0x' + m[1] : String(s); };",
  "const leBytes = (v, n) => { const b = n <= 8 ? F_U8.subarray(0, n) : new Uint8Array(n); let r = v; for (let i = 0; i < n; i += 1) { b[i] = Number(r & 255n); r = r >> 8n; } return b; };",
  "const utf8 = (b) => { if (UTF8_DEC) { try { return UTF8_DEC.decode(b); } catch (e) {} } let s = ''; for (let i = 0; i < b.length; i += 1) s += String.fromCharCode(b[i]); return s; };",
  "const decode = (raw, m) => {",
  "  const hx = HEX.exec(String(raw));",
  "  if (!hx) return { text: String(raw), input: String(raw), num: null };",
  "  const digits = hx[1];",
  "  const size = m && m.size > 0 ? m.size : Math.max(1, Math.ceil(digits.length / 2));",
  "  const kind = m ? String(m.kind || 'scalar') : 'unknown';",
  "  if (digits.length <= 8 && kind !== 'bitfield' && kind !== 'enum' && kind !== 'string') {",
  "    const u = parseInt(digits, 16) >>> 0;",
  "    if (kind === 'bool') { const t = u !== 0; return { text: t ? 'true' : 'false', input: t ? 'true' : 'false', num: t ? 1 : 0 }; }",
  "    if (kind === 'float' && size === 4) { F_DV.setUint32(0, u, true); const f = F_DV.getFloat32(0, true); return { text: f.toPrecision(6), input: String(f), num: Number.isFinite(f) ? f : null }; }",
  "    if (kind === 'scalar' && m) { const n = m.signed ? (size === 4 ? (u | 0) : ((u << (32 - size * 8)) >> (32 - size * 8))) : u; const s = String(n); return { text: s, input: s, num: n }; }",
  "  }",
  "  let v = 0n; try { v = BigInt('0x' + digits); } catch (e) { return { text: String(raw), input: String(raw), num: null }; }",
  "  if (kind === 'bitfield' && m) {",
  "    const bs = m.bitSize !== undefined ? m.bitSize : m.bit_size;",
  "    const bo = m.bitOffset !== undefined ? m.bitOffset : m.bit_offset;",
  "    if (bs > 0) {",
  "      const w = BigInt(bs);",
  "      const t = (v >> BigInt(bo || 0)) & ((1n << w) - 1n);",
  "      const sv = m.signed ? BigInt.asIntN(bs, t) : t;",
  "      return { text: sv.toString(10), input: sv.toString(10), num: Number(sv) };",
  "    }",
  "  }",
  "  if (kind === 'bool') { const t = v !== 0n; return { text: t ? 'true' : 'false', input: t ? 'true' : 'false', num: t ? 1 : 0 }; }",
  "  if (kind === 'float') {",
  "    leBytes(v, size <= 4 ? 4 : 8);",
  "    const f = size <= 4 ? F_DV.getFloat32(0, true) : F_DV.getFloat64(0, true);",
  "    return { text: f.toPrecision(6), input: String(f), num: Number.isFinite(f) ? f : null };",
  "  }",
  "  if (kind === 'enum') {",
  "    const en = (m && m.enumerators) || [];",
  "    const bits = Math.max(1, size * 8);",
  "    const want = BigInt.asUintN(bits, v);",
  "    for (let i = 0; i < en.length; i += 1) { if (BigInt.asUintN(bits, BigInt(en[i].value)) === want) return { text: en[i].name, input: en[i].name, num: Number(want) }; }",
  "    const shown = (m && m.signed) ? BigInt.asIntN(bits, want) : want;",
  "    return { text: shown.toString(10) + ' (不明)', input: shown.toString(10), num: Number(shown) };",
  "  }",
  "  if (kind === 'string') {",
  "    let n = size; if (m && m.length > 0 && m.length < n) n = m.length;",
  "    const b = leBytes(v, n); let end = b.length;",
  "    for (let i = 0; i < b.length; i += 1) { if (b[i] === 0) { end = i; break; } }",
  "    const s = utf8(b.subarray(0, end));",
  "    return { text: s === '' ? \"''\" : s, input: s, num: null };",
  "  }",
  "  if (!m || kind === 'unknown') return { text: '0x' + digits + ' 型不明', input: '0x' + digits, num: null };",
  "  const d = m.signed ? BigInt.asIntN(Math.max(1, size * 8), v) : v;",
  "  return { text: d.toString(10), input: d.toString(10), num: Number(d) };",
  "};",
  "",
  "// ------------------------------------------------------------------- state",
  "const initLivePill = el('live-state');",
  "const initLiveState = (initLivePill && initLivePill.dataset && initLivePill.dataset.state) || 'idle';",
  "const st = { live: initLiveState, build: 'idle', buildPhase: '', flash: '', flashBusy: null, project: '', elf: '' };",
  "const meta = new Map();      // leaf name -> LeafMeta",
  "const treeInfo = new Map();  // group/leaf path -> { type, kind }",
  "const shown = new Map();     // name+value memo: BigInt churn at 100Hz is waste",
  "const series = new Map();    // name -> {visible, color}, mirrors the graph panel",
  "const lastValue = new Map(); // name -> last decoded text (shared by watch tree & series)",
  "const watched = new Set();   // host is the authority (live-watchlist)",
  "const watchValEls = new Map();   // leaf path -> value <span> in watch tree",
  "const watchMetaEls = new Map();  // group path -> summary <span> in watch tree",
  "const watchGroupLeaves = new Map(); // group path -> array of leaf paths under it",
  "let logBuf = [];",
  "let logFilter = '';",
  "let logPinned = true;",
  "let buildDiagErrors = [];",
  "const ERR_LINE_RE = /(?:error|fail|fatal|exception|traceback|undefined reference|失敗|エラー|\\bERR\\b)/i;",
  "const extractErrorLines = (lines) => {",
  "  const out = [];",
  "  for (let i = 0; i < lines.length; i += 1) { if (ERR_LINE_RE.test(lines[i])) out.push(lines[i]); }",
  "  return out;",
  "};",
  "const flashCopyDone = (btnId, restoreLabel) => {",
  "  const b = el(btnId);",
  "  if (!b) return;",
  "  b.textContent = 'コピー完了 ✓';",
  "  if (typeof setTimeout === 'function') setTimeout(() => { if (b.textContent === 'コピー完了 ✓') b.textContent = restoreLabel; }, 1500);",
  "};",
  "const copyTextWithFallback = (btnId, restoreLabel, text, scope) => {",
  "  const payload = String(text || '').trim();",
  "  if (payload === '') return;",
  "  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {",
  "    navigator.clipboard.writeText(payload).then(() => { flashCopyDone(btnId, restoreLabel); }).catch(() => { post('copy-error-log', { scope: scope, text: payload }); flashCopyDone(btnId, restoreLabel); });",
  "  } else {",
  "    post('copy-error-log', { scope: scope, text: payload });",
  "    flashCopyDone(btnId, restoreLabel);",
  "  }",
  "};",
  "",
  "const savedState = (vscode && typeof vscode.getState === 'function' ? vscode.getState() : null) || {};",
  "const collapsedSec = Object.assign({}, savedState.collapsed || {});",
  "const watchExpanded = Object.assign({}, savedState.watchExpanded || {});",
  "const saveViewState = () => {",
  "  if (vscode && typeof vscode.setState === 'function') {",
  "    vscode.setState({ collapsed: collapsedSec, watchExpanded: watchExpanded });",
  "  }",
  "};",
  "",
  "const show = (s) => {",
  "  const k = s.name + '\\u0000' + s.value;",
  "  let t = shown.get(k);",
  "  if (t === undefined) {",
  "    t = decode(s.value, meta.get(s.name)).text;",
  "    if (shown.size > 400) shown.clear();",
  "    shown.set(k, t);",
  "  }",
  "  return t;",
  "};",
  "",
  "// ------------------------------------------------------------------- gates",
  "const base = new Map();    // button -> its always-on tooltip",
  "const reasons = new Map(); // sink id -> why-this-section-is-blocked lines",
  "const pending = new Set(); // optimistic double-click guard",
  "qa('button').forEach((b) => base.set(b, b.title || ''));",
  "const clearWhy = (sink) => { reasons.set(sink, []); };",
  "const gate = (id, on, reason, sink) => {",
  "  const b = el(id);",
  "  if (!b) return;",
  "  const allow = on && !pending.has(id);",
  "  b.disabled = !allow;",
  "  const t = on ? (base.get(b) || '') : reason;",
  "  if (b.title !== t) b.title = t;",
  "  if (!on && reason) { const a = reasons.get(sink) || []; a.push(reason); reasons.set(sink, a); }",
  "};",
  "const flushWhy = () => {",
  "  reasons.forEach((list, id) => {",
  "    const uniq = [];",
  "    for (let i = 0; i < list.length; i += 1) if (uniq.indexOf(list[i]) < 0) uniq.push(list[i]);",
  "    setText(el(id), uniq.join(' / '));",
  "  });",
  "};",
  "const lockAction = (ids) => {",
  "  for (let i = 0; i < ids.length; i += 1) {",
  "    const id = ids[i];",
  "    if (pending.has(id)) return false;",
  "  }",
  "  for (let i = 0; i < ids.length; i += 1) {",
  "    const id = ids[i];",
  "    pending.add(id);",
  "    const b = el(id);",
  "    if (b) b.disabled = true;",
  "  }",
  "  if (typeof setTimeout === 'function') {",
  "    setTimeout(() => {",
  "      let changed = false;",
  "      for (let i = 0; i < ids.length; i += 1) { if (pending.delete(ids[i])) changed = true; }",
  "      if (changed) { applyBuild(); applyFlash(); applyLive(); }",
  "    }, 1200);",
  "  }",
  "  return true;",
  "};",
  "const clearPending = (ids) => {",
  "  for (let i = 0; i < ids.length; i += 1) pending.delete(ids[i]);",
  "};",
  "",
  "const gi = el('graph-input');",
  "const lf = el('log-filter');",
  "const la = el('log-autoscroll');",
  "",
  "// Name completion for the graph input, fed from the live-types index.",
  "const fillNameList = () => {",
  "  const box = el('graph-names');",
  "  if (!box) return;",
  "  while (box.firstChild) box.removeChild(box.firstChild);",
  "  const cands = npCandidates(Array.from(meta.keys()));",
  "  const seen = new Set();",
  "  const out = [];",
  "  const push = (v) => { if (v !== '' && !seen.has(v)) { seen.add(v); out.push(v); } };",
  "  for (let i = 0; i < cands.length; i += 1) push(cands[i]);",
  "  for (let i = 0; i < cands.length; i += 1) push(npLastSegment(cands[i]));",
  "  const n = Math.min(out.length, MAX_OPTIONS);",
  "  for (let i = 0; i < n; i += 1) {",
  "    const o = document.createElement('option');",
  "    o.setAttribute('value', out[i]);",
  "    box.appendChild(o);",
  "  }",
  "};",
  "",
  "const indexTreeNode = (node, prefix) => {",
  "  if (!node || typeof node !== 'object') return;",
  "  const kids = Array.isArray(node.children) ? node.children : [];",
  "  const p = typeof node.path === 'string' && node.path !== '' ? node.path : prefix;",
  "  if (p !== '') {",
  "    const rawType = typeof node.type === 'string' ? node.type : '';",
  "    const cleanType = rawType.indexOf('<anonymous>') >= 0 ? '' : rawType;",
  "    treeInfo.set(p, { type: cleanType, kind: String(node.kind || (kids.length > 0 ? 'struct' : 'scalar')) });",
  "  }",
  "  for (let i = 0; i < kids.length; i += 1) {",
  "    const c = kids[i];",
  "    if (!c || typeof c !== 'object') continue;",
  "    const cp = typeof c.path === 'string' && c.path !== '' ? c.path",
  "      : (p !== '' ? p + '.' + String(c.name || '') : String(c.name || ''));",
  "    indexTreeNode(c, cp);",
  "  }",
  "};",
  "",
  "const applyTypes = (index, tree) => {",
  "  meta.clear(); treeInfo.clear(); shown.clear();",
  "  if (index && typeof index === 'object') for (const k of Object.keys(index)) meta.set(k, index[k]);",
  "  if (tree && typeof tree === 'object') {",
  "    const kids = Array.isArray(tree.children) ? tree.children : [];",
  "    for (let i = 0; i < kids.length; i += 1) {",
  "      const c = kids[i];",
  "      if (!c || typeof c !== 'object') continue;",
  "      const cp = typeof c.path === 'string' && c.path !== '' ? c.path : String(c.name || '');",
  "      indexTreeNode(c, cp);",
  "    }",
  "  }",
  "  fillNameList();",
  "  renderWatchTree();",
  "};",
  "",
  "// ------------------------------------------------------- inline watch tree",
  "const isPlottedPath = (p) => {",
  "  if (series.has(p)) return true;",
  "  let hit = false;",
  "  series.forEach((_, k) => { if (!hit && npIsUnder(k, p)) hit = true; });",
  "  return hit;",
  "};",
  "const groupSummaryText = (gPath, leaves) => {",
  "  const info = treeInfo.get(gPath);",
  "  const vals = [];",
  "  for (let i = 0; i < leaves.length && vals.length < 2; i += 1) {",
  "    const v = lastValue.get(leaves[i]);",
  "    if (v !== undefined) vals.push(npLastSegment(leaves[i]) + ':' + v);",
  "  }",
  "  if (vals.length > 0) return '{' + vals.join(', ') + (leaves.length > 2 ? ', …' : '') + '}';",
  "  return (info && info.type ? info.type + ' ' : '') + '(' + leaves.length + ')';",
  "};",
  "const paintWatchValue = (name) => {",
  "  const vEl = watchValEls.get(name);",
  "  const t = lastValue.get(name) || '—';",
  "  if (vEl && vEl.textContent !== t) vEl.textContent = t;",
  "  const ancs = npAncestorsOf(name);",
  "  for (let i = 0; i < ancs.length; i += 1) {",
  "    const gEl = watchMetaEls.get(ancs[i]);",
  "    const gl = watchGroupLeaves.get(ancs[i]);",
  "    if (gEl && gl) setText(gEl, groupSummaryText(ancs[i], gl));",
  "  }",
  "};",
  "const toggleWatchPlot = (path) => {",
  "  const matched = [];",
  "  series.forEach((_, k) => { if (npIsUnder(k, path)) matched.push(k); });",
  "  if (matched.length > 0) {",
  "    for (let i = 0; i < matched.length; i += 1) post('graph-remove', { name: matched[i] });",
  "  } else {",
  "    post('var-pick', { query: path });",
  "  }",
  "};",
  "const renderWatchTree = () => {",
  "  const box = el('live-watch-tree');",
  "  setText(el('live-watch-count'), String(watched.size));",
  "  if (!box) return;",
  "  while (box.firstChild) box.removeChild(box.firstChild);",
  "  watchValEls.clear(); watchMetaEls.clear(); watchGroupLeaves.clear();",
  "  if (watched.size === 0) {",
  "    const li = document.createElement('li');",
  "    li.className = 'empty-box';",
  "    li.dataset.testid = 'live-watch-empty';",
  "    li.textContent = '監視中の変数がありません';",
  "    box.appendChild(li);",
  "    return;",
  "  }",
  "  const leaves = Array.from(watched).sort(npComparePath);",
  "  // Build group -> direct/all leaves mapping.",
  "  const groupMap = new Map();",
  "  const rootItems = [];",
  "  const seenNodes = new Set();",
  "  for (let i = 0; i < leaves.length; i += 1) {",
  "    const leaf = leaves[i];",
  "    const ancs = npAncestorsOf(leaf);",
  "    for (let a = 0; a < ancs.length; a += 1) {",
  "      const g = ancs[a];",
  "      let arr = groupMap.get(g);",
  "      if (!arr) { arr = []; groupMap.set(g, arr); }",
  "      arr.push(leaf);",
  "    }",
  "  }",
  "  // Build parent -> child node list for recursive rendering.",
  "  const childrenOf = new Map();",
  "  const addChild = (parent, childPath, isGroup) => {",
  "    const key = parent + '\\u0000' + childPath;",
  "    if (seenNodes.has(key)) return;",
  "    seenNodes.add(key);",
  "    if (parent === '') { rootItems.push({ path: childPath, isGroup: isGroup }); return; }",
  "    let arr = childrenOf.get(parent);",
  "    if (!arr) { arr = []; childrenOf.set(parent, arr); }",
  "    arr.push({ path: childPath, isGroup: isGroup });",
  "  };",
  "  for (let i = 0; i < leaves.length; i += 1) {",
  "    const leaf = leaves[i];",
  "    const ancs = npAncestorsOf(leaf);",
  "    for (let a = 0; a < ancs.length; a += 1) {",
  "      addChild(a === 0 ? '' : ancs[a - 1], ancs[a], true);",
  "    }",
  "    addChild(ancs.length > 0 ? ancs[ancs.length - 1] : '', leaf, false);",
  "  }",
  "  const renderNode = (item, depth) => {",
  "    const li = document.createElement('li');",
  "    li.setAttribute('role', 'treeitem');",
  "    li.dataset.path = item.path;",
  "    li.style['--depth'] = String(depth);",
  "    const plotted = isPlottedPath(item.path);",
  "    if (item.isGroup) {",
  "      const expanded = !!watchExpanded[item.path];",
  "      const gl = groupMap.get(item.path) || [];",
  "      watchGroupLeaves.set(item.path, gl);",
  "      li.className = 'wt-row wt-group';",
  "      li.dataset.group = '1';",
  "      li.setAttribute('tabindex', '0');",
  "      li.setAttribute('aria-expanded', expanded ? 'true' : 'false');",
  "      const chev = document.createElement('span');",
  "      chev.className = 'wt-chev'; chev.textContent = expanded ? '▾' : '▸';",
  "      const nm = document.createElement('span');",
  "      nm.className = 'wt-nm'; nm.textContent = npLastSegment(item.path); nm.title = item.path;",
  "      const mt = document.createElement('span');",
  "      mt.className = 'wt-meta'; mt.textContent = groupSummaryText(item.path, gl);",
  "      watchMetaEls.set(item.path, mt);",
  "      const plt = document.createElement('button');",
  "      plt.className = 'wt-plot' + (plotted ? ' on' : '');",
  "      plt.dataset.testid = 'watch-plot';",
  "      plt.dataset.path = item.path;",
  "      plt.textContent = plotted ? '∿' : '+∿';",
  "      plt.title = plotted ? (item.path + ' をグラフから削除') : (item.path + ' をグラフに追加');",
  "      plt.addEventListener('click', (ev) => { if (ev && ev.stopPropagation) ev.stopPropagation(); toggleWatchPlot(item.path); });",
  "      const onToggle = () => { watchExpanded[item.path] = !watchExpanded[item.path]; saveViewState(); renderWatchTree(); };",
  "      li.addEventListener('click', onToggle);",
  "      li.addEventListener('keydown', (ev) => { if (ev && (ev.key === 'Enter' || ev.key === ' ')) { if (ev.preventDefault) ev.preventDefault(); onToggle(); } });",
  "      li.appendChild(chev); li.appendChild(nm); li.appendChild(mt); li.appendChild(plt);",
  "      box.appendChild(li);",
  "      if (expanded) {",
  "        const kids = childrenOf.get(item.path) || [];",
  "        for (let k = 0; k < kids.length; k += 1) renderNode(kids[k], depth + 1);",
  "      }",
  "    } else {",
  "      li.className = 'wt-row wt-leaf';",
  "      const m = meta.get(item.path);",
  "      const nm = document.createElement('span');",
  "      nm.className = 'wt-nm'; nm.textContent = npLastSegment(item.path);",
  "      nm.title = item.path + (m && m.type ? ' (' + m.type + ')' : '');",
  "      const vv = document.createElement('span');",
  "      vv.className = 'wt-val'; vv.dataset.watchVal = item.path;",
  "      vv.textContent = lastValue.get(item.path) || '—';",
  "      watchValEls.set(item.path, vv);",
  "      const plt = document.createElement('button');",
  "      plt.className = 'wt-plot' + (plotted ? ' on' : '');",
  "      plt.dataset.testid = 'watch-plot';",
  "      plt.dataset.path = item.path;",
  "      plt.textContent = plotted ? '∿' : '+∿';",
  "      plt.title = plotted ? (item.path + ' をグラフから削除') : (item.path + ' をグラフに追加');",
  "      plt.addEventListener('click', (ev) => { if (ev && ev.stopPropagation) ev.stopPropagation(); toggleWatchPlot(item.path); });",
  "      li.appendChild(nm); li.appendChild(vv); li.appendChild(plt);",
  "      box.appendChild(li);",
  "    }",
  "  };",
  "  for (let i = 0; i < rootItems.length; i += 1) renderNode(rootItems[i], 0);",
  "};",
  "",
  "// ------------------------------------------------------------------ series",
  "// Batches arrive at display rate but a slow tick must never backlog: only",
  "// the newest sample per name is kept, and painting runs at most 10/s.",
  "const staged = new Map();",
  "let sampleFlushAt = 0;",
  "let sampleTimer = 0;",
  "const SAMPLE_FLUSH_MS = 100;",
  "const flushStaged = () => {",
  "  sampleTimer = 0;",
  "  sampleFlushAt = Date.now();",
  "  staged.forEach((s) => {",
  "    const inSeries = series.has(s.name);",
  "    const inWatch = watched.has(s.name);",
  "    if (inSeries || inWatch) {",
  "      const t = show(s);",
  "      if (lastValue.get(s.name) !== t) {",
  "        lastValue.set(s.name, t);",
  "        if (inSeries) paintSeriesValue(s.name);",
  "        if (inWatch) paintWatchValue(s.name);",
  "      }",
  "    }",
  "  });",
  "  staged.clear();",
  "};",
  "const stageSamples = (arr) => {",
  "  if (series.size === 0 && watched.size === 0) return;",
  "  let hit = false;",
  "  for (let i = 0; i < arr.length; i += 1) {",
  "    const s = arr[i];",
  "    if (s && typeof s.name === 'string' && (series.has(s.name) || watched.has(s.name))) { staged.set(s.name, s); hit = true; }",
  "  }",
  "  if (!hit || sampleTimer !== 0) return;",
  "  if (typeof setTimeout !== 'function') { flushStaged(); return; }",
  "  const wait = SAMPLE_FLUSH_MS - (Date.now() - sampleFlushAt);",
  "  if (wait <= 0) { flushStaged(); return; }",
  "  sampleTimer = setTimeout(flushStaged, wait);",
  "};",
  "const PALETTE = ['#4c9aff', '#f78166', '#c586c0', '#6ac47c', '#d7ba7d', '#9cdcfe'];",
  "const seriesRow = (name) => {",
  "  const box = el('graph-series');",
  "  if (!box) return null;",
  "  const kids = box.children;",
  "  for (let i = 0; i < kids.length; i += 1) if (kids[i].dataset.name === name) return kids[i];",
  "  return null;",
  "};",
  "const paintSeriesValue = (name) => {",
  "  const li = seriesRow(name);",
  "  if (!li || !li.children[2]) return;",
  "  const t = lastValue.get(name) || '—';",
  "  if (li.children[2].textContent !== t) li.children[2].textContent = t;",
  "};",
  "const renderSeries = () => {",
  "  const box = el('graph-series');",
  "  if (!box) return;",
  "  while (box.firstChild) box.removeChild(box.firstChild);",
  "  if (series.size === 0) {",
  "    const li = document.createElement('li');",
  "    li.className = 'empty-box';",
  "    li.textContent = '系列がありません';",
  "    box.appendChild(li);",
  "    return;",
  "  }",
  "  series.forEach((info, name) => {",
  "    const li = document.createElement('li');",
  "    li.dataset.name = name;",
  "    li.dataset.visible = info.visible ? '1' : '0';",
  "    const dot = document.createElement('span');",
  "    dot.className = 'dot';",
  "    dot.style.background = info.color;",
  "    const nm = document.createElement('span');",
  "    nm.className = 'nm'; nm.textContent = name; nm.title = name;",
  "    const vv = document.createElement('span');",
  "    vv.className = 'vv'; vv.textContent = lastValue.get(name) || '—';",
  "    const stt = document.createElement('span');",
  "    stt.className = 'st'; stt.textContent = info.visible ? '表示' : '非表示';",
  "    const rm = document.createElement('button');",
  "    rm.className = 'rm-s'; rm.textContent = '\u00d7'; rm.title = name + ' をグラフから削除';",
  "    rm.addEventListener('click', (ev) => { if (ev && ev.stopPropagation) ev.stopPropagation(); post('graph-remove', { name: name }); });",
  "    li.appendChild(dot); li.appendChild(nm); li.appendChild(vv); li.appendChild(stt); li.appendChild(rm);",
  "    box.appendChild(li);",
  "  });",
  "};",
  "const seedSeries = () => {",
  "  const box = el('graph-series');",
  "  if (!box) return;",
  "  const kids = box.children;",
  "  for (let i = 0; i < kids.length; i += 1) {",
  "    const name = kids[i].dataset.name;",
  "    if (name) series.set(name, { visible: kids[i].dataset.visible !== '0', color: PALETTE[i % PALETTE.length] });",
  "  }",
  "  if (series.size > 0) renderSeries();",
  "};",
  "const graphNote = (t) => setText(el('graph-note'), t);",
  "",
  "// --------------------------------------------------------------------- log",
  "const logNode = el('log-tail');",
  "const syncLogCopyBtn = () => {",
  "  const txt = logNode ? (logNode.textContent || '') : '';",
  "  const empty = txt.trim() === '';",
  "  const b = el('log-copy'); if (b) b.disabled = empty;",
  "  const be = el('log-copy-errors'); if (be) be.disabled = empty;",
  "};",
  "const renderLog = () => {",
  "  if (!logNode) return;",
  "  const src = logFilter === '' ? logBuf : logBuf.filter((l) => l.indexOf(logFilter) >= 0);",
  "  setText(logNode, src.length === 0 ? '' : src.join('\\n') + '\\n');",
  "  if (logPinned) logNode.scrollTop = logNode.scrollHeight;",
  "  syncLogCopyBtn();",
  "};",
  "const appendLog = (lines) => {",
  "  let dropped = false;",
  "  for (let i = 0; i < lines.length; i += 1) {",
  "    logBuf.push(String(lines[i]));",
  "    if (logBuf.length > LOG_MAX) { logBuf.shift(); dropped = true; }",
  "  }",
  "  if (!logNode) return;",
  "  if (logFilter !== '' || dropped) { renderLog(); return; }",
  "  if (lines.length > 0) logNode.appendChild(document.createTextNode(lines.map(String).join('\\n') + '\\n'));",
  "  if (logPinned) logNode.scrollTop = logNode.scrollHeight;",
  "  syncLogCopyBtn();",
  "};",
  "",
  "// ------------------------------------------------------------------- gates",
  "const syncHero = () => {",
  "  const s = st.live;",
  "  const on = s === 'running' || s === 'paused';",
  "  const dot = el('hero-live-dot');",
  "  if (dot) {",
  "    dot.className = 'hero-dot ' + (s === 'error' ? 'bad' : s === 'idle' ? 'idle' : s === 'running' ? 'ok' : 'run');",
  "    dot.title = s === 'running' ? '監視中' : s === 'paused' ? '一時停止' : s === 'starting' ? '接続中' : s === 'error' ? 'エラー' : '停止';",
  "  }",
  "  const ql = el('qa-live-toggle');",
  "  if (ql) {",
  "    setText(ql, on ? '監視停止' : '監視開始');",
  "    ql.disabled = (!on && st.project === '') || pending.has('qa-live-toggle');",
  "  }",
  "  const qb = el('qa-build');",
  "  if (qb) qb.disabled = st.build === 'running' || st.project === '' || pending.has('build-run');",
  "  const qbf = el('qa-build-flash');",
  "  if (qbf) qbf.disabled = st.build === 'running' || st.project === '' || pending.has('build-flash');",
  "};",
  "const applyLive = () => {",
  "  clearWhy('live-why');",
  "  const s = st.live;",
  "  const on = s === 'running' || s === 'paused';",
  "  const pill = el('live-state');",
  "  if (pill) {",
  "    pill.textContent = s === 'running' ? '監視中' : s === 'paused' ? '一時停止'",
  "      : s === 'starting' ? '接続中' : s === 'error' ? 'エラー' : '停止';",
  "    pill.className = 'pill ' + (s === 'error' ? 'bad' : s === 'idle' ? 'idle' : s === 'running' ? 'ok' : 'run');",
  "    pill.dataset.state = s;",
  "  }",
  "  const pt = el('live-pause-toggle');",
  "  if (pt) pt.textContent = s === 'paused' ? '再開' : '一時停止';",
  "  gate('live-start', (s === 'idle' || s === 'error') && st.project !== '',",
  "    st.project === '' ? 'プロジェクト未選択' : '監視中です', 'live-why');",
  "  if ((s === 'idle' || s === 'error') && st.project !== '' && watched.size === 0) {",
  "    const hint = reasons.get('live-why') || []; hint.push('監視する変数がありません — 監視開始で「変数追加」が開きます'); reasons.set('live-why', hint);",
  "  }",
  "  gate('live-stop', on, '監視していません', 'live-why');",
  "  gate('live-pause-toggle', on, s === 'starting' ? '接続中です' : '監視していません', 'live-why');",
  "  gate('live-reconnect', !on, '監視中です', 'live-why');",
  "  gate('live-add-watch', true, '', 'live-why');",
  "  gate('live-export-csv', on, '監視していません', 'live-why');",
  "  const lce = el('live-copy-error');",
  "  if (lce) {",
  "    const detailTxt = el('live-detail') ? (el('live-detail').textContent || '').trim() : '';",
  "    lce.hidden = !(s === 'error' || detailTxt !== '');",
  "  }",
  "  flushWhy();",
  "  syncHero();",
  "};",
  "const applyBuild = () => {",
  "  clearWhy('build-why');",
  "  const running = st.build === 'running';",
  "  const pill = el('build-pill');",
  "  if (pill) {",
  "    pill.textContent = running ? (st.buildPhase || 'ビルド中') : st.build === 'ok' ? '成功' : st.build === 'failed' ? '失敗' : '待機';",
  "    pill.className = 'pill ' + (st.build === 'ok' ? 'ok' : st.build === 'failed' ? 'bad' : running ? 'run' : 'idle');",
  "  }",
  "  gate('build-run', !running && st.project !== '', st.project === '' ? 'プロジェクト未選択' : 'ビルド中です', 'build-why');",
  "  gate('build-flash', !running && st.project !== '', st.project === '' ? 'プロジェクト未選択' : 'ビルド中です', 'build-why');",
  "  const bce = el('build-copy-error');",
  "  if (bce) bce.hidden = !(st.build === 'failed' || buildDiagErrors.length > 0);",
  "  flushWhy();",
  "  syncHero();",
  "};",
  "const applyFlash = () => {",
  "  clearWhy('flash-why');",
  "  const failed = st.flash.startsWith('書き込み失敗') || st.flash === 'failed' || st.flash === 'error';",
  "  const busy = st.flashBusy === null ? st.flash.startsWith('書き込み中') : st.flashBusy;",
  "  const retry = el('flash-retry');",
  "  if (retry) retry.hidden = !failed;",
  "  const fce = el('flash-copy-error');",
  "  if (fce) {",
  "    const fresTxt = el('flash-result') ? (el('flash-result').textContent || '').trim() : '';",
  "    fce.hidden = !(failed || fresTxt !== '');",
  "  }",
  "  gate('flash-start', !busy && st.elf !== '', st.elf === '' ? 'ELF がありません (先にビルド)' : '書き込み中です', 'flash-why');",
  "  gate('flash-retry', failed, '失敗した書き込みがありません', 'flash-why');",
  "  flushWhy();",
  "};",
  "const applyGraph = () => {",
  "  clearWhy('graph-why');",
  "  const v = gi ? gi.value.trim() : '';",
  "  gate('graph-add', true, '', 'graph-why');",
  "  gate('graph-remove', v !== '', '削除する変数名を入力してください', 'graph-why');",
  "  flushWhy();",
  "};",
  "",
  "const renderProjects = (s) => {",
  "  const box = el('project-rows');",
  "  if (!box) return;",
  "  while (box.firstChild) box.removeChild(box.firstChild);",
  "  const list = Array.isArray(s.projects) ? s.projects : [];",
  "  let activeName = '';",
  "  for (let i = 0; i < list.length; i += 1) {",
  "    const p = list[i];",
  "    const b = document.createElement('button');",
  "    const sel = p.dir === s.selectedDir;",
  "    if (sel) activeName = p.name;",
  "    b.className = 'row' + (sel ? ' on' : '');",
  "    b.dataset.testid = 'project-select';",
  "    b.dataset.dir = p.dir;",
  "    b.title = p.dir;",
  "    b.textContent = p.name;",
  "    box.appendChild(b);",
  "  }",
  "  const empty = el('project-empty');",
  "  if (empty) empty.hidden = list.length > 0;",
  "  const hp = el('hero-project');",
  "  if (hp) {",
  "    const lbl = activeName || (s.selectedDir ? String(s.selectedDir).split('/').pop() : '未選択');",
  "    setText(hp, lbl || '未選択');",
  "    hp.title = s.selectedDir || '';",
  "  }",
  "};",
  "",
  "const renderDiags = (list) => {",
  "  const box = el('build-diags');",
  "  buildDiagErrors = [];",
  "  if (!box) return;",
  "  while (box.firstChild) box.removeChild(box.firstChild);",
  "  for (let i = 0; i < list.length && i < 50; i += 1) {",
  "    const d = list[i];",
  "    if (d.kind !== 'error') continue;",
  "    const loc = d.file + ':' + d.line + ':' + d.col;",
  "    buildDiagErrors.push(d.message ? (loc + ': ' + d.message) : loc);",
  "    const a = document.createElement('a');",
  "    a.className = 'diag';",
  "    a.href = 'command:stm32ext.openBuildDiag?' + encodeURIComponent(JSON.stringify([{ file: d.file, line: d.line, col: d.col }]));",
  "    a.textContent = loc;",
  "    a.title = d.message ? (loc + ' — ' + d.message) : loc;",
  "    box.appendChild(a);",
  "  }",
  "};",
  "",
  "const applySeries = (csv) => {",
  "  const names = String(csv || '').split(',').map((t) => t.trim()).filter((t) => t !== '');",
  "  const prev = new Map(series);",
  "  series.clear();",
  "  for (let i = 0; i < names.length; i += 1) {",
  "    const old = prev.get(names[i]);",
  "    series.set(names[i], old ? old : { visible: true, color: PALETTE[i % PALETTE.length] });",
  "  }",
  "  renderSeries();",
  "  if (watched.size > 0) renderWatchTree();",
  "};",
  "",
  "const applyWatchlist = (names) => {",
  "  watched.clear();",
  "  for (let i = 0; i < names.length; i += 1) watched.add(String(names[i]));",
  "  renderWatchTree();",
  "  applyLive();",
  "};",
  "",
  "const applyState = (s) => {",
  "  if (!s) return;",
  "  clearPending(['build-run', 'build-flash', 'flash-start', 'flash-retry', 'live-start', 'live-stop', 'qa-live-toggle']);",
  "  st.elf = s.elfPath || '';",
  "  st.project = s.selectedDir || '';",
  "  renderProjects(s);",
  "  st.build = s.buildStatus || 'idle';",
  "  if (st.build !== 'running') st.buildPhase = '';",
  "  const pct = Math.max(0, Math.min(100, Number(s.buildPercent) || 0));",
  "  setText(el('build-pct'), pct + '%');",
  "  const bar = el('build-bar'); if (bar) bar.value = pct;",
  "  const elfBase = s.elfPath ? String(s.elfPath).split('/').pop() : '';",
  "  setText(el('build-elf'), elfBase);",
  "  const elf = el('build-elf'); if (elf) elf.title = s.elfPath || '';",
  "  const hm = el('hero-mcu');",
  "  if (hm) { setText(hm, elfBase || 'ELF なし'); hm.title = s.elfPath || ''; }",
  "  renderDiags(Array.isArray(s.diagnostics) ? s.diagnostics : []);",
  "  st.flash = s.flashProgress || '';",
  "  st.flashBusy = null;",
  "  setText(el('flash-progress'), st.flash);",
  "  const fRes = s.flashResult && s.flashResult !== st.flash ? s.flashResult : '';",
  "  setText(el('flash-result'), fRes);",
  "  if (typeof s.liveState === 'string' && s.liveState !== '') {",
  "    st.live = s.liveState;",
  "  } else if (s.liveConnected === true) {",
  "    if (st.live === 'idle' || st.live === 'starting') st.live = 'running';",
  "  }",
  "  setText(el('live-hz'), (Number(s.liveHz) || 0) + 'Hz');",
  "  const src = el('live-source');",
  "  if (src) { src.textContent = s.liveSource ? String(s.liveSource).split('/').pop() : ''; src.title = s.liveSource || ''; }",
  "  setText(el('live-drop-rate'), s.liveDrop || '');",
  "  if (Array.isArray(s.graphSeries)) applySeries(s.graphSeries.join(','));",
  "  if (logBuf.length === 0 && typeof s.logTail === 'string' && s.logTail !== '') {",
  "    logBuf = s.logTail.replace(/\\n$/, '').split('\\n');",
  "    renderLog();",
  "  }",
  "  applyBuild(); applyFlash(); applyLive(); applyGraph();",
  "};",
  "",
  "// ------------------------------------------------------------------ wiring",
  "const post = (kind, extra) => {",
  "  const m = { kind: kind };",
  "  if (extra) for (const k of Object.keys(extra)) m[k] = extra[k];",
  "  vscode.postMessage(m);",
  "};",
  "const onClick = (id, fn) => { const b = el(id); if (b) b.addEventListener('click', fn); };",
  "onClick('project-refresh', () => post('project-refresh'));",
  "const triggerBuild = () => { if (!lockAction(['build-run', 'build-flash'])) return; post('build-run'); };",
  "const triggerBuildFlash = () => { if (!lockAction(['build-run', 'build-flash'])) return; post('build-flash'); };",
  "onClick('build-run', triggerBuild);",
  "onClick('build-flash', triggerBuildFlash);",
  "onClick('qa-build', triggerBuild);",
  "onClick('qa-build-flash', triggerBuildFlash);",
  "onClick('flash-start', () => { if (!lockAction(['flash-start'])) return; post('flash'); });",
  "onClick('flash-retry', () => { if (!lockAction(['flash-retry', 'build-run', 'build-flash'])) return; post('flash-retry'); });",
  "const triggerLiveStart = () => {",
  "  if (st.project === '') return;",
  "  if (watched.size === 0) { post('live-add-watch'); return; }",
  "  if (!lockAction(['live-start', 'qa-live-toggle'])) return;",
  "  post('live-start');",
  "};",
  "onClick('live-start', triggerLiveStart);",
  "onClick('live-stop', () => { if (!lockAction(['live-stop', 'qa-live-toggle'])) return; post('live-stop'); });",
  "onClick('qa-live-toggle', () => {",
  "  const on = st.live === 'running' || st.live === 'paused';",
  "  if (on) { if (!lockAction(['live-stop', 'qa-live-toggle'])) return; post('live-stop'); }",
  "  else { triggerLiveStart(); }",
  "});",
  "onClick('live-reconnect', () => { if (!lockAction(['live-reconnect'])) return; post('live-reconnect'); });",
  "onClick('live-export-csv', () => post('live-export-csv'));",
  "onClick('live-add-watch', () => post('live-add-watch'));",
  "onClick('live-pause-toggle', () => post(st.live === 'paused' ? 'live-resume' : 'live-pause'));",
  "onClick('log-clear', () => { logBuf = []; renderLog(); post('log-clear'); });",
  "onClick('log-copy', () => {",
  "  const t = logNode ? (logNode.textContent || '') : '';",
  "  copyTextWithFallback('log-copy', 'コピー', t, 'log');",
  "});",
  "onClick('log-copy-errors', () => {",
  "  const errs = extractErrorLines(logBuf);",
  "  const t = errs.length > 0 ? errs.join('\\n') : (logNode ? (logNode.textContent || '') : '');",
  "  copyTextWithFallback('log-copy-errors', 'エラーのみコピー', t, 'log');",
  "});",
  "onClick('build-copy-error', () => {",
  "  const parts = ['[STM32 Build Error] status=' + st.build + (st.buildPhase ? ' (' + st.buildPhase + ')' : '')];",
  "  if (buildDiagErrors.length > 0) parts.push('--- Diagnostics ---', buildDiagErrors.join('\\n'));",
  "  const errs = extractErrorLines(logBuf).slice(-40);",
  "  if (errs.length > 0) parts.push('--- Log ---', errs.join('\\n'));",
  "  copyTextWithFallback('build-copy-error', 'エラーログをコピー', parts.join('\\n'), 'build');",
  "});",
  "onClick('flash-copy-error', () => {",
  "  const parts = ['[STM32 Flash Error]'];",
  "  if (st.flash) parts.push(st.flash);",
  "  const fr = el('flash-result') ? (el('flash-result').textContent || '').trim() : '';",
  "  if (fr && fr !== st.flash) parts.push(fr);",
  "  const errs = extractErrorLines(logBuf).slice(-40);",
  "  if (errs.length > 0) parts.push('--- Log ---', errs.join('\\n'));",
  "  copyTextWithFallback('flash-copy-error', 'エラーログをコピー', parts.join('\\n'), 'flash');",
  "});",
  "onClick('live-copy-error', () => {",
  "  const parts = ['[STM32 Live Error] state=' + st.live];",
  "  const ls = el('live-status-text') ? (el('live-status-text').textContent || '').trim() : '';",
  "  const ld = el('live-detail') ? (el('live-detail').textContent || '').trim() : '';",
  "  if (ls) parts.push(ls);",
  "  if (ld) parts.push(ld);",
  "  const errs = extractErrorLines(logBuf).slice(-40);",
  "  if (errs.length > 0) parts.push('--- Log ---', errs.join('\\n'));",
  "  copyTextWithFallback('live-copy-error', 'エラーログをコピー', parts.join('\\n'), 'live');",
  "});",
  "// Collapsible sections with keyboard access and state persistence.",
  "qa('section[data-section]').forEach((sec) => {",
  "  const sid = sec.dataset ? sec.dataset.section : '';",
  "  const h = sec.querySelector ? sec.querySelector('h2') : null;",
  "  if (sid && collapsedSec[sid]) {",
  "    sec.dataset.collapsed = '1';",
  "    if (h) h.setAttribute('aria-expanded', 'false');",
  "  }",
  "  const toggleSec = () => {",
  "    const next = sec.dataset.collapsed === '1' ? '0' : '1';",
  "    sec.dataset.collapsed = next;",
  "    if (h) h.setAttribute('aria-expanded', next === '1' ? 'false' : 'true');",
  "    if (sid) { collapsedSec[sid] = next === '1'; saveViewState(); }",
  "  };",
  "  if (h) {",
  "    h.addEventListener('click', toggleSec);",
  "    h.addEventListener('keydown', (ev) => {",
  "      if (ev && (ev.key === 'Enter' || ev.key === ' ')) { if (ev.preventDefault) ev.preventDefault(); toggleSec(); }",
  "    });",
  "  }",
  "});",
  "const graphName = () => String((gi ? gi.value : '') || '').trim();",
  "onClick('graph-add', () => {",
  "  const n = graphName();",
  "  if (n !== '' && series.has(n)) { graphNote(n + ' は既にグラフに追加済みです'); return; }",
  "  graphNote('');",
  "  post('var-pick', { query: n });",
  "});",
  "onClick('graph-remove', () => {",
  "  const n = graphName();",
  "  if (n === '') { graphNote('系列名を入力してください'); return; }",
  "  const matched = [];",
  "  series.forEach((_, k) => { if (npIsUnder(k, n)) matched.push(k); });",
  "  if (matched.length === 0) { graphNote(n + ' はグラフにありません'); return; }",
  "  graphNote('');",
  "  for (let i = 0; i < matched.length; i += 1) post('graph-remove', { name: matched[i] });",
  "});",
  "",
  "const pbox = el('project-rows');",
  "if (pbox) pbox.addEventListener('click', (ev) => {",
  "  const t = ev.target && ev.target.closest ? ev.target.closest('[data-dir]') : null;",
  "  if (t) post('project-select', { dir: t.dataset.dir });",
  "});",
  "",
  "if (gi) {",
  "  gi.addEventListener('input', () => { applyGraph(); });",
  "  gi.addEventListener('keydown', (ev) => { if (ev && ev.key === 'Enter') { const btn = el('graph-add'); if (btn && !btn.disabled && typeof btn.click === 'function') btn.click(); } });",
  "}",
  "if (la) la.addEventListener('change', () => { logPinned = !!la.checked; if (logPinned && logNode) logNode.scrollTop = logNode.scrollHeight; });",
  "if (lf) lf.addEventListener('input', () => {",
  "  logFilter = lf.value;",
  "  renderLog();",
  "});",
  "",
  "window.addEventListener('message', (ev) => {",
  "  const m = ev.data || {};",
  "  if (m.kind === 'ui-font') {",
  "    const raw = Number(m.fontPx);",
  "    const px = Number.isFinite(raw) ? Math.min(16, Math.max(12, Math.round(raw))) : 15;",
  "    if (document.documentElement && document.documentElement.style && typeof document.documentElement.style.setProperty === 'function') {",
  "      document.documentElement.style.setProperty('--stm32ext-ui-font', px + 'px');",
  "    }",
  "    return;",
  "  }",
  "  if (m.kind === 'live-bootstrap') { applyState(m.state); if (m.project && !st.project) st.project = m.project; setText(el('live-hz'), (Number(m.hz) || 0) + 'Hz'); applyBuild(); applyLive(); return; }",
  "  if (m.kind === 'live-types') { applyTypes(m.index, m.tree); return; }",
  "  if (m.kind === 'live-sample' && Array.isArray(m.samples)) {",
  "    stageSamples(m.samples);",
  "    return;",
  "  }",
  "  if (m.kind === 'live-status') {",
  "    clearPending(['live-start', 'live-stop', 'live-reconnect', 'qa-live-toggle']);",
  "    st.live = String(m.state || 'idle');",
  "    setText(el('live-status-text'), m.text || '');",
  "    setText(el('live-detail'), m.detail || '');",
  "    applyLive();",
  "    return;",
  "  }",
  "  if (m.kind === 'live-drop') { setText(el('live-drop-rate'), m.summary || ''); return; }",
  "  if (m.kind === 'live-watchlist') { applyWatchlist(Array.isArray(m.names) ? m.names : []); return; }",
  "  if (m.kind === 'build-progress') {",
  "    clearPending(['build-run', 'build-flash']);",
  "    st.build = 'running';",
  "    st.buildPhase = String(m.phase || 'ビルド中');",
  "    const raw0 = m.percent === null || m.percent === undefined ? 0 : Number(m.percent);",
  "    const p = Math.max(0, Math.min(100, raw0));",
  "    setText(el('build-pct'), (m.total ? m.done + '/' + m.total + ' ' : '') + p + '%');",
  "    const bar = el('build-bar'); if (bar) bar.value = p;",
  "    applyBuild();",
  "    return;",
  "  }",
  "  if (m.kind === 'flash-progress') {",
  "    clearPending(['flash-start', 'flash-retry']);",
  "    st.flash = String(m.phase || '');",
  "    st.flashBusy = typeof m.busy === 'boolean' ? m.busy : null;",
  "    setText(el('flash-progress'), st.flash);",
  "    const fbar = el('flash-bar');",
  "    if (fbar) {",
  "      const hasPct = typeof m.percent === 'number' && Number.isFinite(m.percent);",
  "      fbar.hidden = !hasPct;",
  "      if (hasPct) fbar.value = Math.max(0, Math.min(100, m.percent));",
  "    }",
  "    applyFlash();",
  "    return;",
  "  }",
  "  if (m.kind === 'log-append') { appendLog(Array.isArray(m.lines) ? m.lines : []); return; }",
  "  if (m.kind === 'graph-series') {",
  "    const list = Array.isArray(m.series) ? m.series : [];",
  "    series.clear();",
  "    for (let i = 0; i < list.length; i += 1) {",
  "      if (!list[i] || typeof list[i].name !== 'string' || list[i].name === '') continue;",
  "      series.set(list[i].name, { visible: list[i].visible !== false, color: list[i].color || PALETTE[i % PALETTE.length] });",
  "    }",
  "    renderSeries();",
  "    if (watched.size > 0) renderWatchTree();",
  "    applyGraph();",
  "    return;",
  "  }",
  "});",
  "",
  "seedSeries();",
  "syncLogCopyBtn();",
  "applyLive(); applyBuild(); applyFlash(); applyGraph();",
].join("\n");

export type SidebarMessageKind =
  | "project-select" | "project-refresh"
  | "build-run" | "build-flash"
  | "flash" | "flash-retry"
  | "live-start" | "live-stop" | "live-pause" | "live-resume" | "live-reconnect"
  | "live-export-csv" | "live-add-watch"
  | "log-clear" | "log-filter" | "copy-error-log"
  | "var-pick"
  // `graph-add` has no sender: the 追加 button asks the host picker (var-pick)
  // and the host comes back through addSeries. The graph panel's own
  // `graph-add` goes to parseGraphPanelMessage, not here.
  | "graph-remove";

export interface SidebarMessage {
  readonly kind: SidebarMessageKind;
  readonly dir: string;
  readonly name: string;
  readonly value: string;
  /** Only set for `var-pick`: the graph input's text as the QuickPick seed. */
  readonly query?: string;
}

const SIMPLE: readonly SidebarMessageKind[] = [
  "project-refresh", "build-run", "build-flash", "flash", "flash-retry",
  "live-start", "live-stop", "live-pause", "live-resume", "live-reconnect",
  "live-export-csv", "live-add-watch", "log-clear",
];

export function parseSidebarMessage(raw: unknown): SidebarMessage | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const kind = r["kind"];
  if (typeof kind !== "string") {
    return null;
  }
  if (SIMPLE.includes(kind as SidebarMessageKind)) {
    return { kind: kind as SidebarMessageKind, dir: "", name: "", value: "" };
  }
  if (kind === "project-select" && typeof r["dir"] === "string") {
    return { kind, dir: r["dir"], name: "", value: "" };
  }
  if (kind === "var-pick" && typeof r["query"] === "string") {
    return { kind, dir: "", name: "", value: "", query: r["query"] };
  }
  if (kind === "graph-remove" && typeof r["name"] === "string") {
    return { kind, dir: "", name: r["name"], value: "" };
  }
  if (kind === "log-filter" && typeof r["text"] === "string") {
    return { kind, dir: "", name: r["text"], value: "" };
  }
  if (kind === "copy-error-log" && typeof r["scope"] === "string") {
    return { kind, dir: "", name: r["scope"], value: typeof r["text"] === "string" ? r["text"] : "" };
  }
  return null;
}

export const SIDEBAR_VIEW_ID = "stm32ext-sidebar";
export const SIDEBAR_VIEW_NAME = "STM32";
