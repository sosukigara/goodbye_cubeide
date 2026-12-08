// Single stacked sidebar: one webview carries every function, so opening the
// activity-bar icon is the only step needed. Sections are label-only — no
// guide paragraphs, no "(生監視)" style parentheticals.
import { describe, expect, it } from "vitest";
import { Script } from "node:vm";
import { readFileSync } from "node:fs";
import { renderSidebar, SIDEBAR_SECTIONS } from "../src/panels/sidebar.js";
import { SIDEBAR_PANEL_DEFAULT_STATE } from "../src/panels/sidebar.js";

function scriptsOf(html: string): string[] {
  const out: string[] = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    out.push(m[1] ?? "");
  }
  return out;
}

describe("sidebar section inventory", () => {
  it("stacks exactly the five working sections, in order", () => {
    expect(SIDEBAR_SECTIONS.map((s) => s.id)).toEqual([
      "project", "build", "flash", "live", "graph", "log",
    ]);
  });

  it("titles are bare labels with no parentheticals or prose", () => {
    for (const s of SIDEBAR_SECTIONS) {
      expect(s.title).not.toMatch(/[()（）]/);
      expect(s.title.length).toBeLessThanOrEqual(8);
    }
  });
});

describe("sidebar html", () => {
  const html = renderSidebar(SIDEBAR_PANEL_DEFAULT_STATE);

  it("emits one section element per section id", () => {
    for (const s of SIDEBAR_SECTIONS) {
      expect(html).toContain(`data-section="${s.id}"`);
    }
  });

  it("carries the four working controls: build, flash, watch, write", () => {
    expect(html).toContain('data-testid="build-run"');
    expect(html).toContain('data-testid="build-flash"');
    expect(html).toContain('data-testid="flash-start"');
    expect(html).toContain('data-testid="live-start"');
    expect(html).toContain('data-testid="live-stop"');
    expect(html).toContain('data-testid="live-pause-toggle"');
    expect(html).toContain('data-testid="live-reconnect"');
    expect(html).toContain('data-testid="live-add-watch"');
    expect(html).toContain('data-testid="live-export-csv"');
  });

  it("live section is status + controls + a single tab link, nothing else", () => {
    expect(html).toContain('data-testid="live-state"');
    expect(html).toContain('data-testid="live-source"');
    expect(html).toContain('data-testid="live-hz"');
    expect(html).toContain('data-testid="live-drop-rate"');
    expect(html).toContain('data-testid="variable-open"');
    expect(html).toContain("command:stm32ext.showVariables");
    expect(html).toContain("変数をタブで開く");
    expect(html).toContain('data-testid="live-why"');
    expect(html).toContain('data-testid="live-status-text"');
    expect(html).toContain('data-testid="live-detail"');
    expect(html).not.toContain('data-testid="live-write-result"');
    expect(html).not.toContain('data-testid="live-unresolved"');
    expect(html).not.toContain('data-testid="live-search"');
    expect(html).not.toContain('data-testid="live-tree"');
    expect(html).not.toContain('data-testid="live-rows"');
    expect(html).not.toContain('data-testid="live-empty"');
    expect(html).not.toContain('data-testid="live-add-note"');
  });

  it("default state renders the current poll default, not the retired 50Hz", () => {
    expect(SIDEBAR_PANEL_DEFAULT_STATE.liveHz).toBe(100);
    expect(renderSidebar()).toContain('data-testid="live-hz">100Hz<');
    expect(renderSidebar()).not.toContain("50Hz");
  });

  it("has no guide paragraph or AI-flavored prose", () => {
    expect(html).not.toContain('class="guide"');
    expect(html).not.toContain("使いかた");
    expect(html).not.toContain("手順");
    expect(html).not.toContain("ここに表示");
    expect(html).not.toContain("邮编");
  });

  it("inline script parses as valid JavaScript", () => {
    const scripts = scriptsOf(html);
    expect(scripts.length).toBeGreaterThan(0);
    for (const body of scripts) {
      expect(() => new Script(body)).not.toThrow();
    }
  });
});


