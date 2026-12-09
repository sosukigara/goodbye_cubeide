import { describe, expect, it } from "vitest";
import { Script } from "node:vm";
import {
  WORKBENCH_PANEL_TITLE,
  WORKBENCH_PANEL_VIEW_TYPE,
  workbenchPanelHtml,
  mountWorkbenchPanel,
  unmountWorkbenchPanel,
  pushWorkbenchMessage,
  type WorkbenchSeed,
} from "../src/live/workbenchPanel.js";

const DEFAULT_SEED: WorkbenchSeed = {
  projects: [
    { name: "unit_swerve", dir: "/fw/unit_swerve" },
    { name: "unit_omni3", dir: "/fw/unit_omni3" },
  ],
  selectedDir: "/fw/unit_swerve",
  buildStatus: "failed",
  buildPercent: 60,
  diagnostics: [
    { kind: "error", file: "/fw/Core/Src/main.c", line: 42, col: 5, message: "undefined reference to `motor_init'", raw: "/fw/Core/Src/main.c:42:5: error: undefined reference to `motor_init'" },
    { kind: "warning", file: "/fw/Core/Src/main.c", line: 10, col: 1, message: "unused variable", raw: "/fw/Core/Src/main.c:10:1: warning: unused variable" },
  ],
  failureCause: "collect2: error: ld returned 1 exit status",
  elfPath: "/fw/unit_swerve/build-ext/unit_swerve.elf",
  mcu: "STM32F446RE",
  flashProgress: "",
  flashResult: "",
  liveHz: 100,
  liveConnected: false,
  liveState: "idle",
  liveSource: "",
  liveDrop: "",
  unresolved: [],
  graphSeries: ["motor.pid.kp"],
  watched: ["motor.pid.kp", "motor.pid.ki"],
  logTail: "[info] build started\n[error] ld failed with code 1\n[warn] clock drift",
};

function scriptOf(html: string): string {
  const m = /<script\b[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (m === null) {
    throw new Error("workbench panel html has no inline script");
  }
  return m[1] ?? "";
}

interface WbEl {
  tagName: string;
  attrs: Record<string, string>;
  style: Record<string, string>;
  children: WbEl[];
  parentNode: WbEl | null;
  className: string;
  classList: {
    toggle(c: string, force?: boolean): void;
    add(c: string): void;
    remove(c: string): void;
    contains(c: string): boolean;
  };
  title: string;
  value: string | number;
  checked: boolean;
  selected: boolean;
  disabled: boolean;
  width: number;
  height: number;
  clientWidth: number;
  clientHeight: number;
  scrollTop: number;
  scrollHeight: number;
  _text: string;
  textContent: string;
  handlers: Record<string, ((ev: unknown) => void)[]>;
  appendChild(c: WbEl): WbEl;
  removeChild(c: WbEl): WbEl;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  addEventListener(t: string, f: (ev: unknown) => void): void;
  fire(t: string, ev?: Record<string, unknown>): void;
  click(): void;
  getContext?(kind: string): Record<string, unknown>;
}

function makeWbEl(tag: string, initialAttrs: Record<string, string> = {}): WbEl {
  const classes = new Set<string>();
  const el: WbEl = {
    tagName: tag.toUpperCase(),
    attrs: { ...initialAttrs },
    style: {},
    children: [],
    parentNode: null,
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
      contains(c: string): boolean {
        return classes.has(c);
      },
    },
    title: "",
    value: "",
    checked: false,
    selected: false,
    disabled: false,
    width: 480,
    height: 240,
    clientWidth: 480,
    clientHeight: 240,
    scrollTop: 0,
    scrollHeight: 100,
    _text: "",
    handlers: {},
    get textContent(): string {
      return this._text + this.children.map((c) => c.textContent).join("");
    },
    set textContent(v: string) {
      this._text = String(v);
      this.children.length = 0;
    },
    appendChild(c: WbEl): WbEl {
      this.children.push(c);
      c.parentNode = this;
      return c;
    },
    removeChild(c: WbEl): WbEl {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      c.parentNode = null;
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
      let stopped = false;
      const event: Record<string, unknown> = {
        preventDefault: () => {},
        ...ev,
        target: ev["target"] ?? this,
        stopPropagation: () => { stopped = true; },
      };
      let cur: WbEl | null = this;
      while (cur !== null && !stopped) {
        event["currentTarget"] = cur;
        for (const f of cur.handlers[t] ?? []) {
          f(event);
        }
        cur = cur.parentNode;
      }
    },
    click(): void {
      this.fire("click");
    },
  };
  if (tag.toLowerCase() === "canvas") {
    const noop = (): void => {};
    el.getContext = () => ({
      setTransform: noop,
      fillRect: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      stroke: noop,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
    });
  }
  return el;
}

