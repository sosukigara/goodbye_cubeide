// Flash via pyOCD — the same library the live monitor already requires, so
// flashing needs no second vendor toolchain installed. pyOCD always verifies
// after programming and resets the target by default, which is the same
// guarantee the CubeProgrammer path gets from its mandatory `-v -rst`.
//
// Probe selection is automatic (pyOCD picks the single attached ST-LINK);
// the SWD/JTAG choice is a DAP-layer property pyOCD derives from the probe,
// so `stm32ext.interface` does not appear in the command line here.

import { existsSync } from "node:fs";
import { resolveTool } from "../build/backend.js";
import {
  causeExcerpt,
  describeElf,
  isProbeNotFound,
  type FlashRequest,
  type FlashResult,
  type FlashSettings,
  type SpawnFn,
} from "./backend.js";
import { PROBE_BUSY_MESSAGE, isProbeBusyOutput } from "../probe/conflict.js";

export const DEFAULT_PYOCD = "pyocd";

/** connect mode per resetMode; `none` keeps pyOCD's default halt-connect. */
export function connectModeOf(resetMode: FlashSettings["resetMode"]): string {
  return resetMode === "connect-under-reset" ? "under-reset" : "halt";
}

function resetTypeOptionOf(resetMode: FlashSettings["resetMode"]): string | undefined {
  switch (resetMode) {
    case "software-reset":
      return "reset_type=sw_sysresetreq";
    case "hardware-reset":
      return "reset_type=hw";
    case "core-reset":
      return "reset_type=sw_core";
    default:
      return undefined;
  }
}

