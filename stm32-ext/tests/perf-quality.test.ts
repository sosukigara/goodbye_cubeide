import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeValue, type LeafMeta } from "../src/live/poller";
import { readNewSamples } from "../src/live/manager";
import { parseCproject } from "../src/parser/cproject";
import { graphPanelHtml } from "../src/live/graphPanel";
import { variablePanelHtml } from "../src/live/variablePanel";
import { renderSidebar, SIDEBAR_PANEL_DEFAULT_STATE } from "../src/panels/sidebar";

describe("performance & quality regressions", () => {
  it("decodeValue fast path matches exact signed, unsigned, float, bool, bitfield semantics", () => {
    const u32: LeafMeta = { size: 4, kind: "scalar", signed: false, type: "uint32_t" };
    const i8: LeafMeta = { size: 1, kind: "scalar", signed: true, type: "int8_t" };
    const i32: LeafMeta = { size: 4, kind: "scalar", signed: true, type: "int32_t" };
    const f32: LeafMeta = { size: 4, kind: "float", signed: true, type: "float" };
    const b1: LeafMeta = { size: 1, kind: "bool", signed: false, type: "bool" };
    const bf: LeafMeta = { size: 4, kind: "bitfield", signed: true, type: "int32_t:9", bitSize: 9, bitOffset: 3 };

    expect(decodeValue("0xffffffff", u32)).toBe("4294967295");
    expect(decodeValue("0xffffffff", i32)).toBe("-1");
    expect(decodeValue("0xff", i8)).toBe("-1");
    expect(decodeValue("0x3f800000", f32)).toBe("1.00000");
    expect(decodeValue("0x01", b1)).toBe("true");
    expect(decodeValue("0x00", b1)).toBe("false");
    // 9-bit signed all-ones shifted by 3 -> (0x1ff << 3) = 0x0ff8 -> -1
    expect(decodeValue("0x00000ff8", bf)).toBe("-1");

    // Throughput smoke: 50,000 decodes should complete well under 150ms
    const t0 = performance.now();
    for (let i = 0; i < 50_000; i++) {
      decodeValue("0x3f800000", f32);
    }
    expect(performance.now() - t0).toBeLessThan(150);
  });

  it("readNewSamples parses 20,000 CSV rows cleanly and quickly without splitting", () => {
    const rows = ["timestamp,address,name,value"];
    for (let i = 0; i < 20_000; i++) {
      rows.push(`2026-12-01T00:00:00.000,0x20000000,sys.loop_hz,0x00000064`);
    }
    const csv = rows.join("\n") + "\n";
    const t0 = performance.now();
    const { samples, nextLine } = readNewSamples(csv, 0);
    const dt = performance.now() - t0;
    expect(samples.length).toBe(20_000);
    expect(nextLine).toBe(20_001);
    expect(dt).toBeLessThan(100);
  });

  it("parseCproject single-pass option index parses real fixture rapidly", () => {
    const xml = readFileSync(join(__dirname, "fixtures", "unit_omni3.cproject"), "utf8");
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      const cfg = parseCproject(xml, { projectNameHint: "unit_omni3" });
      expect(cfg.mcu).toBe("STM32G474RETx");
    }
    expect(performance.now() - t0).toBeLessThan(250);
  });

  it("graphPanelHtml exposes freeze toggle and Y-axis scale lock", () => {
    const html = graphPanelHtml(["sys.loop_hz"]);
    expect(html).toContain('data-testid="graph-freeze"');
    expect(html).toContain('data-testid="graph-ylock"');
  });

  it("variablePanelHtml exposes watched-only filter and Dec/Hex click hint", () => {
    const html = variablePanelHtml(["sys.loop_hz"]);
    expect(html).toContain('data-testid="var-only-watched"');
    expect(html).toContain("10進/16進切替");
  });

  it("renderSidebar exposes one-click log copy control", () => {
    const html = renderSidebar(SIDEBAR_PANEL_DEFAULT_STATE);
    expect(html).toContain('data-testid="log-copy"');
  });

  it("package.json declares keyboard shortcuts for build, flash, variables, and graph", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as {
      contributes: { keybindings?: { command: string; key: string }[] };
    };
    const cmds = (pkg.contributes.keybindings ?? []).map((k) => k.command);
    expect(cmds).toContain("stm32ext.build");
    expect(cmds).toContain("stm32ext.buildAndFlash");
    expect(cmds).toContain("stm32ext.showVariables");
    expect(cmds).toContain("stm32ext.showGraph");
  });
});