function bootWb(seed: WorkbenchSeed = DEFAULT_SEED) {
  const html = workbenchPanelHtml(seed, "wb-nonce-777");
  const byId = new Map<string, WbEl>();
  const tbBtns: WbEl[] = [];
  const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
  const re = /<(\w+)([^>]*?)data-testid="([^"]+)"([^>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markup)) !== null) {
    const attrsText = `${m[2] ?? ""} ${m[4] ?? ""}`;
    const attrs: Record<string, string> = {};
    const fmtM = /data-fmt="([^"]+)"/.exec(attrsText);
    if (fmtM !== null) attrs["data-fmt"] = fmtM[1] ?? "";
    const tbM = /data-tb="([^"]+)"/.exec(attrsText);
    if (tbM !== null) attrs["data-tb"] = tbM[1] ?? "";
    const el = makeWbEl(m[1] ?? "div", attrs);
    byId.set(m[3] ?? "", el);
    if (attrs["data-tb"] !== undefined) tbBtns.push(el);
  }
  const posted: Record<string, unknown>[] = [];
  const copied: string[] = [];
  const winHandlers: Record<string, ((ev: unknown) => void)[]> = {};
  const document = {
    body: makeWbEl("body"),
    createElement: (t: string): WbEl => makeWbEl(t),
    createTextNode: (t: string): WbEl => {
      const n = makeWbEl("#text");
      n._text = String(t);
      return n;
    },
    querySelector(sel: string): WbEl | null {
      const hit = /^\[data-testid="(.+)"\]$/.exec(sel);
      return hit === null ? null : byId.get(hit[1] ?? "") ?? null;
    },
    querySelectorAll(sel: string): WbEl[] {
      return sel === "[data-tb]" ? tbBtns : [];
    },
  };
  const windowStub = {
    devicePixelRatio: 2,
    addEventListener(t: string, f: (ev: unknown) => void): void {
      (winHandlers[t] ??= []).push(f);
    },
  };
  new Script(scriptOf(html)).runInNewContext({
    document,
    window: windowStub,
    TextDecoder,
    navigator: {
      clipboard: {
        writeText: (text: string) => {
          copied.push(text);
          return Promise.resolve();
        },
      },
    },
    acquireVsCodeApi: () => ({
      postMessage: (msg: Record<string, unknown>) => posted.push(msg),
    }),
    console,
  });
  return {
    html,
    posted,
    copied,
    el: (id: string): WbEl => byId.get(id)!,
    post(data: unknown): void {
      for (const f of winHandlers["message"] ?? []) {
        f({ data });
      }
    },
    varRow(name: string): WbEl | undefined {
      return byId.get("wb-var-rows")!.children.find((r) => r.getAttribute("data-name") === name);
    },
    varRowNames(): string[] {
      return byId.get("wb-var-rows")!.children.map((r) => r.getAttribute("data-name") ?? "");
    },
  };
}

