import { describe, expect, it } from "vitest";
import {
  PROBE_BUSY_MESSAGE,
  buildResolutionJson,
  expandWatchNames,
  extraArgs,
  filterWatchedSymbols,
  hasWindow,
  isForeignSessionLock,
  isPidAlive,
  isProbeBusyOutput,
  isUsablePid,
  parseNewSampleLines,
  parseNmSymbol,
  parseNmSymbolSize,
  partitionOutOfWindowSymbols,
  readNewSamples,
  readSessionLock,
  removeWatchedNames,
  resolveWatchlist,
  targetOfMcu,
  writeSessionLock,
} from "../src/live/manager.js";
import { WatchBatcher } from "../src/live/watchBatch.js";
import type { ElfResolution } from "../src/live/elfResolver.js";

const RES: ElfResolution = {
  elf: "/fw/unit_omni3.elf",
  base: "0x200000bc",
  size: 936,
  end: "0x20000464",
  hasDebugInfo: true,
  backend: "pyelftools",
  symbols: [
    { name: "sys.loop_hz", address: "0x200000bc", offset: 0, size: 4, type: "uint32_t", kind: "scalar", signed: false },
    { name: "sys.uptime_ms", address: "0x200000ec", offset: 48, size: 4, type: "uint32_t", kind: "scalar", signed: false },
  ],
  unresolved: [],
};

describe("live session manager contracts", () => {
  it("targetOfMcu lowercases part numbers", () => {
    expect(targetOfMcu("STM32G474RETx")).toBe("stm32g474retx");
    expect(targetOfMcu("STM32F407VGx")).toBe("stm32f407vgx");
  });
  it("extraArgs renders --extra entries with the member width", () => {
    expect(extraArgs([{ name: "tuner_params", address: "0x20000008", size: 4 }]))
      .toEqual(["--extra=tuner_params=0x20000008:4"]);
    expect(extraArgs([])).toEqual([]);
  });
  it("buildResolutionJson carries only the watched leaves, with all fields", () => {
    const j = JSON.parse(buildResolutionJson(RES, [RES.symbols[0]!])) as {
      elf: string; symbols: { name: string; type: string; size: number }[];
    };
    expect(j.elf).toBe("/fw/unit_omni3.elf");
    expect(j.symbols).toHaveLength(1);
    expect(j.symbols[0]?.name).toBe(RES.symbols[0]?.name);
    expect(j.symbols[0]?.type).toBe(RES.symbols[0]?.type);
    expect(j.symbols[0]?.size).toBe(RES.symbols[0]?.size);
  });
  it("readNewSamples tails CSV rows incrementally", () => {
    const csv = "timestamp,address,name,value\nt1,0x1,a,0x2\nt2,0x3,b\n\nt3,0x4,c,0x5\n";
    const r1 = readNewSamples(csv, 0);
    expect(r1.samples.map((s) => s.name)).toEqual(["a", "c"]);
    expect(r1.nextLine).toBe(5);
    const r2 = readNewSamples(`${csv}t4,0x6,d,0x7\n`, r1.nextLine);
    expect(r2.samples.map((s) => s.name)).toEqual(["d"]);
    expect(r2.nextLine).toBe(6);
  });
  it("readNewSamples holds back a partial trailing line", () => {
    const r = readNewSamples("timestamp,address,name,value\nt1,0x1,a,0x2\nt2,0x3", 0);
    expect(r.samples.map((s) => s.name)).toEqual(["a"]);
    expect(r.nextLine).toBe(2);
    const r2 = readNewSamples("timestamp,address,name,value\nt1,0x1,a,0x2\nt2,0x3,b,0x4\n", r.nextLine);
    expect(r2.samples.map((s) => s.name)).toEqual(["b"]);
  });
  it("parseNmSymbol finds defined globals in REAL nm -S output", () => {
    // Captured from `arm-none-eabi-nm -S --defined-only` on a cortex-m4
    // object. `-S` puts a size on every defined symbol, so the four-field
    // form is the only one a real tool emits — and a parser written against
    // the three-field shape matched nothing, returning undefined for every
    // real ELF while this test stayed green on a fixture no tool produces.
    const nm = [
      "00000000 00000001 B bss_byte",
      "00000008 00000004 B bss_dword",
      "0000000c 00000010 B sized_arr",
      "00000000 00000014 T main",
      "         U puts",
    ].join("\n");
    expect(parseNmSymbol(nm, "bss_dword")).toBe("0x00000008");
    expect(parseNmSymbol(nm, "sized_arr")).toBe("0x0000000c");
    expect(parseNmSymbol(nm, "main")).toBe("0x00000000");
    // Undefined symbols are excluded by --defined-only, but a stray one in
    // the stream must still not be picked up.
    expect(parseNmSymbol(nm, "puts")).toBeUndefined();
    expect(parseNmSymbol(nm, "nope")).toBeUndefined();
  });

  it("parseNmSymbolSize also yields the width, for the write path", () => {
    const nm = "00000008 00000004 B bss_dword\n0000000c 00000010 B sized_arr\n";
    expect(parseNmSymbolSize(nm, "bss_dword")).toEqual({ address: "0x00000008", size: 4 });
    expect(parseNmSymbolSize(nm, "sized_arr")).toEqual({ address: "0x0000000c", size: 16 });
  });

  it("refuses a symbol whose width it cannot read, rather than guessing", () => {
    // Guessing a write width from the type letter would mean writing 1 byte
    // into a 4-byte variable, or 4 bytes over a 16-bit one. No width, no write.
    const nm = "20000008 D tuner_params\n";
    expect(parseNmSymbolSize(nm, "tuner_params")).toBeUndefined();
    // The address is still usable for watching, which needs no width.
    expect(parseNmSymbol(nm, "tuner_params")).toBe("0x20000008");
  });
  it("resolveWatchlist splits resolved/nm/unresolved", () => {    const r = resolveWatchlist(
      ["sys.loop_hz", "tuner_params", "ghost", "sys.loop_hz"],
      RES,
      (n) => (n === "tuner_params" ? "0x20000008" : undefined),
    );
    expect(r.extras).toEqual([{ name: "tuner_params", address: "0x20000008", size: 4 }]);
    expect(r.unresolved).toEqual(["ghost"]);
  });
  it("session lock round-trips, corrupt text yields undefined", () => {
    const s = writeSessionLock({ pid: 1234, project: "unit_omni3", started: "t" });
    expect(readSessionLock(s)).toEqual({ pid: 1234, project: "unit_omni3", started: "t" });
    expect(readSessionLock("garbage{")).toBeUndefined();
    expect(readSessionLock('{"pid":"x"}')).toBeUndefined();
  });
});

