#!/usr/bin/env node
// CLI entry: `get|set|ls|info|setup|flash|poll` dispatch over scripts/probe_op.py
// (flash goes through src/flash/pyocd.ts instead).
//
// Thin glue only: preflight (preflight.ts), ELF/target + resolve (resolve.ts),
// the write gate (policy.ts), and explicit setup (setup.ts) are the
// authorities — nothing here reimplements them, parses values, prompts on
// stdout, signals pids, or writes the lock file. Value parsing is
// worker-only; this module passes the raw value TEXT through.
//
// Wire contract: stdout is ALWAYS exactly one JSON object (the worker's reply
// verbatim, or a `{ok:false, ..., stage}` error). All human text — worker
// stderr, the confirmation prompt, audit lines — goes to stderr. The only
// stdout exceptions are `--help` and `--version`, which print text and exit 0.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { activeVenvDir, setVenvDir, sidecarPython } from "../env/venv.js";
import { DEFAULT_FLASH_SETTINGS, isProbeNotFound, type FlashResult } from "../flash/backend.js";
import { NO_PROBE_MESSAGE, runPyocdFlash } from "../flash/pyocd.js";
import type { SpawnResult } from "../flash/spawn.js";
import { isProbeBusyOutput, PROBE_BUSY_MESSAGE } from "../probe/conflict.js";
import { gateWrite } from "./policy.js";
import { checkPreflight, type PreflightVerdict } from "./preflight.js";
import {
  argValue,
  defaultProbeOpScript,
  defaultSpawnWorker,
  RESOLVE_TIMEOUT_MS,
  resolveCliPaths,
  resolveCliVenvDir,
  resolveSymbol,
} from "./resolve.js";
import { runSetup, type SetupResult } from "./setup.js";

export { defaultSpawnWorker };

/** Flags that consume the following argv token. */
const VALUE_FLAGS = new Set(["--resolution", "--elf", "--target", "--interval-ms", "--count"]);

/** Boolean flags accepted by the CLI. */
const BOOL_FLAGS = new Set(["--mock", "--yes", "--dry-run", "--help", "-h", "--version", "-V", "--json"]);

/** Read package version for `--version` / `-V`. */
function readCliVersion(): string {
  const baseDir = typeof __dirname === "string" ? __dirname : process.cwd();
  for (const rel of [join("..", "..", "package.json"), "package.json"]) {
    try {
      const raw = readFileSync(join(baseDir, rel), "utf8");
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim() !== "") {
        return parsed.version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return "0.0.0";
}

/** Split argv into the command plus its positional args, rejecting unknown flags and missing flag values. */
function splitCommand(argv: readonly string[]): {
  cmd: string | undefined;
  args: string[];
  error?: string | undefined;
} {
  let cmd: string | undefined;
  const args: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (afterDoubleDash) {
      if (cmd === undefined) {
        cmd = token;
      } else {
        args.push(token);
      }
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (VALUE_FLAGS.has(token)) {
      const next = argv[i + 1];
      if (
        next === undefined
        || VALUE_FLAGS.has(next)
        || BOOL_FLAGS.has(next)
        || next.startsWith("--")
      ) {
        return { cmd, args, error: `missing value for ${token}` };
      }
      i++;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 0) {
        const flagName = token.slice(0, eq);
        if (VALUE_FLAGS.has(flagName)) {
          continue;
        }
        return { cmd, args, error: `unknown option: ${flagName}` };
      }
      if (BOOL_FLAGS.has(token)) {
        continue;
      }
      return { cmd, args, error: `unknown option: ${token}` };
    }
    if (BOOL_FLAGS.has(token)) {
      continue;
    }
    if (cmd === undefined) {
      cmd = token;
    } else {
      args.push(token);
    }
  }
  return { cmd, args };
}

/** Blank (missing, empty, whitespace-only) means "not provided". */
function nonBlank(v: string | undefined): string | undefined {
  return v !== undefined && v.trim() !== "" ? v : undefined;
}

/** Strict non-negative base-10 integer parser (rejects trailing junk like "10abc" or "5.5"). */
function parseStrictNonNegInt(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return Number.NaN;
  }
  return Number.parseInt(trimmed, 10);
}