describe("STM32 Studio workbench document & security", () => {
  it("exports viewType/title, emits strict nonce CSP, and parses cleanly", () => {
    expect(WORKBENCH_PANEL_VIEW_TYPE).toBe("stm32ext.workbench");
    expect(WORKBENCH_PANEL_TITLE).toBe("STM32 Studio");
    const html = workbenchPanelHtml(DEFAULT_SEED, "sec-nonce-1");
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("script-src 'nonce-sec-nonce-1'");
    expect(html).toContain('<script nonce="sec-nonce-1">');
    expect(() => new Script(scriptOf(html))).not.toThrow();
  });

  it("safely handles $-patterns ($&, $$) in seed failureCause/logTail", () => {
    const tricky: WorkbenchSeed = {
      ...DEFAULT_SEED,
      failureCause: "error: $in -> $$out ($&)",
      logTail: "fatal: $$bad $& line",
    };
    const w = bootWb(tricky);
    expect(w.el("wb-failure-cause").textContent).toBe("error: $in -> $$out ($&)");
  });
});

describe("STM32 Studio command bar & error log copy", () => {
  it("wires project select, primary actions, and prominent Error Log Copy with badge", async () => {
    const w = bootWb();
    expect(w.el("wb-project").children.length).toBe(2);
    expect(w.el("wb-elf").textContent).toContain("STM32F446RE");
    expect(w.el("wb-elf").textContent).toContain("unit_swerve.elf");
    // 1 compiler error + 1 error log line = 2
    expect(w.el("wb-error-badge").textContent).toBe("2");
    expect(w.el("wb-copy-error").classList.contains("has-err")).toBe(true);

    w.el("wb-copy-error").fire("click");
    await Promise.resolve();
    expect(w.copied.length).toBe(1);
    expect(w.copied[0]).toContain("collect2: error: ld returned 1 exit status");
    expect(w.copied[0]).toContain("undefined reference to `motor_init'");
    expect(w.copied[0]).toContain("[error] ld failed with code 1");
    expect(w.el("wb-copy-error").textContent).toBe("コピー完了 ✓");
    expect(w.posted).toContainEqual(expect.objectContaining({ kind: "copy-error-log" }));

    w.el("wb-build").fire("click");
    w.el("wb-build-flash").fire("click");
    w.el("wb-flash").fire("click");
    w.el("wb-live-toggle").fire("click");
    w.el("wb-live-reconnect").fire("click");
    w.el("wb-diagnose").fire("click");
    const kinds = w.posted.map((m) => m["kind"]);
    expect(kinds).toEqual([
      "copy-error-log",
      "build-run",
      "build-flash",
      "flash",
      "live-start",
      "live-reconnect",
      "diagnose",
    ]);
  });
});

