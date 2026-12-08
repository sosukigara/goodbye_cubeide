// Build orchestration backend (todo3): run ninja, parse GCC diagnostics.
// VSCode-free so vitest can exercise it; extension.ts wires it to GUI.

import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, extname, join, resolve } from "node:path";

import { venvExtraDirs } from "../env/venv";

export type DiagnosticKind = "error" | "warning" | "note";

export interface GccDiagnostic {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly kind: DiagnosticKind;
  readonly message: string;
  readonly raw: string;
}

// GCC/Clang/as diagnostic line: path:line[:col]: [fatal |internal compiler ]kind: message
// e.g. /abs/Core/Src/code.cpp:123:5: error: 'x' was not declared
//      /abs/Core/Src/code.cpp:123:10: fatal error: missing.h: No such file or directory
//      /abs/Core/Src/code.cpp:42: warning: #warning "deprecated"
//      /abs/Core/Src/code.cpp:123:5: note: suggested alternative
// Linker diagnostics:
//      /abs/Core/Src/main.c:88: undefined reference to `foo'
//      /abs/Core/Src/main.c:88:(.text.main+0x10): undefined reference to `foo'
//      arm-none-eabi-ld: region `FLASH' overflowed by 312 bytes
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const DIAG_RE = /^(.+?):(\d+)(?::(\d+))?:\s+(fatal error|internal compiler error|error|warning|note):\s+(.*)$/i;
const LD_LOC_DIAG_RE = /^(.+?):(\d+):(?:\([^)]+\):)?\s+((?:undefined reference to|multiple definition of)\s+.*)$/i;
const LD_OVERFLOW_RE = /^(?:.*ld(?:\.exe)?:\s+)?(.*region\s+[`'][^'`]+['`]\s+overflowed by .*)$/i;

/** Parse GCC/as/ld-format diagnostics from combined ninja output. Pure. */
export function parseGccDiagnostics(output: string): GccDiagnostic[] {
  const out: GccDiagnostic[] = [];
  const len = output.length;
  let pos = 0;

  while (pos < len) {
    let end = output.indexOf("\n", pos);
    if (end === -1) {
      end = len;
    }
    const lineEnd = end > pos && output.charCodeAt(end - 1) === 13 ? end - 1 : end;
    let line = output.slice(pos, lineEnd);
    pos = end + 1;

    if (line.length < 10) {
      continue;
    }
    if (line.indexOf("\x1b") !== -1) {
      line = line.replace(ANSI_RE, "");
    }
    // Fast pre-filter: skip >98% of non-diagnostic lines before running regex.
    const hasGccTag =
      line.indexOf("error:") !== -1 ||
      line.indexOf("warning:") !== -1 ||
      line.indexOf("note:") !== -1 ||
      line.indexOf("Error:") !== -1 ||
      line.indexOf("Warning:") !== -1;
    if (hasGccTag) {
      const m = DIAG_RE.exec(line);
      if (m !== null) {
        const rawKind = m[4]!.toLowerCase();
        let kind: DiagnosticKind;
        let message = m[5] ?? "";
        if (rawKind === "warning") {
          kind = "warning";
        } else if (rawKind === "note") {
          kind = "note";
        } else {
          kind = "error";
          if (rawKind === "fatal error" || rawKind === "internal compiler error") {
            message = `${rawKind}: ${message}`;
          }
        }
        out.push({
          file: m[1] ?? "",
          line: Number(m[2] ?? "1"),
          col: m[3] !== undefined ? Number(m[3]) : 1,
          kind,
          message,
          raw: line,
        });
        continue;
      }
    }
    if (line.indexOf("undefined reference") !== -1 || line.indexOf("multiple definition") !== -1) {
      const lm = LD_LOC_DIAG_RE.exec(line);
      if (lm !== null) {
        out.push({
          file: lm[1] ?? "",
          line: Number(lm[2] ?? "1"),
          col: 1,
          kind: "error",
          message: lm[3] ?? "",
          raw: line,
        });
        continue;
      }
    }
    if (line.indexOf("overflowed by") !== -1) {
      const om = LD_OVERFLOW_RE.exec(line);
      if (om !== null) {
        out.push({
          file: "",
          line: 1,
          col: 1,
          kind: "error",
          message: om[1] ?? line.trim(),
          raw: line,
        });
      }
    }
  }
  return out;
}

export interface NinjaProgress {
  readonly done: number;
  readonly total: number;
}

/** Parse ninja's "[12/318] ..." progress markers. Returns the last one seen. Pure. */
export function parseNinjaProgress(output: string): NinjaProgress | undefined {
  // Scan backward from the end to find the last "[digits/digits]" in O(1) near EOF.
  let close = output.lastIndexOf("]");
  while (close > 2) {
    const open = output.lastIndexOf("[", close - 1);
    if (open === -1) {
      return undefined;
    }
    let slash = -1;
    let valid = true;
    for (let i = open + 1; i < close; i++) {
      const c = output.charCodeAt(i);
      if (c === 47) {
        if (slash !== -1) {
          valid = false;
          break;
        }
        slash = i;
      } else if (c < 48 || c > 57) {
        valid = false;
        break;
      }
    }
    if (valid && slash > open + 1 && slash < close - 1) {
      return {
        done: Number(output.slice(open + 1, slash)),
        total: Number(output.slice(slash + 1, close)),
      };
    }
    close = output.lastIndexOf("]", close - 1);
  }
  return undefined;
}

export interface NinjaRunOptions {
  readonly buildDir: string;
  readonly ninjaBin?: string;
  readonly targets?: readonly string[];
  readonly extraArgs?: readonly string[];
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Optional cancellation signal; kills ninja and its compiler process tree. */
  readonly signal?: AbortSignal;
  /** Streamed progress callback (each new [done/total] marker). */
  readonly onProgress?: (progress: NinjaProgress, action: string) => void;
}

export interface NinjaRunResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly elapsedMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly diagnostics: readonly GccDiagnostic[];
  readonly progress: NinjaProgress | undefined;
}

/** Last "[done/total] action…" line on a text chunk (for live % display). Pure. */
export function parseNinjaAction(chunk: string): { progress: NinjaProgress; action: string } | undefined {
  const progress = parseNinjaProgress(chunk);
  if (progress === undefined) {
    return undefined;
  }
  // Scan backward to find the last non-empty line without splitting the chunk.
  let end = chunk.length;
  while (end > 0) {
    const nl = chunk.lastIndexOf("\n", end - 1);
    const start = nl + 1;
    const lineEnd = end > start && chunk.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const line = chunk.slice(start, lineEnd);
    if (line.trim().length > 0) {
      return { progress, action: line.slice(0, 160) };
    }
    end = nl;
  }
  return { progress, action: "" };
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
    } catch {
      child.kill("SIGKILL");
    }
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // already exited
    }
  }
  const escalate = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already exited
    }
  }, 500);
  if (escalate.unref) {
    escalate.unref();
  }
}