function usage(): string {
  return [
    "usage: stm32 <command> [options]",
    "commands:",
    "  get <name>            read one live symbol",
    "  set <name> <value>    write one live symbol (TTY prompt or --yes)",
    "  ls                    list watchable symbols",
    "  info                  probe/pyocd/elf checks (always exit 0)",
    "  setup                 install pyocd + pyelftools into the CLI venv",
    "  flash <elf>           write firmware via pyOCD (TTY prompt or --yes, --dry-run)",
    "  poll <name...>        sample live symbols N times (--count/--interval-ms)",
    "options: --elf <path> --target <id> --resolution <path> --mock --yes --dry-run --count <n> --interval-ms <n> --json --version --help",
    "env: STM32_ELF STM32_TARGET",
  ].join("\n");
}

export interface CliDeps {
  /** Defaults to process.env. */
  readonly env?: Record<string, string | undefined> | undefined;
  /** Defaults to spawning the real worker with stdin JSON. Tests stub this. */
  readonly spawnWorker?: typeof defaultSpawnWorker | undefined;
  /** Defaults to the CLI-owned venv (undefined = system python3). */
  readonly venvDir?: string | undefined;
  /** Defaults to the discovered scripts/probe_op.py. */
  readonly probeOpScript?: string | undefined;
  /** Stdout sink: exactly one JSON object per command. Defaults to process.stdout. */
  readonly stdout?: ((text: string) => void) | undefined;
  /** Stderr sink: all human text. Defaults to process.stderr. */
  readonly stderr?: ((text: string) => void) | undefined;
  /** True when stdin is a TTY. Defaults to process.stdin.isTTY. */
  readonly isTTY?: boolean | undefined;
  /** Confirmation prompt. Defaults to a readline prompt on stderr (never stdout). */
  readonly prompt?: ((question: string) => Promise<string>) | undefined;
  /** Preflight override. Defaults to the real lock + CubeIDE check. */
  readonly preflight?: (() => Promise<PreflightVerdict>) | undefined;
  /** Setup override. Defaults to the real CLI-venv setup. */
  readonly setup?: (() => Promise<SetupResult>) | undefined;
  /** Flash override. Defaults to the real pyOCD flash runner. */
  readonly flashRunner?:
    | ((mcu: string, req: { elfPath: string; confirmed: boolean; dryRun?: boolean }) => Promise<FlashResult>)
    | undefined;
}

/** Readline prompt that writes the question to stderr, never stdout. */
function stderrPrompt(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    let settled = false;
    rl.on("close", () => {
      if (!settled) {
        settled = true;
        resolve("");
      }
    });
    rl.question(question, (answer) => {
      if (!settled) {
        settled = true;
        rl.close();
        resolve(answer);
      }
    });
  });
}

/**
 * Dispatch one CLI invocation. Async only because the worker spawn, the
 * preflight check, and the write gate are async — the contract shape otherwise
 * matches src/build/cli.ts: argv in, process exit code out.
 */
