import { describe, expect, it } from "vitest";
import { Script } from "node:vm";
import {
  BUILD_PANEL_TITLE,
  BUILD_PANEL_VIEW_TYPE,
  buildPanelHtml,
  mountBuildPanel,
  parseBuildPanelMessage,
  pushBuildPanelMessage,
  unmountBuildPanel,
  type BuildPanelSeed,
} from "../src/live/buildPanel.js";

const SEED: BuildPanelSeed = {
  state: {
    status: "failed",
    buildPercent: 42,
    elfPath: "/fw/build-ext/unit_omni3.elf",
    elapsedMs: 3200,
    diagnostics: [
      { kind: "error", file: "/fw/Core/Src/main.c", line: 12, col: 3, message: "boom" },
    ],
    failureCause: "link failed",
  },
};

function scriptOf(html: string): string {
  const m = /<script\b[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (m === null) {
    throw new Error("build panel html has no inline script");
  }
  return m[1] ?? "";
}

interface BuildStubEl {
  tagName: string;
  attrs: Record<string, string>;
  children: BuildStubEl[];
  className: string;
  classList: {
    toggle(c: string, force?: boolean): void;
    add(c: string): void;
    remove(c: string): void;
  };
  title: string;
  value: number | string;
  disabled: boolean;
  href: string;
  type: string;
  _text: string;
  textContent: string;
  handlers: Record<string, ((ev: unknown) => void)[]>;
  appendChild(c: BuildStubEl): BuildStubEl;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  addEventListener(t: string, f: (ev: unknown) => void): void;
  fire(t: string, ev?: Record<string, unknown>): void;
}

function makeBuildEl(tag: string, initialAttrs: Record<string, string> = {}): BuildStubEl {
  const classes = new Set<string>();
  const el: BuildStubEl = {
    tagName: tag.toUpperCase(),
    attrs: { ...initialAttrs },
    children: [],
    className: "",
    classList: {
      toggle(c: string, force?: boolean): void {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
        el.className = [...classes].join(" ");
      },
      add(c: string): void {
        classes.add(c);
        el.className = [...classes].join(" ");
      },
      remove(c: string): void {
        classes.delete(c);
        el.className = [...classes].join(" ");
      },
    },
    title: "",
    value: 0,
    disabled: false,
    href: "",
    type: "",
    _text: "",
    handlers: {},
    get textContent(): string {
      return this._text + this.children.map((c) => c.textContent).join("");
    },
    set textContent(v: string) {
      this._text = String(v);
      this.children.length = 0;
    },
    appendChild(c: BuildStubEl): BuildStubEl {
      this.children.push(c);
      return c;
    },
    setAttribute(k: string, v: string): void {
      this.attrs[k] = String(v);
    },
    getAttribute(k: string): string | null {
      return this.attrs[k] ?? null;
    },
    addEventListener(t: string, f: (ev: unknown) => void): void {
      (this.handlers[t] ??= []).push(f);
    },
    fire(t: string, ev: Record<string, unknown> = {}): void {
      const event = { target: this, currentTarget: this, ...ev };
      for (const f of this.handlers[t] ?? []) {
        f(event);
      }
    },
  };
  return el;
}

function bootBuild(seed: BuildPanelSeed, initialState?: unknown) {
  const html = buildPanelHtml(seed, "test-nonce-123");
  const byId = new Map<string, BuildStubEl>();
  const filterBtns: BuildStubEl[] = [];
  const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
  const re = /<(\w+)([^>]*?)data-testid="([^"]+)"([^>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markup)) !== null) {
    const attrsText = `${m[2] ?? ""} ${m[4] ?? ""}`;
    const attrs: Record<string, string> = {};
    const fMatch = /data-filter="([^"]+)"/.exec(attrsText);
    if (fMatch !== null) {
      attrs["data-filter"] = fMatch[1] ?? "";
    }
    const el = makeBuildEl(m[1] ?? "div", attrs);
    byId.set(m[3] ?? "", el);
    if (attrs["data-filter"] !== undefined) {
      filterBtns.push(el);
    }
  }
  const posted: unknown[] = [];
  const copied: string[] = [];
  let savedState: unknown = initialState ?? null;
  const winHandlers: Record<string, ((ev: unknown) => void)[]> = {};
  const document = {
    body: makeBuildEl("body"),
    createElement: (t: string): BuildStubEl => makeBuildEl(t),
    querySelector(sel: string): BuildStubEl | null {
      const hit = /^\[data-testid="(.+)"\]$/.exec(sel);
      return hit === null ? null : byId.get(hit[1] ?? "") ?? null;
    },
    querySelectorAll(sel: string): BuildStubEl[] {
      return sel === "[data-filter]" ? filterBtns : [];
    },
  };
  const windowStub = {
    addEventListener(t: string, f: (ev: unknown) => void): void {
      (winHandlers[t] ??= []).push(f);
    },
  };
  new Script(scriptOf(html)).runInNewContext({
    document,
    window: windowStub,
    navigator: {
      clipboard: {
        writeText: (text: string) => {
          copied.push(text);
          return Promise.resolve();
        },
      },
    },
    acquireVsCodeApi: () => ({
      postMessage: (msg: unknown) => posted.push(msg),
      getState: () => savedState,
      setState: (s: unknown) => { savedState = s; },
    }),
    console,
  });
  return {
    html,
    posted,
    copied,
    getState: () => savedState,
    el: (id: string): BuildStubEl => byId.get(id)!,
    post(data: unknown): void {
      for (const f of winHandlers["message"] ?? []) {
        f({ data });
      }
    },
  };
}

