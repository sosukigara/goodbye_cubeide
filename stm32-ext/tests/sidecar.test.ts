import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import {
  buildPollInvocation,
  buildResolveInvocation,
  resolveRustSidecarBin,
} from "../src/live/sidecar.js";

const here = dirname(fileURLToPath(import.meta.url));
const scriptsDir = join(here, "..", "scripts");

describe("Rust native sidecar dispatcher", () => {
  it("dispatches to Rust binary when provided and falls back to Python when absent", () => {
    const rustRes = buildResolveInvocation(
      scriptsDir,
      "python3",
      "/fw/app.elf",
      ["--all-members", "--catalog"],
      "/opt/stm32-sidecar",
    );
    expect(rustRes).toEqual({
      command: "/opt/stm32-sidecar",
      args: ["resolve", "/fw/app.elf", "--all-members", "--catalog", "--json"],
      backend: "rust",
    });

    const pyRes = buildResolveInvocation(
      "/nonexistent/scripts",
      "python3",
      "/fw/app.elf",
      ["--all-members"],
    );
    expect(pyRes.backend).toBe("python");
    expect(pyRes.command).toBe("python3");
    expect(pyRes.args[0]).toContain("elf_resolve.py");

    const rustPoll = buildPollInvocation(
      scriptsDir,
      "python3",
      ["--resolution", "r.json", "--out", "o.csv", "--hz", "100"],
      "/opt/stm32-sidecar",
    );
    expect(rustPoll).toEqual({
      command: "/opt/stm32-sidecar",
      args: ["poll", "--resolution", "r.json", "--out", "o.csv", "--hz", "100"],
      backend: "rust",
    });

    const pyPoll = buildPollInvocation(
      "/nonexistent/scripts",
      "python3",
      ["--resolution", "r.json"],
    );
    expect(pyPoll.backend).toBe("python");
    expect(pyPoll.command).toBe("python3");
    expect(pyPoll.args[0]).toContain("live_poll.py");
  });

  it("runs compiled stm32-sidecar poll --mock when binary is present", () => {
    const bin = resolveRustSidecarBin(scriptsDir);
    if (bin === undefined) {
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "stm32-rust-poll-"));
    try {
      const resJson = join(dir, "res.json");
      const csvOut = join(dir, "out.csv");
      writeFileSync(
        resJson,
        JSON.stringify({
          base: "0x20000000",
          size: 32,
          symbols: [{ name: "g_counter", address: "0x20000000", size: 4 }],
        }),
      );
      execFileSync(bin, [
        "poll",
        "--resolution", resJson,
        "--out", csvOut,
        "--hz", "100",
        "--seconds", "0.06",
        "--mock",
      ]);
      const lines = readFileSync(csvOut, "utf8").trim().split("\n");
      expect(lines[0]).toBe("timestamp,address,name,value");
      expect(lines.length).toBeGreaterThanOrEqual(4);
      expect(lines[1]).toMatch(/^\d+\.\d+,0x20000000,g_counter,0x[0-9a-f]{8}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams zero-disk TSV over stdout and hot-reloads watchlist via stdin", async () => {
    const bin = resolveRustSidecarBin(scriptsDir);
    if (bin === undefined) {
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "stm32-rust-stream-"));
    try {
      const resJson = join(dir, "res.json");
      writeFileSync(
        resJson,
        JSON.stringify({
          base: "0x20000000",
          size: 32,
          symbols: [{ name: "g_init", address: "0x20000000", size: 4 }],
        }),
      );
      const out = await new Promise<string>((resolve, reject) => {
        const child = spawn(bin, [
          "poll",
          "--resolution", resJson,
          "--hz", "100",
          "--seconds", "0.25",
          "--stream",
          "--mock",
        ]);
        let stdout = "";
        let switched = false;
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          if (!switched && stdout.includes("\tg_init\t")) {
            switched = true;
            child.stdin.write(
              `${JSON.stringify({
                cmd: "watch",
                symbols: [{ name: "g_hot", address: "0x20000010", size: 4 }],
              })}\n`,
            );
          }
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve(stdout);
          else reject(new Error(`sidecar exited with code ${code}`));
        });
      });
      const lines = out.trim().split("\n");
      const initLines = lines.filter((l) => l.startsWith("S\t") && l.includes("\tg_init\t"));
      const hotLines = lines.filter((l) => l.startsWith("S\t") && l.includes("\tg_hot\t"));
      expect(initLines.length).toBeGreaterThanOrEqual(1);
      expect(hotLines.length).toBeGreaterThanOrEqual(1);
      expect(hotLines[0]).toMatch(/^S\t\d+\.\d+\t0x20000010\tg_hot\t0x[0-9a-f]{8}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
