// pyOCD flash transport: argv shape, the same safety rails as the
// CubeProgrammer path (confirmless refused, verify+reset implicit, one retry).
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setVenvDir } from "../src/env/venv.js";
import { stubCliOnPath } from "./helpers/stub-cli.js";
import { DEFAULT_FLASH_SETTINGS, type FlashSettings } from "../src/flash/backend.js";
import {
  MULTI_PROBE_MESSAGE,
  buildPyocdArgs,
  buildPyocdCommand,
  connectModeOf,
  countProbesInListing,
  isElf,
  resolvePyocdPath,
  runPyocdFlash,
} from "../src/flash/pyocd.js";

const ELF = "build-ext/firmware.elf";
const MCU = "STM32G474RETx";

describe("pyocd flash command shape", () => {
  it("loads the ELF for the resolved target under reset, verify implicit", () => {
    const args = buildPyocdArgs(MCU, DEFAULT_FLASH_SETTINGS, { elfPath: ELF, confirmed: true });
    expect(args).toEqual([
      "load", "--target", "stm32g474retx", "--format", "elf",
      "--connect", "under-reset", ELF,
    ]);
  });
  it("normalises the MCU to a pyocd target id", () => {
    expect(buildPyocdArgs("STM32F407VGx", DEFAULT_FLASH_SETTINGS, { elfPath: ELF, confirmed: true })[2])
      .toBe("stm32f407vgx");
  });
  it("verify is always on: no --no-verify escape hatch is emitted", () => {
    const args = buildPyocdArgs(MCU, DEFAULT_FLASH_SETTINGS,
      { elfPath: ELF, confirmed: true, verify: false });
    expect(args.join(" ")).not.toContain("--no-verify");
  });
  it("reset runs after programming unless the user asked for none", () => {
    const kept = buildPyocdArgs(MCU, DEFAULT_FLASH_SETTINGS, { elfPath: ELF, confirmed: true });
    expect(kept).not.toContain("--no-reset");
    const none: FlashSettings = { ...DEFAULT_FLASH_SETTINGS, resetMode: "none" };
    expect(buildPyocdArgs(MCU, none, { elfPath: ELF, confirmed: true }))
      .toContain("--no-reset");
  });
  it("passes -O reset_type for software/hardware/core reset modes", () => {
    expect(buildPyocdArgs(MCU, { ...DEFAULT_FLASH_SETTINGS, resetMode: "software-reset" }, { elfPath: ELF, confirmed: true }))
      .toContain("reset_type=sw_sysresetreq");
    expect(buildPyocdArgs(MCU, { ...DEFAULT_FLASH_SETTINGS, resetMode: "hardware-reset" }, { elfPath: ELF, confirmed: true }))
      .toContain("reset_type=hw");
    expect(buildPyocdArgs(MCU, { ...DEFAULT_FLASH_SETTINGS, resetMode: "core-reset" }, { elfPath: ELF, confirmed: true }))
      .toContain("reset_type=sw_core");
  });
  it("maps reset modes onto pyocd connect modes", () => {
    expect(connectModeOf("connect-under-reset")).toBe("under-reset");
    expect(connectModeOf("core-reset")).toBe("halt");
    expect(connectModeOf("software-reset")).toBe("halt");
  });
  it("renders a one-line command for the log (default and resolved cli)", () => {
    expect(buildPyocdCommand(MCU, DEFAULT_FLASH_SETTINGS, { elfPath: ELF, confirmed: true }))
      .toBe(`pyocd load --target stm32g474retx --format elf --connect under-reset ${ELF}`);
    expect(buildPyocdCommand(MCU, DEFAULT_FLASH_SETTINGS, { elfPath: ELF, confirmed: true }, "/opt/venv/bin/pyocd"))
      .toBe(`/opt/venv/bin/pyocd load --target stm32g474retx --format elf --connect under-reset ${ELF}`);
  });
  it("counts probe rows in pyocd list output", () => {
    expect(countProbesInListing("No available debug probes are connected")).toBe(0);
    expect(countProbesInListing("  #  Probe   Unique ID   Target\n  0  STLink  37FF…  n/a")).toBe(1);
    expect(countProbesInListing("  0  STLink  AAA  n/a\n  1  JLink  BBB  n/a")).toBe(2);
  });
});