describe("build tab document", () => {
  it("is self-contained, carries nonce-based CSP, and parses cleanly", () => {
    const html = buildPanelHtml(SEED, "fixed-nonce-abc");
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain(BUILD_PANEL_TITLE);
    expect(html).toContain('data-testid="build-run"');
    expect(html).toContain('data-testid="build-diags"');
    expect(html).toContain("command:stm32ext.openBuildDiag");
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("script-src 'nonce-fixed-nonce-abc'");
    expect(html).toContain('<script nonce="fixed-nonce-abc">');
    expect(html).toContain('aria-live="polite"');
    expect(() => new Script(scriptOf(html))).not.toThrow();
  });

  it("safely injects seeds containing $-replacement sequences ($&, $$, $')", () => {
    const tricky: BuildPanelSeed = {
      state: {
        ...SEED.state,
        failureCause: "ninja: error: $in -> $$out ($& / $')",
        diagnostics: [
          { kind: "error", file: "/fw/a.c", line: 1, col: 1, message: "bad $$ and $& token" },
        ],
      },
    };
    const b = bootBuild(tricky);
    expect(b.el("build-cause").textContent).toBe("ninja: error: $in -> $$out ($& / $')");
    expect(b.el("build-diags").children[0]?.textContent).toContain("bad $$ and $& token");
  });

  it("parses tab actions and rejects junk", () => {
    expect(parseBuildPanelMessage({ kind: "build-run" })).toBe("build-run");
    expect(parseBuildPanelMessage({ kind: "build-flash" })).toBe("build-flash");
    expect(parseBuildPanelMessage({ kind: "graph-add" })).toBeNull();
    expect(parseBuildPanelMessage(null)).toBeNull();
  });
});

describe("build tab runtime behavior", () => {
  it("build-progress updates only percent and bar without rebuilding diagnostics", () => {
    const b = bootBuild(SEED);
    const diagsEl = b.el("build-diags");
    const firstLi = diagsEl.children[0];
    expect(firstLi).toBeDefined();

    b.post({ kind: "build-progress", percent: 67 });
    expect(b.el("build-pct").textContent).toBe("67%");
    expect(b.el("build-bar").value).toBe(67);
    // Exact same DOM node preserved: renderDiags was NOT re-invoked.
    expect(diagsEl.children[0]).toBe(firstLi);
  });

  it("caps diagnostics at 100 and reveals all when clicking Show All", () => {
    const many = Array.from({ length: 115 }, (_, i) => ({
      kind: "error",
      file: `/fw/f${i}.c`,
      line: i + 1,
      col: 1,
      message: `err ${i}`,
    }));
    const b = bootBuild({ state: { ...SEED.state, diagnostics: many } });
    const diagsEl = b.el("build-diags");
    // 100 diagnostics + 1 "Show all" li
    expect(diagsEl.children.length).toBe(101);
    const showAllBtn = diagsEl.children[100]?.children[0];
    expect(showAllBtn?.getAttribute("data-testid")).toBe("build-show-all");
    showAllBtn?.fire("click");
    expect(diagsEl.children.length).toBe(115);
  });

  it("persists activeFilter via vscode.setState and restores it on boot", () => {
    const b1 = bootBuild(SEED);
    b1.el("build-filter-warning").fire("click");
    expect(b1.getState()).toEqual({ activeFilter: "warning" });

    const b2 = bootBuild(SEED, { activeFilter: "warning" });
    expect(b2.el("build-filter-warning").getAttribute("aria-pressed")).toBe("true");
  });

  it("enhanced error-log copy button copies failureCause + diagnostics and shows コピー完了 ✓", async () => {
    const b = bootBuild(SEED);
    const copyBtn = b.el("build-copy");
    expect(copyBtn.disabled).toBe(false);
    expect(copyBtn.className).toContain("has-err");

    copyBtn.fire("click");
    await Promise.resolve();
    expect(b.copied.length).toBe(1);
    expect(b.copied[0]).toContain("=== Failure Cause ===");
    expect(b.copied[0]).toContain("link failed");
    expect(b.copied[0]).toContain("/fw/Core/Src/main.c:12:3 [error] boom");
    expect(copyBtn.textContent).toBe("コピー完了 ✓");

    // Also stays enabled when only failureCause exists (0 compiler diagnostics)
    const linkOnly = bootBuild({
      state: { ...SEED.state, diagnostics: [], failureCause: "ld: region FLASH overflowed" },
    });
    expect(linkOnly.el("build-copy").disabled).toBe(false);
    linkOnly.el("build-copy").fire("click");
    await Promise.resolve();
    expect(linkOnly.copied[0]).toContain("ld: region FLASH overflowed");
  });
});

describe("build tab mount wiring", () => {
  it("mount assigns the document once with scoped command URIs and forwards host messages", () => {
    const posted: unknown[] = [];
    const view = {
      options: {} as { enableScripts?: boolean; enableCommandUris?: boolean | readonly string[] },
      html: "",
      postMessage: (msg: unknown): void => {
        posted.push(msg);
      },
    };
    expect(BUILD_PANEL_VIEW_TYPE).toBe("stm32ext.build");
    mountBuildPanel(view as never, SEED);
    expect(view.html).toContain(BUILD_PANEL_TITLE);
    expect(view.options.enableCommandUris).toEqual(["stm32ext.openBuildDiag"]);
    pushBuildPanelMessage({ kind: "build-progress", percent: 7 });
    expect(posted).toEqual([{ kind: "build-progress", percent: 7 }]);
    unmountBuildPanel(view as never);
    pushBuildPanelMessage({ kind: "build-progress", percent: 8 });
    expect(posted).toHaveLength(1);
  });
});
