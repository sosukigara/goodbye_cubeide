import * as vscode from "vscode";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import { DEFAULT_CLI, resolveCliPath, runFlash, type FlashSettings } from "./flash/backend";
import { parseSidebarMessage, renderSidebar, type SidebarState } from "./panels/sidebar";
import { parseRecordedCsv } from "./live/recorder";
import { buildPollInvocation, buildResolveInvocation } from "./live/sidecar";
import {
  mountWorkbenchPanel,
  pushWorkbenchMessage,
  unmountWorkbenchPanel,
  WORKBENCH_PANEL_TITLE,
  WORKBENCH_PANEL_VIEW_TYPE,
  type WorkbenchSeed,
} from "./live/workbenchPanel";
import { discoverProjects, getSelectedDir, setSelectedDir, type DiscoveredProject } from "./project/discover";
import { eclipseWorkspaceRoot, parseCproject } from "./parser/index";
import {
  artifactOf,
  debugBuildDirOf,
  discoverSources,
  linkerAbsOf,
  renderNinja,
  resolveIncludes,
} from "./build/ninjaGen";
import { describeBuildFailure, resolveTool, runNinja, type BuildPanelState, type GccDiagnostic } from "./build/backend";
import { spawnCli } from "./flash/spawn";
import { runPyocdFlash } from "./flash/pyocd";
import {
  decideWrite,
  isMotorDrivePath,
  MOTOR_DRIVE_WARNING,
} from "./live/allowlist";
import {
  buildWriteRequest,
  LineFramer,
  PendingWrites,
  type WriteRequestOptions,
  type WriteResult,
} from "./live/writeChannel";
import {
  findSymbol,
  resolveElf,
  type ElfResolution,
} from "./live/elfResolver";
import {
  ensureVenv,
  installPackages,
  planSetup,
  setVenvDir,
  sidecarPythonNow,
  venvPython,
} from "./env/venv";
import {
  assertCsvHeader,
  coalesceSamples,
  decodeValue,
  dropStats,
  encodeWriteValue,
  formatCsv,
  formatDropSummary,
  type LeafMeta,
  type LiveSample,
} from "./live/poller";
import {
  PROBE_BUSY_MESSAGE,
  WATCHLIST_KEY,
  WATCHLIST_INIT_KEY,
  LIVE_ELF_KEY,
  buildResolutionJson,
  DEFAULT_EXTRA_SIZE,
  EXIT_NO_SYMBOLS,
  exitCodeReason,
  expandWatchNames,
  extraArgs,
  filterWatchedSymbols,
  hasWindow,
  isForeignSessionLock,
  isPidAlive,
  isProbeBusyOutput,
  parseNmSymbol,
  parseNmSymbolSize,
  parseNewSampleLines,
  partitionOutOfWindowSymbols,
  readSessionLock,
  removeWatchedNames,
  resolveWatchlist,
  targetOfMcu,
  usbErrorSummary,
  writeSessionLock,
  type SessionLock,
} from "./live/manager";
import { mergeSuggestions, scanSourceVars } from "./live/varscan";
import { CUBEIDE_RUNNING_MESSAGE, detectConflicts, findOwnPollPids, listProcesses } from "./probe/conflict";
import { GRAPH_PANEL_TITLE, GRAPH_PANEL_VIEW_TYPE, graphPanelHtml, parseGraphPanelMessage } from "./live/graphPanel";
import {
  VARIABLE_PANEL_TITLE,
  VARIABLE_PANEL_VIEW_TYPE,
  mount as mountVariablePanel,
  parseVariablePanelMessage,
  pushVariableSamples,
  unmount as unmountVariablePanel,
} from "./live/variablePanel";
import { WatchBatcher } from "./live/watchBatch";
import { copyCsvToFile } from "./live/csvExport";
import { resolveDapLaunch } from "./debug/dapLaunch";
import {
  BUILD_PANEL_TITLE,
  BUILD_PANEL_VIEW_TYPE,
  mountBuildPanel,
  parseBuildPanelMessage,
  unmountBuildPanel,
} from "./live/buildPanel";
import { completionCandidates, isNoiseVariable, isUnder } from "./live/namePath";
import { buildWatchPickItems } from "./live/pickItems";

/**
 * How many times one user-requested session may resume itself after the
 * sidecar dies on its own. Bounded so a sidecar that cannot start at all
 * (missing pyOCD, no symbols in range) cannot spin; the user still has
 * 再接続.
 */
const MAX_AUTO_RESTARTS = 3;

/**
 * Word widths live_write.py can actually move. A leaf resolved to any other
 * width (0 for an unknown type, 3 for a packed struct member) is refused
 * here rather than dying on the sidecar with no explanation.
 */
const WRITE_WIDTHS: readonly number[] = [1, 2, 4, 8];

export type FlashTool = "pyocd" | "cubeprogr";

export interface Stm32Settings {
  readonly cliPath: string;
  readonly flashTool: FlashTool;
  readonly probe: string;
  readonly iface: string;
  readonly resetMode: string;
  readonly pollHz: number;
}

export function readSettings(): { ok: true; value: Stm32Settings } | { ok: false; error: string } {
  const cfg = vscode.workspace.getConfiguration("stm32ext");
  const cliPath = cfg.get<string>("cliPath", "");
  const flashTool = cfg.get<string>("flashTool", "pyocd");
  const probe = cfg.get<string>("probe", "");
  const iface = cfg.get<string>("interface", "");
  const resetMode = cfg.get<string>("resetMode", "");
  const pollHz = cfg.get<number>("pollHz", 0);
  const tool: FlashTool = flashTool === "cubeprogr" ? "cubeprogr" : "pyocd";
  const missing: string[] = [];
  // The CLI path only matters for the CubeProgrammer backend; pyOCD needs no
  // vendor toolchain, so an empty cliPath must not block it.
  if (!cliPath && tool === "cubeprogr") { missing.push("stm32ext.cliPath"); }
  if (!probe) { missing.push("stm32ext.probe"); }
  if (!iface) { missing.push("stm32ext.interface"); }
  if (!resetMode) { missing.push("stm32ext.resetMode"); }
  if (typeof pollHz !== "number" || !(pollHz > 0)) { missing.push("stm32ext.pollHz"); }
  if (missing.length > 0) {
    return { ok: false, error: `STM32: missing settings (${missing.join(", ")}). Open Settings and fill them; no operation performed.` };
  }
  return {
    ok: true,
    value: {
      cliPath,
      flashTool: tool,
      probe,
      iface,
      resetMode,
      pollHz,
    },
  };
}

/**
 * Pre-flight: is CubeIDE (or its ST-LINK server) holding the probe?
 * Returns true when a conflict was found AND the user chose to stop.
 * Best-effort: process listing failures mean "no info", never a block.
 */
export async function checkProbeConflict(
  channel: vscode.OutputChannel,
  opts?: {
    readonly silent?: boolean;
    /**
     * This window's own sidecar pid. Flash stops its own session anyway, so
     * reporting it as "another session holds the probe" is a false conflict
     * that trains the user to click through the modal.
     */
    readonly ownPid?: number | undefined;
  },
): Promise<boolean> {
  let ps = "";
  try {
    ps = await listProcesses(
      (bin, args) =>
        new Promise<string>((resolve) => {
          execFile(bin, [...args], { timeout: 10000 }, (err, stdout) => {
            resolve(err ? "" : String(stdout));
          });
        }),
    );
  } catch {
    return false;
  }
  const found = detectConflicts(ps);
  const issues: string[] = [];
  if (found.cubeIde) {
    const line = `[probe] CONFLICT: ${CUBEIDE_RUNNING_MESSAGE} (ps: ${found.details.join(", ")})`;
    channel.appendLine(line);
    issues.push("STM32CubeIDEが起動中 (プローブ掴み・DEV_CONNECT_ERRの原因)");
  }
  // Our own live session (possibly another window) holding the probe.
  try {
    const raw = readFileSync(join(tmpdir(), "stm32ext-live.lock"), "utf8");
    const lock = readSessionLock(raw);
    if (lock !== undefined && lock.pid !== opts?.ownPid) {
      if (isPidAlive(lock.pid)) {
        channel.appendLine(`[probe] CONFLICT: live session holds probe (${lock.project}, pid=${lock.pid})`);
        issues.push(`監視セッションがプローブ使用中 (${lock.project}) — サイドバーの⏹ 停止で解放`);
      }
    }
  } catch {
    /* no lock */
  }
  if (issues.length === 0) {
    return false;
  }
  if (opts?.silent) {
    return false;
  }
  const choice = await vscode.window.showWarningMessage(
    `プローブ競合の可能性:\n- ${issues.join("\n- ")}`,
    { modal: true },
    "このまま続行",
    "中止",
  );
  return choice !== "このまま続行";
}

const SELECTED_PROJECT_KEY = "stm32ext.selectedProject";
let activeLivePanel: LivePanelProvider | undefined;
let extensionStorage: vscode.Memento | undefined;
let buildInFlight = false;
let flashInFlight = false;

function persistSelectedDir(dir: string | undefined): void {
  setSelectedDir(dir);
  void extensionStorage?.update(SELECTED_PROJECT_KEY, dir);
}

