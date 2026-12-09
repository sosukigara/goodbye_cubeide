import { accessSync, constants, existsSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Locate the compiled native Rust sidecar binary (`stm32-sidecar`) if present.
 *
 * Lookup order:
 *   1. `STM32_SIDECAR_BIN` environment override (useful in CI / custom builds)
 *   2. `<extensionRoot>/bin/stm32-sidecar(.exe)` derived from `scriptsDir`
 *
 * Returns `undefined` when no native binary is installed so callers fall back
 * transparently to the Python sidecar scripts.
 */
export function resolveRustSidecarBin(
  scriptsDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const override = env["STM32_SIDECAR_BIN"]?.trim();
  if (override && isExecutableFile(override, platform)) {
    return override;
  }
  if (!scriptsDir) {
    return undefined;
  }
  const exe = platform === "win32" ? "stm32-sidecar.exe" : "stm32-sidecar";
  const candidate = join(dirname(scriptsDir), "bin", exe);
  return isExecutableFile(candidate, platform) ? candidate : undefined;
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  if (!existsSync(path)) {
    return false;
  }
  if (platform === "win32") {
    return true;
  }
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface SidecarInvocation {
  readonly command: string;
  readonly args: string[];
  readonly backend: "rust" | "python";
}

export function buildResolveInvocation(
  scriptsDir: string,
  pythonBin: string,
  elfPath: string,
  extraArgs: readonly string[],
  rustBin?: string,
): SidecarInvocation {
  const bin = rustBin ?? resolveRustSidecarBin(scriptsDir);
  if (bin !== undefined) {
    return {
      command: bin,
      args: ["resolve", elfPath, ...extraArgs, "--json"],
      backend: "rust",
    };
  }
  return {
    command: pythonBin,
    args: [join(scriptsDir, "elf_resolve.py"), elfPath, ...extraArgs, "--json"],
    backend: "python",
  };
}

export function buildPollInvocation(
  scriptsDir: string,
  pythonBin: string,
  pollArgs: readonly string[],
  rustBin?: string,
): SidecarInvocation {
  const bin = rustBin ?? resolveRustSidecarBin(scriptsDir);
  if (bin !== undefined) {
    return {
      command: bin,
      args: ["poll", ...pollArgs],
      backend: "rust",
    };
  }
  return {
    command: pythonBin,
    args: [join(scriptsDir, "live_poll.py"), ...pollArgs],
    backend: "python",
  };
}