describe("a lock pid may never reach kill() as a process group", () => {
  // process.kill(0, SIGTERM) signals the extension host's OWN process group and
  // kill(-7) another one: a corrupt lock file used to be able to take VSCode
  // down. Every unusable pid must read as "no lock" at the parse choke point.
  const unusable = [0, -7, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60];
  for (const pid of unusable) {
    it(`pid ${String(pid)} parses as no lock`, () => {
      expect(isUsablePid(pid)).toBe(false);
      expect(readSessionLock(JSON.stringify({ pid, project: "x", started: "t" }))).toBeUndefined();
      expect(isPidAlive(pid)).toBe(false);
    });
  }
  it("keeps a real pid", () => {
    expect(isUsablePid(1234)).toBe(true);
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(0)).toBe(false);
  });
});

describe("own and foreign session locks are told apart", () => {
  const lock = { pid: 4242, project: "unit_omni3", started: "t" };
  const alive = (): boolean => true;
  it("our own sidecar pid is not a foreign session", () => {
    // The lock records the sidecar's pid; comparing against the host pid only
    // (the old force-take check) classified every own session as foreign.
    expect(isForeignSessionLock(lock, { childPid: 4242, hostPid: 999 }, alive)).toBe(false);
  });
  it("our own host pid is not a foreign session", () => {
    expect(isForeignSessionLock(lock, { childPid: undefined, hostPid: 4242 }, alive)).toBe(false);
  });
  it("a live other pid is a foreign session", () => {
    expect(isForeignSessionLock(lock, { childPid: 1, hostPid: 2 }, alive)).toBe(true);
  });
  it("a dead other pid is not a session at all", () => {
    expect(isForeignSessionLock(lock, { childPid: 1, hostPid: 2 }, () => false)).toBe(false);
  });
  it("no lock is not a foreign session", () => {
    expect(isForeignSessionLock(undefined, { childPid: 1, hostPid: 2 }, alive)).toBe(false);
  });
});