function runExec(
  bin: string,
  args: readonly string[],
  opts: {
    cwd: string;
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal | undefined;
    onProgress?: ((progress: NinjaProgress, action: string) => void) | undefined;
  },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (opts.signal?.aborted) {
    return Promise.resolve({ exitCode: 130, stdout: "", stderr: "build cancelled\n" });
  }
  return new Promise((resolve) => {
    const child = spawn(bin, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let stdoutLineBuf = "";
    let killed = false;
    let cancelled = false;
    const onAbort = (): void => {
      cancelled = true;
      killProcessTree(child);
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = (): void => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => {
      killed = true;
      killProcessTree(child);
    }, opts.timeoutMs);
    if (timer.unref) {
      timer.unref();
    }
    child.stdout.on("data", (d: Buffer) => {
      const text = d.toString();
      stdout += text;
      if (stdout.length > 64 * 1024 * 1024) {
        stdout = stdout.slice(-32 * 1024 * 1024);
      }
      if (opts.onProgress !== undefined) {
        stdoutLineBuf += text;
        const lastNl = stdoutLineBuf.lastIndexOf("\n");
        if (lastNl !== -1) {
          const complete = stdoutLineBuf.slice(0, lastNl);
          stdoutLineBuf = stdoutLineBuf.slice(lastNl + 1);
          const parsed = parseNinjaAction(complete);
          if (parsed !== undefined) {
            opts.onProgress(parsed.progress, parsed.action);
          }
        }
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      const text = d.toString();
      stderr += text;
      if (stderr.length > 64 * 1024 * 1024) {
        stderr = stderr.slice(-32 * 1024 * 1024);
      }
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      cleanup();
      const hint = err.code === "ENOENT" ? " (not installed?)" : "";
      const detail = err.code !== undefined ? `${err.code}: ${err.message}` : err.message;
      resolve({ exitCode: 127, stdout, stderr: `${stderr}\nspawn ${bin} failed${hint}: ${detail}` });
    });
    child.on("close", (code: number | null) => {
      cleanup();
      if (opts.onProgress !== undefined && stdoutLineBuf.trim().length > 0) {
        const parsed = parseNinjaAction(stdoutLineBuf);
        if (parsed !== undefined) {
          opts.onProgress(parsed.progress, parsed.action);
        }
      }
      resolve({ exitCode: cancelled ? 130 : killed ? 124 : (code ?? 1), stdout, stderr });
    });
  });
}

/** Run `ninja [-C buildDir] [targets...]`, capturing diagnostics and progress. */
export async function runNinja(opts: NinjaRunOptions): Promise<NinjaRunResult> {
  const requested = opts.ninjaBin ?? "ninja";
  // Resolve once: handing the same relative buildDir to both -C and cwd made
  // ninja chdir into it twice, which always failed with "No such file or
  // directory" and produced zero compiler diagnostics.
  const buildDir = resolve(opts.buildDir);
  const args = ["-C", buildDir, ...(opts.targets ?? []), ...(opts.extraArgs ?? [])];
  const started = Date.now();
  const tool = resolveTool(requested, opts.env ?? process.env);
  const bin = tool.path;
  const res = await runExec(bin, args, {
    cwd: buildDir,
    timeoutMs: opts.timeoutMs ?? 20 * 60 * 1000,
    env: opts.env ?? process.env,
    signal: opts.signal,
    onProgress: opts.onProgress,
  });
  const combined = `${res.stdout}\n${res.stderr}`;
  return {
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    elapsedMs: Date.now() - started,
    stdout: res.stdout,
    stderr: res.stderr,
    diagnostics: parseGccDiagnostics(combined),
    progress: parseNinjaProgress(combined),
  };
}

/** Lines worth showing as the cause: ninja/linker failures that carry no
 *  file:line:col, so parseGccDiagnostics cannot see them. */
const CAUSE_RE = /(ninja: (?:fatal|error|warning):|^\s*(?:arm-none-eabi-)?ld: |fatal error:|overflowed by|undefined reference|cannot find |No such file or directory|not installed)/m;

function findCauseLine(text: string): { cause?: string; lastNonEmpty: string } {
  const len = text.length;
  let pos = 0;
  let lastNonEmpty = "";
  while (pos < len) {
    let end = text.indexOf("\n", pos);
    if (end === -1) {
      end = len;
    }
    const lineEnd = end > pos && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const line = text.slice(pos, lineEnd).trim();
    pos = end + 1;
    if (line.length === 0) {
      continue;
    }
    lastNonEmpty = line;
    if (CAUSE_RE.test(line)) {
      return { cause: line, lastNonEmpty };
    }
  }
  return { lastNonEmpty };
}

/**
 * Explain a failed build in the user's terms.
 *
 * A build can fail with zero GCC diagnostics — ninja itself refused, the
 * linker ran out of flash, or the tool was never on PATH. Reporting only an
 * error count there tells the user nothing actionable, so pull the first
 * meaningful line out of the output. Returns "" for a successful build.
 */
export function describeBuildFailure(result: {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}): string {
  if (result.ok) {
    return "";
  }
  const errScan = findCauseLine(result.stderr);
  const found = errScan.cause ?? findCauseLine(result.stdout).cause;
  if (found !== undefined) {
    if (/not installed\?/.test(found)) {
      const hint = process.platform === "win32"
        ? "PATH に見つかりません。ツールをインストールし、PATH に追加したあと VS Code を再起動してください。"
        : process.platform === "darwin"
          ? "PATH に見つかりません。Homebrew (/opt/homebrew/bin) 等にインストールし、VS Code を再起動してください。"
          : "PATH に見つかりません。VS Code をターミナル以外から起動した場合は ~/.local/bin が PATH に含まれません。code /usr/bin/code で起動し直してください。";
      return `${found}\n${hint}`;
    }
    return found;
  }
  const outTail = findCauseLine(result.stdout).lastNonEmpty;
  const tail = outTail !== "" ? outTail : errScan.lastNonEmpty;
  return tail !== ""
    ? `exit ${result.exitCode}: ${tail}`
    : `ビルドが exit ${result.exitCode} で失敗しましたが。原因行が出力にありません。`;
}

/** Directories a desktop session commonly omits from PATH. */
const EXTRA_TOOL_DIRS: readonly string[] = process.platform === "darwin"
  ? [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]
  : [join(homedir(), ".local", "bin")];

// The setup venv's bin directory is searched too, so a `ninja` installed by
// first-run setup is found by the same resolveTool call the build uses. It is
// read per call rather than captured at module load, because setup finishes
// after this module has already been evaluated.
const venvToolDirs = (): readonly string[] => venvExtraDirs();

export interface ToolResolution {
  readonly path: string;
  readonly found: boolean;
  readonly searched: readonly string[];
}

function getEnvPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (env["PATH"] !== undefined) {
    return env["PATH"];
  }
  if (platform === "win32") {
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === "path" && v !== undefined) {
        return v;
      }
    }
  }
  return "";
}