describe("sidebar security, hero, and visual assets", () => {
  it("emits a strict CSP header with matching script nonce", () => {
    const html = renderSidebar(SIDEBAR_PANEL_DEFAULT_STATE, 15, "test-nonce-123");
    expect(html).toContain(
      `content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-test-nonce-123';"`
    );
    expect(html).toContain(`<script nonce="test-nonce-123">`);
    // Default invocation generates a non-empty random nonce.
    const auto1 = renderSidebar(SIDEBAR_PANEL_DEFAULT_STATE);
    const auto2 = renderSidebar(SIDEBAR_PANEL_DEFAULT_STATE);
    const m1 = /script-src 'nonce-([^']+)'/.exec(auto1);
    const m2 = /script-src 'nonce-([^']+)'/.exec(auto2);
    expect(m1?.[1]).toBeTruthy();
    expect(m2?.[1]).toBeTruthy();
    expect(m1?.[1]).not.toBe(m2?.[1]);
  });

  it("escapes single quotes and renders diagnostic error tooltips", () => {
    const html = renderSidebar({
      ...SIDEBAR_PANEL_DEFAULT_STATE,
      diagnostics: [
        { file: "src/main.c", line: 42, col: 7, kind: "error", message: "undeclared 'foo'", raw: "src/main.c:42:7: error: undeclared 'foo'" },
      ],
    });
    expect(html).toContain("&#39;foo&#39;");
    expect(html).toContain('title="src/main.c:42:7 — undeclared &#39;foo&#39;"');
  });

  it("renders command center hero header, quick actions, and accessible section headers", () => {
    const html = renderSidebar({
      ...SIDEBAR_PANEL_DEFAULT_STATE,
      projects: [{ name: "unit_swerve", dir: "/fw/unit_swerve" }],
      selectedDir: "/fw/unit_swerve",
      elfPath: "/fw/unit_swerve/build-ext/unit_swerve.elf",
      graphSeries: ["drive.kp"],
    });
    expect(html).toContain('data-testid="hero-header"');
    expect(html).toContain('data-testid="hero-project"');
    expect(html).toContain("unit_swerve");
    expect(html).toContain("unit_swerve.elf");
    expect(html).toContain('data-testid="qa-build"');
    expect(html).toContain('data-testid="qa-build-flash"');
    expect(html).toContain('data-testid="qa-live-toggle"');
    expect(html).toContain('tabindex="0" role="button" aria-expanded="true"');
    expect(html).toContain('class="rm-s"');
    expect(html).not.toContain("QuickPick");
  });

  it("ships a monochrome 24x24 Activity Bar SVG and a valid 128x128 PNG icon", () => {
    const svg = readFileSync(new URL("../resources/stm32.svg", import.meta.url), "utf8");
    expect(svg).toContain('viewBox="0 0 24 24"');
    expect(svg).toContain('fill="none"');
    expect(svg).toContain('stroke="currentColor"');
    expect(svg).not.toMatch(/fill="#[0-9a-fA-F]+"/);

    const png = readFileSync(new URL("../resources/icon.png", import.meta.url));
    // PNG magic header + IHDR width/height = 128x128
    expect(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(png.readUInt32BE(16)).toBe(128);
    expect(png.readUInt32BE(20)).toBe(128);
  });
});

describe("sidebar workbench launcher and error-copy controls", () => {
  it("renders the prominent STM32 Studio full-screen workbench launcher in the hero header", () => {
    const html = renderSidebar(SIDEBAR_PANEL_DEFAULT_STATE);
    expect(html).toContain('data-testid="workbench-open"');
    expect(html).toContain('href="command:stm32ext.openWorkbench"');
    expect(html).toContain("STM32 Studio を開く（フル画面）");
  });

  it("renders error-copy buttons across build, flash, live, and log sections", () => {
    const cleanHtml = renderSidebar(SIDEBAR_PANEL_DEFAULT_STATE);
    expect(cleanHtml).toContain('data-testid="build-copy-error" class="copy-err" title="ビルドのエラーログをコピー" hidden');
    expect(cleanHtml).toContain('data-testid="flash-copy-error" class="copy-err" title="書き込みエラーログをコピー" hidden');
    expect(cleanHtml).toContain('data-testid="live-copy-error" class="copy-err" title="Live エラーログをコピー" hidden');
    expect(cleanHtml).toContain('data-testid="log-copy-errors"');

    const errHtml = renderSidebar({
      ...SIDEBAR_PANEL_DEFAULT_STATE,
      buildStatus: "failed",
      flashProgress: "書き込み失敗: probe busy",
      liveState: "error",
    });
    expect(errHtml).not.toContain('data-testid="build-copy-error" class="copy-err" title="ビルドのエラーログをコピー" hidden');
    expect(errHtml).not.toContain('data-testid="flash-copy-error" class="copy-err" title="書き込みエラーログをコピー" hidden');
    expect(errHtml).not.toContain('data-testid="live-copy-error" class="copy-err" title="Live エラーログをコピー" hidden');
  });
});