/** Projects across all opened workspace folders (single-, container-, and multi-root). */
function currentProjects(): DiscoveredProject[] {
  const folders = vscode.workspace.workspaceFolders;
  if (folders === undefined || folders.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const all: DiscoveredProject[] = [];
  for (const folder of folders) {
    for (const proj of discoverProjects(folder.uri.fsPath)) {
      if (!seen.has(proj.dir)) {
        seen.add(proj.dir);
        all.push(proj);
      }
    }
  }
  all.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  return all;
}

function exportDirUri(): vscode.Uri | undefined {
  const sel = getSelectedDir();
  if (sel !== undefined && sel !== "") {
    return vscode.Uri.file(sel);
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri;
}

/**
 * Scan the firmware sources belonging to an ELF for global identifiers.
 * Best-effort and read-only; failures yield an empty suggestion list.
 */
/** Source-scan cache: file reads move off the QuickPick critical path. */
const sourceScanCache = new Map<string, { fp: string; result: { name: string; detail: string }[] }>();

export function scanProjectSources(elfPath: string, resolvedNames: readonly string[]): { name: string; detail: string }[] {
  try {
    let dir = dirname(elfPath);
    let root = "";
    for (let i = 0; i < 3; i++) {
      if (existsSync(join(dir, ".cproject"))) {
        root = dir;
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
    if (!root) {
      return [];
    }
    const files: { full: string; mtimeMs: number; size: number }[] = [];
    for (const sub of ["Core/Src", "Core/Inc"]) {
      const abs = join(root, sub);
      let entries: string[];
      try {
        entries = readdirSync(abs);
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!/\.(cpp|c|hpp|h)$/.test(e) || files.length >= 50) {
          continue;
        }
        const full = join(abs, e);
        try {
          const st = statSync(full);
          if (st.isFile() && st.size <= 1024 * 1024) {
            files.push({ full, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch {
          continue;
        }
      }
    }
    // Fingerprint first, read later: stats are cheap, full reads are what
    // froze the 変数追加 button on every press. Unchanged sources reuse the
    // previous result without touching file contents.
    const fp = files.map((f) => `${f.full}:${f.mtimeMs}:${f.size}`).join("|");
    const cacheKey = `${root}\u0000${[...resolvedNames].sort().join(",")}`;
    const cached = sourceScanCache.get(cacheKey);
    if (cached !== undefined && cached.fp === fp) {
      return cached.result;
    }
    const resolved = new Set(resolvedNames);
    const out: { name: string; detail: string }[] = [];
    const seen = new Set<string>();
    for (const { full: f } of files) {
      let text: string;
      try {
        text = readFileSync(f, "utf8");
      } catch {
        continue;
      }
      for (const v of scanSourceVars(f, text)) {
        if (!resolved.has(v.name) && !seen.has(v.name)) {
          seen.add(v.name);
          out.push({ name: v.name, detail: `ソース内検出 (${basename(f)}:${v.line})・要解決` });
        }
      }
      if (out.length >= 120) {
        break;
      }
    }
    sourceScanCache.set(cacheKey, { fp, result: out });
    if (sourceScanCache.size > 8) {
      const oldest = sourceScanCache.keys().next();
      if (!oldest.done) {
        sourceScanCache.delete(oldest.value);
      }
    }
    return out;
  } catch {
    return [];
  }
}
export async function chooseProject(forcePick = false): Promise<string | undefined> {
  const projects = currentProjects();
  if (projects.length === 0) {
    void vscode.window.showErrorMessage("STM32: 開いたフォルダーに.cprojectがありません。STM32プロジェクトのフォルダーを開いてください。");
    return undefined;
  }
  if (projects.length === 1) {
    const only = projects[0];
    if (only !== undefined) {
      persistSelectedDir(only.dir);
      return only.dir;
    }
    return undefined;
  }
  const kept = projects.find((p) => p.dir === getSelectedDir());
  if (kept !== undefined && !forcePick) {
    return kept.dir;
  }
  const pick = await vscode.window.showQuickPick(
    projects.map((p) => ({ label: p.name, description: p.dir })),
    { placeHolder: "対象プロジェクトを選択 (フォルダー内の全プロジェクト)" },
  );
  if (pick?.description === undefined) {
    return undefined;
  }
  persistSelectedDir(pick.description);
  return pick.description;
}

function flashToolOf(s: Stm32Settings): FlashTool {
  return s.flashTool === "cubeprogr" ? "cubeprogr" : "pyocd";
}

function flashSettingsFrom(s: Stm32Settings): FlashSettings {
  return {
    cliPath: s.cliPath || DEFAULT_CLI,
    probe: s.probe === "J-LINK" ? "J-LINK" : "ST-LINK",
    iface: s.iface === "JTAG" ? "JTAG" : "SWD",
    resetMode: (s.resetMode || "connect-under-reset") as FlashSettings["resetMode"],
  };
}

/** Live panel: variable table + allowlisted writes + CSV export + real polling session. */
export interface CatalogNode {
  readonly name: string;
  readonly path: string;
  readonly address: string;
  readonly size: number;
  readonly type: string;
  readonly kind: string;
  readonly display: string;
  readonly children?: readonly CatalogNode[];
}

function toCatalogNode(v: unknown, depth = 0): CatalogNode | undefined {
  if (typeof v !== "object" || v === null || depth > 32) {
    return undefined;
  }
  const o = v as Record<string, unknown>;
  if (typeof o["name"] !== "string" || typeof o["path"] !== "string") {
    return undefined;
  }
  const children: CatalogNode[] = [];
  if (Array.isArray(o["children"])) {
    for (const c of o["children"]) {
      const node = toCatalogNode(c, depth + 1);
      if (node !== undefined) {
        children.push(node);
      }
    }
  }
  return {
    name: o["name"],
    path: o["path"],
    address: typeof o["address"] === "string" ? o["address"] : "",
    size: typeof o["size"] === "number" ? o["size"] : 0,
    type: typeof o["type"] === "string" ? o["type"] : "?",
    kind: typeof o["kind"] === "string" ? o["kind"] : "unknown",
    display: typeof o["display"] === "string" ? o["display"] : o["name"],
    ...(children.length === 0 ? {} : { children }),
  };
}

// Roots of the resolver's --catalog output. Undefined when the resolver ran
// without the flag (additive) or the output is not JSON: the sidebar keeps
// the type tree it already had instead of showing an empty picker.
export function parseCatalogRoots(stdout: string): CatalogNode[] | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout) as unknown;
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const roots = (raw as Record<string, unknown>)["roots"];
  if (!Array.isArray(roots)) {
    return undefined;
  }
  const out: CatalogNode[] = [];
  for (const r of roots) {
    const node = toCatalogNode(r);
    if (node !== undefined) {
      out.push(node);
    }
  }
  return out;
}
export class LivePanelProvider {
  /**
   * Where status/sample messages go. Normally the sidebar's webview (single
   * stacked view); falls back to `view` so the standalone panel still works.
   */
  private postTarget?: vscode.Webview;
  private resolution?: ElfResolution;
  private catalogRoots: CatalogNode[] | undefined = undefined;
  private lastResolveError: string | undefined = undefined;
  private mcu = "";
  private scriptsDir = "";
  private storage?: vscode.Memento;
  private readonly samples: LiveSample[] = [];
  /**
   * Single forwarding subscription: Live tail -> Graph panel.
   * Set exactly once in activate(); assignment overwrites so a second
   * subscription can never accumulate (no double-delivery).
   */
  private sampleSink?: (rawSamples: readonly LiveSample[], coalescedSamples: readonly LiveSample[]) => void;
  private child: ChildProcess | undefined;
  private childPid: number | undefined;
  private pollBackend: "rust" | "python" = "python";
  private tailTimer: NodeJS.Timeout | undefined;
  /** True after an intentional stop: suppresses the abnormal-exit auto-restart. */
  private stopped = false;
  /** Start-session generation: stop() bumps it so an in-flight startSession() aborts instead of spawning over the stop. */
  private sessionGen = 0;
  /** Display paused (panel button): session keeps polling, rows stop updating. */
  private paused = false;
  private csvPath = "";
  private resJsonPath = "";
  private logPath = "";
  private csvOffset = 0;
  /** Incremental tail state: byte offset + incomplete trailing bytes. */
  private tailByte = 0;
  private tailLeftover = "";
  /** File header row already consumed (never delivered as a sample). */
  private headerSkipped = false;
  /** Inode of the CSV being tailed, so a renamed-in rotation is noticed. */
  private tailIno = 0;
  /** Persistent file descriptor + reusable buffer for zero-churn CSV tailing. */
  private tailFd: number | undefined;
  private tailBuf: Buffer = Buffer.allocUnsafe(64 * 1024);
  private static readonly TAIL_BUF_MAX = 8 * 1024 * 1024;
  private restarts = 0;
  /**
   * CSV line accounting for the drop report (D-4): every complete data line
   * the tail sees is `expected`; a line that is not 4 columns is `dropped`.
   */
  private tailExpected = 0;
  private tailCollected = 0;
  private lastDropReport = 0;
  /** Leaf metadata for the webview decoder and the write dialog. */
  private leafMeta = new Map<string, LeafMeta>();
  /** In-flight DebugGlobal writes awaiting the sidecar's answer. */
  private readonly pendingWrites = new PendingWrites(3000);
  constructor(private readonly channel: vscode.OutputChannel) {}
  configure(scriptsDir: string, storage: vscode.Memento): void {
    this.scriptsDir = scriptsDir;
    this.storage = storage;
  }
  /** Redirect status/sample messages to the combined sidebar webview. */
  setPostTarget(target: vscode.Webview): void {
    this.postTarget = target;
  }
  private liveState: "idle" | "starting" | "running" | "paused" | "error" = "idle";
  private lastStatusText = "";
  private lastStatusDetail: string | undefined;
  /** Status summary for the combined sidebar renderer. */
  get sidebarState(): { connected: boolean; liveState: "idle" | "starting" | "running" | "paused" | "error"; elfPath: string; unresolved: string[] } {
    return {
      connected: this.child !== undefined,
      liveState: this.liveState,
      elfPath: this.resolution?.elf ?? "",
      unresolved: this.lastUnresolved,
    };
  }
  private lastUnresolved: string[] = [];
  /** Signature of the last "nothing pollable" report; '' when none pending. */
  private noSessionSig = "";
  /** Signature of the last user-initiated empty-watchlist nudge. */
  private noSessionUserSig = "";
  /** All live controls, reachable from the sidebar's 変数 section. */
  async handleLiveAction(action: string, name = "", value = ""): Promise<void> {
    if (action === "csv" || action === "export-csv") {
      await this.exportCsv();
      return;
    }
    if (action === "reconnect") {
      this.slog("reconnect requested: restarting session");
      await this.restart("reconnect");
      return;
    }
    if (action === "stop") {
      const hadOwn = this.child !== undefined;
      await this.stop();
      const killedForeign = await this.killForeignSession();
      const summary = hadOwn || killedForeign
        ? "停止しました (プローブ解放)"
        : "停止するセッションがありません";
      this.slog(`stop done: own=${hadOwn} foreign=${killedForeign}`);
      this.postStatus("idle", summary);
      return;
    }
    if (action === "add-watch") {
      await this.addWatchFlow();
      return;
    }
    if (action === "add-names") {
      await this.addNames(name);
      return;
    }
    if (action === "remove-names") {
      await this.removeNames(name);
      return;
    }
    if (action === "remove") {
      await this.removeWatchFlow(name);
      return;
    }
    if (action === "pause") {
      this.paused = true;
      this.slog("display paused (session keeps recording)");
      this.postStatus("paused", "表示一時停止 (記録は継続)");
      return;
    }
    if (action === "resume") {
      this.paused = false;
      this.slog("display resumed");
      this.postStatus(this.child !== undefined ? "running" : "idle", "表示再開");
      return;
    }
    if (action === "write") {
      await this.writeFlow(name, value);
      return;
    }
    // The write used to be the fallthrough for every unrecognized action, so a
    // message kind that lost its case ("live-csv" vs "export-csv") quietly
    // became writeFlow("", "") and reported a refusal on a row that never
    // asked. Every caller names its action, so an unknown one is a bug to see.
    this.slog(`ignored unknown live action: ${action}`);
  }
  private post(msg: unknown): void {
    for (const target of this.postTargets()) {
      void target.postMessage(msg);
    }
    pushWorkbenchMessage(msg);
    // The editor-area variable tab is a decode-only type target for samples
    // (those arrive through the sample sink), but the watchlist IS its
    // membership and the write result IS its only per-row feedback: without
    // this forward a tab opened before a sidebar add/remove keeps a stale
    // table while the session polls the new list, and a write looks like
    // nothing happened because the sidebar no longer renders a write-result
    // box. The graph panel ignores unknown kinds, so the extra messages are
    // harmless.
    if (typeof msg === "object" && msg !== null
      && ((msg as Record<string, unknown>)["kind"] === "live-watchlist"
        || (msg as Record<string, unknown>)["kind"] === "live-watchlist-note"
        || (msg as Record<string, unknown>)["kind"] === "live-write-result")) {
      this.postToTypeTargets(msg);
    }
  }
  /**
   * Every live surface, most recently attached first: the sidebar webview is
   * the primary one, and the graph panel attaches as a second subscriber so
   * it decodes values with the same type metadata.
   */
  private postTargets(): vscode.Webview[] {
    return this.postTarget === undefined ? [] : [this.postTarget];
  }
  private postToTypeTargets(msg: unknown): void {
    for (const target of this.typeTargets) {
      void target.postMessage(msg);
    }
  }
  /**
   * Surfaces that need `live-types` but must NOT receive the sample stream
   * again. The graph panel decodes with the same type metadata; its samples
   * already arrive through the Live->Graph sample sink, so making it a post
   * target delivered every batch twice (750 real samples in a 1500-point
   * window, every frame scanned twice).
   *
   * This is a REGISTRATION, not a one-shot send. `sendTypesTo` fired once at
   * panel-open, so a panel opened before the first build received nothing:
   * `setResolution` posts `live-types` to `postTargets()` (the sidebar only),
   * the panel's type map stayed empty, and every sample decoded as
   * non-plottable — a blank canvas with a full legend and no error anywhere.
   */
  private readonly typeTargets = new Set<vscode.Webview>();
  /** Register a decode-only surface and seed it with what is known so far. */
  addTypeTarget(target: vscode.Webview): void {
    this.typeTargets.add(target);
    this.sendTypesTo(target);
  }
  removeTypeTarget(target: vscode.Webview): void {
    this.typeTargets.delete(target);
  }
  /** Detach a superseded sidebar webview (registered in SidebarProvider.resolveWebviewView). */
  removePostTarget(target: vscode.Webview): void {
    if (this.postTarget === target) {
      delete this.postTarget;
    }
  }
  sendTypesTo(target: vscode.Webview): void {
    const res = this.resolution;
    if (res !== undefined) {
      // Null-prototype: a C symbol is legally named `__proto__`, and on a
      // `{}` literal that assignment mutates the prototype instead of adding
      // an own key, so JSON.stringify silently drops the leaf.
      const index: Record<string, LeafMeta> = Object.create(null);
      for (const [name, meta] of this.leafMeta) {
        index[name] = meta;
      }
      const types = {
        kind: "live-types",
        tree: res.tree,
        ...(res.roots === undefined ? {} : { roots: res.roots }),
        index,
      };
      void target.postMessage(types);
      if (this.catalogRoots !== undefined) {
        void target.postMessage({ kind: "live-catalog", roots: this.catalogRoots });
      }
    }
    void target.postMessage({
      kind: "live-status",
      state: this.child === undefined ? "idle" : "running",
      text: this.child === undefined ? "" : "監視中",
    });
  }
  /**
   * One status/drop line. The sink exists so the sidebar's own copy of the
   * last message stays in step: without it `SidebarState.liveDrop` was
   * always "" and the next `live-bootstrap` wiped the line the user was
   * reading (D-12).
   */
  private dropSink?: (summary: string) => void;
  setDropSink(sink: (summary: string) => void): void {
    this.dropSink = sink;
  }
  private drop(summary: string): void {
    this.post({ kind: "live-drop", summary });
    this.dropSink?.(summary);
  }
  private postStatus(state: "idle" | "starting" | "running" | "paused" | "error", text: string, detail?: string): void {
    this.liveState = state;
    this.lastStatusText = text;
    this.lastStatusDetail = detail;
    this.post({ kind: "live-status", state, text, ...(detail === undefined ? {} : { detail }) });
  }
  /**
   * There is no standalone live panel any more: the sidebar webview is the
   * only control surface and the graph panel a second subscriber. Both are
   * built from messages, never from an HTML assignment.
   */
  get resolveError(): string | undefined {
    return this.lastResolveError;
  }
  hasResolution(): boolean {
    return this.resolution !== undefined;
  }
  setResolveError(msg: string | undefined, notify = false): void {
    this.lastResolveError = msg;
    if (notify && msg !== undefined) {
      this.postStatus("error", `ELF 変数解決失敗: ${msg}`);
    }
  }
  setResolution(res: ElfResolution, mcu: string, roots?: CatalogNode[], opts?: { readonly autoStart?: boolean }): void {
    this.resolution = res;
    this.catalogRoots = roots;
    this.lastResolveError = undefined;
    this.mcu = mcu;
    // Never auto-seed every resolved ELF symbol into the watchlist: only
    // variables explicitly registered by the user are polled and displayed.
    void this.storage?.update(LIVE_ELF_KEY, { elfPath: res.elf, mcu });
    const index: Record<string, LeafMeta> = Object.create(null);
    this.leafMeta = new Map();
    for (const s of res.symbols) {
      const meta: LeafMeta = {
        size: s.size,
        kind: s.kind,
        signed: s.signed,
        type: s.type,
        ...(s.enumerators === undefined ? {} : { enumerators: s.enumerators }),
        ...(s.length === undefined ? {} : { length: s.length }),
        ...(s.bitSize === undefined ? {} : { bitSize: s.bitSize }),
        ...(s.bitOffset === undefined ? {} : { bitOffset: s.bitOffset }),
      };
      this.leafMeta.set(s.name, meta);
      index[s.name] = meta;
    }
    // Registered type targets get it too: a graph panel opened before this
    // build has no type map yet, and without this it decoded every sample as
    // unplottable — a blank canvas with a populated legend.
    const types = {
      kind: "live-types",
      tree: res.tree,
      ...(res.roots === undefined ? {} : { roots: res.roots }),
      index,
    };
    this.post(types);
    this.postToTypeTargets(types);
    if (this.catalogRoots !== undefined) {
      const cat = { kind: "live-catalog", roots: this.catalogRoots };
      this.post(cat);
      this.postToTypeTargets(cat);
    }
    this.post({ kind: "live-watchlist", names: this.watchNames() });
    if (opts?.autoStart !== false && this.watchNames().length > 0) {
      void this.startSession();
    } else if (this.watchNames().length === 0) {
      this.postStatus("idle", "ELF を読み込みました — 監視する変数を追加してください");
    } else {
      this.postStatus("idle", "前回の ELF を復元しました — 監視開始で接続できます");
    }
  }
  private closeTailFd(): void {
    if (this.tailFd !== undefined) {
      const fd = this.tailFd;
      this.tailFd = undefined;
      try {
        closeSync(fd);
      } catch {
        /* best-effort */
      }
    }
  }
  dispose(): void {
    this.closeTailFd();
    void this.stop();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    // Invalidate any startSession() still awaiting: it must abort instead of
    // spawning a child over this stop (house style: rebuildGen in variablePanel.ts).
    this.sessionGen += 1;
    this.pendingWrites.abandon("live session stopped before the write completed");
    if (this.tailTimer !== undefined) {
      clearInterval(this.tailTimer);
      this.tailTimer = undefined;
    }
    this.closeTailFd();
    await this.waitForExit();
    this.clearOwnLock();
  }
  /**
   * SIGKILL the poll process and resolve only once it is really gone.
   *
   * The libusb interface is released when the process dies, not when kill()
   * returns, so a restart that spawns the next live_poll too early loses the
   * claim race and dies with "usb.core.USBError: [Errno 16] Resource busy".
   */
  private waitForExit(timeoutMs = 3000): Promise<void> {
    const child = this.child;
    if (child === undefined) {
      return Promise.resolve();
    }
    this.child = undefined;
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        child.off("exit", done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      if (timer.unref) {
        timer.unref();
      }
      child.on("exit", done);
      try {
        child.kill("SIGKILL");
      } catch {
        done();
      }
    });
  }
  /** pyocd target id for this project, e.g. "stm32g474retx" ("" if unknown). */
  get mcuTargetId(): string {
    return this.mcu === "" ? "" : targetOfMcu(this.mcu);
  }
  /** Current poll child pid (so flash can spare it while freeing others). */
  get pollPid(): number | undefined {
    return this.childPid;
  }
  /** Restart polling (used after a flash that paused the session). */
  async restartLive(): Promise<void> {
    await this.restart("start");
  }
  /** QuickPick candidates: resolved leaves plus their struct groups. */
  variableCandidates(): string[] {
    const leaves = [...this.leafMeta.keys()].filter((n) => !isNoiseVariable(n));
    if (leaves.length === 0) {
      return [];
    }
    return completionCandidates(leaves);
  }
  /**
   * `name` as the leaves a graph series can actually plot.
   *
   * A QuickPick row can be a GROUP node (`drive.controller`), and the watchlist
   * expands a group server-side, so the group name itself never receives a
   * sample. Plotting it verbatim is a permanently empty series. An unknown name
   * stays itself: the host resolves nm-only globals by name.
   */
  leavesUnder(name: string): string[] {
    const n = name.trim();
    if (n === "") {
      return [];
    }
    if (this.leafMeta.has(n)) {
      return [n];
    }
    const leaves = [...this.leafMeta.keys()].filter((leaf) => isUnder(leaf, n));
    return leaves.length > 0 ? leaves : [n];
  }
  /** Session lock path (shared across VSCode windows on this machine). */
  private lockPath(): string {
    return join(tmpdir(), "stm32ext-live.lock");
  }
  private clearOwnLock(): void {
    try {
      const raw = readFileSync(this.lockPath(), "utf8");
      const lock = readSessionLock(raw);
      if (lock !== undefined && this.childPid !== undefined && lock.pid === this.childPid) {
        unlinkSync(this.lockPath());
      } else if (lock === undefined) {
        try {
          unlinkSync(this.lockPath());
        } catch {
          /* already gone */
        }
      }
    } catch {
      /* no lock file */
    }
    this.childPid = undefined;
  }
  /**
   * Kill a FOREIGN live session (typically another VSCode window) holding
   * the probe. Returns true when something was killed. Never touches
   * non-extension processes: only the exact pid recorded in our lock file.
   */
  private async killForeignSession(): Promise<boolean> {
    const lock = this.ownLockFile();
    if (lock === undefined) {
      return false;
    }
    // Our own sidecar is the normal case while Live is running; "force-take"
    // must never classify it as foreign. A dead owner leaves only a stale
    // file: reclaim it here so the next claim does not have to.
    if (!isForeignSessionLock(lock, { childPid: this.childPid, hostPid: process.pid })) {
      if (lock.pid !== this.childPid && lock.pid !== process.pid && !isPidAlive(lock.pid)) {
        this.removeLockFile();
      }
      return false;
    }
    const choice = await vscode.window.showWarningMessage(
      `別セッションがプローブ使用中です (${lock.project}, 開始${lock.started || "不明"})。強制終了しますか?`,
      { modal: true },
      "強制終了する",
      "やめる",
    );
    if (choice !== "強制終了する") {
      return false;
    }
    try {
      process.kill(lock.pid, "SIGTERM");
      this.slog(`SIGTERM sent to foreign session pid=${lock.pid} (${lock.project})`);
    } catch (err) {
      this.slog(`cannot signal pid=${lock.pid}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    // The probe is released by the dying process, not by our SIGTERM: a write
    // sent before it exits hits "USB busy". Wait (bounded) for it to go.
    if (!(await this.waitForPidExit(lock.pid))) {
      this.slog(`foreign session pid=${lock.pid} ignored SIGTERM; the probe may still be held`);
    }
    this.removeLockFile();
    return true;
  }
  /** The lock file, or undefined when it is absent/corrupt. */
  private ownLockFile(): SessionLock | undefined {
    try {
      return readSessionLock(readFileSync(this.lockPath(), "utf8"));
    } catch {
      return undefined;
    }
  }
  private removeLockFile(): void {
    try {
      unlinkSync(this.lockPath());
    } catch {
      /* best-effort */
    }
  }
  /**
   * Ask before taking the probe from another session, and report whether it is
   * STILL held afterwards. `false` means the bus is ours (nobody else had it,
   * or the takeover succeeded).
   */
  private async foreignSessionStillHeld(): Promise<boolean> {
    const before = this.ownLockFile();
    if (!isForeignSessionLock(before, { childPid: this.childPid, hostPid: process.pid })) {
      return false;
    }
    await this.killForeignSession();
    const after = this.ownLockFile();
    return isForeignSessionLock(after, { childPid: this.childPid, hostPid: process.pid });
  }
  /** Bounded poll for a pid to disappear; false when it is still there. */
  private async waitForPidExit(pid: number, timeoutMs = 2000, stepMs = 50): Promise<boolean> {
    for (let waited = 0; ; waited += stepMs) {
      if (!isPidAlive(pid)) {
        return true;
      }
      if (waited >= timeoutMs) {
        return false;
      }
      await new Promise<void>((resolve) => { setTimeout(resolve, stepMs); });
    }
  }
  private async claimProbe(projectName: string): Promise<boolean> {
    let raw: string;
    try {
      raw = readFileSync(this.lockPath(), "utf8");
    } catch {
      return true;
    }
    const lock = readSessionLock(raw);
    if (lock === undefined) {
      return true;
    }
    // Already ours (a start that raced another start): claiming it again would
    // prompt "別セッションがプローブ使用中です" about ourselves.
    if (lock.pid === this.childPid || lock.pid === process.pid) {
      return true;
    }
    if (!isPidAlive(lock.pid)) {
      this.slog(`stale lock from pid=${lock.pid} (${lock.project}); taking over`);
      this.removeLockFile();
      return true;
    }
    const choice = await vscode.window.showWarningMessage(
      `別セッションがプローブ使用中です (${lock.project}, ${lock.started})。強制的に取り直しますか?`,
      { modal: true },
      "強制的に取り直す",
      "待つ",
    );
    if (choice !== "強制的に取り直す") {
      this.drop(`待機中: ${lock.project} がプローブ使用中。相手はサイドバー「⏹ 停止」で解放`);
      return false;
    }
    try {
      process.kill(lock.pid, "SIGTERM");
      this.slog(`SIGTERM sent to holder pid=${lock.pid} (${lock.project})`);
    } catch (err) {
      this.slog(`cannot signal holder pid=${lock.pid}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!(await this.waitForPidExit(lock.pid))) {
      this.slog(`holder pid=${lock.pid} did not exit within timeout; probe may still be busy`);
    }
    try {
      unlinkSync(this.lockPath());
    } catch {
      /* best-effort */
    }
    return true;
  }
  /** Session log: output channel + build-ext/live-session.log (diagnosis file). */
  private slog(line: string): void {
    const stamped = `[live] ${new Date().toISOString()} ${line}`;
    this.channel.appendLine(stamped);
    this.logSink?.(stamped);
    if (this.logPath) {
      try {
        appendFileSync(this.logPath, `${stamped}\n`);
      } catch {
        /* log file is best-effort */
      }
    }
  }
  private logSink?: (line: string) => void;
  /** Mirror the live session's log lines into the sidebar's ログ section. */
  setLogSink(sink: (line: string) => void): void {
    this.logSink = sink;
  }
  private watchNames(): string[] {
    const stored = this.storage?.get<unknown>(WATCHLIST_KEY);
    return Array.isArray(stored) ? stored.filter((s): s is string => typeof s === "string") : [];
  }
  private async startSession(origin = ""): Promise<void> {
    await this.stop();
    // Intentional-stop flag consumed: a fresh session is running, so
    // subsequent abnormal exits must auto-restart again.
    this.stopped = false;
    // A stale display pause must not survive a session boundary: pause only
    // froze the table (`!this.paused` in the tail path), so without this a
    // pause → stop → start left the new session frozen while status said
    // "running". Reset here, not in stop(): stop() is also the internal
    // kill-and-wait behind spawnPoll's auto-restart, where the session
    // logically continues and the pause should persist.
    this.paused = false;
    // A stop() issued while this start is in flight bumps sessionGen; every
    // await below re-checks it and aborts so the stopped session is not
    // spawned over (this method is fired as `void`, never awaited).
    const gen = this.sessionGen;
    if (this.resolution === undefined || !this.scriptsDir) {
      this.postStatus("idle", "ELF 未解決 — 先にビルドしてください");
      return;
    }
    const res = this.resolution;
    // Catalog-only firmware has no DebugGlobal window (explicit zero window):
    // every watched symbol is polled via --extra, never via the JSON.
    const catalogMode = !hasWindow(res.base, res.size);
    const dir = dirname(res.elf);
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      this.slog(`cannot create session dir ${dir}; session aborted`);
      this.postStatus("error", `セッションディレクトリを作れません: ${dir}`);
      return;
    }
    this.csvPath = join(dir, "live.csv");
    this.resJsonPath = join(dir, "live-resolution.json");
    this.logPath = join(dir, "live-session.log");
    this.csvOffset = 0;
    this.tailByte = 0;
    this.tailLeftover = "";
    this.headerSkipped = false;
    this.tailIno = 0;
    this.restarts = 0;
    this.tailExpected = 0;
    this.tailCollected = 0;
    this.lastDropReport = 0;
    const checked = readSettings();
    const hz = checked.ok ? checked.value.pollHz : 100;
    this.postStatus("starting", catalogMode
      ? `監視を開始します (${hz}Hz、カタログモード: DebugGlobalなし)`
      : `監視を開始します (${hz}Hz)`);
    // D-5: the probe check was computed and thrown away, so a CubeIDE that
    // holds the ST-LINK was reported and then ignored. Act on the answer.
    if (await checkProbeConflict(this.channel)) {
      this.postStatus("error", "プローブ競合のため開始しませんでした", PROBE_BUSY_MESSAGE);
      return;
    }
    if (gen !== this.sessionGen) {
      return;
    }
    const names = this.watchNames();
    // P0-1: nmLookup used to be `(name) => undefined`, so every user-added
    // variable was "unresolved" and never polled once. Resolve the ones the
    // type tree does not know against the built ELF's symbol table.
    const nmAddrs = await this.nmResolveAll(names, res.elf);
    if (gen !== this.sessionGen) {
      return;
    }
    const { extras, unresolved } = resolveWatchlist(names, res, (n) => nmAddrs.get(n));
    // D11: the sidecar polls symbols[] verbatim, so only the watched leaves
    // go into the file. --all-members resolves 355 leaves; polling them all
    // is 35,500 CSV rows per second.
    //
    // No upper bound: whatever the user selected is what gets polled. The old
    // 64-leaf cap reported the rest as overflow, so a plotted series could sit
    // in the legend while nothing was ever read for it — a blank canvas with
    // the only clue in a log channel.
    const filter = filterWatchedSymbols(res, names);
    const allUnresolved = [...unresolved, ...filter.unmatched];
    this.lastUnresolved = allUnresolved;
    if (filter.symbols.length === 0 && extras.length === 0) {
      // A start attempt is a user action and can be repeated any number of
      // times, but an identical pair of lines adds nothing: it pushes the next
      // real line out of the log. The user-facing signal is postStatus below.
      const sig = `${filter.symbols.length}|${names.length}|${allUnresolved.join(",")}`;
      if (sig !== this.noSessionSig) {
        this.noSessionSig = sig;
        this.slog(`watch leaves: ${filter.symbols.length} (of ${names.length} watched names)`);
        this.slog("session not started: nothing watched");
      }
      if ((origin === "reconnect" || origin === "start") && sig !== this.noSessionUserSig) {
        this.noSessionUserSig = sig;
        this.slog(`nothing watched (${names.length} names) — add variables with 変数追加 first`);
      }
      this.postStatus("idle", "監視する変数がありません — 「変数追加」から選ぶか、ビルドしてください",
        allUnresolved.length > 0 ? `未解決: ${allUnresolved.join(", ")}` : undefined);
      this.post({ kind: "live-unresolved", names: allUnresolved });
      return;
    }
    this.noSessionSig = "";
    this.noSessionUserSig = "";
    const split = partitionOutOfWindowSymbols(filter.symbols, res.base, res.size);
    const inWindow = split.inWindow;
    const seenExtra = new Set(extras.map((e) => e.name));
    const mergedExtras = [...extras];
    for (const e of split.outOfWindowAsExtras) {
      if (!seenExtra.has(e.name)) {
        seenExtra.add(e.name);
        mergedExtras.push(e);
      }
    }
    this.slog(`watch leaves: ${inWindow.length} in-window + ${mergedExtras.length} extras (of ${names.length} watched names, unmatched ${allUnresolved.length})${catalogMode ? " [catalog mode: no DebugGlobal window, all via --extra]" : ""}`);
    try {
      writeFileSync(this.resJsonPath, buildResolutionJson(res, inWindow));
    } catch (err) {
      this.slog(`cannot write ${this.resJsonPath}: ${err instanceof Error ? err.message : String(err)}`);
      this.postStatus("error", `解決 JSON を書けません: ${this.resJsonPath}`);
      return;
    }
    if (allUnresolved.length > 0) {
      this.post({ kind: "live-unresolved", names: allUnresolved });
    }
    this.post({ kind: "live-watchlist", names: this.watchNames() });
    const projectName = basename(dirname(dirname(res.elf)));
    if (!(await this.claimProbe(projectName))) {
      this.slog("session deferred: probe held by another session");
      this.postStatus("error", "別のセッションがプローブを使用中です", PROBE_BUSY_MESSAGE);
      return;
    }
    if (gen !== this.sessionGen) {
      return;
    }
    const basePollArgs = [
      "--resolution", this.resJsonPath,
      "--hz", String(hz),
      // P0-12: the hard 3600s cap made every session die silently after an
      // hour. The sidecar takes a duration, so ask for one that outlives any
      // session; the session ends when the user stops it, not on a clock.
      "--seconds", "2147483647",
      "--target", targetOfMcu(this.mcu), ...extraArgs(mergedExtras)];
    const probeInv = buildPollInvocation(this.scriptsDir, sidecarPythonNow(), basePollArgs);
    const inv = probeInv.backend === "rust"
      ? { ...probeInv, args: [...probeInv.args, "--stream"] }
      : buildPollInvocation(this.scriptsDir, sidecarPythonNow(), ["--out", this.csvPath, ...basePollArgs]);
    this.pollBackend = inv.backend;
    this.slog(`start [${inv.backend}]: ${inv.command} ${inv.args.join(" ")} (leaves=${inWindow.length} extras=${mergedExtras.length})`);
    if (gen !== this.sessionGen) {
      return;
    }
    await this.spawnPoll(inv.command, inv.args, gen);
  }
  private async spawnPoll(command: string, args: string[], expectedGen?: number): Promise<void> {
    if (expectedGen !== undefined && expectedGen !== this.sessionGen) {
      return;
    }
    const nextGen = this.sessionGen + 1;
    await this.stop();
    if (this.sessionGen !== nextGen) {
      return;
    }
    // Fresh spawn clears the intentional-stop flag (see startSession).
    this.stopped = false;
    const child = spawn(command, args, { cwd: dirname(this.csvPath) || "." });
    this.child = child;
    this.childPid = child.pid;
    let errTail = "";
    this.slog(`spawned live_poll pid=${child.pid ?? "?"}`);
    try {
      const projectName = basename(dirname(dirname(this.csvPath)));
      if (child.pid !== undefined) {
        writeFileSync(this.lockPath(), writeSessionLock({
          pid: child.pid,
          project: projectName,
          started: new Date().toISOString(),
        }));
      }
    } catch {
      /* lock is best-effort */
    }
    const stdoutFramer = new LineFramer();
    const isStreamMode = args.includes("--stream");
    const parseStreamLine = (line: string): LiveSample | undefined => {
      if (!line.startsWith("S\t")) {
        return undefined;
      }
      const p1 = line.indexOf("\t", 2);
      if (p1 < 0) return undefined;
      const p2 = line.indexOf("\t", p1 + 1);
      if (p2 < 0) return undefined;
      const p3 = line.indexOf("\t", p2 + 1);
      if (p3 < 0) return undefined;
      const ts = line.slice(2, p1);
      if (ts.length === 0) return undefined;
      return {
        timestamp: ts,
        address: line.slice(p1 + 1, p2),
        name: line.slice(p2 + 1, p3),
        value: line.slice(p3 + 1),
      };
    };
    const handleStdoutLine = (rawLine: string, streamBatch?: LiveSample[]): void => {
      const line = rawLine.trim();
      if (!line) {
        return;
      }
      if (isStreamMode) {
        const sample = parseStreamLine(line);
        if (sample !== undefined) {
          streamBatch?.push(sample);
          return;
        }
      }
      if (this.pendingWrites.settle(line)) {
        this.slog(`[poll] write result: ${line}`);
        return;
      }
      this.slog(`[poll] ${rawLine}`);
    };
    child.stdout?.on("data", (d: Buffer) => {
      const streamBatch: LiveSample[] | undefined = isStreamMode ? [] : undefined;
      for (const line of stdoutFramer.push(d)) {
        handleStdoutLine(line, streamBatch);
      }
      if (streamBatch !== undefined && streamBatch.length > 0) {
        if (this.liveState !== "running" && !this.stopped) {
          this.postStatus("running", "監視中 (Rust ストリーム)");
        }
        this.pushSamples(streamBatch);
      }
    });
    child.stdout?.on("end", () => {
      const streamBatch: LiveSample[] | undefined = isStreamMode ? [] : undefined;
      for (const line of stdoutFramer.flush()) {
        handleStdoutLine(line, streamBatch);
      }
      if (streamBatch !== undefined && streamBatch.length > 0) {
        this.pushSamples(streamBatch);
      }
    });
    child.stderr?.on("data", (d: Buffer) => {
      const text = String(d);
      errTail = (errTail + text).slice(-4000);
      for (const line of text.split("\n")) {
        if (line.trim()) {
          this.slog(`[poll:err] ${line}`);
        }
      }
    });
    child.on("error", (err: Error) => {
      this.slog(`spawn error: ${err.message}`);
      this.drop(`spawn failed: ${err.message}`);
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      const how = code !== null ? `code=${code}` : `signal=${signal ?? "?"}`;
      this.slog(`live_poll exited ${how}`);
      const wasCurrent = this.child === child;
      if (wasCurrent) {
        this.child = undefined;
      }
      if (this.tailTimer !== undefined) {
        clearInterval(this.tailTimer);
        this.tailTimer = undefined;
      }
      this.closeTailFd();
      if (!wasCurrent) {
        // Stale close from a previous session (stop() already replaced
        // this.child): never auto-restart, or we would kill the new poll.
        this.slog("stale close from superseded session; no auto-restart");
        return;
      }
      this.reportTailDrops(true);
      // S2's sidecar contract: exit 6 = nothing pollable, exit 5 = USB
      // attach failed after its bounded retries. Both are the user's to fix,
      // not something to resume into.
      const reason = code === null ? undefined : exitCodeReason(code);
      if (reason !== undefined) {
        this.slog(`close cause: exit=${code} (${reason})`);
        this.postStatus("error", reason);
        return;
      }
      if (this.stopped) {
        // Intentional stop (⏹ button, dispose, or killForeignSession path):
        // never auto-restart.
        this.slog("stopped intentionally; no auto-restart");
        this.postStatus("idle", "停止しました (プローブ解放)");
        return;
      }
      if (signal === "SIGTERM" || signal === "SIGKILL") {
        // Intentional stop (⏹ button, dispose, or operator kill): no restart.
        this.slog("stopped intentionally; no auto-restart");
        this.postStatus("idle", "停止しました (プローブ解放)");
        return;
      }
      if (isProbeBusyOutput(errTail)) {
        this.slog("close cause: probe busy (another session holds USB)");
        this.postStatus("error", PROBE_BUSY_MESSAGE);
        return;
      }
      const usb = usbErrorSummary(errTail);
      if (usb !== undefined) {
        this.slog(`close cause: ${usb}`);
        this.postStatus("error", usb);
        return;
      }
      // P0-12: a clean exit used to be reported as "session ended" and left
      // the values frozen forever. Any exit the user did not ask for — a
      // finished --seconds window, a crash, a dropped USB handle — means the
      // session they are still looking at is over, so it is resumed.
      if (this.restarts < MAX_AUTO_RESTARTS && this.postTargets().length > 0) {
        this.restarts += 1;
        this.slog(`auto-restart ${this.restarts}/${MAX_AUTO_RESTARTS} after ${how}`);
        this.postStatus("starting", code === 0
          ? "セッションが終了したため再開します"
          : `監視が切断されました (${how}) — 再開します`);
        void this.spawnPoll(command, args);
        return;
      }
      this.postStatus("error", `監視が終了しました (${how}) — STM32 ログを確認してください`,
        "「再接続」で再開できます");
    });
    // Display refresh is fixed at 100Hz (10ms), one tick per poll period: the
    // sidecar polls at pollHz (default 100) and the panel paints every 10ms,
    // so a value reaches the table in the poll period it was read in. The old
    // 100ms tick showed 1 sample in 10 and lagged the wire by a tenth of a
    // second. Coalescing below still bounds one tick to N rows (one per
    // watched name), and each postMessage fans out to 3 webviews.
    // In Rust --stream mode, samples arrive directly over stdout pipe with zero
    // disk I/O, so no 10ms CSV tail timer is needed.
    if (!isStreamMode) {
      const tailMs = 10;
      this.tailTimer = setInterval(() => {
        void this.tailOnce();
      }, tailMs);
    }
  }
  /**
   * Incremental CSV tail: reads only bytes appended since the last tick
   * (O(delta) per tick). The old full-file readFileSync made every 500ms
   * tick O(file size) — updates slowed as the session CSV grew.
   */
  private async tailOnce(): Promise<void> {
    if (!this.csvPath) {
      return;
    }
    let size: number;
    let ino: number;
    try {
      const st = statSync(this.csvPath);
      size = st.size;
      ino = st.ino;
    } catch {
      this.closeTailFd();
      return;
    }
    // P0-11: the file was rotated. The byte offset restarts from the top AND
    // the header must be consumed again: leaving headerSkipped set made the
    // rotated-in header row parse as a sample named "name". The inode is
    // checked too, because a rotation that swaps in a file which is already
    // longer than our offset would otherwise be read from the middle.
    if (size < this.tailByte || (this.tailIno !== 0 && ino !== this.tailIno)) {
      this.closeTailFd();
      this.tailByte = 0;
      this.tailLeftover = "";
      this.csvOffset = 0;
      this.headerSkipped = false;
      this.slog("CSV rotated: header will be re-consumed");
    }
    this.tailIno = ino;
    if (size === this.tailByte) {
      return;
    }
    try {
      if (this.tailFd === undefined) {
        this.tailFd = openSync(this.csvPath, "r");
      }
      const len = Math.min(size - this.tailByte, LivePanelProvider.TAIL_BUF_MAX);
      if (len > this.tailBuf.length) {
        let nextSize = this.tailBuf.length;
        while (nextSize < len && nextSize < LivePanelProvider.TAIL_BUF_MAX) {
          nextSize = Math.min(nextSize * 2, LivePanelProvider.TAIL_BUF_MAX);
        }
        this.tailBuf = Buffer.allocUnsafe(nextSize);
      }
      const read = readSync(this.tailFd, this.tailBuf, 0, len, this.tailByte);
      if (read <= 0) {
        return;
      }
      this.tailByte += read;
      const chunk = this.tailLeftover + this.tailBuf.toString("utf8", 0, read);
      const lastNl = chunk.lastIndexOf("\n");
      if (lastNl < 0) {
        this.tailLeftover = chunk;
        return;
      }
      this.tailLeftover = chunk.slice(lastNl + 1);
      let complete = chunk.slice(0, lastNl + 1);
      if (!this.headerSkipped) {
        // The file's own header row leads every generation of the file. It is
        // verified (not just dropped) so schema drift is reported instead of
        // being silently mis-parsed into the table (D-4).
        const nl = complete.indexOf("\n");
        const header = (nl < 0 ? complete : complete.slice(0, nl)).replace(/\r$/, "");
        complete = nl < 0 ? "" : complete.slice(nl + 1);
        this.headerSkipped = true;
        try {
          assertCsvHeader(header);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          this.slog(`csv header rejected: ${detail}`);
          this.postStatus("error", "CSV スキーマが想定と違うため読み取りを中止しました", detail);
          return;
        }
      }
      if (!complete) {
        return;
      }
      // Single-pass zero-copy parse replacing the old readNewSamples() + split/filter path.
      const { samples, dataLines } = parseNewSampleLines(complete);
      this.csvOffset += dataLines;
      this.tailExpected += dataLines;
      this.tailCollected += samples.length;
      this.reportTailDrops(false);
      if (samples.length > 0 && !this.paused) {
        this.pushSamples(samples);
      } else if (samples.length > 0) {
        // Paused: keep the offset advancing + archive rows for CSV export.
        this.samples.push(...samples);
        if (this.samples.length > 5000) {
          this.samples.splice(0, this.samples.length - 5000);
        }
      }
    } catch {
      this.closeTailFd();
      return;
    }
  }
  /**
   * Report CSV ingest loss (D-4). `dropStats` used to be dead: malformed or
   * missing rows were skipped by readNewSamples with nothing to show for it,
   * so the log claimed a 0% loss rate. Lines the tail saw but could not use
   * are surfaced — always on session end, and within 5s of the first loss
   * during a run.
   */
  private reportTailDrops(final: boolean): void {
    const stats = dropStats(this.tailExpected, this.tailCollected);
    if (stats.dropped === 0) {
      if (final && stats.expected > 0) {
        this.slog(formatDropSummary(stats));
      }
      return;
    }
    const now = Date.now();
    if (!final && now - this.lastDropReport < 5000) {
      return;
    }
    this.lastDropReport = now;
    const summary = `CSV 取り込み欠損: ${formatDropSummary(stats)}`;
    this.slog(summary);
    this.drop(summary);
  }
  private async restart(origin = ""): Promise<void> {
    if (this.resolution === undefined) {
      this.slog("restart requested but no ELF resolution yet (build first)");
      this.postStatus("idle", "ELF 未解決 — 先にビルドしてください");
      return;
    }
    await this.startSession(origin);
  }
  /**
   * Add watched names from the webview's struct tree. A name may be a struct
   * node: the resolution filter decides how many leaves that expands to.
   *
   * A name that is already watched changes nothing, so it must not restart.
   * The log showed `+backup.armed (104 -> 104)` followed by SIGKILL and a fresh
   * spawn: clicking `+` on an already-watched row tore down a running session
   * and cost the user a second of samples for no change at all.
   */
  private async addNames(raw: string): Promise<void> {
    const incoming = raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
    if (incoming.length === 0) {
      return;
    }
    const expanded = this.resolution === undefined
      ? incoming
      : expandWatchNames(this.resolution, incoming);
    const current = this.watchNames();
    const merged = [...current, ...expanded.filter((n) => !current.includes(n))];
    if (merged.length === current.length) {
      this.slog(`watchlist: ${incoming.join(",")} は監視済み (${current.length} 個 unchanged)`);
      return;
    }
    await this.storage?.update(WATCHLIST_KEY, merged);
    await this.storage?.update(WATCHLIST_INIT_KEY, true);
    const fresh = merged.slice(current.length);
    this.slog(`watchlist: +${incoming.join(",")} (${current.length} -> ${merged.length})${fresh.length > 0 ? ` [${fresh.join(",")}]` : ""}`);
    this.post({ kind: "live-watchlist", names: merged });
    await this.applyWatchlistChange(merged);
  }
  /**
   * Apply a watchlist change with zero-overhead hot reload when the Rust
   * sidecar is already streaming; stops immediately when empty; falls back
   * to a full restart otherwise.
   */
  private async applyWatchlistChange(next: readonly string[]): Promise<void> {
    if (next.length === 0) {
      await this.stop();
      return;
    }
    if (
      this.child !== undefined
      && this.child.stdin?.writable === true
      && this.pollBackend === "rust"
      && this.resolution !== undefined
      && !this.stopped
    ) {
      const filter = filterWatchedSymbols(this.resolution, next);
      if (filter.unmatched.length === 0 && filter.symbols.length > 0) {
        const payload = {
          cmd: "watch",
          symbols: filter.symbols.map((s) => ({
            name: s.name,
            address: s.address,
            size: s.size,
          })),
        };
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
        this.slog(`watchlist: hot-reload ${filter.symbols.length} symbol(s) via Rust stdin (0ms reconnect)`);
        return;
      }
    }
    await this.restart();
  }
  /** Remove watched names; a struct prefix takes its whole subtree with it. */
  private async removeNames(raw: string): Promise<void> {
    const drop = raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
    if (drop.length === 0) {
      return;
    }
    const before = this.watchNames();
    const kept = this.resolution !== undefined
      ? removeWatchedNames(before, this.resolution, drop)
      : before.filter((n) => !drop.some((d) => isUnder(n, d)));
    await this.storage?.update(WATCHLIST_KEY, kept);
    // An explicit removal is a decision even when it empties the list, so the
    // next build must not auto-seed it back.
    await this.storage?.update(WATCHLIST_INIT_KEY, true);
    this.slog(`watchlist: -${drop.join(",")} (${kept.length} left)`);
    this.post({ kind: "live-watchlist", names: kept });
    const removed = before.length - kept.length;
    this.post({ kind: "live-watchlist-note", summary: `${drop.join(", ")} を除外しました (${removed} 件)` });
    await this.applyWatchlistChange(kept);
  }
  /** Atomic batch update (add + remove) with a single storage write and hot-reload or restart. */
  async updateWatchlist(addRaw: readonly string[], removeRaw: readonly string[]): Promise<void> {
    const adds = addRaw.map((s) => s.trim()).filter((s) => s !== "");
    const removes = removeRaw.map((s) => s.trim()).filter((s) => s !== "");
    if (adds.length === 0 && removes.length === 0) {
      return;
    }
    const before = this.watchNames();
    let next = [...before];
    if (adds.length > 0) {
      const expanded = this.resolution === undefined
        ? adds
        : expandWatchNames(this.resolution, adds);
      next = [...next, ...expanded.filter((n) => !next.includes(n))];
    }
    if (removes.length > 0) {
      next = this.resolution !== undefined
        ? removeWatchedNames(next, this.resolution, removes)
        : next.filter((n) => !removes.some((d) => isUnder(n, d)));
    }
    const changed = next.length !== before.length || next.some((v, i) => v !== before[i]);
    if (!changed) {
      return;
    }
    await this.storage?.update(WATCHLIST_KEY, next);
    await this.storage?.update(WATCHLIST_INIT_KEY, true);
    this.slog(`watchlist: batch +${adds.length}/-${removes.length} (${before.length} -> ${next.length})`);
    this.post({ kind: "live-watchlist", names: next });
    if (removes.length > 0) {
      this.post({ kind: "live-watchlist-note", summary: `${removes.join(", ")} を除外しました` });
    }
    await this.applyWatchlistChange(next);
  }
  /** Remove a variable from the watchlist, then restart the session. */
  private async removeWatchFlow(name: string): Promise<void> {
    await this.removeNames(name);
  }
  /** User picks extra variables: resolved list multi-select + free symbol name via nm. */
  async addWatchFlow(): Promise<void> {
    try {
      await this.addWatchFlowInner();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.slog(`add-watch failed: ${detail}`);
      this.drop(`変数追加に失敗: ${detail}`);
    }
  }

  private async addWatchFlowInner(): Promise<void> {
    if (this.resolution === undefined) {
      // Offline path: no ELF resolution yet (never built, or reloaded window).
      // The probe is irrelevant here — names are just saved to the watchlist
      // and resolved at session start — so fall back to direct input instead
      // of refusing. This is what makes 変数追加 work with no ST-LINK.
      const free = await vscode.window.showInputBox({
        prompt: "変数名 (カンマ区切り可。型ツリー未受信のため直接入力)",
        placeHolder: "sys.loop_hz, tuner_params, my_counter",
      });
      if (free === undefined || !free.trim()) {
        this.slog("add-watch: dismissed with no ELF resolution and no names");
        return;
      }
      await this.addNames(free);
      return;
    }
    const res = this.resolution;
    this.slog(`add-watch: QuickPick over ${res.symbols.length} resolved symbols`);
    const current = new Set(this.watchNames());
    // Items come from the shared pure builder: tree AND catalog roots AND
    // resolved leaves, so struct/array groups are pickable rows whose
    // selection registers the GROUP NAME (filterWatchedSymbols expands it to
    // every leaf, element leaves included, at poll time). The old inline
    // version listed leaves only and bucketed on the first dot, which hid
    // every group and mis-bucketed `measure.drive_target_radps[0]`.
    // `exactOptionalPropertyTypes` forbids handing an optional property an
    // explicit `undefined`, so the keys are spread in only when present
    // rather than assigned `res.tree ?? undefined`.
    const built = buildWatchPickItems({
      symbols: res.symbols,
      ...(res.tree === undefined ? {} : { tree: res.tree }),
      ...(this.catalogRoots === undefined ? {} : { catalogRoots: this.catalogRoots }),
      watched: current,
    });
    type PickItem = { label: string; description?: string; picked?: boolean; kind?: vscode.QuickPickItemKind };
    const items: PickItem[] = built.map((b) => b.separator
      ? { label: b.label, kind: vscode.QuickPickItemKind.Separator }
      : { label: b.label, description: b.description, picked: b.picked });
    // Source-scanned globals (code.cpp and friends): predicted suggestions
    // for names the ELF resolution does not list; resolved via nm at confirm.
    const scanned = scanProjectSources(res.elf, res.symbols.map((s) => s.name));
    if (scanned.length > 0) {
      items.push({ label: "ソース内変数 (自動分析)", kind: vscode.QuickPickItemKind.Separator });
      for (const s of scanned.slice(0, 60)) {
        items.push({ label: s.name, description: `${s.detail}${current.has(s.name) ? " ●監視中" : ""}`, picked: current.has(s.name) });
      }
    }
    items.push({ label: "✏️ 任意のシンボル名を入力…", description: "nmで解決します" });
    const picks = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      placeHolder: "監視する変数を選択 (例: sys. と打つとsysメンバーのみ表示)",
      matchOnDescription: true,
    });
    if (picks === undefined) {
      this.slog("add-watch: QuickPick dismissed");
      return;
    }
    this.slog(`add-watch: picked ${picks.length} item(s)`);
    let names = picks.filter((p) => !p.label.startsWith("✏️")).map((p) => p.label);
    if (picks.some((p) => p.label.startsWith("✏️"))) {
      const free = await vscode.window.showInputBox({
        prompt: "変数名 (ELF内のグローバルシンボル、カンマ区切り可)",
        placeHolder: "tuner_params, my_counter",
      });
      if (free !== undefined && free.trim()) {
        names = [...names, ...free.split(",").map((s) => s.trim()).filter((s) => s)];
      }
    }
    await this.addNames(names.join(","));
  }
  private async nmResolveAll(names: readonly string[], elf: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (names.length === 0) {
      return out;
    }
    const unresolved = names.filter((n) => {
      if (this.leafMeta.has(n)) return false;
      const dot = `${n}.`;
      const br = `${n}[`;
      for (const key of this.leafMeta.keys()) {
        if (key.startsWith(dot) || key.startsWith(br)) return false;
      }
      return true;
    });
    if (unresolved.length === 0) {
      return out;
    }
    try {
      const r = await spawnCli("arm-none-eabi-nm", ["-S", "--defined-only", elf]);
      for (const n of unresolved) {
        const addr = parseNmSymbol(`${r.stdout}\n${r.stderr}`, n);
        if (addr !== undefined) {
          out.set(n, addr);
        }
      }
    } catch (err) {
      this.slog(`nm resolve failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return out;
  }
  pushSamples(samples: readonly LiveSample[]): void {
    const view = coalesceSamples(samples);
    this.samples.push(...view);
    if (this.samples.length > 5000) {
      this.samples.splice(0, this.samples.length - 5000);
    }
    this.post({ kind: "live-sample", samples: view });
    // Forward raw samples to Graph (zero dropped peaks) and coalesced view to the Variable table.
    this.sampleSink?.(samples, view);
  }
  /**
   * A webview that was hidden (or reloaded) starts with an empty document,
   * so it is re-fed the state it cannot derive: the type index, the
   * watchlist and the newest value per watched name. Without this the table
   * stayed blank until the next tick and the values came back undecoded.
   */
  replayTo(target: vscode.Webview): void {
    if (this.resolution !== undefined) {
      const index: Record<string, LeafMeta> = Object.create(null);
      for (const [name, meta] of this.leafMeta) {
        index[name] = meta;
      }
      const types = {
        kind: "live-types",
        tree: this.resolution.tree,
        ...(this.resolution.roots === undefined ? {} : { roots: this.resolution.roots }),
        index,
      };
      void target.postMessage(types);
      if (this.catalogRoots !== undefined) {
        void target.postMessage({ kind: "live-catalog", roots: this.catalogRoots });
      }
      // Same reason as setResolution: a surface that was hidden or reloaded
      // has an empty type map, and a graph panel registered later than the
      // resolution is exactly that case.
      for (const extra of this.typeTargets) {
        if (extra !== target) {
          void extra.postMessage(types);
        }
      }
    }
    void target.postMessage({ kind: "live-watchlist", names: this.watchNames() });
    const latest = new Map<string, LiveSample>();
    for (const s of this.samples) {
      latest.set(s.name, s);
    }
    if (latest.size > 0) {
      void target.postMessage({ kind: "live-sample", samples: [...latest.values()] });
    }
    if (this.lastUnresolved.length > 0) {
      void target.postMessage({ kind: "live-unresolved", names: this.lastUnresolved });
    }
    void target.postMessage({
      kind: "live-status",
      state: this.liveState,
      text: this.lastStatusText,
      ...(this.lastStatusDetail === undefined ? {} : { detail: this.lastStatusDetail }),
    });
  }
  /**
   * Register the single Live->Graph forwarding sink (activate only).
   * Overwrites any previous sink: there is exactly one subscription point.
   */
  setSampleSink(sink: (rawSamples: readonly LiveSample[], coalescedSamples: readonly LiveSample[]) => void): void {
    this.sampleSink = sink;
  }
  /**
   * P0-2: the button did nothing because `this.view` is never set any more,
   * so the guard returned before writing a byte. The export also prefers
   * the sidecar's own CSV over the in-memory ring: the ring is capped at
   * 5000 rows, the file holds everything since the last rotation (D-11).
   *
   * S1-2: reading that file whole froze the host. One generation is ~193 MB
   * at 220 leaves x 100 Hz, so the copy streams in bounded chunks that yield
   * between them; the in-memory ring stays the fallback for a session CSV
   * that is missing or not the frozen schema.
   */
  private async exportCsv(): Promise<void> {
    const baseUri = exportDirUri();
    if (baseUri === undefined) {
      void vscode.window.showErrorMessage("ワークスペースが開かれていません: CSV を書き出せません");
      return;
    }
    const uri = vscode.Uri.joinPath(baseUri, "live.csv");
    const copied = this.csvPath === ""
      ? undefined
      : await copyCsvToFile(this.csvPath, join(baseUri.fsPath, "live.csv"));
    if (copied?.ok === true) {
      const how = `${copied.rows} rows (${this.csvPath})`;
      this.channel.appendLine(`[live] CSV exported: ${uri.fsPath} (${how}, schema timestamp,address,name,value)`);
      void vscode.window.showInformationMessage(`Live CSV を保存しました: ${uri.fsPath} (${how})`);
      return;
    }
    if (copied?.cause === "io") {
      // The destination itself failed: there is nothing to fall back to.
      this.channel.appendLine(`[live] CSV export failed: ${copied.reason}`);
      void vscode.window.showErrorMessage(`Live CSV を書き出せませんでした: ${copied.reason}`);
      return;
    }
    if (copied !== undefined) {
      this.slog(`session csv not exportable: ${copied.reason}`);
    }
    const body = formatCsv(this.samples);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(body, "utf8"));
    this.channel.appendLine(`[live] CSV exported: ${uri.fsPath} (${this.samples.length} rows (memory), schema timestamp,address,name,value)`);
    void vscode.window.showInformationMessage(`Live CSV を保存しました: ${uri.fsPath} (${this.samples.length} rows (memory))`);
  }

  /**
   * Place a name in memory for writing: DebugGlobal leaf first, then `nm`.
   *
   * The DWARF tree is authoritative where it exists because it carries the
   * type, but it only describes DebugGlobal. `nm` covers the rest of the
   * firmware's globals, and its `-S` size is what the 1/2/4/8 gate needs — a
   * symbol whose width cannot be read is not writable rather than guessed at.
   */
  private async resolveWritable(name: string): Promise<{ address: string; size: number; type: string } | undefined> {
    const leaf = this.resolution === undefined ? undefined : findSymbol(this.resolution, name);
    if (leaf !== undefined) {
      return { address: leaf.address, size: leaf.size, type: leaf.type };
    }
    const elf = this.resolution?.elf;
    if (elf === undefined) {
      return undefined;
    }
    try {
      const r = await spawnCli("arm-none-eabi-nm", ["-S", "--defined-only", elf]);
      const found = parseNmSymbolSize(`${r.stdout}\n${r.stderr}`, name);
      if (found === undefined) {
        return undefined;
      }
      this.slog(`write: ${name} resolved by nm at ${found.address} (${found.size} bytes)`);
      return { address: found.address, size: found.size, type: "nm" };
    } catch (err) {
      this.slog(`write: nm resolve failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
  /**
   * Write a variable the user picked. Any symbol the host can resolve from the
   * ELF is writable, not just the leaves of DebugGlobal — elf_resolve.py only
   * describes that one struct, so a tuner global or a plain counter is
   * resolved through `nm` instead, exactly as the watch path does.
   *
   * Resolution is the guard that matters now that the DebugGlobal fence is
   * gone: a name that no tool can place in memory is refused up front,
   * before any bus write.
   */
  private async writeFlow(name: string, value: string): Promise<void> {
    const stamp = new Date().toISOString();
    // 書き込み時はプローブを強制的に奪取する — but the answer is binding: a
    // declined takeover means another session still owns the bus, and writing
    // anyway would push a value through a probe we do not hold. The old code
    // ignored killForeignSession()'s result entirely.
    if (await this.foreignSessionStillHeld()) {
      const reason = "refused: 別のセッションがプローブを保持しています (停止してから書き込んでください)";
      this.channel.appendLine(`[live-write] ${stamp} REFUSED(${reason}) ${name} value=${value}`);
      this.post({ kind: "live-write-result", name, ok: false, message: reason });
      return;
    }
    // `name` and `ok` ride along with every result: the sidebar marks the row
    // that asked, and a refusal (six ways upstream of here) has to be
    // attributable to one row rather than to a single shared line.
    const done = (message: string, ok: boolean): void => {
      this.post({ kind: "live-write-result", name, ok, message });
    };
    // A write needs the sidecar's stdin, so refuse up front when there is
    // no session or no resolution: failing fast keeps the refusal
    // attributable to the row that asked instead of reaching the bus.
    const stdin = this.child?.stdin;
    if (stdin === undefined || stdin === null || stdin.destroyed) {
      const reason = "refused: no live session (start 監視開始 first)";
      this.channel.appendLine(`[live-write] ${stamp} REFUSED(${reason}) ${name} value=${value}`);
      done(reason, false);
      return;
    }
    if (this.resolution === undefined) {
      const reason = `refused: no ELF resolution yet (build first) — ${name} unresolved`;
      this.channel.appendLine(`[live-write] ${stamp} REFUSED(${reason}) ${name} value=${value}`);
      done(reason, false);
      return;
    }
    const resolved = await this.resolveWritable(name);
    if (resolved === undefined) {
      const reason = `refused: ${name} unresolved (not a symbol in the ELF)`;
      this.channel.appendLine(`[live-write] ${stamp} REFUSED(${reason}) ${name} value=${value}`);
      done(reason, false);
      return;
    }
    const sym = resolved;
    // D12: the leaf width is what live_write.py needs and what the sidecar
    // can actually move (1/2/4/8). A struct member resolved to 0 or 3 bytes
    // would be refused there with no explanation, so say so here.
    if (!WRITE_WIDTHS.includes(sym.size)) {
      const reason = `書き込み拒否: ${name} の幅が ${sym.size} バイト (書き込み対応は 1/2/4/8 バイトのみ)`;
      this.channel.appendLine(`[live-write] ${stamp} REFUSED(${reason})`);
      done(reason, false);
      return;
    }
    // What the user typed is DECODED text (the same decoder draws the table),
    // while the sidecar's protocol is integer-only. Encode here, once, next to
    // the range fence: without it every bool leaf was refused with
    // `bad value: 'true'` and a whole-number float was stored as an integer
    // bit pattern (1.0f -> 0x00000001 -> reads back 1.4e-45).
    const encoded = encodeWriteValue(value, this.leafMeta.get(name), sym.size);
    if (!encoded.ok) {
      const reason = `書き込み拒否: ${name} — ${encoded.reason}`;
      this.channel.appendLine(`[live-write] ${stamp} REFUSED(${reason})`);
      done(reason, false);
      return;
    }
    const bits = encoded.bits;
    const hex = `0x${BigInt(bits).toString(16).padStart(sym.size * 2, "0")}`;
    // The gate the docs promise: modal, so it cannot be clicked away, and it
    // shows the decoded current value beside the new one (README 149/207). The
    // motor-drive warning is the CLI's own predicate and constant, so both
    // front ends warn identically instead of each inventing a wording.
    const resBefore = this.resolution;
    const choice = await vscode.window.showWarningMessage(
      `${isMotorDrivePath(name) ? `${MOTOR_DRIVE_WARNING}\n\n` : ""}` +
      `${name}@${sym.address} (${sym.size} バイト) に書き込みます\n` +
      `現在の値: ${this.currentValueText(name)}\n` +
      `新しい値: ${value} → ${hex}`,
      { modal: true },
      "書き込む",
    );
    const confirmed = choice === "書き込む";
    if (confirmed && this.resolution !== resBefore) {
      const reason = "書き込み拒否: 確認中に ELF が更新されました (再試行してください)";
      this.channel.appendLine(`[live-write] ${stamp} REFUSED(${reason}) ${name}`);
      done(reason, false);
      return;
    }
    // decideWrite is pure (no side effects — verdict + audit string only), so
    // the answer is the ONLY thing that separates a write from a refusal: a
    // dismissed dialog must reach it as confirmed=false, never as a hardcoded
    // true.
    const verdict = decideWrite(
      { target: { name, address: sym.address, size: sym.size }, value: bits, confirmed },
      { base: Number.parseInt(sym.address, 16), size: sym.size },
      stamp,
    );
    if (!verdict.ok) {
      this.channel.appendLine(verdict.audit);
      done(verdict.reason, false);
      return;
    }
    // Transport write goes through the pyOCD sidecar, which owns the single
    // probe session: the request goes down the child's stdin and the answer
    // comes back on stdout. The sidecar re-checks the write against the
    // extent this request declares, then reads the value back to confirm.
    this.channel.appendLine(verdict.audit);
    // The dialog was shown and answered, so the output channel is the record of
    // what was actually moved: decoded text and hex together.
    this.channel.appendLine(
      `[live-write] ${stamp} WRITE ${name}@${sym.address} size=${sym.size} value=${value} hex=${hex}`);
    const meta = this.leafMeta.get(name);
    const writeOpts: WriteRequestOptions | undefined =
      encoded.bitOffset !== undefined && encoded.bitSize !== undefined
        ? { bitOffset: encoded.bitOffset, bitSize: encoded.bitSize, ...(meta?.kind === undefined ? {} : { kind: meta.kind }) }
        : undefined;
    const result = await this.sendWrite(sym.address, sym.size, bits, writeOpts);
    if (result.ok) {
      const note = result.note === undefined ? "" : ` — ${result.note}`;
      this.channel.appendLine(
        `[live-write] ${stamp} OK ${name}@${sym.address} wrote=${result.value} readback=${result.readback}${note}`);
      done(`${name} = ${result.value} (readback ${result.readback ?? "?"})${note}`, true);
      return;
    }
    const reason = result.error ?? "sidecar reported an unknown failure";
    this.channel.appendLine(`[live-write] ${stamp} FAILED(${reason}) ${name}@${sym.address}`);
    done(`書き込み失敗: ${reason}`, false);
  }

  /**
   * Decoded newest value for `name`, for the write dialog's 現在の値 line.
   *
   * Read backwards through the sample ring (the tail is what the table shows)
   * and decoded with the same decoder as the table, so the dialog and the cell
   * can never disagree. A name nothing has been sampled for yet says so rather
   * than showing a raw hex the user cannot read against the decoded new value.
   */
  private currentValueText(name: string): string {
    for (let i = this.samples.length - 1; i >= 0; i -= 1) {
      const s = this.samples[i];
      if (s?.name === name) {
        return decodeValue(s.value, this.leafMeta.get(name));
      }
    }
    return "(まだ値を取得していません)";
  }
  /** One write over the running sidecar's stdin, answered on its stdout. */
  private async sendWrite(address: string, size: number, value: string, options?: WriteRequestOptions): Promise<WriteResult> {
    const stdin = this.child?.stdin;
    if (stdin === undefined || stdin === null || stdin.destroyed) {
      return { id: "", ok: false, error: "no live session (start 監視開始 first)" };
    }
    const { id, done: answer } = this.pendingWrites.expect();
    const line = buildWriteRequest(id, address, size, value, address, size, options);
    await new Promise<void>((resolve, reject) => {
      stdin.write(`${line}\n`, (err) => (err === null || err === undefined ? resolve() : reject(err)));
    }).catch((err: unknown) => {
      this.pendingWrites.abandon(`stdin write failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return answer;
  }
}

/** Graph panel: time-series canvas + CSV download (todo5). */
export class GraphPanelProvider {
  private selected: string[] = [];
  private readonly selectedSet = new Set<string>();
  /**
   * Archived rows for the selected series, so `graph-download-csv` can hand
   * back real history instead of nothing: the graph had no host handler at
   * all, so the button silently did nothing.
   */
  private readonly archive: LiveSample[] = [];
  private static readonly ARCHIVE_MAX = 20000;
  private onDownloadCsv?: (rows: readonly LiveSample[]) => void;
  /** Host-side CSV writer (activate only; assigned once). */
  setDownloadHandler(handler: (rows: readonly LiveSample[]) => void): void {
    this.onDownloadCsv = handler;
  }
  /**
   * Mount the real editor-area panel.
   *
   * This class used to implement `WebviewViewProvider` and nothing ever
   * registered it, so `graphPanelHtml` was never called: the whole renderer
   * shipped unmounted and `stm32ext.showGraph` merely focused the sidebar.
   * `activate` creates the panel and calls this.
   */
  private msgDisp: vscode.Disposable | undefined;
  mount(webview: vscode.Webview): void {
    this.msgDisp?.dispose();
    this.postTarget = webview;
    webview.options = { enableScripts: true, enableCommandUris: false };
    // The graph document is built exactly once, here. Re-assigning it would
    // wipe the canvas and the plot buffer.
    webview.html = graphPanelHtml(this.selected);
    // Without this the panel's messages are dropped: `追加` updated only its
    // own legend and `CSV保存` did nothing, because handleMessage had no
    // caller. The registered sidebar view is the only other subscriber.
    this.msgDisp = webview.onDidReceiveMessage((raw: unknown) => { this.handleMessage(raw); });
    this.publishSeries();
  }
  /**
   * Replay the tail of the archive AFTER live-types has been delivered.
   * mount() used to replay inside itself while openGraphPanel registered the
   * type target afterwards, so the replayed batch arrived type-less, decoded
   * as non-plottable (型不明) and was dropped: a populated legend on a blank
   * canvas with no error, staying blank while live is idle. The caller must
   * sequence mount -> addTypeTarget -> replayArchive.
   */
  replayArchive(): void {
    if (this.postTarget !== undefined && this.archive.length > 0) {
      void this.postTarget.postMessage({ kind: "live-sample", samples: this.archive.slice(-600) });
    }
  }
  unmount(webview: vscode.Webview): void {
    if (this.postTarget === webview) {
      this.postTarget = undefined;
      this.msgDisp?.dispose();
      this.msgDisp = undefined;
    }
  }
  private handleMessage(raw: unknown): void {
    const msg = parseGraphPanelMessage(raw);
    if (msg === null) {
      return;
    }
    if (msg.kind === "var-pick") {
      this.onPickVariables?.(msg.query ?? "");
      return;
    }
    if (msg.kind === "graph-add") {
      this.addSeries(msg.name);
      return;
    }
    if (msg.kind === "graph-remove") {
      this.removeSeries(msg.name);
      return;
    }
    this.onDownloadCsv?.(this.archive.slice());
  }
  pushSamples(samples: readonly LiveSample[]): void {
    const wanted = this.selectedSet;
    if (samples.length === 0 || wanted.size === 0) {
      return;
    }
    const postTarget = this.postTarget;
    const plotted: LiveSample[] | undefined = postTarget !== undefined ? [] : undefined;
    for (const s of samples) {
      if (wanted.has(s.name)) {
        this.archive.push(s);
        if (plotted !== undefined) {
          plotted.push(s);
        }
      }
    }
    if (this.archive.length > GraphPanelProvider.ARCHIVE_MAX) {
      this.archive.splice(0, this.archive.length - GraphPanelProvider.ARCHIVE_MAX);
    }
    // Only the plotted series cross the webview bridge. The Live table posts
    // the whole watchlist batch (hundreds of names at 100Hz); forwarding that
    // unfiltered made the panel decode every watched name into a Map miss and
    // serialise them over postMessage for nothing. The graph has no use for a
    // name it does not plot.
    if (postTarget !== undefined && plotted !== undefined && plotted.length > 0) {
      void postTarget.postMessage({ kind: "live-sample", samples: plotted });
    }
  }
  private postTarget: vscode.Webview | undefined;
  seriesNames(): readonly string[] {
    return this.selected;
  }
  /**
   * Watchlist sync lives HERE, not at the call sites.
   *
   * A plotted series is only real if the live session polls it. The sidebar
   * did both halves (addSeries + add-names) while the graph panel did only
   * addSeries, so `追加` in the panel filled the legend and left the canvas
   * permanently blank with no error. One choke point makes the two surfaces
   * identical by construction; addNames is already dedup-safe, so the
   * previous duplicate call from the sidebar is removed, not merged.
   */
  private onWatchChange?: (name: string, add: boolean) => void;
  setWatchHandler(handler: (name: string, add: boolean) => void): void {
    this.onWatchChange = handler;
  }
  /**
   * Series selection is the host's QuickPick, same as the variable tab: the
   * panel posts `var-pick` with its typed text instead of completing in-page,
   * so the picked name arrives here and comes back as a `graph-series` echo.
   */
  private onPickVariables?: (query: string) => void;
  setPickHandler(handler: (query: string) => void): void {
    this.onPickVariables = handler;
  }
  addSeries(name: string): void {
    const n = name.trim();
    if (n !== "" && !this.selectedSet.has(n)) {
      this.selected.push(n);
      this.selectedSet.add(n);
      this.onWatchChange?.(n, true);
      this.publishSeries();
    }
  }
  removeSeries(name: string): void {
    const n = name.trim();
    if (this.selectedSet.delete(n)) {
      const at = this.selected.indexOf(n);
      if (at >= 0) {
        this.selected.splice(at, 1);
      }
      this.onWatchChange?.(n, false);
      // Only the removed series' history goes: dropping the whole archive
      // made removing one line throw away every other line's CSV rows.
      for (let i = this.archive.length - 1; i >= 0; i--) {
        if (this.archive[i]?.name === n) {
          this.archive.splice(i, 1);
        }
      }
      this.publishSeries();
    }
  }
  /**
   * Series list as a message. The panel HTML is built once in `mount`:
   * re-assigning it would wipe the canvas and the plot buffer, exactly like
   * the live table used to.
   */
  private publishSeries(): void {
    const colors = ["#1f77b4", "#ff7f0e", "#2ca02c", "#d62728", "#9467bd", "#8c564b"];
    const series = this.selected.map((name, i) => ({
      name,
      color: colors[i % colors.length] as string,
      visible: true,
    }));
    // The series list is shown in the sidebar too, so both surfaces get it.
    for (const target of [this.postTarget, this.sidebarTarget]) {
      if (target !== undefined) {
        void target.postMessage({ kind: "graph-series", series });
      }
    }
    pushWorkbenchMessage({ kind: "graph-series", series });
  }
  /**
   * The sidebar's own series list, kept apart from `postTarget` (the mounted
   * graph renderer) because the sample stream is only worth sending to the
   * real renderer while the series list belongs in both places.
   */
  private sidebarTarget: vscode.Webview | undefined;
  setSidebarTarget(webview: vscode.Webview): void {
    this.sidebarTarget = webview;
    this.publishSeries();
  }
  /** Detach a superseded sidebar webview (registered in SidebarProvider.resolveWebviewView). */
  removeSidebarTarget(webview: vscode.Webview): void {
    if (this.sidebarTarget === webview) {
      this.sidebarTarget = undefined;
    }
  }
}

/**
 * Another window's active Live session (pid recorded in the shared lock file
 * and still alive). Flash must NEVER SIGTERM it without the lock-modal path —
 * it is spared by the orphan sweep below and resolved via ⏹ stop / modal.
 * Returns undefined when there is no live foreign holder (no lock, stale
 * lock, or the lock is our own pid).
 */
function liveForeignHolderPid(ownPid?: number): number | undefined {
  let raw: string;
  try {
    raw = readFileSync(join(tmpdir(), "stm32ext-live.lock"), "utf8");
  } catch {
    return undefined;
  }
  const lock = readSessionLock(raw);
  return isForeignSessionLock(lock, { childPid: ownPid, hostPid: process.pid })
    ? lock?.pid
    : undefined;
}

/**
 * Flash-time self-probe reclaim (todo3): SIGTERM orphaned live_poll.py
 * processes matched by OUR scripts-dir marker only (findOwnPollPids).
 * Never signals foreign processes (marker mismatch) or CubeIDE (its command
 * line never contains live_poll.py). The current window's session is stopped
 * via LivePanelProvider.stop(), not here — sparePid skips it defensively —
 * and another window's active session (lock holder) is spared so the
 * lock-modal path stays mandatory. Best-effort: listing/signaling failures
 * never block the flash.
 */
async function freeOwnPollForFlash(
  channel: vscode.OutputChannel,
  scriptsDir: string,
  sparePid?: number,
): Promise<void> {
  if (process.platform === "win32" || scriptsDir === "") {
    return;
  }
  let ps = "";
  try {
    ps = await new Promise<string>((resolve) => {
      execFile("ps", ["-eo", "pid,args"], { timeout: 10000 }, (err, stdout) => {
        resolve(err ? "" : String(stdout));
      });
    });
  } catch {
    return;
  }
  if (!ps) {
    return;
  }
  const foreign = liveForeignHolderPid(sparePid);
  for (const pid of findOwnPollPids(ps, scriptsDir)) {
    if (sparePid !== undefined && pid === sparePid) {
      continue;
    }
    if (foreign !== undefined && pid === foreign) {
      channel.appendLine(`[flash] keeping foreign live session pid=${pid} (use its ⏹ 停止 to release)`);
      continue;
    }
    try {
      process.kill(pid, "SIGTERM");
      channel.appendLine(`[flash] freed own orphaned live session pid=${pid} (SIGTERM)`);
    } catch (err) {
      channel.appendLine(`[flash] cannot signal own live_poll pid=${pid}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** MCU declared by the .cproject in `projectRoot` ("" when absent/unreadable). */
export function mcuOfProject(projectRoot: string): string {
  try {
    const xml = readFileSync(join(projectRoot, ".cproject"), "utf8");
    return parseCproject(xml, { projectNameHint: basename(projectRoot) }).mcu;
  } catch {
    return "";
  }
}

/**
 * MCU for an ELF that was not resolved by a Live session.
 *
 * pyOCD needs a target id, and the live resolution is the only other source of
 * one — but it is populated by a panel build. A firmware produced by invoking
 * ninja directly (or a session restored without state) therefore left the
 * target empty and refused the flash even though the project names its MCU.
 * The owning .cproject always knows, so walk up from the ELF to find it,
 * preferring the selected project.
 */
export function mcuOfElfProject(elfPath: string): string {
  const candidates: string[] = [];
  const selected = getSelectedDir();
  if (selected !== undefined && selected !== "") {
    candidates.push(selected);
  }
  for (let dir = dirname(elfPath); ; ) {
    candidates.push(dir);
    const parent = dirname(dir);
    if (parent === dir || dir === ".") {
      break;
    }
    dir = parent;
  }
  for (const dir of candidates) {
    const mcu = mcuOfProject(dir);
    if (mcu !== "") {
      return mcu;
    }
  }
  return "";
}

/**
 * Shared flash pipeline with re-entrancy guard, conflict check, live session
 * teardown, orphaned live_poll reclaim, and post-flash live restart.
 */
async function flashElfWithReclaim(
  elfPath: string,
  channel: vscode.OutputChannel,
  live: LivePanelProvider | undefined,
  scriptsDir: string | undefined,
  report?: (phase: string, percent: number | null, busy?: boolean) => void,
  opts?: { readonly skipConflictCheck?: boolean },
): Promise<boolean> {
  if (flashInFlight) {
    void vscode.window.showWarningMessage("STM32: 書き込みが既に実行中です。完了をお待ちください。");
    return false;
  }
  const checked = readSettings();
  if (!checked.ok) {
    void vscode.window.showErrorMessage(checked.error);
    report?.("書き込み失敗: 設定不足 (probe / interface / resetMode)", null, false);
    return false;
  }
  flashInFlight = true;
  try {
    if (!opts?.skipConflictCheck && await checkProbeConflict(channel, { ownPid: live?.pollPid })) {
      report?.("書き込み中止 (プローブ競合)", null, false);
      return false;
    }
    const spare = live?.pollPid;
    const hadLive = spare !== undefined;
    await live?.stop();
    if (scriptsDir !== undefined && scriptsDir !== "") {
      await freeOwnPollForFlash(channel, scriptsDir, spare);
    }
    const settings = flashSettingsFrom(checked.value);
    // Live resolution first; fall back to the owning .cproject so a firmware
    // built by invoking ninja directly is still flashable.
    const liveMcu = live?.mcuTargetId ?? "";
    const projectMcu = mcuOfElfProject(elfPath);
    const mcuTarget = liveMcu !== "" ? liveMcu : targetOfMcu(projectMcu);
    if (liveMcu === "" && mcuTarget !== "") {
      channel.appendLine(`[flash] no live MCU resolution — using .cproject MCU "${projectMcu}"`);
    }
    const flashed = await runFlashOnce(
      flashToolOf(checked.value),
      mcuTarget,
      settings,
      elfPath,
      channel,
      report,
    );
    if (flashed && hadLive && live !== undefined) {
      channel.appendLine("[flash] flash OK — restarting Live session");
      await live.restartLive();
    }
    return flashed;
  } finally {
    flashInFlight = false;
  }
}

async function flashElfFlow(
  channel: vscode.OutputChannel,
  live?: LivePanelProvider,
  scriptsDir?: string,
  report?: (phase: string, percent: number | null, busy?: boolean) => void,
): Promise<void> {
  const checked = readSettings();
  if (!checked.ok) {
    void vscode.window.showErrorMessage(checked.error);
    return;
  }
  if (await checkProbeConflict(channel, { ownPid: live?.pollPid })) {
    return;
  }
  const elfPath = await vscode.window.showInputBox({
    prompt: "ELF file to flash (verify -v is always on)",
    value: "build-ext/firmware.elf",
  });
  if (!elfPath) {
    return;
  }
  await flashElfWithReclaim(elfPath, channel, live, scriptsDir, report, { skipConflictCheck: true });
}

/**
 * Single flash attempt with at most one manual retry — auto-flash loops are
 * forbidden. Returns true only when the flash + verify succeeded.
 *
 * `report` is how flash progress reaches the sidebar at all: P0-9 had every
 * caller passing `""`, so a write that took 30s looked like nothing had
 * started, and the `stm32ext.flash` command never reported its outcome.
 */
async function runFlashOnce(
  tool: FlashTool,
  mcuTarget: string,
  settings: Parameters<typeof runFlash>[0],
  elfPath: string,
  channel: vscode.OutputChannel,
  report?: (phase: string, percent: number | null, busy?: boolean) => void,
): Promise<boolean> {
  if (tool === "pyocd" && mcuTarget === "") {
    channel.appendLine("[flash] MCU不明 — ビルドしてから再実行 (pyocd はターゲット ID が要ります)");
    void vscode.window.showErrorMessage("MCU が不明です。ビルドしてから再度書き込みしてください。");
    report?.("書き込み失敗: MCU が不明です (先にビルド)", null, false);
    return false;
  }
  const runOnce = async (): Promise<"ok" | "retry" | "done"> => {
    report?.("書き込み中 (verify 付き)…", null, true);
    const result = tool === "pyocd"
      ? await runPyocdFlash(mcuTarget, settings, { elfPath, confirmed: true })
      : await runFlash(settings, { elfPath, confirmed: true });
    channel.appendLine(`[flash] ${result.command}`);
    for (const line of result.details ?? []) {
      channel.appendLine(`[flash] ${line}`);
    }
    channel.appendLine(`[flash] ${result.message}`);
    if (result.ok) {
      report?.("書き込み成功 (verify OK)", 100, false);
      void vscode.window.showInformationMessage("STM32 flash + verify OK.");
      return "ok";
    }
    if (result.retryable) {
      report?.(`書き込み失敗 (再試行できます): ${result.message}`, null, false);
      const retry = await vscode.window.showErrorMessage(result.message, "Retry once");
      return retry === "Retry once" ? "retry" : "done";
    }
    report?.(`書き込み失敗: ${result.message}`, null, false);
    void vscode.window.showErrorMessage(result.message);
    return "done";
  };
  const first = await runOnce();
  if (first === "ok") {
    return true;
  }
  if (first === "retry") {
    return (await runOnce()) === "ok";
  }
  return false;
}

/** Build the workspace project, then flash the freshly built ELF (auto-selected, no picker). */
async function buildAndFlashFlow(
  channel: vscode.OutputChannel,
  panel: BuildPanelProvider,
  collection: vscode.DiagnosticCollection,
  live: LivePanelProvider | undefined,
  scriptsDir: string,
  report?: (phase: string, percent: number | null, busy?: boolean) => void,
): Promise<void> {
  const checked = readSettings();
  if (!checked.ok) {
    void vscode.window.showErrorMessage(checked.error);
    return;
  }
  if (await checkProbeConflict(channel, { ownPid: live?.pollPid })) {
    return;
  }
  const elfPath = await buildProjectFlow(channel, panel, collection, live, scriptsDir);
  if (elfPath === undefined) {
    return;
  }
  await flashElfWithReclaim(elfPath, channel, live, scriptsDir, report, { skipConflictCheck: true });
}

/**
 * Build progress. The standalone build view is never registered, so its HTML
 * render path was dead: progress was computed and thrown away, and a build
 * looked frozen at 0% for seconds to minutes (P0-7). This is now a state
 * holder that posts `build-progress` to the one registered webview.
 */
class BuildPanelProvider {
  private state: BuildPanelState = { status: "idle", diagnostics: [] };
  /** Latest state for the combined sidebar renderer. */
  get sidebarState(): BuildPanelState {
    return this.state;
  }
  /** Every live surface: the sidebar webview plus any open build tab. */
  private readonly targets = new Set<vscode.Webview>();
  private onSettled?: (state: BuildPanelState) => void;
  setPostTarget(target: vscode.Webview): void {
    this.targets.add(target);
  }
  removePostTarget(target: vscode.Webview): void {
    this.targets.delete(target);
  }
  /** Full snapshot for a freshly opened build tab (seed + replay). */
  snapshot(): {
    status: string; buildPercent: number; elfPath: string;
    elapsedMs?: number;
    diagnostics: { kind: string; file: string; line: number; col: number; message: string }[];
    failureCause?: string;
  } {
    const b = this.state;
    return {
      status: b.status,
      buildPercent: b.progress !== undefined && b.progress.total > 0
        ? Math.min(100, Math.round((b.progress.done / b.progress.total) * 100))
        : b.status === "ok" ? 100 : 0,
      elfPath: b.elfPath ?? "",
      ...(b.elapsedMs === undefined ? {} : { elapsedMs: b.elapsedMs }),
      diagnostics: b.diagnostics.map((d) => ({
        kind: d.kind, file: d.file, line: d.line, col: d.col, message: d.message,
      })),
      ...(b.failureCause === undefined ? {} : { failureCause: b.failureCause }),
    };
  }
  /** Called once per settled state change (the sidebar re-sends its state). */
  setSettledHandler(handler: (state: BuildPanelState) => void): void {
    this.onSettled = handler;
  }
  private post(msg: unknown): void {
    for (const target of this.targets) {
      void target.postMessage(msg);
    }
  }
  /**
   * `announce` is for the transitions a human notices (start, OK, failure);
   * per-object progress ticks only send `build-progress`, because a full
   * state re-send per compiled file is what froze the UI.
   */
  set(state: BuildPanelState, announce = false): void {
    this.state = state;
    const p = state.progress;
    const percent = p !== undefined && p.total > 0
      ? Math.min(100, Math.round((p.done / p.total) * 100))
      : null;
    this.post({
      kind: "build-progress",
      phase: state.currentAction ?? state.status,
      percent,
      done: p?.done ?? 0,
      total: p?.total ?? null,
    });
    if (announce) {
      this.onSettled?.(state);
    }
  }
}

function diagSeverity(kind: GccDiagnostic["kind"]): vscode.DiagnosticSeverity {
  switch (kind) {
    case "error":
      return vscode.DiagnosticSeverity.Error;
    case "warning":
      return vscode.DiagnosticSeverity.Warning;
    default:
      return vscode.DiagnosticSeverity.Information;
  }
}

/** Push GCC diagnostics into the Problems panel, grouped by file. */
function publishBuildDiagnostics(
  collection: vscode.DiagnosticCollection,
  diagnostics: readonly GccDiagnostic[],
): void {
  collection.clear();
  const byFile = new Map<string, vscode.Diagnostic[]>();
  for (const d of diagnostics) {
    const line = Math.max(0, d.line - 1);
    const col = Math.max(0, d.col - 1);
    const range = new vscode.Range(line, col, line, col);
    const list = byFile.get(d.file) ?? [];
    list.push(new vscode.Diagnostic(range, `${d.message} [${d.kind}]`, diagSeverity(d.kind)));
    byFile.set(d.file, list);
  }
  for (const [file, list] of byFile) {
    collection.set(vscode.Uri.file(file), list);
  }
}

interface BuildJumpTarget {
  readonly file?: unknown;
  readonly line?: unknown;
  readonly col?: unknown;
}

/** file:line:col jump target for Build-panel diagnostic links. */
async function openBuildDiag(raw: unknown): Promise<void> {
  const loc = raw as BuildJumpTarget | undefined;
  if (typeof loc?.file !== "string" || loc.file === "") {
    return;
  }
  const line = typeof loc.line === "number" && loc.line > 0 ? loc.line - 1 : 0;
  const col = typeof loc.col === "number" && loc.col > 0 ? loc.col - 1 : 0;
  try {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(loc.file));
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    editor.selection = new vscode.Selection(line, col, line, col);
    editor.revealRange(new vscode.Range(line, col, line, col));
  } catch {
    void vscode.window.showErrorMessage(`STM32: cannot open ${loc.file}`);
  }
}

/** Generate build-ext/build.ninja from the workspace .cproject, then run ninja. */
async function buildProjectFlow(
  channel: vscode.OutputChannel,
  panel: BuildPanelProvider,
  collection: vscode.DiagnosticCollection,
  live?: LivePanelProvider,
  scriptsDir?: string,
): Promise<string | undefined> {
  if (buildInFlight) {
    void vscode.window.showWarningMessage("STM32: ビルドが既に実行中です。完了をお待ちください。");
    return undefined;
  }
  buildInFlight = true;
  try {
    return await buildProjectFlowInner(channel, panel, collection, live, scriptsDir);
  } finally {
    buildInFlight = false;
  }
}

async function buildProjectFlowInner(
  channel: vscode.OutputChannel,
  panel: BuildPanelProvider,
  collection: vscode.DiagnosticCollection,
  live?: LivePanelProvider,
  scriptsDir?: string,
): Promise<string | undefined> {
  const projectRoot = await chooseProject();
  if (projectRoot === undefined) {
    return undefined;
  }
  const projectName = basename(projectRoot);
  let xml: string;
  try {
    xml = readFileSync(join(projectRoot, ".cproject"), "utf8");
  } catch {
    void vscode.window.showErrorMessage(`STM32: no .cproject in ${projectRoot}; open an STM32 project folder.`);
    return undefined;
  }
  const cfg = parseCproject(xml, {
    projectNameHint: projectName,
    workspaceRoots: { [projectName]: projectRoot },
    // ${workspace_loc} is the Eclipse workspace root, which is the directory
    // that holds .metadata/ and CONTAINS the project directory. Anchoring it
    // on the project root resolved ${workspace_loc}/tr to <project>/tr, which
    // does not exist, so every include from a shared header directory failed.
    defaultRoot: eclipseWorkspaceRoot(projectRoot, (p) => existsSync(p)),
  });
  const debugBuildDirAbs = debugBuildDirOf(cfg, projectRoot);
  const outDirAbs = join(projectRoot, "build-ext");
  const ninjaText = renderNinja({
    cfg,
    projectRoot,
    outDirAbs,
    artifactName: artifactOf(cfg),
    sources: discoverSources(projectRoot, cfg.sourceEntries, cfg.sourceExclusions).sources,
    useCcache: true,
    linkerAbs: linkerAbsOf(cfg, projectRoot),
    includesAbs: resolveIncludes(cfg.includes, debugBuildDirAbs),
    debugBuildDirAbs,
  });
  mkdirSync(outDirAbs, { recursive: true });
  mkdirSync(join(outDirAbs, "obj"), { recursive: true });
  const ninjaPath = join(outDirAbs, "build.ninja");
  let prevNinja: string | undefined;
  try {
    prevNinja = readFileSync(ninjaPath, "utf8");
  } catch {
    prevNinja = undefined;
  }
  if (prevNinja !== ninjaText) {
    writeFileSync(ninjaPath, ninjaText);
  }
  const elfPath = join(outDirAbs, `${artifactOf(cfg)}.elf`);
  panel.set({ status: "running", diagnostics: [], elfPath }, true);
  channel.appendLine(`[build] ninja -C ${outDirAbs}`);
  let lastPct = 0;
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "STM32 build (ninja)", cancellable: false },
    async (progress) => runNinja({
      buildDir: outDirAbs,
      onProgress: (p, action) => {
        const pct = p.total > 0 ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0;
        panel.set({ status: "running", progress: p, diagnostics: [], elfPath, currentAction: action });
        progress.report({ increment: Math.max(0, pct - lastPct), message: `${pct}% ${action}` });
        lastPct = pct;
      },
    }),
  );
  publishBuildDiagnostics(collection, result.diagnostics);
  const errors = result.diagnostics.filter((d) => d.kind === "error").length;
  const warnings = result.diagnostics.filter((d) => d.kind === "warning").length;
  const tail = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-30).join("\n");
  const done: BuildPanelState = result.progress !== undefined
    ? {
      status: result.ok ? "ok" : "failed",
      progress: { done: result.progress.done, total: result.progress.total },
      diagnostics: result.diagnostics,
      elfPath,
      elapsedMs: result.elapsedMs,
      logTail: tail,
      ...(result.ok ? {} : { failureCause: describeBuildFailure(result) }),
    }
    : {
      status: result.ok ? "ok" : "failed",
      diagnostics: result.diagnostics,
      elfPath,
      elapsedMs: result.elapsedMs,
      logTail: tail,
      ...(result.ok ? {} : { failureCause: describeBuildFailure(result) }),
    };
  panel.set(done, true);
  channel.appendLine(`[build] ${result.ok ? "OK" : "FAILED"} in ${(result.elapsedMs / 1000).toFixed(1)}s, ${errors} error(s), ${warnings} warning(s)`);
  if (result.ok) {
    void vscode.window.showInformationMessage(`STM32 build OK: ${elfPath}`);
    await reresolveLive(channel, live, scriptsDir, elfPath, cfg.mcu);
    return elfPath;
  } else {
    const cause = describeBuildFailure(result);
    channel.appendLine(`[build] cause: ${cause}`);
    const errLines = result.diagnostics
      .filter((d) => d.kind === "error")
      .map((d) => `${d.file}:${d.line}:${d.col}: ${d.message}`);
    const report = [
      `=== STM32 Build Error ===`,
      `Cause: ${cause}`,
      ...(errLines.length > 0 ? ["", ...errLines] : []),
      ...(tail.trim() !== "" ? ["", "--- Build Output Tail ---", tail.trim()] : []),
    ].join("\n");
    void Promise.resolve(vscode.window.showErrorMessage(
      errors > 0
        ? `STM32 build failed (${errors} error(s)): ${firstError(result.diagnostics)} — 詳細は ビルド / Problems。`
        : `STM32 build failed: ${cause}`,
      "エラーログをコピー",
    )).then((picked) => {
      if (picked === "エラーログをコピー" && vscode.env?.clipboard?.writeText) {
        void vscode.env.clipboard.writeText(report).then(() => {
          void vscode.window.showInformationMessage("エラーログをクリップボードにコピーしました。");
        });
      }
    });
    return undefined;
  }
}

/** First compiler error, in a form that fits a toast. */
function firstError(diagnostics: readonly GccDiagnostic[]): string {
  const first = diagnostics.find((d) => d.kind === "error");
  if (first === undefined) {
    return "";
  }
  const where = basename(first.file);
  return `${where}:${first.line} ${first.message}`;
}

export interface PersistedLiveElf {
  readonly elfPath: string;
  readonly mcu: string;
}

export function readPersistedLiveElf(storage: vscode.Memento | undefined): PersistedLiveElf | undefined {
  const raw = storage?.get<unknown>(LIVE_ELF_KEY);
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const { elfPath, mcu } = raw as Record<string, unknown>;
  if (typeof elfPath !== "string" || elfPath === "" || typeof mcu !== "string") {
    return undefined;
  }
  return { elfPath, mcu };
}

// Resolution is in-memory only, so a window reload leaves replayTo with no
// live-types until the next build. Re-resolve from the last built ELF when it
// is still on disk; never throws, so activation can fire and forget it.
export async function restoreLiveAfterReload(
  channel: vscode.OutputChannel,
  live: LivePanelProvider | undefined,
  scriptsDir: string | undefined,
  storage: vscode.Memento | undefined,
): Promise<void> {
  try {
    const persisted = readPersistedLiveElf(storage);
    if (persisted === undefined || !existsSync(persisted.elfPath)) {
      return;
    }
    await reresolveLive(channel, live, scriptsDir, persisted.elfPath, persisted.mcu, { autoStart: false });
  } catch {
    /* restore is best-effort; reresolveLive already logs its own failures */
  }
}
const ELF_RESOLVE_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

function newestElfInDir(dir: string): string | undefined {
  try {
    let bestPath: string | undefined;
    let bestMtime = -1;
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".elf")) {
        continue;
      }
      const full = join(dir, entry);
      try {
        const st = statSync(full);
        if (st.isFile() && st.mtimeMs > bestMtime) {
          bestMtime = st.mtimeMs;
          bestPath = full;
        }
      } catch {
        /* skip unreadable entry */
      }
    }
    return bestPath;
  } catch {
    return undefined;
  }
}

function readMcuFromProject(projectRoot: string): string {
  try {
    const xml = readFileSync(join(projectRoot, ".cproject"), "utf8");
    const projectName = basename(projectRoot);
    const cfg = parseCproject(xml, {
      projectNameHint: projectName,
      workspaceRoots: { [projectName]: projectRoot },
      defaultRoot: eclipseWorkspaceRoot(projectRoot, (p) => existsSync(p)),
    });
    return cfg.mcu;
  } catch {
    return "";
  }
}

export function findExistingBuiltElf(
  buildPanel: { snapshot(): { readonly elfPath?: string } },
  projectRoots?: readonly string[],
): { readonly elfPath: string; readonly mcu: string } | undefined {
  const snapElf = buildPanel.snapshot().elfPath;
  const selDir = getSelectedDir();
  const candidates: string[] = [];
  if (selDir !== undefined && selDir !== "") {
    candidates.push(selDir);
  }
  const discovered = projectRoots ?? currentProjects().map((p) => p.dir);
  for (const dir of discovered) {
    if (!candidates.includes(dir)) {
      candidates.push(dir);
    }
  }
  if (snapElf !== undefined && snapElf !== "" && existsSync(snapElf)) {
    const mcu = candidates.length > 0 ? readMcuFromProject(candidates[0]!) : "";
    return { elfPath: snapElf, mcu };
  }
  for (const root of candidates) {
    for (const sub of ["build-ext", "Debug", "build"]) {
      const elf = newestElfInDir(join(root, sub));
      if (elf !== undefined) {
        return { elfPath: elf, mcu: readMcuFromProject(root) };
      }
    }
  }
  return undefined;
}

/** Per-build ELF re-resolution for the Live monitor (todo5a). */
async function reresolveLive(
  channel: vscode.OutputChannel,
  live: LivePanelProvider | undefined,
  scriptsDir: string | undefined,
  elfPath: string,
  mcu: string,
  opts?: { readonly autoStart?: boolean },
): Promise<boolean> {
  if (live === undefined || scriptsDir === undefined) {
    return false;
  }
  try {
    // --all-members: the whole DWARF tree, so the Studio can offer struct
    // selection and every leaf carries its real width and signedness. The
    // host then filters it down to the watchlist before the sidecar sees it.
    // --catalog: the resolver's additive roots array for the variable picker.
    // Use a 64 MiB stdout ceiling: real STM32 HAL/CMSIS ELFs with --catalog
    // can easily exceed the 2 MiB default CLI cap and truncate JSON output.
    let catalogStdout = "";
    const res = await resolveElf(
      elfPath,
      (elf: string, extra: readonly string[] = []) => {
        const inv = buildResolveInvocation(scriptsDir, sidecarPythonNow(), elf, extra);
        return spawnCli(
          inv.command,
          inv.args,
          undefined,
          undefined,
          ELF_RESOLVE_MAX_OUTPUT_BYTES,
        ).then((out) => {
          catalogStdout = out.stdout;
          return out;
        });
      },
      ["--all-members", "--catalog"],
    );
    const roots = parseCatalogRoots(catalogStdout);
    live.setResolution(res, mcu, roots, opts);
    channel.appendLine(`[live] resolved ${res.symbols.length} symbols from ${elfPath} (${res.backend}, base=${res.base})`);
    if (roots === undefined) {
      channel.appendLine("[live] no catalog in resolution (resolver without --catalog?); variable picker falls back to the type tree");
    }
    if (res.unresolved.length > 0) {
      channel.appendLine(`[live] unresolved: ${res.unresolved.join(", ")}`);
    }
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    live.setResolveError(msg, opts?.autoStart !== false);
    channel.appendLine(`[live] resolve failed: ${msg}`);
    return false;
  }
}

/**
 * The one stacked sidebar view. Owns the single webview: every function
 * (project / build / flash / live / graph / log) is a section in it, so
 * opening the activity-bar icon is the only step needed.
 *
 * P0-3: `webview.html` is assigned exactly once, here. Everything else is a
 * message. The old code re-rendered the whole DOM on every log line, so at
 * 100Hz the table rows, the plot buffer, the half-typed input and the focus
 * were destroyed dozens of times a second.
 */
class SidebarProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private viewDisposables: vscode.Disposable[] = [];
  private flashProgress = "";
  private flashResult = "";
  private liveDrop = "";
  private logTail = "";
  constructor(
    private readonly deps: {
      buildPanel: BuildPanelProvider;
      livePanel: LivePanelProvider;
      graphPanel: GraphPanelProvider;
      doBuild: () => Promise<string | undefined>;
      doBuildFlash: () => Promise<void>;
      doFlash: (elfPath: string) => Promise<void>;
      liveStart: () => Promise<void>;
      pickGraphVariables: (query: string) => void;
    },
  ) {}
  resolveWebviewView(view: vscode.WebviewView): void {
    for (const d of this.viewDisposables) {
      d.dispose();
    }
    this.viewDisposables = [];
    this.view = view;
    // enableCommandUris: the sidebar links to the graph panel, the build
    // diagnostics and the output channel with command: URIs.
    view.webview.options = { enableScripts: true, enableCommandUris: true };
    this.deps.livePanel.setPostTarget(view.webview);
    this.deps.buildPanel.setPostTarget(view.webview);
    // Every re-resolve hands over a NEW webview: without this the build
    // panel's target Set (and the single-slot live/graph targets) keeps
    // posting to dead views. WebviewView fires onDidDispose on replace.
    this.viewDisposables.push(
      view.onDidDispose(() => {
        if (this.view === view) {
          this.view = undefined;
        }
        this.deps.buildPanel.removePostTarget(view.webview);
        this.deps.livePanel.removePostTarget(view.webview);
        this.deps.graphPanel.removeSidebarTarget(view.webview);
        for (const d of this.viewDisposables) {
          d.dispose();
        }
        this.viewDisposables = [];
      }),
    );
    this.deps.buildPanel.setSettledHandler(() => { this.pushState(); });
    this.deps.livePanel.setLogSink((line) => { this.appendLog(line); });
    this.deps.graphPanel.setSidebarTarget(view.webview);
    this.deps.livePanel.setDropSink((summary) => { this.liveDrop = summary; });
    this.viewDisposables.push(
      view.webview.onDidReceiveMessage((raw: unknown) => { void this.onMessage(raw); }),
    );
    // The one and only HTML assignment in the product.
    // The font size is read here rather than through readSettings(): that
    // function is a required-settings gate that blocks every operation, and
    // a presentation preference with a default must never be able to do that.
    const uiFontPx = vscode.workspace.getConfiguration("stm32ext").get<number>("uiFontPx", 15);
    this.view.webview.html = renderSidebar(this.sidebarState(), uiFontPx);
    this.deps.livePanel.replayTo(view.webview);
  }
  private post(msg: unknown): void {
    if (this.view !== undefined) {
      void this.view.webview.postMessage(msg);
    }
    pushWorkbenchMessage(msg);
  }
  currentSidebarState(): SidebarState {
    return this.sidebarState();
  }
  buildErrorReport(scope?: string): string {
    const b = this.deps.buildPanel.sidebarState;
    const parts: string[] = [];
    const wantBuild = scope === undefined || scope === "all" || scope === "build";
    const wantFlash = scope === undefined || scope === "all" || scope === "flash";
    const wantLog = scope === undefined || scope === "all" || scope === "live" || scope === "log";
    if (wantBuild && (b.status === "failed" || b.diagnostics.some((d) => d.kind === "error") || (b.failureCause ?? "") !== "")) {
      parts.push("=== Build Errors ===");
      if (b.failureCause) parts.push(`Cause: ${b.failureCause}`);
      for (const d of b.diagnostics.filter((x) => x.kind === "error")) {
        parts.push(`${d.file}:${d.line}:${d.col}: ${d.message}`);
      }
      if (b.logTail && b.logTail.trim() !== "") {
        parts.push("--- Build Output Tail ---", b.logTail.trim());
      }
    }
    if (wantFlash && (this.flashProgress.includes("失敗") || this.flashResult.includes("失敗") || /error|fail/i.test(this.flashProgress + " " + this.flashResult))) {
      parts.push("=== Flash Error ===");
      if (this.flashProgress) parts.push(this.flashProgress);
      if (this.flashResult && this.flashResult !== this.flashProgress) parts.push(this.flashResult);
    }
    if (wantLog && this.logTail.trim() !== "") {
      const errLines = this.logTail
        .split("\n")
        .filter((l) => /error|fail|fatal|exception|traceback|undefined reference|失敗|エラー|\bERR\b/i.test(l));
      if (errLines.length > 0) {
        parts.push("=== Error Log ===", ...errLines.slice(-120));
      } else if (parts.length === 0) {
        parts.push("=== Recent Log ===", ...this.logTail.trim().split("\n").slice(-80));
      }
    }
    return parts.join("\n").trim();
  }
  async copyErrorLog(scope?: string): Promise<void> {
    const text = this.buildErrorReport(scope);
    if (text === "") {
      void vscode.window.showInformationMessage("コピー対象のエラーログがありません。");
      return;
    }
    if (vscode.env?.clipboard?.writeText) {
      await vscode.env.clipboard.writeText(text);
      void vscode.window.showInformationMessage("エラーログをクリップボードにコピーしました。");
    }
  }
  async handleWorkbenchAction(raw: unknown): Promise<void> {
    if (typeof raw === "object" && raw !== null) {
      const r = raw as Record<string, unknown>;
      if (r["kind"] === "copy-error-log") {
        await this.copyErrorLog(typeof r["scope"] === "string" ? r["scope"] : undefined);
        return;
      }
    }
    await this.onMessage(raw);
  }
  private async onMessage(raw: unknown): Promise<void> {
    if (typeof raw === "object" && raw !== null && (raw as Record<string, unknown>)["kind"] === "copy-error-log") {
      const sc = (raw as Record<string, unknown>)["scope"];
      await this.copyErrorLog(typeof sc === "string" ? sc : undefined);
      return;
    }
    const msg = parseSidebarMessage(raw);
    if (msg === null) {
      return;
    }
    switch (msg.kind) {
      case "project-select": {
        const prev = getSelectedDir();
        // D-9: the row carries the directory it represents; ignoring it made
        // the click open a picker over every project instead of selecting.
        persistSelectedDir(msg.dir !== "" ? msg.dir : undefined);
        if (msg.dir === "") {
          await chooseProject(true);
        }
        if (prev !== getSelectedDir()) {
          await this.deps.livePanel.stop();
        }
        this.pushState();
        return;
      }
      case "project-refresh":
        persistSelectedDir(undefined);
        this.pushState();
        return;
      case "build-run":
        await this.deps.doBuild();
        return;
      case "build-flash":
        await this.deps.doBuildFlash();
        return;
      case "flash": {
        const elf = this.currentElf();
        if (elf === "") {
          this.setFlashPhase("先にビルドしてください", null);
          return;
        }
        await this.deps.doFlash(elf);
        return;
      }
      case "flash-retry":
        await this.deps.doBuildFlash();
        return;
      case "live-start":
        await this.deps.liveStart();
        return;
      case "live-stop":
      case "live-pause":
      case "live-resume":
      case "live-reconnect":
      case "live-export-csv":
        await this.deps.livePanel.handleLiveAction(msg.kind.slice("live-".length));
        return;
      case "live-add-watch":
        await this.deps.livePanel.handleLiveAction("add-watch");
        return;
      case "log-clear":
        // The host keeps a tail for the next bootstrap; without clearing it
        // here the "erased" log would come back on the next state push.
        this.logTail = "";
        this.post({ kind: "log-append", lines: [] });
        return;
      case "log-filter":
        // Filtering is a webview-local view concern; the host stores nothing.
        return;
      case "var-pick":
        // One series picker for every surface (graph panel, variable tab,
        // sidebar). The picked names come back through addSeries, which is the
        // single place that also registers the watch.
        this.deps.pickGraphVariables(msg.query ?? "");
        return;
      case "graph-remove":
        // The watchlist half moved into GraphPanelProvider.addSeries /
        // removeSeries. It used to be repeated here, which is how the graph
        // panel ended up able to add a legend entry that nothing ever polls.
        // Both surfaces now go through one implementation.
        this.deps.graphPanel.removeSeries(msg.name);
        this.pushState();
        return;
    }
  }
  /**
   * Messages from the editor-area build tab. Same two actions as the
   * sidebar's build section, one choke point.
   */
  async onBuildTabMessage(raw: unknown): Promise<void> {
    const kind = parseBuildPanelMessage(raw);
    if (kind === "build-run") {
      await this.deps.doBuild();
    } else if (kind === "build-flash") {
      await this.deps.doBuildFlash();
    }
  }
  private currentElf(): string {
    const st = this.deps.buildPanel.sidebarState;
    return st.elfPath !== undefined ? st.elfPath : "";
  }
  /**
   * The flash status line. `phase` is the visible text and doubles as the
   * machine state the webview keys its "reveal 再試行" off: it starts with
   * `書き込み失敗:` exactly when a retry is worth offering.
   */
  setFlashPhase(phase: string, percent: number | null, busy?: boolean): void {
    this.flashProgress = phase;
    this.flashResult = "";
    this.post({ kind: "flash-progress", phase, percent, ...(busy === undefined ? {} : { busy }) });
    this.pushState();
  }
  /** Update cached live-drop summary (used even when no sidebar view is mounted). */
  setLiveDrop(summary: string): void {
    this.liveDrop = summary;
  }
  /** Dynamically update sidebar font size without reloading the window. */
  setUiFontPx(fontPx: number): void {
    this.post({ kind: "ui-font", fontPx });
  }
  /** Re-push sidebar state after external changes (workspace folders, project picker). */
  refresh(): void {
    this.pushState();
  }
  /** One log line, as a delta. No DOM is touched. */
  appendLog(line: string): void {
    const stamp = new Date().toISOString().slice(11, 19);
    this.logTail = `${this.logTail}${stamp} ${line}\n`.slice(-8000);
    this.post({ kind: "log-append", lines: [`${stamp} ${line}`] });
  }
  /**
   * Re-send the whole state. This is a message, not an HTML assignment, so
   * it is safe to call on the rare user-driven transitions (project picked,
   * build settled) — unlike the old full re-render it never destroys the
   * table, the plot or the focus.
   */
  private pushState(): void {
    const state = this.sidebarState();
    this.post({
      kind: "live-bootstrap",
      state,
      hz: state.liveHz,
      project: state.selectedDir ?? "",
    });
  }
  private sidebarState(): SidebarState {
    const b = this.deps.buildPanel.sidebarState;
    const checked = readSettings();
    const lp = this.deps.livePanel.sidebarState;
    return {
      projects: currentProjects(),
      selectedDir: getSelectedDir(),
      buildStatus: b.status,
      buildPercent: b.progress !== undefined && b.progress.total > 0
        ? Math.min(100, Math.round((b.progress.done / b.progress.total) * 100))
        : b.status === "ok" ? 100 : 0,
      diagnostics: b.diagnostics,
      elfPath: b.elfPath ?? "",
      flashProgress: this.flashProgress,
      flashResult: this.flashResult,
      liveHz: checked.ok ? checked.value.pollHz : 100,
      liveConnected: lp.connected,
      liveState: lp.liveState,
      liveSource: lp.elfPath,
      liveDrop: this.liveDrop,
      unresolved: lp.unresolved,
      graphSeries: this.deps.graphPanel.seriesNames(),
      logTail: this.logTail,
    };
  }
}

/**
 * `graph-download-csv` host handler: the graph panel's CSV button asks the
 * host to write the file, because a webview has no filesystem. Same frozen
 * schema as the live CSV, so both exports stay machine-comparable.
 */
async function writeGraphCsv(channel: vscode.OutputChannel, rows: readonly LiveSample[]): Promise<void> {
  if (rows.length === 0) {
    void vscode.window.showWarningMessage("グラフの記録がありません — 変数を追加してしばらく監視してください");
    return;
  }
  const baseUri = exportDirUri();
  if (baseUri === undefined) {
    void vscode.window.showErrorMessage("ワークスペースが開かれていません: グラフ CSV を書き出せません");
    return;
  }
  const uri = vscode.Uri.joinPath(baseUri, "stm32-graph.csv");
  await vscode.workspace.fs.writeFile(uri, Buffer.from(formatCsv(rows), "utf8"));
  channel.appendLine(`[graph] CSV exported: ${uri.fsPath} (${rows.length} rows, schema timestamp,address,name,value)`);
  void vscode.window.showInformationMessage(`グラフ CSV を保存しました: ${uri.fsPath} (${rows.length} 行)`);
}

/**
 * The quickstart the "導入手順を開く" button opens: the README that ships
 * INSIDE the .vsix, not a github.com URL. A remote link was wrong twice over
 * — it pointed at `main` while the default branch was a feature branch (404),
 * and its `#anchor` had to track a heading slug by hand. A bundled file
 * cannot rot and works offline.
 */
const QUICKSTART_RELATIVE_PATH = "README.md";

/** One external program the extension needs, and how to get it if absent. */
export interface ToolRequirement {
  readonly name: string;
  /** What breaks without it, in the user's terms. */
  readonly needed: string;
  /** Concrete install command for the common platforms, best-effort. */
  readonly install: string;
  /** False = a first-time user is blocked until they install it. */
  readonly required: boolean;
}

/**
 * The external tools this extension shells out to.
 *
 * Kept as data (not scattered spawn sites) so `STM32: 診断` can report them all
 * at once. A user who cannot build used to meet the failure one command at a
 * time: ninja missing, then ccache missing, then a cryptic "executable file
 * not found" from the linker. One list, one message, one fix.
 */
export const TOOL_REQUIREMENTS: readonly ToolRequirement[] = [
  {
    name: "arm-none-eabi-gcc",
    needed: "ファームウェアのコンパイル",
    install: "Linux: sudo apt install gcc-arm-none-eabi\nmacOS: brew install --cask gcc-arm-embedded\nWindows: https://developer.arm.com/downloads/-/arm-gnu-toolchain-downloads",
    required: true,
  },
  {
    name: "ninja",
    needed: "ビルドの実行",
    install: "Linux: sudo apt install ninja-build\nmacOS: brew install ninja\nWindows: choco install ninja / pip install ninja",
    required: true,
  },
  {
    name: "ccache",
    needed: "ビルドキャッシュ（無くても動きますが遅くなります）",
    install: "Linux: sudo apt install ccache\nmacOS: brew install ccache\nWindows: choco install ccache",
    required: false,
  },
  {
    // NOT required: the whole point of the pyOCD backend is that the build
    // and the type tree work without it. Marking it required made this
    // extension claim "必須ツールが未導入" on a machine that can build, which
    // contradicts the README and trains people to ignore the notice.
    name: "pyocd",
    needed: "「書き込み」と「Live 監視」が使えません（ビルドは問題なく動きます）",
    install: "拡張が起動時に自動で導入します（手動なら `pip install pyocd`）",
    required: false,
  },
  {
    // Not required, and NOT detectable by PATH: pyelftools ships no console
    // script, so resolveTool's answer here has nothing to do with whether it
    // is installed. runSetup probes it by import; it is listed so the
    // post-install report can name it when the import fails.
    name: "pyelftools",
    needed: "DWARF の型情報が付きません（値は `0x… 型不明` と表示されます）",
    install: "拡張が起動時に自動で導入します（手動なら `pip install pyelftools`）",
    required: false,
  },
  {
    name: "python3",
    needed: "DWARF からの型解決と Live 監視のサイドカー",
    install: "Linux: sudo apt install python3\nmacOS: brew install python3\nWindows: https://www.python.org/downloads/",
    required: true,
  },
];

/**
 * Tools the synchronous PATH probe is not allowed to judge.
 *
 * pyelftools is a library with no console script, so resolveTool answers
 * "missing" for it on every machine, installed or not. Counting that as a
 * miss would make `tools.missing` non-empty on every launch, start setup on
 * every launch, and re-run pip against the network every time — a setup that
 * never converges. The import probe in runSetup is the check that actually
 * reflects the dependency, so the sync probe reports these as present and
 * lets the real test decide.
 */
const IMPORT_ONLY_TOOLS: Record<string, true> = { pyelftools: true };

/** Whether the tool is present, as far as a synchronous probe can tell. */
export function toolInstalledSync(name: string): boolean {
  return IMPORT_ONLY_TOOLS[name] === true ? true : resolveTool(name).found;
}

/**
 * Which tools are missing, and the single line to tell the user about it.
 * Pure over its `found` argument so the wording is testable without a PATH.
 */
export function describeMissingTools(
  reqs: readonly ToolRequirement[],
  found: (name: string) => boolean,
): { missing: readonly ToolRequirement[]; summary: string; install: string } {
  const missing = reqs.filter((r) => !found(r.name));
  const blocking = missing.filter((r) => r.required);
  if (blocking.length === 0) {
    return {
      missing,
      summary: missing.length === 0
        ? "環境 OK — 必要なツールはすべて揃っています"
        : `環境 OK（任意ツール ${missing.length} 件は未導入: ${missing.map((m) => m.name).join(", ")}）`,
      install: "",
    };
  }
  // Every blocker gets its own install line: a single "install the toolchain"
  // sentence is what a first-time user cannot act on.
  const install = blocking
    .map((r) => `  ${r.name} — ${r.needed}\n    ${r.install}`)
    .join("\n");
  return {
    missing,
    summary: `${blocking.length} 個の必須ツールが未導入: ${blocking.map((m) => m.name).join(", ")}`,
    install,
  };
}

/**
 * The first-run notice text.
 *
 * A VS Code notification is rendered as ONE row: newlines in the message are
 * dropped. The multi-line install block this used to embed was therefore
 * formatted carefully and then thrown away unreadable. The message names the
 * missing tools and points at the buttons instead; the commands themselves go
 * to the output channel, which does preserve line breaks.
 */
export function firstRunMessage(blockers: readonly ToolRequirement[]): string {
  const names = blockers.map((m) => m.name).join(", ");
  // The list can mix a missing required tool with a missing optional one —
  // pyelftools is judged by import and is not required — so calling the whole
  // list "必須ツール" would misdescribe an optional gap as a blocked install.
  const allRequired = blockers.every((b) => b.required);
  const label = allRequired ? "必須ツールが未導入です" : "ツールが未導入です";
  return `STM32: ${label} (${names}) — 導入手順を確認してください`;
}

/** STM32: 診断 — ツールチェーン・設定・競合をまとめて点検します。 */
async function diagnose(channel: vscode.OutputChannel): Promise<void> {
  channel.appendLine("[diagnose] STM32 environment check");
  const pyelftoolsOk = await importProbe(
    (bin, args, timeoutMs) => spawnCli(bin, args, timeoutMs),
    sidecarPythonNow(),
    "elftools",
  );
  const foundTool = (name: string): boolean =>
    name === "pyelftools" ? pyelftoolsOk : toolInstalledSync(name);
  const tools = describeMissingTools(TOOL_REQUIREMENTS, foundTool);
  channel.appendLine(`[diagnose] ${tools.summary}`);
  for (const r of TOOL_REQUIREMENTS) {
    channel.appendLine(`[diagnose]   ${foundTool(r.name) ? "OK  " : "MISS"} ${r.name} (${r.needed})`);
  }
  if (tools.install !== "") {
    channel.appendLine("[diagnose] 導入方法:");
    channel.appendLine(tools.install);
  }
  const checked = readSettings();
  const settingsOk = checked.ok;
  channel.appendLine(settingsOk
    ? `[diagnose] settings OK (probe=${checked.value.probe} iface=${checked.value.iface} reset=${checked.value.resetMode} pollHz=${checked.value.pollHz})`
    : `[diagnose] settings MISSING: ${checked.error}`);
  const cli = resolveCliPath(settingsOk ? checked.value.cliPath : "");
  channel.appendLine(`[diagnose] CLI: ${cli.cli} (${cli.found ? "found" : "NOT FOUND"})`);
  let ps = "";
  try {
    ps = await listProcesses(
      (bin, args) =>
        new Promise<string>((resolve) => {
          execFile(bin, [...args], { timeout: 10000 }, (err, stdout) => {
            resolve(err ? "" : String(stdout));
          });
        }),
    );
  } catch {
    ps = "";
  }
  const conflict = detectConflicts(ps);
  channel.appendLine(conflict.cubeIde
    ? `[diagnose] CubeIDE: RUNNING (${conflict.details.join(", ")}) — 終了推奨`
    : "[diagnose] CubeIDE: not running (OK)");
  const summary = `診断: ツール ${tools.missing.filter((m) => m.required).length === 0 ? "OK" : "不足"} / 設定${settingsOk ? "OK" : "不足"} / CLI ${cli.found ? "検出" : "未検出"} / CubeIDE ${conflict.cubeIde ? "起動中⚠️" : "停止中"}`;
  channel.appendLine(`[diagnose] ${summary} (詳細はこの出力パネル)`);
  // The verdict is one line: a VS Code toast collapses newlines, so an
  // embedded install block was unreadable. The full per-tool commands are in
  // the output channel above, which preserves them, and the button goes
  // there rather than to Settings — a missing binary is not a setting.
  if (tools.install !== "") {
    void vscode.window.showErrorMessage(
      `${summary} — 導入コマンドは出力パネルにあります`,
      "出力パネルを開く",
    ).then((choice) => {
      if (choice === "出力パネルを開く") {
        channel.show(true);
      }
    });
    return;
  }
  void vscode.window.showInformationMessage(summary);
}

export function activate(context: vscode.ExtensionContext): void {
  const channel = vscode.window.createOutputChannel("STM32");
  context.subscriptions.push(channel);
  const buildPanel = new BuildPanelProvider();
  const livePanel = new LivePanelProvider(channel);
  activeLivePanel = livePanel;
  extensionStorage = context.workspaceState;
  const savedProject = context.workspaceState.get<string>(SELECTED_PROJECT_KEY);
  if (typeof savedProject === "string" && savedProject !== "" && currentProjects().some((p) => p.dir === savedProject)) {
    setSelectedDir(savedProject);
  }
  const graphPanel = new GraphPanelProvider();
  const buildDiags = vscode.languages.createDiagnosticCollection("stm32ext-build");
  context.subscriptions.push(buildDiags);
  const scriptsDir = join(context.extensionPath, "scripts");
  // Register the setup venv BEFORE anything probes a tool or spawns a sidecar.
  // setVenvDir used to run only at the end of runSetup, so on every launch:
  //  - resolveTool could not see the venv, "pyocd missing" was reported for a
  //    pyocd the extension had installed, and
  //  - the pyelftools import probe ran on the SYSTEM python, decided it was
  //    missing, and re-ran pip — a network round trip on every window reload.
  // The venv path is known here, so the first probe is already the right one.
  setVenvDir(join(context.globalStorageUri.fsPath, "venv"));
  livePanel.configure(scriptsDir, context.workspaceState);
  void restoreLiveAfterReload(channel, livePanel, scriptsDir, context.workspaceState);
  // Single Live->Graph forwarding subscription (todo2): every sample batch
  // reaching the Live table is forwarded to the Graph panel exactly once.
  // The sink overwrites on assignment, so no duplicate subscription can exist.
  livePanel.setSampleSink((rawSamples, coalescedSamples) => {
    graphPanel.pushSamples(rawSamples);
    pushVariableSamples(coalescedSamples);
  });
  context.subscriptions.push(new vscode.Disposable(() => { livePanel.dispose(); }));
  const doBuild = (): Promise<string | undefined> =>
    buildProjectFlow(channel, buildPanel, buildDiags, livePanel, scriptsDir);
  const doBuildFlash = (): Promise<void> =>
    buildAndFlashFlow(channel, buildPanel, buildDiags, livePanel, scriptsDir,
      (phase, percent, busy) => { sidebar.setFlashPhase(phase, percent, busy); });
  const sidebar = new SidebarProvider({
    buildPanel,
    livePanel,
    graphPanel,
    doBuild,
    doBuildFlash,
    doFlash: async (elfPath: string): Promise<void> => {
      await flashElfWithReclaim(
        elfPath,
        channel,
        livePanel,
        scriptsDir,
        (phase, percent, busy) => { sidebar.setFlashPhase(phase, percent, busy); },
      );
    },
    liveStart: () => livePanel.restartLive(),
    // The sidebar's 追加 asks for the same QuickPick the graph panel's does, so
    // a picked group is expanded to its leaves here instead of becoming a
    // plotted-but-never-sampled name. Late-bound on purpose: pickVariables is
    // declared below, and no webview message can arrive before activate()
    // finishes.
    pickGraphVariables: (query: string) => { void pickGraphVariablesFlow(query); },
  });
  // Register Studio/state hooks directly at activation so they work without
  // the legacy left-sidebar view ever being resolved.
  buildPanel.setSettledHandler(() => { sidebar.refresh(); });
  livePanel.setLogSink((line) => { sidebar.appendLog(line); });
  livePanel.setDropSink((summary) => { sidebar.setLiveDrop(summary); });
  // graph-download-csv had no host handler at all: the panel asked, nothing
  // answered. The host owns the file write, so the panel needs no reply.
  graphPanel.setDownloadHandler((rows) => { void writeGraphCsv(channel, rows); });
  // A graph series is only plottable if the live session polls it. The wiring
  // lives in GraphPanelProvider so the sidebar and the graph panel cannot
  // drift apart again: the panel used to add a legend entry that nothing
  // polled, which drew a permanently blank canvas with no error anywhere.
  //
  // The changes are BATCHED. Both surfaces post one message per name, and one
  // struct-prefix click is up to 32 of them. Forwarding each on its own made
  // addNames (a read-modify-write of the stored watchlist) run 32 times
  // concurrently off the same base, so all but the last write were lost, and
  // made restart() spawn the sidecar 32 times over the same probe, which is
  // where the `Errno 16 Resource busy` USB claim race comes from.
  const watchBatcher = new WatchBatcher({
    sink: (add, remove) => {
      void livePanel.updateWatchlist(add, remove);
    },
  });
  context.subscriptions.push(new vscode.Disposable(() => { watchBatcher.dispose(); }));
  graphPanel.setWatchHandler((name, add) => { watchBatcher.push(name, add); });
  // Always-accessible status bar controls for one-click dedicated STM32 Studio, Build, Build & Flash, and Live Variables.
  if (typeof vscode.window.createStatusBarItem === "function") {
    const sbStudio = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 103);
    sbStudio.text = "$(circuit-board) STM32 Studio";
    sbStudio.tooltip = "STM32: Open Dedicated STM32 Studio Panel [Ctrl+Alt+S]";
    sbStudio.command = "stm32ext.openWorkbench";
    sbStudio.show();
    const sbBuild = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 102);
    sbBuild.text = "$(tools) STM32 Build";
    sbBuild.tooltip = "STM32: Build (Ninja + ccache) [Ctrl+Alt+B]";
    sbBuild.command = "stm32ext.build";
    sbBuild.show();
    const sbFlash = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 101);
    sbFlash.text = "$(zap) Flash";
    sbFlash.tooltip = "STM32: Build & Flash [Ctrl+Alt+F]";
    sbFlash.command = "stm32ext.buildAndFlash";
    sbFlash.show();
    const sbLive = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    sbLive.text = "$(pulse) Live";
    sbLive.tooltip = "STM32: Open Live Variables [Ctrl+Alt+V]";
    sbLive.command = "stm32ext.showVariables";
    sbLive.show();
    context.subscriptions.push(sbStudio, sbBuild, sbFlash, sbLive);
  }
  /**
   * The graph is a real editor-area panel (D1), not a seventh sidebar section.
   * It used to be routed to `openSidebar()` like every other show* command,
   * which meant `graphPanelHtml` was never called anywhere: the renderer
   * shipped unmounted and the sidebar's launcher focused the sidebar.
   */
  let graphWebviewPanel: vscode.WebviewPanel | undefined;
  const openGraphPanel = (): void => {
    if (graphWebviewPanel !== undefined) {
      graphWebviewPanel.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      GRAPH_PANEL_VIEW_TYPE,
      GRAPH_PANEL_TITLE,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, enableCommandUris: false, retainContextWhenHidden: true },
    );
    graphWebviewPanel = panel;
    // The document is assigned once, inside graphPanel.mount().
    // Sequence matters: mount (html+series) -> types -> archive replay.
    // The replay used to live inside mount, ahead of the type registration
    // below, so it decoded as 型不明 and was dropped (blank canvas).
    graphPanel.mount(panel.webview);
    // The panel decodes with the same type metadata the table uses. Its
    // SAMPLES come from the Live->Graph sample sink alone; registering it as a
    // post target too delivered every batch twice.
    //
    // Registration, not a one-shot send: a panel opened before the first
    // build has no types yet, and a one-shot send left it decoding every
    // sample as unplottable for the rest of the session (blank canvas).
    livePanel.addTypeTarget(panel.webview);
    // A panel opened mid-session would otherwise start blank: replay the tail
    // of the archive so traces are on screen before the next batch arrives.
    graphPanel.replayArchive();
    const disposeDisp = panel.onDidDispose(() => {
      disposeDisp.dispose();
      graphPanel.unmount(panel.webview);
      livePanel.removeTypeTarget(panel.webview);
      if (graphWebviewPanel === panel) {
        graphWebviewPanel = undefined;
      }
    });
  };
  // The sidebar keeps Project/Build/Flash/Log; Graph and Variables each have
  // their own editor-area panel.
  let variableWebviewPanel: vscode.WebviewPanel | undefined;
  const ensureLiveResolved = async (opts?: { readonly autoStart?: boolean }): Promise<boolean> => {
    if (livePanel.variableCandidates().length > 0) {
      return true;
    }
    const found = findExistingBuiltElf(buildPanel);
    if (found === undefined) {
      return false;
    }
    return await reresolveLive(channel, livePanel, scriptsDir, found.elfPath, found.mcu, opts);
  };
  /**
   * One QuickPick, two consumers: the variable tab adds what it picks to the
   * watchlist, the graph panel adds it as plotted series (which registers the
   * watch too, through the single choke point in addSeries).
   */
  const pickVariables = async (query: string, add: (name: string) => void): Promise<void> => {
    let candidates = livePanel.variableCandidates();
    if (candidates.length === 0) {
      await ensureLiveResolved({ autoStart: false });
      candidates = livePanel.variableCandidates();
    }
    if (candidates.length === 0) {
      const err = livePanel.resolveError;
      if (err !== undefined) {
        void vscode.window.showWarningMessage(
          `STM32: 変数の解決に失敗しました — ${err}`,
        );
      } else if (livePanel.hasResolution()) {
        void vscode.window.showWarningMessage(
          "STM32: ELF から監視可能な RAM 変数が見つかりませんでした (-g3 デバッグ情報付きでビルドしてください)",
        );
      } else {
        void vscode.window.showWarningMessage(
          "STM32: 選択できる変数がありません — 先にビルドしてください",
        );
      }
      return;
    }
    const qp = vscode.window.createQuickPick();
    qp.items = candidates.map((name) => ({ label: name }));
    qp.value = query;
    qp.canSelectMany = true;
    qp.placeholder = "監視する変数を選択 (例: sys. と打つとsysメンバーのみ表示)";
    const chosen = await new Promise<readonly string[] | undefined>((resolve) => {
      let done = false;
      qp.onDidAccept(() => {
        if (!done) {
          done = true;
          resolve(qp.selectedItems.map((i) => i.label));
          qp.dispose();
        }
      });
      qp.onDidHide(() => {
        if (!done) {
          done = true;
          resolve(undefined);
          qp.dispose();
        }
      });
      qp.show();
    });
    if (chosen === undefined) {
      return;
    }
    for (const name of chosen) {
      add(name);
    }
  };
  const pickVariablesFlow = (query: string): Promise<void> =>
    pickVariables(query, (name) => { watchBatcher.push(name, true); });
  const pickGraphVariablesFlow = (query: string): Promise<void> =>
    pickVariables(query, (name) => {
      for (const leaf of livePanel.leavesUnder(name)) {
        graphPanel.addSeries(leaf);
      }
    });
  graphPanel.setPickHandler((query) => { void pickGraphVariablesFlow(query); });
  const openVariablePanel = (): void => {
    if (variableWebviewPanel !== undefined) {
      variableWebviewPanel.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      VARIABLE_PANEL_VIEW_TYPE,
      VARIABLE_PANEL_TITLE,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, enableCommandUris: false, retainContextWhenHidden: true },
    );
    variableWebviewPanel = panel;
    // A rowless table has nothing to paint, and the watchlist is the table's
    // membership: replayTo is what seeds both, which addTypeTarget does not.
    mountVariablePanel(panel.webview);
    livePanel.addTypeTarget(panel.webview);
    livePanel.replayTo(panel.webview);
    const msgDisp = panel.webview.onDidReceiveMessage((raw: unknown) => {
      const msg = parseVariablePanelMessage(raw);
      if (msg === null) {
        return;
      }
      if (msg.kind === "var-pick") {
        void pickVariablesFlow(msg.query ?? "");
        return;
      }
      if ((msg as { kind: string; name: string }).kind === "var-plot") {
        const plotName = (msg as { kind: string; name: string }).name;
        for (const leaf of livePanel.leavesUnder(plotName)) {
          graphPanel.addSeries(leaf);
        }
        openGraphPanel();
        return;
      }
      if (msg.kind === "var-add") {
        watchBatcher.push(msg.name, true);
      } else if (msg.kind === "var-remove") {
        watchBatcher.push(msg.name, false);
      } else {
        void livePanel.handleLiveAction("write", msg.name, msg.value);
      }
    });
    const disposeDisp = panel.onDidDispose(() => {
      msgDisp.dispose();
      disposeDisp.dispose();
      unmountVariablePanel(panel.webview);
      livePanel.removeTypeTarget(panel.webview);
      if (variableWebviewPanel === panel) {
        variableWebviewPanel = undefined;
      }
    });
  };
  let buildWebviewPanel: vscode.WebviewPanel | undefined;
  const openBuildPanel = (): void => {
    if (buildWebviewPanel !== undefined) {
      buildWebviewPanel.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      BUILD_PANEL_VIEW_TYPE,
      BUILD_PANEL_TITLE,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, enableCommandUris: ["stm32ext.openBuildDiag"], retainContextWhenHidden: true },
    );
    buildWebviewPanel = panel;
    mountBuildPanel(panel.webview, { state: buildPanel.snapshot() });
    buildPanel.setPostTarget(panel.webview);
    const msgDisp = panel.webview.onDidReceiveMessage((raw: unknown) => {
      void sidebar.onBuildTabMessage(raw);
    });
    const disposeDisp = panel.onDidDispose(() => {
      msgDisp.dispose();
      disposeDisp.dispose();
      unmountBuildPanel(panel.webview);
      buildPanel.removePostTarget(panel.webview);
      if (buildWebviewPanel === panel) {
        buildWebviewPanel = undefined;
      }
    });
  };
  let workbenchWebviewPanel: vscode.WebviewPanel | undefined;
  const openWorkbenchPanel = (): void => {
    if (workbenchWebviewPanel !== undefined) {
      workbenchWebviewPanel.reveal(vscode.ViewColumn.Active, false);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      WORKBENCH_PANEL_VIEW_TYPE,
      WORKBENCH_PANEL_TITLE,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, enableCommandUris: false, retainContextWhenHidden: true },
    );
    workbenchWebviewPanel = panel;
    const base = sidebar.currentSidebarState();
    const bSnap = buildPanel.snapshot();
    const displayRateHz = vscode.workspace.getConfiguration("stm32ext").get<number>("displayRateHz", 100);
    const seed: WorkbenchSeed = {
      ...base,
      displayRateHz,
      ...(bSnap.failureCause === undefined ? {} : { failureCause: bSnap.failureCause }),
    };
    mountWorkbenchPanel(panel.webview, seed);
    buildPanel.setPostTarget(panel.webview);
    livePanel.addTypeTarget(panel.webview);
    graphPanel.setSidebarTarget(panel.webview);
    livePanel.replayTo(panel.webview);
    if (!livePanel.hasResolution()) {
      void ensureLiveResolved({ autoStart: false });
    }
    const msgDisp = panel.webview.onDidReceiveMessage((raw: unknown) => {
      if (typeof raw !== "object" || raw === null) return;
      const r = raw as Record<string, unknown>;
      const kind = typeof r["kind"] === "string" ? r["kind"] : "";
      if (kind === "var-pick") {
        void pickVariablesFlow(typeof r["query"] === "string" ? r["query"] : "");
        return;
      }
      if (kind === "var-plot" && typeof r["name"] === "string") {
        for (const leaf of livePanel.leavesUnder(r["name"])) {
          graphPanel.addSeries(leaf);
        }
        return;
      }
      if (kind === "var-add" && typeof r["name"] === "string") {
        watchBatcher.push(r["name"], true);
        return;
      }
      if (kind === "var-remove" && typeof r["name"] === "string") {
        watchBatcher.push(r["name"], false);
        return;
      }
      if (kind === "var-write" && typeof r["name"] === "string" && typeof r["value"] === "string") {
        void livePanel.handleLiveAction("write", r["name"], r["value"]);
        return;
      }
      if (kind === "graph-add" && typeof r["name"] === "string") {
        for (const leaf of livePanel.leavesUnder(r["name"])) {
          graphPanel.addSeries(leaf);
        }
        return;
      }
      if (kind === "graph-popout") {
        openGraphPanel();
        return;
      }
      if (kind === "live-set-rate" && typeof r["hz"] === "number" && Number.isFinite(r["hz"]) && r["hz"] > 0) {
        const hz = Math.max(1, Math.min(500, Math.round(r["hz"])));
        void vscode.workspace.getConfiguration("stm32ext").update("pollHz", hz, vscode.ConfigurationTarget.Workspace);
        return;
      }
      if (kind === "rec-export-csv" && typeof r["csv"] === "string") {
        const suggested = typeof r["suggestedName"] === "string" ? r["suggestedName"] : "stm32-recording.csv";
        const baseUri = exportDirUri();
        const defaultUri = baseUri ? vscode.Uri.joinPath(baseUri, suggested) : undefined;
        void vscode.window.showSaveDialog({
          ...(defaultUri === undefined ? {} : { defaultUri }),
          filters: { CSV: ["csv"] },
          saveLabel: "録画CSVを保存",
        }).then((uri) => {
          if (uri !== undefined) {
            writeFileSync(uri.fsPath, r["csv"] as string, "utf8");
            void vscode.window.showInformationMessage(`STM32 Studio: 録画データを保存しました (${basename(uri.fsPath)})`);
          }
        });
        return;
      }
      if (kind === "rec-import-csv") {
        const baseUri = exportDirUri();
        void vscode.window.showOpenDialog({
          ...(baseUri === undefined ? {} : { defaultUri: baseUri }),
          canSelectMany: false,
          filters: { CSV: ["csv"] },
          openLabel: "録画CSVを読み込む",
        }).then((uris) => {
          const uri = uris?.[0];
          if (uri === undefined) return;
          try {
            const parsed = parseRecordedCsv(readFileSync(uri.fsPath, "utf8"));
            pushWorkbenchMessage({ kind: "rec-loaded-csv", columns: parsed.columns, frames: parsed.frames });
          } catch (err) {
            void vscode.window.showErrorMessage(`STM32 Studio: CSV 読み込みエラー: ${err instanceof Error ? err.message : String(err)}`);
          }
        });
        return;
      }
      if (kind === "graph-download-csv") {
        void vscode.commands.executeCommand("stm32ext.showGraph");
        return;
      }
      if (kind === "diagnose") {
        void vscode.commands.executeCommand("stm32ext.diagnose");
        return;
      }
      if (kind === "open-diag" && typeof r["file"] === "string") {
        void vscode.commands.executeCommand("stm32ext.openBuildDiag", {
          file: r["file"],
          line: typeof r["line"] === "number" ? r["line"] : 1,
          col: typeof r["col"] === "number" ? r["col"] : 1,
        });
        return;
      }
      void sidebar.handleWorkbenchAction(raw);
    });
    const disposeDisp = panel.onDidDispose(() => {
      msgDisp.dispose();
      disposeDisp.dispose();
      unmountWorkbenchPanel(panel.webview);
      buildPanel.removePostTarget(panel.webview);
      livePanel.removeTypeTarget(panel.webview);
      graphPanel.removeSidebarTarget(panel.webview);
      if (workbenchWebviewPanel === panel) {
        workbenchWebviewPanel = undefined;
      }
    });
  };
  context.subscriptions.push(new vscode.Disposable(() => {
    graphWebviewPanel?.dispose();
    variableWebviewPanel?.dispose();
    buildWebviewPanel?.dispose();
    workbenchWebviewPanel?.dispose();
  }));
  if (typeof vscode.workspace.onDidChangeWorkspaceFolders === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        sourceScanCache.clear();
        const projects = currentProjects();
        const cur = getSelectedDir();
        if (cur !== undefined && !projects.some((p) => p.dir === cur)) {
          persistSelectedDir(projects.length === 1 ? projects[0]?.dir : undefined);
          void livePanel.stop();
        }
        sidebar.refresh();
      }),
    );
  }
  if (typeof vscode.workspace.onDidChangeConfiguration === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("stm32ext.uiFontPx")) {
          const px = vscode.workspace.getConfiguration("stm32ext").get<number>("uiFontPx", 15);
          sidebar.setUiFontPx(px);
        }
      }),
    );
  }
  for (const cmd of [
    "stm32ext.showProject", "stm32ext.showFlash",
    "stm32ext.showLog",
  ]) {
    context.subscriptions.push(vscode.commands.registerCommand(cmd, () => { openWorkbenchPanel(); }));
  }
  if (
    vscode.workspace.getConfiguration("stm32ext").get<boolean>("openStudioOnStartup", false)
    && currentProjects().length > 0
  ) {
    openWorkbenchPanel();
  }
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.showBuild", () => { openBuildPanel(); }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.showLive", () => { openVariablePanel(); }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.showVariables", () => { openVariablePanel(); }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.showGraph", () => { openGraphPanel(); }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.openWorkbench", () => { openWorkbenchPanel(); }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.copyErrorLog", () => { void sidebar.copyErrorLog(); }),
  );
  // Native Run & Debug UI via the bundled DAP adapter (Q7-A: launch.json
  // stays minimal; elf/target resolve from stm32ext.* + the last build).
  context.subscriptions.push(
    vscode.debug.registerDebugConfigurationProvider("stm32-dap", {
      provideDebugConfigurations() {
        return [{ type: "stm32-dap", request: "attach", name: "STM32 Attach" }];
      },
      resolveDebugConfiguration(
        _folder: vscode.WorkspaceFolder | undefined,
        config: vscode.DebugConfiguration,
      ): vscode.DebugConfiguration | undefined {
        const raw = config as Record<string, unknown>;
        const resolved = resolveDapLaunch(
          { elf: raw["elf"], target: raw["target"] },
          readPersistedLiveElf(context.workspaceState),
        );
        if (!resolved.ok) {
          void vscode.window.showErrorMessage(`STM32 DAP: ${resolved.error}`);
          return undefined;
        }
        raw["elf"] = resolved.elf;
        raw["target"] = resolved.target;
        return config;
      },
    }),
    vscode.debug.registerDebugAdapterDescriptorFactory("stm32-dap", {
      createDebugAdapterDescriptor(): vscode.DebugAdapterDescriptor {
        return new vscode.DebugAdapterExecutable(sidecarPythonNow(), [
          join(scriptsDir, "stm32_dap.py"),
        ]);
      },
    }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.flash", () =>
      flashElfFlow(channel, livePanel, scriptsDir,
        (phase, percent, busy) => { sidebar.setFlashPhase(phase, percent, busy); })),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.build", () =>
      buildProjectFlow(channel, buildPanel, buildDiags, livePanel, scriptsDir)),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.buildAndFlash", () =>
      buildAndFlashFlow(channel, buildPanel, buildDiags, livePanel, scriptsDir,
        (phase, percent, busy) => { sidebar.setFlashPhase(phase, percent, busy); })),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.openBuildDiag", (loc: unknown) => openBuildDiag(loc)),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.selectProject", async () => {
      const prev = getSelectedDir();
      const chosen = await chooseProject(true);
      if (chosen !== undefined && chosen !== prev) {
        await livePanel.stop();
      }
      sidebar.refresh();
      return chosen;
    }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("stm32ext.diagnose", () => diagnose(channel)),
  );
  channel.appendLine("STM32 extension active (sidebar).");

  // Say what is missing BEFORE the user hits a build button and reads
  // "executable file not found". Never blocks activation.
  //
  // One rule: while a required tool is missing, say so — every launch. There
  // is deliberately no "already seen" flag. It used to be written to
  // globalState but never read to suppress anything, so it was ceremony whose
  // comment claimed it spared a returning user, which it did not. A stored
  // flag would be wrong anyway: dismissing a notice about a missing compiler
  // is not the same as having installed one, so the user who ignores it once
  // is exactly the user who needs it again after installing half of it.
  // One notice, not two, and not before setup has had its chance.
  //
  // Firing the warning synchronously while runSetup is still pip-installing
  // told the user their toolchain was missing during the very minute it was
  // being completed, and then runSetup's own post-install check fired a
  // second identical modal. With autoSetup off there is no setup to wait for,
  // so the notice goes out immediately in that case.
  // setup runs whenever autoSetup is on, even when the PATH probe found
  // nothing. pyelftools is judged by import, and a machine missing only
  // pyelftools has an empty missing list — gating on that would leave it
  // unprovisioned and silently showing "0x… 型不明" forever. runSetup is
  // cheap when there is nothing to do: one import probe, no download.
  const tools = describeMissingTools(TOOL_REQUIREMENTS, toolInstalledSync);
  const autoSetup = vscode.workspace.getConfiguration("stm32ext").get<boolean>("autoSetup", true);
  if (autoSetup) {
    void runSetup(
      channel,
      join(context.globalStorageUri.fsPath, "venv"),
      tools.missing.map((m) => m.name),
      (bin, args, timeoutMs) => spawnCli(bin, args, timeoutMs),
      context,
    );
  } else {
    const blockers = tools.missing.filter((m) => m.required);
    if (blockers.length > 0) {
      showMissingTools(context, blockers);
    }
  }
}