/**
 * Locate an executable, looking past a PATH that a GUI session may have
 * truncated. `ninja` and `pyocd` both land in ~/.local/bin, which is absent
 * from /etc/environment, so a desktop-launched VS Code cannot spawn them.
 *
 * On Windows the binary is `ninja.exe`, `arm-none-eabi-gcc.exe`, `python.exe`
 * (or `.cmd`/`.bat` shims). On POSIX, executable permission (`X_OK`) is
 * verified so non-executable stray files are skipped.
 */
export function resolveTool(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  extraDirs: readonly string[] = EXTRA_TOOL_DIRS,
): ToolResolution {
  const searched: string[] = [];
  if (name.includes("/") || name.includes("\\")) {
    searched.push(name);
    return { path: name, searched, found: isExecutableFile(name, platform) };
  }
  const pathSep = platform === "win32" ? ";" : delimiter;
  const dirs = [
    ...getEnvPath(env, platform).split(pathSep),
    ...extraDirs,
    // Only when the caller did not pass its own list, so a test that injects
    // directories still sees exactly the directories it asked for.
    ...(extraDirs === EXTRA_TOOL_DIRS ? venvToolDirs() : []),
  ];
  // A name that already carries an extension is not given another one.
  const candidates = extname(name) === ""
    ? (platform === "win32" ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name])
    : [name];
  for (const dir of dirs) {
    if (dir === "") {
      continue;
    }
    for (const candidate of candidates) {
      const full = join(dir, candidate);
      searched.push(full);
      if (isExecutableFile(full, platform)) {
        return { path: full, searched, found: true };
      }
    }
  }
  return { path: name, searched, found: false };
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    if (platform !== "win32") {
      accessSync(path, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}
// Build panel state. These lived in build/panel.ts, which rendered a
// standalone build view that was never registered with VSCode, so the whole
// renderer was dead code. The state type is live (the one registered webview
// renders it), so it moved here next to the build domain it describes.
export interface BuildPanelProgress {
  readonly done: number;
  readonly total: number;
}

export interface BuildPanelState {
  /** "idle" | "running" | "ok" | "failed" */
  readonly status: "idle" | "running" | "ok" | "failed";
  readonly progress?: BuildPanelProgress;
  readonly diagnostics: readonly GccDiagnostic[];
  readonly elfPath?: string;
  readonly elapsedMs?: number;
  readonly parityLine?: string;
  readonly logTail?: string;
  /** Why the build failed, when the cause is not a compiler diagnostic. */
  readonly failureCause?: string;
  /** Latest "[done/total] action" line while running (live % display). */
  readonly currentAction?: string;
}

/** file:line:col jump link via the stm32ext.openBuildDiag command URI. */
export function diagJumpHref(d: GccDiagnostic): string {
  const payload = encodeURIComponent(JSON.stringify([{ file: d.file, line: d.line, col: d.col }]));
  return `command:stm32ext.openBuildDiag?${payload}`;
}
