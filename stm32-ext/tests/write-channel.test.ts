// Host side of the DebugGlobal write channel: request framing, result parsing
// and request/response correlation against the live sidecar.
import { describe, expect, it } from "vitest";
import {
  LineFramer,
  PendingWrites,
  WRITE_RESULT_PREFIX,
  buildWriteRequest,
  parseWriteResult,
} from "../src/live/writeChannel.js";

describe("write request framing", () => {
  it("carries id, address, size and the value verbatim", () => {
    const line = buildWriteRequest("w1", "0x200000bc", 4, "1287", "0x200000bc", 4);
    expect(JSON.parse(line)).toEqual({
      id: "w1", op: "write", address: "0x200000bc", size: 4, value: "1287",
      base: "0x200000bc", symbolSize: 4,
    });
  });
  it("forwards optional bitOffset/bitSize and kind when provided", () => {
    const bf = JSON.parse(buildWriteRequest(
      "w2", "0x200000bc", 4, "5", "0x200000bc", 4,
      { bitOffset: 3, bitSize: 4 },
    ));
    expect(bf).toEqual({
      id: "w2", op: "write", address: "0x200000bc", size: 4, value: "5",
      base: "0x200000bc", symbolSize: 4, bitOffset: 3, bitSize: 4,
    });
    const str = JSON.parse(buildWriteRequest(
      "w3", "0x200000c0", 16, "1234", "0x200000c0", 16,
      { kind: "string" },
    ));
    expect(str.kind).toBe("string");
  });
  it("sends a hex value through untouched for the sidecar to parse", () => {
    const parsed = JSON.parse(buildWriteRequest("w1", "0x200000bc", 4, "0xFF", "0x200000bc", 4));
    expect(parsed.value).toBe("0xFF");
    expect(parsed.base).toBe("0x200000bc");
    expect(parsed.symbolSize).toBe(4);
  });
  it("is exactly one line (the sidecar reads stdin line by line)", () => {
    expect(buildWriteRequest("w1", "0x200000bc", 4, "1", "0x200000bc", 4)).not.toContain("\n");
  });
});

describe("write result parsing", () => {
  it("reads a successful result with its readback", () => {
    const line = WRITE_RESULT_PREFIX + JSON.stringify({
      id: "w1", ok: true, address: "0x200000bc",
      value: "0x00000507", readback: "0x00000507",
    });
    expect(parseWriteResult(line)).toEqual({
      id: "w1", ok: true, address: "0x200000bc",
      value: "0x00000507", readback: "0x00000507",
      error: undefined, note: undefined,
    });
  });
  it("keeps the note when the firmware already rewrote the word", () => {
    const line = WRITE_RESULT_PREFIX + JSON.stringify({
      id: "w1", ok: true, value: "0x30000000", readback: "0x000002dd",
      note: "readback differs (firmware is rewriting this word)",
    });
    const r = parseWriteResult(line);
    expect(r?.ok).toBe(true);
    expect(r?.note).toMatch(/firmware is rewriting/);
  });
  it("reads a refusal reason", () => {
    const line = WRITE_RESULT_PREFIX + JSON.stringify({
      id: "w1", ok: false, error: "address 0x30000000+4 does not fit the declared symbol",
    });
    expect(parseWriteResult(line)).toMatchObject({ ok: false });
    expect(parseWriteResult(line)?.error).toMatch(/does not fit the declared symbol/);
  });
  it("ignores ordinary poll output", () => {
    expect(parseWriteResult("live_poll: 50 symbols @ 10Hz, no-halt")).toBeNull();
    expect(parseWriteResult("")).toBeNull();
  });
  it("ignores malformed or unidentifiable result lines", () => {
    expect(parseWriteResult(`${WRITE_RESULT_PREFIX}not json`)).toBeNull();
    expect(parseWriteResult(`${WRITE_RESULT_PREFIX}[]`)).toBeNull();
    expect(parseWriteResult(`${WRITE_RESULT_PREFIX}{"ok":true}`)).toBeNull();
    expect(parseWriteResult(`${WRITE_RESULT_PREFIX}{"id":"w1","ok":"yes"}`)).toBeNull();
  });
});

describe("request/response correlation", () => {
  it("delivers a result to the request that asked for it", async () => {
    const p = new PendingWrites(1000);
    const a = p.expect();
    const b = p.expect();
    expect(a.id).not.toBe(b.id);
    p.settle(`${WRITE_RESULT_PREFIX}{"id":"${b.id}","ok":true}`);
    expect((await b.done).ok).toBe(true);
    // the other request is still outstanding, not falsely completed
    let settled = false;
    void a.done.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
  });

  it("ignores a result whose id is not in flight", () => {
    const p = new PendingWrites(1000);
    p.expect();
    expect(p.settle(`${WRITE_RESULT_PREFIX}{"id":"w99","ok":true}`)).toBe(false);
  });

  it("gives up when the sidecar never answers", async () => {
    const p = new PendingWrites(20);
    const r = await p.expect().done;
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/did not answer/);
  });

  it("fails everything in flight when the session goes away", async () => {
    const p = new PendingWrites(10_000);
    const a = p.expect();
    const b = p.expect();
    p.abandon("session stopped");
    expect((await a.done).error).toBe("session stopped");
    expect((await b.done).error).toBe("session stopped");
  });
});

describe("LineFramer", () => {
  it("reassembles WRITE-RESULT lines split across Buffer chunks and multi-byte UTF-8", async () => {
    const framer = new LineFramer();
    const p = new PendingWrites(1000);
    const req = p.expect();
    const full = Buffer.from(
      `${WRITE_RESULT_PREFIX}{"id":"${req.id}","ok":false,"error":"エラー発生"}\r\n`,
      "utf8",
    );
    // Split right inside the multi-byte UTF-8 error text.
    const mid = full.indexOf(0xe3) + 1;
    const lines1 = framer.push(full.subarray(0, mid));
    expect(lines1).toEqual([]);
    const lines2 = framer.push(full.subarray(mid));
    expect(lines2).toHaveLength(1);
    expect(p.settle(lines2[0]!)).toBe(true);
    const res = await req.done;
    expect(res.ok).toBe(false);
    expect(res.error).toBe("エラー発生");
  });

  it("flushes trailing unterminated text and resets cleanly", () => {
    const framer = new LineFramer();
    expect(framer.push("partial")).toEqual([]);
    expect(framer.flush()).toEqual(["partial"]);
    expect(framer.flush()).toEqual([]);
    framer.push("discarded");
    framer.reset();
    expect(framer.flush()).toEqual([]);
  });
});
