// todo4: process spawn helper, isolated so unit tests can inject a fake.
//
// The optional timeout exists because `pyocd load` prints
// "Waiting for a debug probe to be connected..." and blocks forever when no
// probe is attached. Without a bound here, the flash button sits dead until the
// caller's own timeout (20 minutes) expires.
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const TRUNCATION_NOTICE = "\n...[output truncated]";
const CLOSE_GRACE_MS = 200;

export interface SpawnResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** True when the process was killed because it outlived `timeoutMs`. */
  readonly timedOut?: boolean;
  /** True when the process was killed via an AbortSignal. */
  readonly aborted?: boolean;
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) {
    try {
      child.kill("SIGKILL");
    } catch {
      // process already exited or cannot be signaled
    }
    return;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        shell: false,
        stdio: "ignore",
      });
      killer.unref();
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // process already exited or cannot be signaled
    }
  }
}

export function spawnCli(
  cli: string,
  args: string[],
  timeoutMs?: number,
  signal?: AbortSignal,
  maxOutputBytes: number = MAX_OUTPUT_BYTES,
): Promise<SpawnResult> {
  if (signal?.aborted) {
    return Promise.resolve({
      exitCode: 1,
      stdout: "",
      stderr: "",
      aborted: true,
    });
  }

  return new Promise<SpawnResult>((resolve, reject) => {
    const child = spawn(cli, args, {
      shell: false,
      detached: process.platform !== "win32",
    });

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let closeGraceTimer: ReturnType<typeof setTimeout> | undefined;

    const onAbort = (): void => {
      aborted = true;
      killProcessTree(child);
    };

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (closeGraceTimer !== undefined) {
        clearTimeout(closeGraceTimer);
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (code: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (!stdoutTruncated) {
        stdout += stdoutDecoder.end();
      }
      if (!stderrTruncated) {
        stderr += stderrDecoder.end();
      }
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        ...(timedOut ? { timedOut: true } : {}),
        ...(aborted ? { aborted: true } : {}),
      });
    };

    const timer = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, timeoutMs)
      : undefined;
    if (timer !== undefined && typeof timer.unref === "function") {
      timer.unref();
    }

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (d: Buffer) => {
      if (stdoutTruncated) {
        return;
      }
      if (stdoutBytes + d.length > maxOutputBytes) {
        const remaining = Math.max(0, maxOutputBytes - stdoutBytes);
        if (remaining > 0) {
          stdout += stdoutDecoder.write(d.subarray(0, remaining));
        }
        stdout += stdoutDecoder.end() + TRUNCATION_NOTICE;
        stdoutBytes = maxOutputBytes;
        stdoutTruncated = true;
        return;
      }
      stdoutBytes += d.length;
      stdout += stdoutDecoder.write(d);
    });

    child.stderr?.on("data", (d: Buffer) => {
      if (stderrTruncated) {
        return;
      }
      if (stderrBytes + d.length > maxOutputBytes) {
        const remaining = Math.max(0, maxOutputBytes - stderrBytes);
        if (remaining > 0) {
          stderr += stderrDecoder.write(d.subarray(0, remaining));
        }
        stderr += stderrDecoder.end() + TRUNCATION_NOTICE;
        stderrBytes = maxOutputBytes;
        stderrTruncated = true;
        return;
      }
      stderrBytes += d.length;
      stderr += stderrDecoder.write(d);
    });

    child.on("error", (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("exit", (code: number | null) => {
      if (!settled && (timedOut || aborted)) {
        closeGraceTimer = setTimeout(() => finish(code), CLOSE_GRACE_MS);
        if (typeof closeGraceTimer.unref === "function") {
          closeGraceTimer.unref();
        }
      }
    });

    child.on("close", (code: number | null) => {
      finish(code);
    });
  });
}
