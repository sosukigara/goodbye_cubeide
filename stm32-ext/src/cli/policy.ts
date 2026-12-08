// CLI write-confirmation gate and audit trail for `stm32 set`.
//
// The policy itself lives in ../live/allowlist.js: `decideWrite` is the ONLY
// write-policy authority and this module never reimplements it. The CLI's job
// is narrower — supply `confirmed` honestly (TTY prompt or --yes), surface
// the motor-drive warning, and record the audit line.
//
// Pure and vscode-free: every side effect (prompt, stderr, file append) is
// injected, so unit tests drive every branch without a TTY or filesystem.

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  decideWrite,
  isMotorDrivePath,
  MOTOR_DRIVE_WARNING,
  type WriteRequest,
  type WriteVerdict,
} from "../live/allowlist.js";

/** Keep the last N audit lines; the log must not grow without bound. */
export const MAX_AUDIT_LINES = 5000;

interface AuditStatCache {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly lines: number;
}

const auditCache = new Map<string, AuditStatCache>();
const MAX_AUDIT_CACHE_ENTRIES = 16;

function setAuditCache(file: string, entry: AuditStatCache): void {
  if (auditCache.size >= MAX_AUDIT_CACHE_ENTRIES && !auditCache.has(file)) {
    const oldest = auditCache.keys().next().value;
    if (oldest !== undefined) {
      auditCache.delete(oldest);
    }
  }
  auditCache.set(file, entry);
}

/** Strip CR/LF and ASCII control characters so audit records stay strictly single-line. */
export function sanitizeAuditLine(text: string): string {
  return text.replace(/[\r\n\x00-\x1f\x7f]+/g, " ");
}

/** Directory the CLI may write to. Respects XDG_STATE_HOME when set and non-blank. */
export function defaultAuditDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const xdg = env["XDG_STATE_HOME"];
  if (xdg !== undefined && xdg.trim() !== "") {
    return join(xdg, "stm32-cli");
  }
  return join(home, ".local", "state", "stm32-cli");
}

export function defaultAuditFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return join(defaultAuditDir(env, home), "audit.log");
}

/** Parse a `0x...` address for the extent base; undefined when unparseable. */
function parseAddressBase(addressHex: string): number | undefined {
  if (!/^0x[0-9a-fA-F]+$/.test(addressHex)) {
    return undefined;
  }
  const n = Number.parseInt(addressHex, 16);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Build the `decideWrite` input for one write. The extent is the symbol's OWN
 * byte span `[address, address+size)` — the host declares what it resolved
 * and the check refuses anything that does not fit its own claim.
 *
 * The raw value TEXT is passed through for audit purposes only; it is never
 * parsed, range-checked, or pre-validated here (parse authority is
 * worker-only). An unparseable address maps to base 0 — `decideWrite` refuses
 * it with the unresolvable-address reason before the extent is ever consulted,
 * so this never throws.
 */
export function buildWriteInput(
  name: string,
  addressHex: string,
  size: number,
  rawValueText: string,
  confirmed: boolean,
): { req: WriteRequest; extent: { base: number; size: number } } {
  return {
    req: { target: { name, address: addressHex, size }, value: rawValueText, confirmed },
    extent: { base: parseAddressBase(addressHex) ?? 0, size },
  };
}

/**
 * Append one audit line to `file`, trimming to the last MAX_AUDIT_LINES.
 * Exported so tests can point it at a temp dir instead of the real log.
 */
export function appendAuditToFile(line: string, file: string): void {
  const cleanLine = sanitizeAuditLine(line);
  const entryBuf = Buffer.from(cleanLine + "\n", "utf8");
  const addedLines = 1;

  let beforeStat: ReturnType<typeof statSync> | undefined;
  try {
    beforeStat = statSync(file);
  } catch {
    beforeStat = undefined;
  }

  if (beforeStat === undefined) {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, entryBuf);
    if (addedLines <= MAX_AUDIT_LINES) {
      const after = statSync(file);
      setAuditCache(file, { ino: after.ino, size: after.size, mtimeMs: after.mtimeMs, lines: addedLines });
      return;
    }
  } else {
    const cached = auditCache.get(file);
    appendFileSync(file, entryBuf);
    if (
      cached !== undefined
      && cached.ino === beforeStat.ino
      && cached.size === beforeStat.size
      && cached.mtimeMs === beforeStat.mtimeMs
      && cached.lines + addedLines <= MAX_AUDIT_LINES
    ) {
      const after = statSync(file);
      setAuditCache(file, {
        ino: after.ino,
        size: after.size,
        mtimeMs: after.mtimeMs,
        lines: cached.lines + addedLines,
      });
      return;
    }
  }

  // Slow path: cache miss or truncation boundary reached. Scan raw bytes from
  // the end to avoid splitting the entire file into JS strings.
  const buf = readFileSync(file);
  const end = buf.length > 0 && buf[buf.length - 1] === 0x0a ? buf.length - 1 : buf.length;
  let seenNewlines = 0;
  let trimStart = -1;
  for (let i = end - 1; i >= 0; i--) {
    if (buf[i] === 0x0a) {
      seenNewlines++;
      if (seenNewlines === MAX_AUDIT_LINES) {
        trimStart = i + 1;
        break;
      }
    }
  }
  if (trimStart >= 0) {
    const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpFile, buf.subarray(trimStart));
    renameSync(tmpFile, file);
    const after = statSync(file);
    setAuditCache(file, { ino: after.ino, size: after.size, mtimeMs: after.mtimeMs, lines: MAX_AUDIT_LINES });
  } else {
    const totalLines = buf.length === 0 ? 0 : seenNewlines + 1;
    const after = statSync(file);
    setAuditCache(file, { ino: after.ino, size: after.size, mtimeMs: after.mtimeMs, lines: totalLines });
  }
}