export async function main(argv: readonly string[], deps?: CliDeps | undefined): Promise<number> {
  const env = deps?.env ?? process.env;
  const toStdout = deps?.stdout ?? ((text: string) => { process.stdout.write(text); });
  const toStderr = deps?.stderr ?? ((text: string) => { process.stderr.write(text); });

  if (argv.includes("--help") || argv.includes("-h")) {
    toStdout(usage() + "\n");
    return 0;
  }
  if (argv.includes("--version") || argv.includes("-V")) {
    toStdout(`stm32 ${readCliVersion()}\n`);
    return 0;
  }

  const emit = (payload: unknown): void => {
    toStdout(JSON.stringify(payload) + "\n");
  };
  const fail = (op: string | null, stage: string, error: string): number => {
    emit({ ok: false, op, stage, error });
    return 2;
  };

  const spawnWorker = deps?.spawnWorker ?? defaultSpawnWorker;
  const venvDir = deps?.venvDir ?? resolveCliVenvDir();
  const script = deps?.probeOpScript ?? defaultProbeOpScript();
  const python = sidecarPython(venvDir, process.platform);
  const mock = argv.includes("--mock");

  /** ONE worker spawn returning the parsed payload (no stdout emission). */
  const callWorker = async (
    op: string,
    request: Record<string, unknown>,
    timeoutMs: number = RESOLVE_TIMEOUT_MS,
  ): Promise<{ payload: unknown; exitCode: number } | { error: string }> => {
    let result: SpawnResult;
    try {
      result = await spawnWorker(python, script, JSON.stringify(request), timeoutMs);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { error: `cannot run probe worker (${script}): ${detail}` };
    }
    if (result.stderr !== "") {
      toStderr(result.stderr);
    }
    if (result.timedOut === true) {
      return { error: `worker ${op} timed out after ${timeoutMs}ms` };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(result.stdout) as unknown;
    } catch {
      const tail = result.stderr.trim().split("\n").filter((l) => l.trim() !== "").pop()
        ?? `exit=${result.exitCode}`;
      return { error: `worker ${op} returned non-JSON output: ${tail}` };
    }
    return { payload, exitCode: result.exitCode };
  };

  /** ONE worker spawn; the reply goes to stdout verbatim, code propagates. */
  const runWorker = async (
    op: string,
    request: Record<string, unknown>,
    timeoutMs: number = RESOLVE_TIMEOUT_MS,
  ): Promise<number> => {
    const out = await callWorker(op, request, timeoutMs);
    if ("error" in out) {
      return fail(op, "op", out.error);
    }
    emit(out.payload);
    return out.exitCode;
  };

  const { cmd, args, error: parseError } = splitCommand(argv);
  if (parseError !== undefined) {
    return fail(cmd ?? null, "preflight", parseError);
  }

  switch (cmd) {
    case "get": {
      const name = args[0];
      if (name === undefined || name.trim() === "") {
        return fail("get", "preflight", "usage: stm32 get <name> [--elf <path>] [--target <id>] [--resolution <path>] [--mock]");
      }
      const pf = await (deps?.preflight ?? checkPreflight)();
      if (!pf.ok) {
        return fail("get", "preflight", pf.error);
      }
      const paths = resolveCliPaths(argv, env);
      if (!paths.ok) {
        return fail("get", "resolve", paths.error);
      }
      return runWorker("get", {
        op: "get",
        name,
        elf: paths.elf,
        target: paths.target,
        mock,
        ...(paths.resolution === undefined ? {} : { resolution: paths.resolution }),
      });
    }

    case "set": {
      const name = args[0];
      const rawValue = args[1];
      if (name === undefined || name.trim() === "" || rawValue === undefined || rawValue.trim() === "") {
        return fail("set", "preflight", "usage: stm32 set <name> <value> [--elf <path>] [--target <id>] [--resolution <path>] [--mock] [--yes]");
      }
      const pf = await (deps?.preflight ?? checkPreflight)();
      if (!pf.ok) {
        return fail("set", "preflight", pf.error);
      }
      const paths = resolveCliPaths(argv, env);
      if (!paths.ok) {
        return fail("set", "resolve", paths.error);
      }
      const resolved = await resolveSymbol(name, paths, {
        spawnWorker,
        venvDir,
        probeOpScript: script,
      });
      if (!resolved.ok) {
        return fail("set", "resolve", resolved.error);
      }
      const verdict = await gateWrite(
        name,
        resolved.symbol.address,
        resolved.symbol.size,
        rawValue,
        { yes: argv.includes("--yes") },
        {
          isTTY: deps?.isTTY ?? (process.stdin.isTTY === true),
          // ponytail: policy's default already asks on stderr (stdout stays
          // pure JSON); pass the CLI's stderr prompt explicitly anyway.
          prompt: deps?.prompt ?? stderrPrompt,
          stderr: toStderr,
        },
      );
      if (!verdict.ok) {
        return fail("set", "op", verdict.reason);
      }
      return runWorker("set", {
        op: "set",
        name,
        address: resolved.symbol.address,
        size: resolved.symbol.size,
        base: resolved.symbol.address,
        symbolSize: resolved.symbol.size,
        value: rawValue,
        elf: paths.elf,
        target: paths.target,
        mock,
        ...(paths.resolution === undefined ? {} : { resolution: paths.resolution }),
      });
    }

    case "ls": {
      return runWorker("list", {
        op: "list",
        elf: nonBlank(argValue(argv, "--elf")) ?? nonBlank(env["STM32_ELF"]) ?? "",
        ...(nonBlank(argValue(argv, "--resolution")) === undefined
          ? {}
          : { resolution: nonBlank(argValue(argv, "--resolution")) as string }),
      });
    }

    case "info": {
      return runWorker("info", {
        op: "info",
        elf: nonBlank(argValue(argv, "--elf")) ?? nonBlank(env["STM32_ELF"]) ?? "",
      });
    }

    case "setup": {
      const run = deps?.setup ?? runSetup;
      let result: SetupResult;
      try {
        result = await run();
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return fail("setup", "op", `setup failed: ${detail}`);
      }
      if (result.ok) {
        emit({ op: "setup", ...result });
        return 0;
      }
      emit({ op: "setup", stage: "op", error: result.detail, ...result });
      // 2, not 1: every other host-side failure here goes through fail(),
      // which is the documented "usage / resolve / refusal" code.
      return 2;
    }

    case "flash": {
      const elfArg = args[0];
      if (elfArg === undefined || elfArg.trim() === "") {
        return fail("flash", "preflight", "usage: stm32 flash <elf> [--target <id>] [--yes] [--dry-run]");
      }
      const pf = await (deps?.preflight ?? checkPreflight)();
      if (!pf.ok) {
        return fail("flash", "preflight", pf.error);
      }
      // Reuse the ELF/target authority; the positional <elf> wins over --elf/STM32_ELF.
      const paths = resolveCliPaths(["--elf", elfArg, ...argv], env);
      if (!paths.ok) {
        return fail("flash", "resolve", paths.error);
      }
      if (!paths.elf.endsWith(".elf")) {
        return fail("flash", "resolve", `Flash refused: expected an .elf file, got "${paths.elf}".`);
      }
      const dryRun = argv.includes("--dry-run");
      // set-command parity: --yes supplies confirmation, otherwise a TTY
      // prompt on stderr (stdout stays pure JSON); non-TTY without --yes refuses.
      let confirmed = argv.includes("--yes");
      if (!confirmed && !dryRun) {
        if (!(deps?.isTTY ?? (process.stdin.isTTY === true))) {
          return fail("flash", "op", "Flash refused: user confirmation required (pass --yes or run on a TTY).");
        }
        try {
          const answer = await (deps?.prompt ?? stderrPrompt)(`Flash ${paths.elf}? This overwrites target firmware. [y/N] `);
          confirmed = /^\s*y(es)?\s*$/i.test(answer);
        } catch {
          confirmed = false;
        }
      }
      if (!confirmed && !dryRun) {
        return fail("flash", "op", "Flash refused: user confirmation required (confirmless write is forbidden).");
      }
      const run = deps?.flashRunner
        ?? (async (mcu: string, req: { elfPath: string; confirmed: boolean; dryRun?: boolean }) => {
          // Expose the CLI-owned venv to pyocd tool resolution when no extension
          // venv is active, so `stm32 flash` finds the pyocd installed by `stm32 setup`.
          const prevVenv = activeVenvDir();
          if (prevVenv === undefined) {
            setVenvDir(venvDir);
          }
          try {
            return await runPyocdFlash(mcu, DEFAULT_FLASH_SETTINGS, req);
          } finally {
            if (prevVenv === undefined) {
              setVenvDir(prevVenv);
            }
          }
        });
      let result: FlashResult;
      try {
        result = await run(paths.target, { elfPath: paths.elf, confirmed: true, ...(dryRun ? { dryRun: true } : {}) });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return fail("flash", "op", `flash runner failed: ${detail}`);
      }
      for (const line of result.details ?? []) {
        toStderr(`${line}\n`);
      }
      if (result.ok) {
        emit({ ok: true, op: "flash", command: result.command, message: result.message, ...(result.dryRun === true ? { dryRun: true } : {}) });
        return 0;
      }
      emit({
        ok: false,
        op: "flash",
        stage: "op",
        error: result.message,
        command: result.command,
        message: result.message,
      });
      // Map probe-busy (5) and no-probe (3) to match the documented exit-code set
      // 0 / 2 / 3 / 5 / 6; other flash failures (e.g. verify) remain 2.
      if (isProbeBusyOutput(result.message) || result.message.includes(PROBE_BUSY_MESSAGE)) {
        return 5;
      }
      if (
        isProbeNotFound(result.message)
        || result.message.includes(NO_PROBE_MESSAGE)
        || /プローブ未検出|no probe|no available debug probes/i.test(result.message)
      ) {
        return 3;
      }
      return 2;
    }

    case "poll": {
      if (args.length === 0 || args.some((a) => a.trim() === "")) {
        return fail("poll", "preflight", "usage: stm32 poll <name...> [--elf <path>] [--target <id>] [--resolution <path>] [--count <n>] [--interval-ms <n>] [--mock]");
      }
      const pf = await (deps?.preflight ?? checkPreflight)();
      if (!pf.ok) {
        return fail("poll", "preflight", pf.error);
      }
      const paths = resolveCliPaths(argv, env);
      if (!paths.ok) {
        return fail("poll", "resolve", paths.error);
      }
      const countRaw = nonBlank(argValue(argv, "--count")) ?? "10";
      const intervalRaw = nonBlank(argValue(argv, "--interval-ms")) ?? "100";
      const count = parseStrictNonNegInt(countRaw);
      const intervalMs = parseStrictNonNegInt(intervalRaw);
      if (!Number.isSafeInteger(count) || count < 1 || count > 10000) {
        return fail("poll", "preflight", `invalid --count: ${countRaw} (want 1..10000)`);
      }
      if (!Number.isSafeInteger(intervalMs) || intervalMs < 0 || intervalMs > 60000) {
        return fail("poll", "preflight", `invalid --interval-ms: ${intervalRaw} (want 0..60000)`);
      }
      // ONE worker call: the worker attaches once and samples N times, so
      // `--interval-ms` is the real period. Spawning per sample made the
      // period the attach cost (~4.3s measured) instead.
      //
      // The spawn budget must cover resolution (two elf_resolve runs) plus
      // every tick: the default 60s would SIGKILL a long poll mid-run.
      const pollTimeoutMs = Math.min(
        RESOLVE_TIMEOUT_MS * 2 + count * (intervalMs + 1000),
        30 * 60_000,
      );
      return runWorker("poll", {
        op: "poll",
        names: args,
        count,
        interval_ms: intervalMs,
        elf: paths.elf,
        target: paths.target,
        mock,
        ...(paths.resolution === undefined ? {} : { resolution: paths.resolution }),
      }, pollTimeoutMs);
    }

    default: {
      return fail(
        cmd ?? null,
        "preflight",
        cmd === undefined
          ? `usage: stm32 <get|set|ls|info|setup|flash|poll> [options] (try --help)`
          : `unknown command: ${cmd} (want get|set|ls|info|setup|flash|poll)`,
      );
    }
  }
}

// Entry point when executed directly or via npm `bin` symlink (CJS output).
if (typeof require !== "undefined" && require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      try {
        process.stdout.write(`${JSON.stringify({ ok: false, op: null, stage: "op", error: detail })}\n`);
      } catch {
        // stdout gone; the exit code still reports the failure
      }
      process.exitCode = 2;
    },
  );
}