describe("probe-busy output", () => {
  it("is detected by its usb error text", () => {
    expect(isProbeBusyOutput("usb.core.USBError: [Errno 16] Resource busy")).toBe(true);
    expect(isProbeBusyOutput("all green")).toBe(false);
    expect(PROBE_BUSY_MESSAGE).toContain("⏹ 停止");
  });
});

const CATALOG_RES: ElfResolution = {
  elf: "/fw/naked.elf",
  base: "0x00000000",
  size: 0,
  end: "0x00000000",
  hasDebugInfo: true,
  backend: "pyelftools",
  symbols: [
    { name: "counter", address: "0x20000000", offset: 0, size: 4, type: "uint32_t", kind: "scalar", signed: false },
    { name: "flag", address: "0x20000010", offset: 0, size: 1, type: "bool", kind: "bool", signed: false },
  ],
  unresolved: [],
  tree: null,
};

describe("zero-window (catalog-only) resolution", () => {
  it("routes every watched symbol to extras with its real DWARF width", () => {
    expect(hasWindow(CATALOG_RES.base, CATALOG_RES.size)).toBe(false);
    const split = partitionOutOfWindowSymbols(CATALOG_RES.symbols, CATALOG_RES.base, CATALOG_RES.size);
    expect(split.inWindow).toEqual([]);
    expect(split.outOfWindowAsExtras).toEqual([
      { name: "counter", address: "0x20000000", size: 4 },
      { name: "flag", address: "0x20000010", size: 1 },
    ]);
    expect(extraArgs(split.outOfWindowAsExtras)).toEqual([
      "--extra=counter=0x20000000:4",
      "--extra=flag=0x20000010:1",
    ]);
  });
  it("writes a valid zero-window resolution JSON body", () => {
    const j = JSON.parse(buildResolutionJson(CATALOG_RES, [])) as Record<string, unknown>;
    expect(j["base"]).toBe("0x00000000");
    expect(j["size"]).toBe(0);
    expect(j["end"]).toBe("0x00000000");
    expect(j["symbols"]).toEqual([]);
    expect("tree" in j).toBe(false);
  });
  it("matches flat catalog names without a tree (no struct prefixes, no false empty)", () => {
    const filter = filterWatchedSymbols(CATALOG_RES, ["counter", "ghost"]);
    expect(filter.symbols.map((s) => s.name)).toEqual(["counter"]);
    expect(filter.unmatched).toEqual(["ghost"]);
  });
});

describe("expandWatchNames (struct add registers its leaves)", () => {
  const TREE_RES: ElfResolution = {
    ...RES,
    symbols: [
      { name: "debug.target_transform.vx", address: "0x200000bc", offset: 0, size: 4, type: "float", kind: "float", signed: false },
      { name: "debug.target_transform.vy", address: "0x200000c0", offset: 4, size: 4, type: "float", kind: "float", signed: false },
      { name: "sys.loop_hz", address: "0x200000ec", offset: 48, size: 4, type: "uint32_t", kind: "scalar", signed: false },
    ],
  };
  it("expands a struct group to its leaves", () => {
    expect(expandWatchNames(TREE_RES, ["debug.target_transform"]))
      .toEqual(["debug.target_transform.vx", "debug.target_transform.vy"]);
  });
  it("keeps exact leaves and unknown names untouched", () => {
    expect(expandWatchNames(TREE_RES, ["sys.loop_hz", "tuner_params"]))
      .toEqual(["sys.loop_hz", "tuner_params"]);
  });
  it("dedups overlapping group and leaf selections", () => {
    expect(expandWatchNames(TREE_RES, ["debug.target_transform", "debug.target_transform.vx"]))
      .toEqual(["debug.target_transform.vx", "debug.target_transform.vy"]);
  });
});