describe("pyocd flash safety rails", () => {
  let restorePath: (() => void) | undefined;
  let existingElf: string;
  beforeEach(() => {
    restorePath = stubCliOnPath("pyocd");
    const dir = mkdtempSync(join(tmpdir(), "stm32ext-pyocd-elf-"));
    existingElf = join(dir, "firmware.elf");
    writeFileSync(existingElf, "ELF");
  });
  afterEach(() => {
    restorePath?.();
    restorePath = undefined;
  });
  it("refuses a confirmless flash", async () => {
    const res = await runPyocdFlash(MCU, DEFAULT_FLASH_SETTINGS, { elfPath: existingElf, confirmed: false });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/confirmation/i);
  });
  it("refuses a non-elf image", async () => {
    const res = await runPyocdFlash(MCU, DEFAULT_FLASH_SETTINGS,
      { elfPath: "firmware.bin", confirmed: true });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/\.elf/);
  });
  it("refuses a missing .elf file before spawning pyocd", async () => {
    const res = await runPyocdFlash(MCU, DEFAULT_FLASH_SETTINGS,
      { elfPath: "/no/such/missing.elf", confirmed: true },
      () => { throw new Error("must not spawn when ELF is missing"); });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/not found/i);
  });
  it("dry-run never spawns", async () => {
    const res = await runPyocdFlash(MCU, DEFAULT_FLASH_SETTINGS,
      { elfPath: ELF, confirmed: true, dryRun: true },
      () => { throw new Error("must not spawn in dry-run"); });
    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
  });
  it("asks for the probe list first, because `pyocd load` waits forever without one", async () => {
    const seen: string[][] = [];
    const res = await runPyocdFlash(MCU, DEFAULT_FLASH_SETTINGS, { elfPath: existingElf, confirmed: true },
      async (_cli, args) => {
        seen.push(args);
        return args[0] === "list"
          ? { exitCode: 0, stdout: "  #  Probe   Unique ID   Target\n  0  STLink  37FF…  n/a", stderr: "" }
          : { exitCode: 0, stdout: "Programmed OK", stderr: "" };
      });
    expect(res.ok).toBe(true);
    expect(seen.map((a) => a[0])).toEqual(["list", "load"]);
    expect(seen[0]?.slice(0, 2)).toEqual(["list", "-q"]);
    expect(res.command).toContain("pyocd");
  });
  it("refuses without programming when the listing shows no probe", async () => {
    const seen: string[][] = [];
    const res = await runPyocdFlash(MCU, DEFAULT_FLASH_SETTINGS,
      { elfPath: existingElf, confirmed: true },
      async (_cli, args) => {
        seen.push(args);
        return { exitCode: 0, stdout: "No available debug probes are connected", stderr: "" };
      });
    expect(res.ok).toBe(false);
    expect(res.retryable).toBe(true);
    expect(res.message).toMatch(/ST-LINK が見つかりません/);
    // `load` was never reached, so nothing was erased or programmed.
    expect(seen.map((a) => a[0])).toEqual(["list"]);
  });
  it("refuses without programming when listing exits 0 with 0 probe rows", async () => {
    const seen: string[][] = [];
    const res = await runPyocdFlash(MCU, DEFAULT_FLASH_SETTINGS,
      { elfPath: existingElf, confirmed: true },
      async (_cli, args) => {
        seen.push(args);
        return { exitCode: 0, stdout: "", stderr: "" };
      });
    expect(res.ok).toBe(false);
    expect(res.retryable).toBe(true);
    expect(seen.map((a) => a[0])).toEqual(["list"]);
  });
  it("refuses without programming when multiple probes are connected", async () => {
    const seen: string[][] = [];
    const res = await runPyocdFlash(MCU, DEFAULT_FLASH_SETTINGS,
      { elfPath: existingElf, confirmed: true },
      async (_cli, args) => {
        seen.push(args);
        return {
          exitCode: 0,
          stdout: "  #  Probe   Unique ID   Target\n  0  STLink  AAA  n/a\n  1  STLink  BBB  n/a",
          stderr: "",
        };
      });
    expect(res.ok).toBe(false);
    expect(res.retryable).toBe(false);
    expect(res.message).toContain(MULTI_PROBE_MESSAGE);
    expect(seen.map((a) => a[0])).toEqual(["list"]);
  });
  it("probe-not-found is retryable and never auto-retried", async () => {
    const res = await runPyocdFlash(MCU, DEFAULT_FLASH_SETTINGS,
      { elfPath: existingElf, confirmed: true },
      async (_cli, args) => (args[0] === "list"
        ? { exitCode: 0, stdout: "  0  STLink  37FF…  n/a", stderr: "" }
        : { exitCode: 1, stdout: "No ST-LINK found", stderr: "" }));
    expect(res.retryable).toBe(true);
    expect(res.message).toMatch(/再試行/);
  });
  it("reports the CLI cause on a generic failure", async () => {
    const res = await runPyocdFlash(MCU, DEFAULT_FLASH_SETTINGS,
      { elfPath: existingElf, confirmed: true },
      async (_cli, args) => (args[0] === "list"
        ? { exitCode: 0, stdout: "  0  STLink  37FF…  n/a", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "Erase failed: sector 3" }));
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/Erase failed/);
  });
  it("treats a hung listing as retryable rather than waiting on it", async () => {
    const res = await runPyocdFlash(MCU, DEFAULT_FLASH_SETTINGS,
      { elfPath: existingElf, confirmed: true },
      async () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: true }));
    expect(res.ok).toBe(false);
    expect(res.retryable).toBe(true);
    expect(res.message).toMatch(/応答しませんでした/);
  });
});