/** The one notice for a still-missing toolchain, with the two useful actions. */
function showMissingTools(context: vscode.ExtensionContext, blockers: readonly ToolRequirement[]): void {
  void vscode.window.showWarningMessage(
    firstRunMessage(blockers),
    "診断する",
    "導入手順を開く",
  ).then((choice) => {
    if (choice === "診断する") {
      void vscode.commands.executeCommand("stm32ext.diagnose");
    } else if (choice === "導入手順を開く") {
      void vscode.commands.executeCommand(
        "vscode.open",
        vscode.Uri.file(join(context.extensionPath, QUICKSTART_RELATIVE_PATH)),
      );
    }
  });
}

/**
 * First-run environment setup: build the private venv and install the wheels.
 *
 * Runs detached from activation — a pip install of pyocd pulls in a
 * multi-megabyte dependency tree and must never stand between the user and
 * the sidebar. Everything it does is written to the output channel, because a
 * background process that downloads and installs things without saying so is
 * exactly the behaviour people rightly object to.
 *
 * It only installs what a wheel can honestly provide. `arm-none-eabi-gcc` and
 * `python3` cannot be provisioned this way and are reported as manual, so the
 * user is never told a toolchain is complete when it is not.
 */
async function runSetup(
  channel: vscode.OutputChannel,
  venvDir: string,
  missingTools: readonly string[],
  run: (bin: string, args: string[], timeoutMs: number) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
  context: vscode.ExtensionContext,
): Promise<void> {
  // pyelftools has no executable, so resolveTool can never see it: a library
  // that is absent produces no PATH miss, and the symptom the user meets is a
  // type tree that degrades to "0x… 型不明" with nothing ever saying why.
  // Probing it by import is the only check that reflects the real dependency.
  const elftoolsMissing = !(await importProbe(run, sidecarPythonNow(), "elftools"));
  const tools = elftoolsMissing ? [...missingTools, "pyelftools"] : missingTools;
  channel.appendLine(`[setup] 不足ツール: ${tools.join(", ") || "(なし)"}`);
  const plan = planSetup(tools);
  if (plan.packages.length > 0) {
    channel.appendLine(`[setup] venv を作成して導入します: ${plan.packages.join(", ")}`);
    const { python, result } = await ensureVenv(venvDir, "python3", run);
    channel.appendLine(`[setup] ${python === undefined ? "NG" : "OK"} ${result.detail}`);
    if (python !== undefined) {
      const installed = await installPackages(python, plan.packages, run);
      channel.appendLine(`[setup] ${installed.ok ? "OK" : "NG"} ${installed.detail}`);
    }
  }
  for (const tool of plan.manual) {
    channel.appendLine(`[setup] 自動導入対象外 (要手動): ${tool}`);
  }
  // setVenvDir before re-resolving: resolveTool only finds the ninja setup
  // just installed because the venv's bin directory is now in its search path.
  setVenvDir(venvDir);
  const still = describeMissingTools(TOOL_REQUIREMENTS, toolInstalledSync);
  const stillElftoolsMissing = !(await importProbe(
    run,
    sidecarPythonNow(),
    "elftools",
  ));
  const left = still.missing.filter((m) => m.required);
  const leftNames = [
    ...left.map((m) => m.name),
    ...(stillElftoolsMissing ? ["pyelftools"] : []),
  ];
  if (leftNames.length > 0) {
    channel.appendLine(`[setup] 自動導入後も不足: ${leftNames.join(", ")}`);
    showMissingTools(
      context,

      leftNames.map((n) => TOOL_REQUIREMENTS.find((r) => r.name === n)).filter(
        (r): r is ToolRequirement => r !== undefined,
      ),
    );
  }
}

/** True when the interpreter can import the module. */
async function importProbe(
  run: (bin: string, args: string[], timeoutMs: number) => Promise<{ exitCode: number }>,
  python: string,
  module: string,
): Promise<boolean> {
  try {
    const r = await run(python, ["-c", `import ${module}`], 30_000);
    return r.exitCode === 0;
  } catch {
    // An interpreter that cannot even be spawned is treated as "cannot
    // import", which is the answer that leads to installing, not to silence.
    return false;
  }
}

export async function deactivate(): Promise<void> {
  await activeLivePanel?.stop();
  activeLivePanel = undefined;
}