describe("normal-window resolution keeps the in-window/extras split", () => {
  it("partitions leaves against the DebugGlobal window", () => {
    expect(hasWindow(RES.base, RES.size)).toBe(true);
    const outOfWindow = {
      name: "robot.x", address: "0x20001000", offset: 0, size: 2, type: "int16_t", kind: "scalar", signed: true,
    } as const;
    const split = partitionOutOfWindowSymbols([...RES.symbols, outOfWindow], RES.base, RES.size);
    expect(split.inWindow.map((s) => s.name)).toEqual(["sys.loop_hz", "sys.uptime_ms"]);
    expect(split.outOfWindowAsExtras).toEqual([
      { name: "robot.x", address: "0x20001000", size: 2 },
    ]);
    const j = JSON.parse(buildResolutionJson(RES, split.inWindow)) as {
      base: string; size: number; end: string; symbols: { name: string }[];
    };
    expect(j.base).toBe(RES.base);
    expect(j.size).toBe(RES.size);
    expect(j.end).toBe(RES.end);
    expect(j.symbols.map((s) => s.name)).toEqual(["sys.loop_hz", "sys.uptime_ms"]);
  });
});

describe("parseNewSampleLines header filtering and empty-value rejection", () => {
  it("skips rotated CSV_HEADER rows and rejects empty values", () => {
    const chunk = [
      "timestamp,address,name,value",
      "t1,0x200000bc,sys.loop_hz,0x0000000a",
      "t2,0x200000bc,sys.loop_hz,",
      "timestamp,address,name,value",
      "t3,0x200000ec,sys.uptime_ms,0x00000001",
      "",
    ].join("\n");
    const parsed = parseNewSampleLines(chunk);
    expect(parsed.samples.map((s) => s.name)).toEqual(["sys.loop_hz", "sys.uptime_ms"]);
    expect(parsed.dataLines).toBe(3);
  });
});

describe("removeWatchedNames (struct-aware removal)", () => {
  const STRUCT_RES: ElfResolution = {
    ...RES,
    symbols: [
      { name: "motor[0].pwm", address: "0x200000bc", offset: 0, size: 4, type: "float", kind: "float", signed: true },
      { name: "motor[0].enable", address: "0x200000c0", offset: 4, size: 1, type: "bool", kind: "bool", signed: false },
      { name: "motor[1].pwm", address: "0x200000c4", offset: 8, size: 4, type: "float", kind: "float", signed: true },
      { name: "sys.loop_hz", address: "0x200000ec", offset: 48, size: 4, type: "uint32_t", kind: "scalar", signed: false },
    ],
  };

  it("removes all expanded leaves when removing a struct/array group", () => {
    const current = ["motor[0].pwm", "motor[0].enable", "motor[1].pwm", "sys.loop_hz"];
    expect(removeWatchedNames(current, STRUCT_RES, ["motor[0]"]))
      .toEqual(["motor[1].pwm", "sys.loop_hz"]);
    expect(removeWatchedNames(current, STRUCT_RES, ["motor"]))
      .toEqual(["sys.loop_hz"]);
  });

  it("expands a stored struct group into remaining siblings when removing one child leaf", () => {
    const current = ["motor[0]", "sys.loop_hz"];
    expect(removeWatchedNames(current, STRUCT_RES, ["motor[0].enable"]))
      .toEqual(["motor[0].pwm", "sys.loop_hz"]);
  });
});

describe("WatchBatcher hierarchy awareness", () => {
  it("parent struct add/remove supersedes earlier descendant intents in the same batch", () => {
    const flushed: { add: readonly string[]; remove: readonly string[] }[] = [];
    const batcher = new WatchBatcher({
      delayMs: 10,
      sink: (add, remove) => { flushed.push({ add, remove }); },
    });
    batcher.push("motor[0].pwm", true);
    batcher.push("motor[0].enable", true);
    batcher.push("motor[0]", false);
    batcher.flush();
    expect(flushed).toEqual([{ add: [], remove: ["motor[0]"] }]);

    batcher.push("motor.pwm", false);
    batcher.push("motor", true);
    batcher.flush();
    expect(flushed[1]).toEqual({ add: ["motor"], remove: [] });
    batcher.dispose();
  });
});