describe("flash helpers", () => {
  it.skipIf(!resolvePyocdPath("").found)("finds pyocd when it is installed", () => {
    expect(resolvePyocdPath("").cli).toMatch(/pyocd/);
    expect(resolvePyocdPath("").found).toBe(true);
  });
  it("searches the setup venv, where autoSetup actually installs pyocd", () => {
    // A name nothing else can satisfy. The lookup searches PATH, then
    // ~/.local/bin, then the venv, and stops at the first hit — so asserting on
    // "pyocd" only proved anything on a machine without one in ~/.local/bin.
    // On a machine that HAS pyocd there (the common `pip install --user pyocd`
    // layout) the search stopped before the venv and this test failed while the
    // behaviour it guards was intact. The name is irrelevant to the binding
    // under test: resolvePyocdPath hands whatever it is given to resolveTool.
    const venvOnlyTool = "stm32ext-venv-only-pyocd";
    const dir = mkdtempSync(join(tmpdir(), "stm32ext-venv-pyo-"));
    writeFileSync(join(dir, "pyvenv.cfg"), "");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, venvOnlyTool), "", { mode: 0o755 });
    setVenvDir(dir);
    try {
      const resolved = resolvePyocdPath(venvOnlyTool);
      expect(resolved.searched).toContain(join(bin, venvOnlyTool));
      expect(resolved.found).toBe(true);
      // ...and the venv hit is the one returned, not something earlier.
      expect(resolved.cli).toBe(join(bin, venvOnlyTool));
    } finally {
      setVenvDir(undefined);
    }
  });
  it("only accepts a real .elf path", () => {
    const dir = mkdtempSync(join(tmpdir(), "stm32ext-elf-"));
    const elf = join(dir, "unit_omni3.elf");
    writeFileSync(elf, "");
    expect(isElf(elf)).toBe(true);
    expect(isElf(join(dir, "firmware.bin"))).toBe(false);
    expect(isElf(join(dir, "absent.elf"))).toBe(false);
  });
});