/** Default TTY prompt: `y/N`, default N. Writes to stderr: stdout is
 * reserved for the single-JSON-object contract, so a prompt on stdout would
 * corrupt the machine-readable reply. Only used on a real TTY. */
function defaultPrompt(question: string): Promise<string> {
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

export interface PolicyDeps {
  /** True when stdin is a TTY. Defaults to `process.stdin.isTTY`. */
  readonly isTTY?: boolean | undefined;
  /** Ask the user; resolves with the raw answer. Defaults to node:readline. */
  readonly prompt?: ((question: string) => Promise<string>) | undefined;
  /** Stderr sink. Defaults to `process.stderr.write`. */
  readonly stderr?: ((text: string) => void) | undefined;
  /** Audit-file appender. Defaults to the real `~/.local/state/stm32-cli/audit.log`. */
  readonly appendAudit?: ((line: string) => void) | undefined;
  /** Stamp factory. Defaults to `new Date().toISOString()`. */
  readonly stamp?: (() => string) | undefined;
}

export interface GateOptions {
  /** `--yes`: skip the prompt. Never defaults to true. */
  readonly yes: boolean;
}

function answerIsYes(answer: string): boolean {
  const t = answer.trim().toLowerCase();
  return t === "y" || t === "yes";
}

/**
 * Run the confirmation gate for one write and return `decideWrite`'s verdict.
 *
 * - `--yes` supplies `confirmed: true` without prompting.
 * - On a TTY without `--yes`, prompt `y/N` (default N).
 * - On a non-TTY without `--yes` (piped stdin), refuse — never prompt.
 * - A motor/drive/current name emits MOTOR_DRIVE_WARNING to stderr even when
 *   `--yes` was passed.
 * - The audit line goes to stderr AND the audit log; an append failure never
 *   fails the command.
 */
export async function gateWrite(
  name: string,
  addressHex: string,
  size: number,
  rawValueText: string,
  options: GateOptions,
  deps?: PolicyDeps | undefined,
): Promise<WriteVerdict> {
  const isTTY = deps?.isTTY ?? (process.stdin.isTTY === true);
  const prompt = deps?.prompt ?? defaultPrompt;
  const toStderr = deps?.stderr ?? ((text: string) => { process.stderr.write(text); });
  const appendAudit = deps?.appendAudit ?? ((line: string) => appendAuditToFile(line, defaultAuditFile()));
  const stamp = (deps?.stamp ?? (() => new Date().toISOString()))();

  let confirmed = options.yes;
  if (!options.yes && isTTY) {
    let answer = "";
    try {
      answer = await prompt(`Write ${name}@${addressHex} value=${rawValueText}? [y/N] `);
    } catch {
      answer = "";
    }
    confirmed = answerIsYes(answer);
  }

  const { req, extent } = buildWriteInput(name, addressHex, size, rawValueText, confirmed);
  const rawVerdict = decideWrite(req, extent, stamp);
  const safeAudit = sanitizeAuditLine(rawVerdict.audit);
  const verdict: WriteVerdict = rawVerdict.ok
    ? { ok: true, warning: rawVerdict.warning, audit: safeAudit }
    : { ok: false, reason: rawVerdict.reason, audit: safeAudit };

  // Motor warning even on the --yes path: a flag must not silence physics.
  if (isMotorDrivePath(name)) {
    toStderr(MOTOR_DRIVE_WARNING + "\n");
  }
  toStderr(verdict.audit + "\n");
  try {
    appendAudit(verdict.audit);
  } catch {
    // ponytail: audit is a record, not a gate; a full disk must not fail the write.
  }
  return verdict;
}