describe("STM32 Studio Live Expressions struct tree & Oscilloscope", () => {
  it("renders hierarchical struct tree, live struct previews, Dec/Hex/Bin, and group plot/remove", () => {
    const w = bootWb();
    w.post({
      kind: "live-types",
      tree: {
        name: "motor",
        type: "MotorState",
        kind: "struct",
        children: [
          {
            name: "pid",
            type: "Pid",
            kind: "struct",
            children: [
              { name: "kp", type: "uint32_t", kind: "scalar" },
              { name: "ki", type: "uint32_t", kind: "scalar" },
            ],
          },
        ],
      },
      index: {
        "motor.pid.kp": { size: 4, kind: "scalar", signed: false, type: "uint32_t" },
        "motor.pid.ki": { size: 4, kind: "scalar", signed: false, type: "uint32_t" },
      },
    });
    expect(w.varRowNames()).toEqual(["motor", "motor.pid", "motor.pid.kp", "motor.pid.ki"]);
    expect(w.varRow("motor.pid")?.children[0]?.textContent).toContain("Pid");

    // Live samples update leaf cells, parent struct summary preview, and oscilloscope stats
    w.post({
      kind: "live-sample",
      samples: [
        { name: "motor.pid.kp", value: "0x0000000a" },
        { name: "motor.pid.ki", value: "0x00000014" },
      ],
    });
    expect(w.varRow("motor.pid.kp")?.children[1]?.textContent).toBe("10");
    expect(w.varRow("motor.pid")?.children[1]?.textContent).toBe("{ kp: 10, ki: 20 }");
    expect(w.el("wb-stats").textContent).toContain("motor.pid.kp");
    expect(w.el("wb-stats").textContent).toContain("CURR:10.00");

    // Dec -> Hex -> Bin cycling
    const vcell = w.varRow("motor.pid.kp")!.children[1]!;
    vcell.fire("click");
    expect(vcell.textContent).toBe("0x0000000a");
    vcell.fire("click");
    expect(vcell.textContent).toContain("0b");

    // Group remove expands watched descendants (col 4 = Ops after adding Address col 2)
    const delBtn = w.varRow("motor.pid")!.children[4]!.children[1]!;
    delBtn.fire("click");
    expect(w.posted).toContainEqual({ kind: "var-remove", name: "motor.pid.kp" });
    expect(w.posted).toContainEqual({ kind: "var-remove", name: "motor.pid.ki" });
  });

  it("provides DWARF predictive autocomplete for globals, structs, and pointers, and validates MCU addresses", () => {
    const w = bootWb({ ...DEFAULT_SEED, watched: [] });
    w.post({
      kind: "live-types",
      tree: {
        name: "motor",
        type: "MotorCtrl",
        kind: "struct",
        address: "0x20000100",
        children: [
          {
            name: "pid",
            type: "Pid",
            kind: "struct",
            address: "0x20000100",
            children: [
              { name: "kp", type: "float", kind: "float", address: "0x20000100" },
              { name: "ki", type: "float", kind: "float", address: "0x20000104" },
            ],
          },
          { name: "bad_ptr", type: "uint32_t", kind: "scalar", address: "0x00000000" },
        ],
      },
      index: {
        "motor.pid.kp": { size: 4, kind: "float", signed: true, type: "float" },
        "motor.pid.ki": { size: 4, kind: "float", signed: true, type: "float" },
        "motor.bad_ptr": { size: 4, kind: "scalar", signed: false, type: "uint32_t" },
      },
    });

    // Only registered (watched) variables render in the table; unregistered symbols stay out of DOM
    expect(w.varRow("motor.pid.kp")).toBeUndefined();
    w.post({ kind: "live-watchlist", names: ["motor.pid.kp", "motor.bad_ptr"] });
    expect(w.varRow("motor.pid.ki")).toBeUndefined();

    // Address column validates MCU range
    expect(w.varRow("motor.pid.kp")?.children[2]?.textContent).toBe("0x20000100");
    expect(w.varRow("motor.bad_ptr")?.children[2]?.textContent).toBe("<invalid ptr>");
    w.post({ kind: "live-watchlist", names: [] });

    // Predictive autocomplete on bare prefix -> Tab chains into struct members
    const picker = w.el("wb-var-picker");
    const ac = w.el("wb-ac-list");
    picker.value = "mot";
    picker.fire("input");
    expect(ac.getAttribute("data-open")).toBe("1");
    expect(ac.children[0]?.textContent).toContain("motor");

    picker.fire("keydown", { key: "Tab" });
    expect(picker.value).toBe("motor.");
    expect(ac.getAttribute("data-open")).toBe("1");
    expect(ac.children.some((c) => c.textContent.includes("motor.pid"))).toBe(true);

    // Pointer arrow syntax normalizes cleanly on Enter
    picker.value = "motor->pid";
    picker.fire("input");
    picker.fire("keydown", { key: "Enter" });
    expect(w.posted).toContainEqual({ kind: "var-add", name: "motor.pid.kp" });
    expect(w.posted).toContainEqual({ kind: "var-add", name: "motor.pid.ki" });
  });

  it("records graph + all live variables at configurable record/display rates (default 100Hz), replays on stop, and exports CSV", () => {
    const w = bootWb();
    w.post({
      kind: "live-types",
      index: {
        "motor.pid.kp": { size: 4, kind: "scalar", signed: true, type: "int32_t" },
        "motor.pid.ki": { size: 4, kind: "scalar", signed: true, type: "int32_t" },
      },
    });

    // Default rates are 100 Hz each
    expect(w.el("wb-rec-rate").value).toBe("100");
    expect(w.el("wb-disp-rate").value).toBe("100");

    // Changing recording rate notifies host; changing display rate stays local
    w.el("wb-rec-rate").value = "200";
    w.el("wb-rec-rate").fire("change");
    expect(w.posted).toContainEqual({ kind: "live-set-rate", hz: 200 });

    w.el("wb-disp-rate").value = "30";
    w.el("wb-disp-rate").fire("change");

    // Start recording, push live samples (both plotted kp and non-plotted ki)
    w.el("wb-rec-toggle").fire("click");
    expect(w.el("wb-rec-toggle").getAttribute("aria-pressed")).toBe("true");

    w.post({
      kind: "live-sample",
      samples: [
        { name: "motor.pid.kp", value: "0x0000000a", address: "0x20000100" },
        { name: "motor.pid.ki", value: "0x00000014", address: "0x20000104" },
      ],
    });
    w.post({
      kind: "live-sample",
      samples: [
        { name: "motor.pid.kp", value: "0x0000001e", address: "0x20000100" },
        { name: "motor.pid.ki", value: "0x00000028", address: "0x20000104" },
      ],
    });

    // Stop recording -> auto-switches to REPLAY mode
    w.el("wb-rec-toggle").fire("click");
    expect(w.el("wb-rec-toggle").getAttribute("aria-pressed")).toBe("false");
    expect(w.el("wb-replay-bar").getAttribute("data-active")).toBe("1");
    expect(w.el("wb-replay-readout").textContent).toContain("motor.pid.kp=30");
    expect(w.el("wb-replay-readout").textContent).toContain("motor.pid.ki=40");

    // Export recorded CSV
    w.el("wb-rec-export-csv").fire("click");
    const csvMsg = w.posted.find((m) => (m as { kind?: string }).kind === "rec-export-csv") as { csv?: string } | undefined;
    expect(csvMsg?.csv).toContain("t_ms,motor.pid.kp,motor.pid.ki");
    expect(csvMsg?.csv).toContain(",10,20");
    expect(csvMsg?.csv).toContain(",30,40");
  });

  it("handles oscilloscope controls (CSV, legend remove, Freeze, Y-Lock)", () => {
    const w = bootWb();
    w.el("wb-graph-csv").fire("click");
    expect(w.posted).toContainEqual({ kind: "graph-download-csv" });

    w.el("wb-graph-freeze").fire("click");
    expect(w.el("wb-graph-freeze").getAttribute("aria-pressed")).toBe("true");

    w.el("wb-graph-ylock").fire("click");
    expect(w.el("wb-graph-ylock").getAttribute("aria-pressed")).toBe("true");

    // Remove series via legend chip x button
    const chipX = w.el("wb-legend").children[0]?.children[2];
    chipX?.fire("click");
    expect(w.posted).toContainEqual({ kind: "graph-remove", name: "motor.pid.kp" });
  });
});

