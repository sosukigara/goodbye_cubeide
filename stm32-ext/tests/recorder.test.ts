import { describe, expect, it } from "vitest";
import { Script } from "node:vm";
import {
  DEFAULT_DISPLAY_HZ,
  DEFAULT_RECORD_HZ,
  RECORDER_JS,
  RecordingSession,
  clampRateHz,
  computeActualHz,
  isUnderTargetRate,
  parseRecordedCsv,
  serializeRecordedCsv,
  shouldFlushDisplay,
} from "../src/live/recorder.js";

describe("decoupled recording & display rate engine", () => {
  it("defaults both recording rate and display rate to 100 Hz", () => {
    expect(DEFAULT_RECORD_HZ).toBe(100);
    expect(DEFAULT_DISPLAY_HZ).toBe(100);
    expect(clampRateHz("invalid", DEFAULT_RECORD_HZ)).toBe(100);
    expect(clampRateHz(200, DEFAULT_RECORD_HZ)).toBe(200);
    expect(clampRateHz(5000, DEFAULT_RECORD_HZ, 1, 1000)).toBe(1000);
  });

  it("computes sliding-window actual Hz and warns when below 85% of target", () => {
    // 100 Hz = 10ms intervals over 1 second -> 100.0 Hz
    const ts100 = Array.from({ length: 101 }, (_, i) => 1000 + i * 10);
    expect(computeActualHz(ts100)).toBe(100);
    expect(isUnderTargetRate(100, 100)).toBe(false);

    // 70 Hz when target is 100 Hz -> under target
    const ts70 = Array.from({ length: 71 }, (_, i) => 1000 + i * (1000 / 70));
    const hz = computeActualHz(ts70);
    expect(hz).toBeGreaterThan(69);
    expect(hz).toBeLessThan(71);
    expect(isUnderTargetRate(hz, 100)).toBe(true);
  });

  it("throttles display flush independently of recording rate", () => {
    // At 30 Hz display rate (~33.3ms interval)
    expect(shouldFlushDisplay(1010, 1000, 30)).toBe(false);
    expect(shouldFlushDisplay(1034, 1000, 30)).toBe(true);
    // At 100 Hz display rate (10ms interval)
    expect(shouldFlushDisplay(1005, 1000, 100)).toBe(false);
    expect(shouldFlushDisplay(1010, 1000, 100)).toBe(true);
  });

  it("records all plotted and non-plotted live variables and round-trips RFC-4180 CSV", () => {
    const rec = new RecordingSession(100);
    rec.start(5000, ["motor.rpm", "motor.pid.kp"]);
    expect(rec.isRecording).toBe(true);

    rec.pushFrame(5000, { "motor.rpm": 1200, "motor.pid.kp": 1.25, "sys.state": "RUN" });
    rec.pushFrame(5010, { "motor.rpm": 1250, "motor.pid.kp": 1.25, "sys.state": "RUN" });
    const data = rec.stop();
    expect(rec.isRecording).toBe(false);
    expect(data.columns).toEqual(["motor.rpm", "motor.pid.kp", "sys.state"]);
    expect(data.frames).toHaveLength(2);
    expect(data.frames[0]?.tMs).toBe(0);
    expect(data.frames[1]?.tMs).toBe(10);

    const csv = serializeRecordedCsv(data);
    expect(csv.split("\n")[0]).toBe("t_ms,motor.rpm,motor.pid.kp,sys.state");

    const parsed = parseRecordedCsv(csv);
    expect(parsed.columns).toEqual(["motor.rpm", "motor.pid.kp", "sys.state"]);
    expect(parsed.frames).toHaveLength(2);
    expect(parsed.frames[1]?.values["motor.rpm"]).toBe(1250);
    expect(parsed.frames[1]?.values["sys.state"]).toBe("RUN");
  });

  it("enforces maxFrames cap cleanly without crashing", () => {
    const rec = new RecordingSession(2);
    rec.start(100, ["x"]);
    expect(rec.pushFrame(100, { x: 1 })).toBe(true);
    expect(rec.pushFrame(110, { x: 2 })).toBe(true);
    expect(rec.pushFrame(120, { x: 3 })).toBe(false);
    expect(rec.isTruncated).toBe(true);
    expect(rec.frameCount).toBe(2);
  });

  it("inlined RECORDER_JS compiles cleanly and produces identical CSV", () => {
    expect(RECORDER_JS).not.toContain("`");
    expect(RECORDER_JS).not.toContain("</script");
    const sandbox: Record<string, unknown> = {};
    new Script(RECORDER_JS).runInNewContext(sandbox);
    const recToCsv = sandbox["recToCsv"] as (c: string[], f: { tMs: number; values: Record<string, number | string> }[]) => string;
    const csv = recToCsv(["a", "b"], [{ tMs: 0, values: { a: 1, b: "ok" } }]);
    expect(csv).toBe("t_ms,a,b\n0.00,1,ok\n");
  });
});
