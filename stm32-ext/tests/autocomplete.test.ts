import { describe, expect, it } from "vitest";
import { Script } from "node:vm";
import {
  AUTOCOMPLETE_JS,
  isValidMcuAddress,
  normalizeExpressionPath,
  paginateArrayItems,
  suggestExpressions,
  type AutocompleteEntry,
} from "../src/live/autocomplete.js";

const SAMPLE_ENTRIES: readonly AutocompleteEntry[] = [
  { path: "motor", type: "MotorCtrl", kind: "struct", address: "0x20000100", isGroup: true },
  { path: "motor.pid", type: "PidState", kind: "struct", address: "0x20000100", isGroup: true },
  { path: "motor.pid.kp", type: "float", kind: "float", address: "0x20000100", isGroup: false },
  { path: "motor.pid.ki", type: "float", kind: "float", address: "0x20000104", isGroup: false },
  { path: "motor.pid.kd", type: "float", kind: "float", address: "0x20000108", isGroup: false },
  { path: "motor.rpm", type: "int32_t", kind: "scalar", address: "0x2000010c", isGroup: false },
  { path: "motor.flags", type: "uint8_t:3", kind: "bitfield", address: "0x20000110", isGroup: false },
  { path: "motors", type: "MotorCtrl[2]", kind: "array", address: "0x20000200", isGroup: true },
  { path: "motors[0]", type: "MotorCtrl", kind: "struct", address: "0x20000200", isGroup: true },
  { path: "motors[0].rpm", type: "int32_t", kind: "scalar", address: "0x2000020c", isGroup: false },
  { path: "motors[0].current", type: "float", kind: "float", address: "0x20000210", isGroup: false },
  { path: "p_motor", type: "MotorCtrl*", kind: "struct", address: "0x20000300", isGroup: true },
  { path: "p_motor.rpm", type: "int32_t", kind: "scalar", address: "0x2000030c", isGroup: false },
  { path: "p_motor.speed_ref", type: "float", kind: "float", address: "0x20000310", isGroup: false },
  { path: "sys_tick", type: "uint32_t", kind: "scalar", address: "0x20000004", isGroup: false },
];

describe("DWARF predictive autocomplete", () => {
  it("ranks prefix matches with top-level structs first", () => {
    const res = suggestExpressions("mot", SAMPLE_ENTRIES);
    expect(res.length).toBeGreaterThan(0);
    expect(res[0]?.path).toBe("motor");
    expect(res.some((r) => r.path === "motors")).toBe(true);
  });

  it("suggests immediate struct members after dot", () => {
    const res = suggestExpressions("motor.", SAMPLE_ENTRIES);
    expect(res.map((r) => r.label)).toEqual(["pid", "flags", "rpm"]);
    expect(res.every((r) => !r.label.includes("."))).toBe(true);
  });

  it("suggests nested struct members after chained dots", () => {
    const res = suggestExpressions("motor.pid.", SAMPLE_ENTRIES);
    expect(res.map((r) => r.insertText).sort()).toEqual(["motor.pid.kd", "motor.pid.ki", "motor.pid.kp"]);
    const filtered = suggestExpressions("motor.pid.k", SAMPLE_ENTRIES);
    expect(filtered.length).toBe(3);
  });

  it("supports pointer arrow syntax (`p_motor->`) and preserves arrow in insertText", () => {
    expect(normalizeExpressionPath("p_motor->speed_ref")).toBe("p_motor.speed_ref");
    const res = suggestExpressions("p_motor->", SAMPLE_ENTRIES);
    expect(res.map((r) => r.insertText).sort()).toEqual(["p_motor->rpm", "p_motor->speed_ref"]);
    const filtered = suggestExpressions("p_motor->sp", SAMPLE_ENTRIES);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.insertText).toBe("p_motor->speed_ref");
  });

  it("supports array element member completion (`motors[0].`)", () => {
    const res = suggestExpressions("motors[0].", SAMPLE_ENTRIES);
    expect(res.map((r) => r.insertText).sort()).toEqual(["motors[0].current", "motors[0].rpm"]);
  });

  it("validates MCU address ranges safely", () => {
    expect(isValidMcuAddress("0x00000000")).toBe(false);
    expect(isValidMcuAddress("0x00000004")).toBe(false);
    expect(isValidMcuAddress("not-hex")).toBe(false);
    expect(isValidMcuAddress("0x20000100")).toBe(true); // SRAM
    expect(isValidMcuAddress("0x08001234")).toBe(true); // Flash
    expect(isValidMcuAddress("0x40020000")).toBe(true); // Peripheral
    expect(isValidMcuAddress("0xE000ED00")).toBe(true); // SCB
  });

  it("paginates arrays above 32 elements into 16-element chunks", () => {
    const small = paginateArrayItems(Array.from({ length: 12 }, (_, i) => i));
    expect(small.chunked).toBe(false);

    const large = paginateArrayItems(Array.from({ length: 40 }, (_, i) => i));
    expect(large.chunked).toBe(true);
    if (large.chunked) {
      expect(large.chunks.map((c) => c.label)).toEqual(["[0..15]", "[16..31]", "[32..39]"]);
      expect(large.chunks[0]?.items).toHaveLength(16);
      expect(large.chunks[2]?.items).toHaveLength(8);
    }
  });

  it("inlined AUTOCOMPLETE_JS compiles cleanly and matches TS behavior", () => {
    expect(AUTOCOMPLETE_JS).not.toContain("`");
    expect(AUTOCOMPLETE_JS).not.toContain("</script");
    const sandbox: Record<string, unknown> = {};
    new Script(AUTOCOMPLETE_JS).runInNewContext(sandbox);
    const acSuggest = sandbox["acSuggest"] as (q: string, e: readonly AutocompleteEntry[], l?: number) => { insertText: string }[];
    const acValid = sandbox["acIsValidMcuAddress"] as (a: string) => boolean;
    expect(acSuggest("p_motor->rp", SAMPLE_ENTRIES).map((x) => x.insertText)).toEqual(["p_motor->rpm"]);
    expect(acSuggest("p_motor->r", SAMPLE_ENTRIES)[0]?.insertText).toBe("p_motor->rpm");
    expect(acSuggest("motors[0].c", SAMPLE_ENTRIES).map((x) => x.insertText)).toEqual(["motors[0].current"]);
    expect(acValid("0x20000100")).toBe(true);
    expect(acValid("0x00000000")).toBe(false);
  });
});