function normalizeTarget(mcu: string): string {
  return mcu.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function quoteArg(arg: string): string {
  return /[\s"']/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

/** `pyocd load` argv. Verify is implicit; reset is implicit (no --no-reset). */
export function buildPyocdArgs(
  mcu: string,
  settings: FlashSettings,
  req: FlashRequest,
): string[] {
  const args = [
    "load",
    "--target", normalizeTarget(mcu),
    "--format", "elf",
    "--connect", connectModeOf(settings.resetMode),
  ];
  const resetOpt = resetTypeOptionOf(settings.resetMode);
  if (resetOpt !== undefined) {
    args.push("-O", resetOpt);
  }
  // STM32_Programmer_CLI's `-rst` = run after programming; pyOCD does this
  // by default, so only an explicit "none" suppresses it.
  if (settings.resetMode === "none") {
    args.push("--no-reset");
  }
  args.push(req.elfPath);
  return args;
}

export function buildPyocdCommand(
  mcu: string,
  settings: FlashSettings,
  req: FlashRequest,
  cliPath?: string,
): string {
  const cli = quoteArg((cliPath ?? "").trim() || DEFAULT_PYOCD);
  const args = buildPyocdArgs(mcu, settings, req);
  return [cli, ...args.map(quoteArg)].join(" ");
}

export function resolvePyocdPath(configured: string): { cli: string; searched: string[]; found: boolean } {
  const name = configured.trim() || DEFAULT_PYOCD;
  // Delegated to the build resolver on purpose. It owns the full search list —
  // PATH, the directories a desktop-launched VS Code truncates
  // (~/.local/bin), and the first-run setup venv — and pyocd is installed by
  // the SAME setup into that SAME venv. A private PATH-only loop here meant a
  // machine whose only pyocd came from setup could monitor live values (the
  // sidecar runs on the venv interpreter) but never flash: the button said
  // "pyocd was not found on PATH" about a pyocd the extension had installed.
  const found = resolveTool(name);
  return { cli: found.path, searched: [...found.searched], found: found.found };
}

export function isElf(path: string): boolean {
  return path.endsWith(".elf") && existsSync(path);
}

/**
 * `pyocd list -q` exits in about a second and prints
 * "No available debug probes are connected" when nothing is attached, which is
 * the answer `pyocd load` will never give: it waits instead.
 */
const PROBE_LIST_ARGS = ["list", "-q"];
const PROBE_LIST_TIMEOUT_MS = 10_000;
/** A programming run past this is a hung probe, not a slow flash. */
const FLASH_TIMEOUT_MS = 5 * 60_000;

export const NO_PROBE_MESSAGE =
  "ST-LINK が見つかりません。USB ケーブルの接続と拡張ボードの電源を確認してください";

export const MULTI_PROBE_MESSAGE =
  "複数のデバッグプローブが検出されました。pyocd load が選択プロンプトで停止するのを防ぐため、"
  + "対象以外のプローブを取り外してから再試行してください。";

function noProbeInListing(output: string): boolean {
  return /No available debug probes are connected/i.test(output);
}

/** Count numbered probe rows in `pyocd list -q` output (e.g. `  0  STLink ...`). */
export function countProbesInListing(output: string): number {
  let count = 0;
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trim();
    if (/^\d+\s+\S+/.test(line)) {
      count += 1;
    }
  }
  return count;
}

export async function runPyocdFlash(
  mcu: string,
  settings: FlashSettings,
  req: FlashRequest,
  spawn?: SpawnFn,
): Promise<FlashResult> {
  const resolved = resolvePyocdPath(DEFAULT_PYOCD);
  const command = buildPyocdCommand(mcu, settings, req, resolved.found ? resolved.cli : DEFAULT_PYOCD);
  const headDetails = [
    describeElf(req.elfPath),
    `cli: ${resolved.cli} (${resolved.found ? "found" : "NOT FOUND"})`,
    `target: ${mcu} reset=${settings.resetMode} -> ${connectModeOf(settings.resetMode)}`,
  ];
  if (!req.confirmed) {
    return {
      ok: false, command,
      message: "Flash refused: user confirmation required (confirmless write is forbidden).",
      details: headDetails,
    };
  }
  if (!req.elfPath || !req.elfPath.endsWith(".elf")) {
    return {
      ok: false, command,
      message: `Flash refused: expected an .elf file, got "${req.elfPath}".`,
      details: headDetails,
    };
  }
  if (normalizeTarget(mcu) === "") {
    return {
      ok: false, command,
      message: `Flash refused: invalid pyOCD target "${mcu}".`,
      details: headDetails,
    };
  }
  if (req.dryRun || process.env["STM32EXT_FLASH_DRY_RUN"] === "1") {
    return {
      ok: true, command, dryRun: true, message: `dry-run: ${command}`,
      details: [...headDetails, `argv: ${buildPyocdArgs(mcu, settings, req).join(" ")}`],
    };
  }
  if (!existsSync(req.elfPath)) {
    return {
      ok: false, command, retryable: false,
      message: `Flash refused: ELF file not found: "${req.elfPath}".`,
      details: headDetails,
    };
  }
  if (!resolved.found) {
    return {
      ok: false, command, retryable: false,
      message:
        "pyocd was not found on PATH, in ~/.local/bin, or in the extension's setup venv.\n"
        + `searched:\n${resolved.searched.map((s) => `  - ${s}`).join("\n")}\n`
        + "With stm32ext.autoSetup on (the default), reload the window and the extension "
        + "installs pyocd into its own venv. Otherwise install it yourself "
        + "(https://pyocd.io); on current Debian/Ubuntu `pip install --user pyocd` is "
        + "refused by PEP 668, so use a venv or pipx.",
      details: headDetails,
    };
  }
  if (!spawn) {
    const { spawnCli } = await import("./spawn.js");
    spawn = spawnCli;
  }
  // Pre-flight: `pyocd load` blocks forever when no probe is attached, and
  // prompts interactively on stdin when >1 probes are attached.
  const listStarted = Date.now();
  let listing: { exitCode: number; stdout: string; stderr: string; timedOut?: boolean; aborted?: boolean };
  try {
    listing = await spawn(resolved.cli, PROBE_LIST_ARGS, PROBE_LIST_TIMEOUT_MS);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false, command, retryable: true,
      message: `pyocd probe 確認に失敗しました: ${detail}`,
      details: [...headDetails, `pyocd list spawn error: ${detail}`],
    };
  }
  const listed = `${listing.stdout}\n${listing.stderr}`;
  if (listing.timedOut === true) {
    return {
      ok: false, command, retryable: true,
      message: `pyocd が probe リストに ${PROBE_LIST_TIMEOUT_MS}ms 以内に応答しませんでした。`
        + "ST-LINK が他のセッションに掴まれている可能性があります。",
      details: [...headDetails, `pyocd list timed out after ${PROBE_LIST_TIMEOUT_MS}ms`],
    };
  }
  if (noProbeInListing(listed)) {
    return {
      ok: false, command, retryable: true,
      message: NO_PROBE_MESSAGE,
      details: [...headDetails,
        `pyocd list (${Date.now() - listStarted}ms): ${causeExcerpt(listed)}`],
    };
  }
  if (isProbeBusyOutput(listed)) {
    return {
      ok: false, command, stdout: listed, retryable: false,
      message: PROBE_BUSY_MESSAGE,
      details: [...headDetails, `pyocd list (${Date.now() - listStarted}ms): ${causeExcerpt(listed)}`],
    };
  }
  if (listing.exitCode !== 0) {
    return {
      ok: false, command, stdout: listed, retryable: true,
      message: isProbeNotFound(listed)
        ? NO_PROBE_MESSAGE
        : `pyocd probe 確認に失敗しました (exit ${listing.exitCode}): ${causeExcerpt(listed)}`,
      details: [...headDetails, `pyocd list exit=${listing.exitCode} (${Date.now() - listStarted}ms): ${causeExcerpt(listed)}`],
    };
  }
  const probeCount = countProbesInListing(listed);
  if (probeCount === 0) {
    return {
      ok: false, command, stdout: listed, retryable: true,
      message: NO_PROBE_MESSAGE,
      details: [...headDetails, `pyocd list returned 0 probes (${Date.now() - listStarted}ms): ${causeExcerpt(listed)}`],
    };
  }
  if (probeCount > 1) {
    return {
      ok: false, command, stdout: listed, retryable: false,
      message: `${MULTI_PROBE_MESSAGE} (${probeCount} probes)`,
      details: [...headDetails, `pyocd list returned ${probeCount} probes (${Date.now() - listStarted}ms): ${causeExcerpt(listed)}`],
    };
  }
  const started = Date.now();
  let out: { exitCode: number; stdout: string; stderr: string; timedOut?: boolean; aborted?: boolean };
  try {
    out = await spawn(resolved.cli, buildPyocdArgs(mcu, settings, req), FLASH_TIMEOUT_MS);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false, command, retryable: false,
      message: `pyocd spawn failed: ${detail}`,
      details: [...headDetails, `spawn error after ${Date.now() - started}ms: ${detail}`],
    };
  }
  const elapsedMs = Date.now() - started;
  const combined = `${out.stdout}\n${out.stderr}`;
  const tailDetails = [
    ...headDetails,
    `exit=${out.exitCode} elapsed=${elapsedMs}ms outBytes=${combined.length}`,
  ];
  if (out.timedOut === true) {
    return {
      ok: false, command, stdout: combined, retryable: true,
      message: `pyocd load が ${FLASH_TIMEOUT_MS}ms 以内に完了しませんでした。`
        + "ST-LINK の接続や電源を確認して再試行してください。",
      details: [...tailDetails, "timedOut=true"],
    };
  }
  if (out.exitCode === 0) {
    return { ok: true, command, stdout: combined, message: "書き込み + 検証 OK", details: tailDetails };
  }
  if (isProbeBusyOutput(combined)) {
    return {
      ok: false, command, stdout: combined, retryable: false,
      message: PROBE_BUSY_MESSAGE,
      details: [...tailDetails, `cause: ${causeExcerpt(combined)}`],
    };
  }
  if (isProbeNotFound(combined)) {
    return {
      ok: false, command, stdout: combined, retryable: true,
      message: `プローブ未検出 — ST-LINK接続・udevを確認し1回再試行してください。原因: ${causeExcerpt(combined)}`,
      details: tailDetails,
    };
  }
  return {
    ok: false, command, stdout: combined,
    message: `書き込み失敗 (exit ${out.exitCode})。原因: ${causeExcerpt(combined)}`,
    details: tailDetails,
  };
}