describe("STM32 Studio bottom dock (Build Diagnostics & Log Viewer)", () => {
  it("opens diagnostics on click, filters error logs, and copies error-only / all logs", async () => {
    const w = bootWb();
    // Click diagnostic item -> posts open-diag
    const firstDiagBtn = w.el("wb-diags").children[0]?.children[0];
    firstDiagBtn?.fire("click");
    expect(w.posted).toContainEqual({
      kind: "open-diag",
      file: "/fw/Core/Src/main.c",
      line: 42,
      col: 5,
    });

    // Switch to Log tab and filter errors only
    w.el("wb-tab-log").fire("click");
    expect(w.el("wb-pane-log").getAttribute("data-active")).toBe("1");
    expect(w.el("wb-log-list").children.length).toBe(3);

    w.el("wb-log-errors").fire("click");
    expect(w.el("wb-log-list").children.length).toBe(1);
    expect(w.el("wb-log-list").children[0]?.textContent).toContain("ld failed");

    // Copy error logs only
    w.el("wb-log-copy-errors").fire("click");
    await Promise.resolve();
    expect(w.copied[0]).toBe("[error] ld failed with code 1");
    expect(w.el("wb-log-copy-errors").textContent).toBe("コピー完了 ✓");

    // Collapse & expand dock
    w.el("wb-dock-toggle").fire("click");
    expect(w.el("wb-dock").getAttribute("data-collapsed")).toBe("1");
  });

  it("mounts and forwards messages cleanly", () => {
    const sent: unknown[] = [];
    const view = { options: {}, html: "", postMessage: (m: unknown) => sent.push(m) };
    mountWorkbenchPanel(view as never, DEFAULT_SEED);
    expect(view.html).toContain(WORKBENCH_PANEL_TITLE);
    pushWorkbenchMessage({ kind: "log-line", line: "hello" });
    expect(sent).toEqual([{ kind: "log-line", line: "hello" }]);
    unmountWorkbenchPanel(view as never);
    pushWorkbenchMessage({ kind: "log-line", line: "ignored" });
    expect(sent).toHaveLength(1);
  });

  it("ingests catalog roots (tree: null) for non-DebugGlobal projects and populates autocomplete + direct add", () => {
    const w = bootWb();
    w.post({
      kind: "live-types",
      tree: null,
      roots: [
        {
          name: "g_motor",
          path: "g_motor",
          address: "0x20000000",
          size: 16,
          type: "Motor",
          kind: "struct",
          children: [
            {
              name: "pid",
              path: "g_motor.pid",
              address: "0x20000000",
              size: 12,
              type: "Pid",
              kind: "struct",
              children: [
                { name: "kp", path: "g_motor.pid.kp", address: "0x20000000", size: 4, type: "float", kind: "float", children: [] },
              ],
            },
            { name: "rpm", path: "g_motor.rpm", address: "0x2000000c", size: 4, type: "float", kind: "float", children: [] },
          ],
        },
      ],
      index: {
        "g_motor.pid.kp": { size: 4, kind: "float", signed: true, type: "float" },
        "g_motor.rpm": { size: 4, kind: "float", signed: true, type: "float" },
      },
    });

    // Predictive autocomplete suggests catalog struct & members with DWARF addresses
    const picker = w.el("wb-var-picker");
    picker.value = "g_motor.";
    picker.fire("input");
    const acList = w.el("wb-ac-list");
    expect(acList.getAttribute("data-open")).toBe("1");
    expect(acList.children.length).toBeGreaterThanOrEqual(2);
    const acTexts = acList.children.map((c) => c.textContent);
    expect(acTexts.some((t) => t.includes("g_motor.pid"))).toBe(true);
    expect(acTexts.some((t) => t.includes("g_motor.rpm"))).toBe(true);
    expect(acTexts.some((t) => t.includes("0x2000000c"))).toBe(true);

    // Clicking Add on a catalog struct name adds leaves directly without falling back to var-pick
    picker.value = "g_motor";
    w.el("wb-var-add").fire("click");
    expect(w.posted).toContainEqual({ kind: "var-add", name: "g_motor.pid.kp" });
    expect(w.posted).toContainEqual({ kind: "var-add", name: "g_motor.rpm" });
    expect(w.posted.some((m) => m["kind"] === "var-pick")).toBe(false);
  });
});
