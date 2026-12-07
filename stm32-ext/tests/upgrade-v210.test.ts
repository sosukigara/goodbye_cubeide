import { describe, expect, it } from "vitest";
import { Script, createContext } from "node:vm";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  renderSidebar,
  SIDEBAR_CSS,
  SIDEBAR_SCRIPT,
  SIDEBAR_SECTIONS,
  SIDEBAR_PANEL_DEFAULT_STATE,
  type SidebarState,
} from "../src/panels/sidebar.js";
import {
  parseNewSampleLines,
  readNewSamples,
} from "../src/live/manager.js";

// --------------------------------------------------------------- minimal DOM stub
class StubText {
  nodeType = 3;
  parentNode: StubEl | null = null;
  constructor(public data: string) {}
  get parentElement(): StubEl | null {
    return this.parentNode;
  }
}

class StubEl {
  nodeType = 1;
  parentNode: StubEl | null = null;
  childNodes: (StubEl | StubText)[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, ((ev: unknown) => void)[]>();
  style: Record<string, string> = {};
  checked = false;
  disabled = false;
  scrollTop = 0;
  scrollHeight = 0;

  constructor(public tagName: string) {}

  get parentElement(): StubEl | null {
    return this.parentNode;
  }
  get children(): StubEl[] {
    return this.childNodes.filter((c): c is StubEl => c.nodeType === 1);
  }
  get firstChild(): StubEl | StubText | null {
    return this.childNodes[0] ?? null;
  }
  get classList() {
    const self = this;
    return {
      add: (c: string) => self.setAttribute("class", ((self.getAttribute("class") ?? "") + " " + c).trim()),
      remove: (c: string) =>
        self.setAttribute("class", (self.getAttribute("class") ?? "").split(/\s+/).filter((x) => x !== c).join(" ")),
      contains: (c: string) => (self.getAttribute("class") ?? "").split(/\s+/).includes(c),
    };
  }
  get className(): string {
    return this.getAttribute("class") ?? "";
  }
  set className(v: string) {
    this.setAttribute("class", v);
  }
  get value(): string {
    return this.getAttribute("value") ?? "";
  }
  set value(v: string) {
    this.setAttribute("value", String(v));
  }
  get id(): string {
    return this.getAttribute("id") ?? "";
  }
  get title(): string {
    return this.getAttribute("title") ?? "";
  }
  set title(v: string) {
    this.setAttribute("title", v);
  }
  get hidden(): boolean {
    return this.attrs.has("hidden");
  }
  set hidden(v: boolean) {
    if (v) {
      this.attrs.set("hidden", "");
    } else {
      this.attrs.delete("hidden");
    }
  }
  get dataset(): Record<string, string | undefined> {
    const self = this;
    return new Proxy({}, {
      get: (_t, k: string) => self.getAttribute("data-" + k),
      set: (_t, k: string, v: string) => {
        self.setAttribute("data-" + k, String(v));
        return true;
      },
      has: (_t, k: string) => self.attrs.has("data-" + k),
    });
  }
  get textContent(): string {
    return this.childNodes
      .map((c) => (c.nodeType === 3 ? (c as StubText).data : (c as StubEl).textContent))
      .join("");
  }
  set textContent(v: string) {
    this.childNodes = v === "" ? [] : [new StubText(String(v))];
  }
  getAttribute(n: string): string | null {
    return this.attrs.has(n) ? (this.attrs.get(n) ?? "") : null;
  }
  setAttribute(n: string, v: string): void {
    this.attrs.set(n, v);
  }
  removeAttribute(n: string): void {
    this.attrs.delete(n);
  }
  hasAttribute(n: string): boolean {
    return this.attrs.has(n);
  }
  appendChild<T extends StubEl | StubText>(c: T): T {
    c.parentNode?.removeChild(c);
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }
  removeChild<T extends StubEl | StubText>(c: T): T {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const a = this.listeners.get(type) ?? [];
    a.push(fn);
    this.listeners.set(type, a);
  }
  dispatchEvent(ev: Record<string, unknown>): boolean {
    let stopped = false;
    if (typeof ev.preventDefault !== "function") ev.preventDefault = () => undefined;
    if (typeof ev.stopPropagation !== "function") {
      ev.stopPropagation = () => {
        stopped = true;
      };
    }
    const start = ev.target as StubEl | StubText;
    let node: StubEl | null = (start.nodeType === 1 ? start : start.parentElement) as StubEl | null;
    while (node && !stopped) {
      for (const fn of node.listeners.get(String(ev.type)) ?? []) fn(ev);
      node = node.parentNode;
    }
    return true;
  }
  closest(sel: string): StubEl | null {
    let n: StubEl | null = this;
    while (n) {
      if (n.matches(sel)) return n;
      n = n.parentNode;
    }
    return null;
  }
  matches(sel: string): boolean {
    return matchCompound(this, sel.trim());
  }
  querySelectorAll(sel: string): StubEl[] {
    const parts = sel.trim().split(/\s+/);
    const out: StubEl[] = [];
    const walk = (n: StubEl) => {
      for (const c of n.children) {
        if (matchParts(c, parts)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): StubEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

function matchCompound(el: StubEl, sel: string): boolean {
  const re = /(\[[^\]]+\])|(\.[\w-]+)|(#[\w-]+)|([\w-]+)/g;
  let m: RegExpExecArray | null;
  let tagSeen = false;
  while ((m = re.exec(sel)) !== null) {
    const tok = m[0];
    if (tok.startsWith("[")) {
      const body = tok.slice(1, -1);
      const eq = body.indexOf("=");
      if (eq < 0) {
        if (!el.hasAttribute(body)) return false;
        continue;
      }
      const prev = eq > 0 ? body[eq - 1] : "=";
      const op = prev === "^" || prev === "*" || prev === "$" ? prev : "=";
      const key = op === "=" ? body.slice(0, eq) : body.slice(0, eq - 1);
      const val = body.slice(eq + 1);
      const got = el.getAttribute(key);
      const want = val.startsWith('"') ? val.slice(1, -1) : val;
      if (got === null) return false;
      if (op === "=" && got !== want) return false;
      if (op === "^" && !got.startsWith(want)) return false;
      if (op === "*" && !got.includes(want)) return false;
      if (op === "$" && !got.endsWith(want)) return false;
    } else if (tok.startsWith(".")) {
      if (!el.classList.contains(tok.slice(1))) return false;
    } else if (tok.startsWith("#")) {
      if (el.id !== tok.slice(1)) return false;
    } else if (!tagSeen) {
      if (el.tagName.toLowerCase() !== tok.toLowerCase()) return false;
      tagSeen = true;
    }
  }
  return true;
}

function matchParts(el: StubEl, parts: string[]): boolean {
  if (!matchCompound(el, parts[parts.length - 1]!)) return false;
  if (parts.length === 1) return true;
  const rest = parts.slice(0, -1);
  let p = el.parentNode;
  while (p) {
    if (matchParts(p, rest)) return true;
    p = p.parentNode;
  }
  return false;
}

const VOID = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

function decodeEntities(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|#39);/g, (_, k: string) => (
    { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" }[k] ?? k
  ));
}

function parseHtml(html: string): StubEl {
  const root = new StubEl("#root");
  const stack: StubEl[] = [root];
  let i = 0;
  const top = (): StubEl => stack[stack.length - 1]!;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (lt > i) {
      const text = decodeEntities(html.slice(i, lt));
      if (text.trim() !== "") top().appendChild(new StubText(text));
    }
    if (html.startsWith("<!--", lt)) {
      i = html.indexOf("-->", lt) + 3;
      continue;
    }
    if (html.startsWith("<!", lt)) {
      i = html.indexOf(">", lt) + 1;
      continue;
    }
    const gt = html.indexOf(">", lt);
    if (gt < 0) break;
    const inner = html.slice(lt + 1, gt);
    if (inner.startsWith("/")) {
      if (stack.length > 1) stack.pop();
      i = gt + 1;
      continue;
    }
    const selfClose = inner.endsWith("/");
    const bodyTxt = selfClose ? inner.slice(0, -1) : inner;
    const sp = bodyTxt.search(/\s/);
    const tag = (sp < 0 ? bodyTxt : bodyTxt.slice(0, sp)).toLowerCase();
    const el = new StubEl(tag);
    const attrTxt = sp < 0 ? "" : bodyTxt.slice(sp + 1);
    const are = /([\w:-]+)(?:\s*=\s*"([^"]*)")?/g;
    let am: RegExpExecArray | null;
    while ((am = are.exec(attrTxt)) !== null) {
      el.setAttribute(am[1]!, decodeEntities(am[2] ?? ""));
    }
    if (tag === "input") el.checked = el.hasAttribute("checked");
    top().appendChild(el);
    if (VOID.has(tag) || selfClose) {
      i = gt + 1;
      continue;
    }
    if (tag === "script" || tag === "style") {
      const close = html.toLowerCase().indexOf("</" + tag, gt);
      const raw = html.slice(gt + 1, close);
      if (raw !== "") el.appendChild(new StubText(raw));
      i = html.indexOf(">", close) + 1;
      continue;
    }
    stack.push(el);
    i = gt + 1;
  }
  return root;
}

interface BootOptions {
  readonly state?: SidebarState;
  readonly savedState?: Record<string, unknown>;
}

interface Booted {
  readonly root: StubEl;
  readonly posted: Record<string, unknown>[];
  readonly savedStates: Record<string, unknown>[];
  readonly timerCount: () => number;
  send(data: unknown): void;
  tick(): void;
  $(sel: string): StubEl | null;
  $$(sel: string): StubEl[];
}

function bootSidebar(opts: BootOptions = {}): Booted {
  const root = parseHtml(renderSidebar(opts.state ?? SIDEBAR_PANEL_DEFAULT_STATE));
  const body = root.querySelector("body") ?? root;
  const posted: Record<string, unknown>[] = [];
  const savedStates: Record<string, unknown>[] = [];
  const winListeners: ((ev: unknown) => void)[] = [];
  const timers: { fn: () => void; at: number }[] = [];
  let persisted: Record<string, unknown> | undefined = opts.savedState;
  let clock = 0;
  let scheduledTimers = 0;

  const document = {
    get body() {
      return body;
    },
    querySelector: (s: string) => root.querySelector(s),
    querySelectorAll: (s: string) => root.querySelectorAll(s),
    createElement: (t: string) => new StubEl(t.toLowerCase()),
    createTextNode: (t: string) => new StubText(String(t)),
    addEventListener: () => undefined,
  };
  const window = {
    addEventListener: (t: string, fn: (ev: unknown) => void) => {
      if (t === "message") winListeners.push(fn);
    },
  };
  const ctx = createContext({
    acquireVsCodeApi: () => ({
      postMessage: (m: Record<string, unknown>) => posted.push(m),
      getState: () => persisted,
      setState: (s: Record<string, unknown>) => {
        persisted = s;
        savedStates.push(structuredClone(s));
      },
    }),
    document,
    window,
    console,
    TextDecoder,
    setTimeout: (fn: () => void, ms: number) => {
      scheduledTimers += 1;
      timers.push({ fn, at: clock + (ms ?? 0) });
      return timers.length;
    },
    clearTimeout: (id: number) => {
      const idx = timers.findIndex((_, k) => k === id - 1);
      if (idx >= 0) timers.splice(idx, 1);
    },
  });
  new Script(SIDEBAR_SCRIPT).runInContext(ctx);

  return {
    root,
    posted,
    savedStates,
    timerCount: () => scheduledTimers,
    send(data: unknown) {
      for (const fn of winListeners) fn({ data });
      this.tick();
    },
    tick() {
      while (timers.length > 0) {
        clock += 1000;
        const due = timers.filter((t) => t.at <= clock);
        for (const t of due) timers.splice(timers.indexOf(t), 1);
        for (const t of due) t.fn();
      }
    },
    $: (s: string) => root.querySelector(s),
    $$: (s: string) => root.querySelectorAll(s),
  };
}

function seriesValueText(b: Booted, name: string): string | undefined {
  const row = b.$(`li[data-name="${name}"]`);
  return row?.querySelector(".vv")?.textContent;
}

// ========================================================================= 1. sidebar.ts
describe("v2.10 sidebar.ts accuracy & UX", () => {
  it("decodes negative enumerators (MODE_STOP = -1 in 1-byte 0xff) and signed unknown enum values", () => {
    const b = bootSidebar();
    b.send({
      kind: "live-types",
      index: {
        "drive.mode": {
          size: 1,
          kind: "enum",
          signed: true,
          type: "drive_mode_t",
          enumerators: [
            { name: "MODE_STOP", value: -1 },
            { name: "MODE_IDLE", value: 0 },
            { name: "MODE_RUN", value: 1 },
          ],
        },
        "sys.err": {
          size: 4,
          kind: "enum",
          signed: true,
          type: "err_t",
          enumerators: [{ name: "ERR_FATAL", value: -1 }],
        },
        "sys.uflag": {
          size: 1,
          kind: "enum",
          signed: false,
          type: "uflag_t",
          enumerators: [{ name: "OK", value: 0 }],
        },
      },
    });
    b.send({
      kind: "graph-series",
      series: [
        { name: "drive.mode", visible: true },
        { name: "sys.err", visible: true },
        { name: "sys.uflag", visible: true },
      ],
    });

    // Known negative enumerator in 1-byte two's complement (0xff == -1)
    b.send({
      kind: "live-sample",
      samples: [
        { timestamp: "t1", address: "0x20000000", name: "drive.mode", value: "0xff" },
        { timestamp: "t1", address: "0x20000004", name: "sys.err", value: "0xffffffff" },
      ],
    });
    expect(seriesValueText(b, "drive.mode")).toBe("MODE_STOP");
    expect(seriesValueText(b, "drive.mode")).not.toBe("255 (unknown)");
    expect(seriesValueText(b, "sys.err")).toBe("ERR_FATAL");

    // Unknown negative enum values decode with sign when signed: true, unsigned otherwise
    b.send({
      kind: "live-sample",
      samples: [
        { timestamp: "t2", address: "0x20000000", name: "drive.mode", value: "0xfe" },
        { timestamp: "t2", address: "0x20000004", name: "sys.err", value: "0xfffffffe" },
        { timestamp: "t2", address: "0x20000008", name: "sys.uflag", value: "0xfe" },
      ],
    });
    expect(seriesValueText(b, "drive.mode")).toBe("-2 (unknown)");
    expect(seriesValueText(b, "sys.err")).toBe("-2 (unknown)");
    expect(seriesValueText(b, "sys.uflag")).toBe("254 (unknown)");
  });

  it("decodes signed bitfields (int32_t:9 with 0x1ff -> -1, not 511) and preserves unsigned bitfields", () => {
    const b = bootSidebar();
    b.send({
      kind: "live-types",
      index: {
        "ctrl.s9": { size: 4, kind: "bitfield", signed: true, bit_size: 9, bit_offset: 0, type: "int32_t:9" },
        "ctrl.s9_off": { size: 4, kind: "bitfield", signed: true, bitSize: 9, bitOffset: 4, type: "int32_t:9" },
        "ctrl.u9": { size: 4, kind: "bitfield", signed: false, bit_size: 9, bit_offset: 0, type: "uint32_t:9" },
      },
    });
    b.send({
      kind: "graph-series",
      series: [
        { name: "ctrl.s9", visible: true },
        { name: "ctrl.s9_off", visible: true },
        { name: "ctrl.u9", visible: true },
      ],
    });

    b.send({
      kind: "live-sample",
      samples: [
        { timestamp: "t1", address: "0x20000010", name: "ctrl.s9", value: "0x000001ff" },
        { timestamp: "t1", address: "0x20000014", name: "ctrl.s9_off", value: "0x00001000" },
        { timestamp: "t1", address: "0x20000018", name: "ctrl.u9", value: "0x000001ff" },
      ],
    });
    expect(seriesValueText(b, "ctrl.s9")).toBe("-1");
    expect(seriesValueText(b, "ctrl.s9")).not.toBe("511");
    // 0x1000 >> 4 == 0x100 == -256 in 9-bit signed two's complement
    expect(seriesValueText(b, "ctrl.s9_off")).toBe("-256");
    expect(seriesValueText(b, "ctrl.u9")).toBe("511");

    // Positive value in signed 9-bit field stays positive (0x0ff == 255)
    b.send({
      kind: "live-sample",
      samples: [
        { timestamp: "t2", address: "0x20000010", name: "ctrl.s9", value: "0x000000ff" },
      ],
    });
    expect(seriesValueText(b, "ctrl.s9")).toBe("255");
  });

  it("renders collapsible section chevrons (class=\"chev\") and one-click series remove button (class=\"rm-s\")", () => {
    const html = renderSidebar();
    expect(html).toContain('class="chev"');
    expect(SIDEBAR_CSS).toContain("h2 .chev");
    expect(SIDEBAR_CSS).toContain(".rm-s");
    expect(SIDEBAR_SCRIPT).toContain("rm.className = 'rm-s'");

    const b = bootSidebar({ savedState: { collapsed: { log: true } } });
    const chevrons = b.$$("section[data-section] h2 .chev");
    expect(chevrons).toHaveLength(SIDEBAR_SECTIONS.length);

    // Restored collapsed state from vscode.getState()
    const logSec = b.$('section[data-section="log"]');
    expect(logSec?.dataset.collapsed).toBe("1");

    // Clicking a section header toggles data-collapsed and persists state
    const buildSec = b.$('section[data-section="build"]');
    const buildH2 = buildSec?.querySelector("h2");
    buildH2?.dispatchEvent({ type: "click", target: buildH2 });
    expect(buildSec?.dataset.collapsed).toBe("1");
    expect(b.savedStates.at(-1)).toEqual({ collapsed: { log: true, build: true } });

    buildH2?.dispatchEvent({ type: "click", target: buildH2 });
    expect(buildSec?.dataset.collapsed).toBe("0");
    expect(b.savedStates.at(-1)).toEqual({ collapsed: { log: true, build: false } });

    // One-click remove button in rendered series row posts graph-remove
    b.send({
      kind: "graph-series",
      series: [{ name: "sys.loop_hz", visible: true }],
    });
    const rmBtn = b.$('li[data-name="sys.loop_hz"] button.rm-s');
    expect(rmBtn).not.toBeNull();
    rmBtn?.dispatchEvent({ type: "click", target: rmBtn });
    expect(b.posted.at(-1)).toEqual({ kind: "graph-remove", name: "sys.loop_hz" });
  });

  it("short-circuits stageSamples immediately when no graph series are active", () => {
    const b = bootSidebar();
    b.send({
      kind: "live-types",
      index: {
        "sys.loop_hz": { size: 4, kind: "scalar", signed: false, type: "uint32_t" },
      },
    });

    let arrayReads = 0;
    const rawSamples = [
      { timestamp: "t1", address: "0x20000000", name: "sys.loop_hz", value: "0x00000064" },
      { timestamp: "t2", address: "0x20000000", name: "sys.loop_hz", value: "0x000000c8" },
    ];
    const trackedSamples = new Proxy(rawSamples, {
      get(target, prop, receiver) {
        if (prop === "length" || prop === "0" || prop === "1") {
          arrayReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const timersBefore = b.timerCount();
    b.send({ kind: "live-sample", samples: trackedSamples });
    expect(arrayReads).toBe(0);
    expect(b.timerCount()).toBe(timersBefore);

    // Once a series is active, stageSamples consumes the batch and updates the row
    b.send({
      kind: "graph-series",
      series: [{ name: "sys.loop_hz", visible: true }],
    });
    b.send({ kind: "live-sample", samples: trackedSamples });
    expect(arrayReads).toBeGreaterThan(0);
    expect(seriesValueText(b, "sys.loop_hz")).toBe("200");
  });
});

// ========================================================================= 2. manager.ts
describe("v2.10 parseNewSampleLines parity & performance", () => {
  it("matches readNewSamples across valid rows, CRLF, blank/whitespace lines, malformed rows, and partial tail", () => {
    const chunk = [
      "2026-12-07T01:00:00.001,0x200000bc,sys.loop_hz,0x00000064\n",
      "2026-12-07T01:00:00.002,0x200000c0,drive.mode,0xff\r\n",
      "\n",
      "\r\n",
      "   \t  \n",
      "2026-12-07T01:00:00.003,0x200000c4,missing_value_col\n",
      "2026-12-07T01:00:00.004,0x200000c8,too_many,0x01,extra\n",
      ",0x200000cc,empty_ts,0x01\n",
      "2026-12-07T01:00:00.005,,empty_addr,0x01\n",
      "2026-12-07T01:00:00.006,0x200000d0,,0x01\n",
      "2026-12-07T01:00:00.007,0x200000d4,empty_val,\r\n",
      "2026-12-07T01:00:00.008,0x200000d8,sys.ok,0x01\n",
      // Partial trailing line without newline must be ignored by both
      "2026-12-07T01:00:00.009,0x200000dc,partial,0x99",
    ].join("");

    const fast = parseNewSampleLines(chunk);
    const ref = readNewSamples(`timestamp,address,name,value\n${chunk}`, 0);

    expect(fast.samples).toEqual(ref.samples);
    expect(fast.samples).toEqual([
      { timestamp: "2026-12-07T01:00:00.001", address: "0x200000bc", name: "sys.loop_hz", value: "0x00000064" },
      { timestamp: "2026-12-07T01:00:00.002", address: "0x200000c0", name: "drive.mode", value: "0xff" },
      { timestamp: "2026-12-07T01:00:00.007", address: "0x200000d4", name: "empty_val", value: "" },
      { timestamp: "2026-12-07T01:00:00.008", address: "0x200000d8", name: "sys.ok", value: "0x01" },
    ]);
    // 12 complete lines minus 3 blank/whitespace-only lines = 9 non-empty data lines
    expect(fast.dataLines).toBe(9);
  });

  it("handles empty and whitespace-only chunks cleanly", () => {
    expect(parseNewSampleLines("")).toEqual({ samples: [], dataLines: 0 });
    expect(parseNewSampleLines("\n\r\n   \t\r\n")).toEqual({ samples: [], dataLines: 0 });
  });

  it("parses 20,000 CSV rows in under 80ms", () => {
    const N = 20_000;
    const rows = new Array<string>(N);
    for (let i = 0; i < N; i += 1) {
      rows[i] = `2026-12-07T01:02:03.${String(i % 1000).padStart(3, "0")},0x200000bc,sys.loop_hz,0x${(i & 0xffffffff).toString(16).padStart(8, "0")}\n`;
    }
    const chunk = rows.join("");

    // Brief JIT warmup on a small slice
    parseNewSampleLines(rows.slice(0, 200).join(""));

    const t0 = performance.now();
    const res = parseNewSampleLines(chunk);
    const elapsedMs = performance.now() - t0;

    expect(res.samples).toHaveLength(N);
    expect(res.dataLines).toBe(N);
    expect(elapsedMs).toBeLessThan(80);
  });
});

// ========================================================================= 3. live_poll.py
describe("v2.10 live_poll.py phase-locked scheduling", () => {
  it("stays phase-locked under simulated sleep overshoot without cumulative drift", () => {
    const scriptsDir = fileURLToPath(new URL("../scripts", import.meta.url));
    const pyCode = `
import io, json, sys
sys.path.insert(0, sys.argv[1])
import live_poll

# 1) Sustained 3ms sleep overshoot on a 10ms (100Hz) period with 2ms read work.
# Naive sleep(period - elapsed) would take 13ms/tick (~77 ticks in 1.0s).
# Phase-locked scheduling compensates wait to 5ms and hits 100 ticks in 1.0s.
t = [0.0]
waits = []
tick_starts = []

def clock():
    return t[0]

def sleeper(w):
    waits.append(round(w, 6))
    t[0] += w + 0.003  # 3ms OS overshoot every sleep

class TimedProbe:
    def read32(self, addr):
        tick_starts.append(round(t[0], 6))
        t[0] += 0.002  # 2ms SWD read
        return 0x00000042

watch = [{"address": "0x20000000", "name": "sys.loop_hz", "addr": 0x20000000, "size": 4}]
buf = io.StringIO()
tracker, guard = live_poll.poll_loop(
    TimedProbe(),
    watch,
    "unused.csv",
    hz=100,
    seconds=1.0,
    clock=clock,
    sleeper=sleeper,
    stamp=lambda: "2026-12-07T00:00:00.000",
    open_stream=lambda *a, **kw: buf,
)

# 2) Verify overrun resets phase cleanly (no burst) and counts as drop.
t2 = [0.0]
waits2 = []
call_idx = [0]

def clock2():
    return t2[0]

def sleeper2(w):
    waits2.append(round(w, 6))
    t2[0] += w

class OverrunProbe:
    def read32(self, addr):
        i = call_idx[0]
        call_idx[0] += 1
        # First tick overruns (15ms > 10ms period), subsequent ticks take 2ms
        t2[0] += 0.015 if i == 0 else 0.002
        return 0x1

buf2 = io.StringIO()
tracker2, _ = live_poll.poll_loop(
    OverrunProbe(),
    [{"address": "0x20000000", "name": "x", "addr": 0x20000000, "size": 4}],
    "unused2.csv",
    hz=100,
    seconds=0.05,
    clock=clock2,
    sleeper=sleeper2,
    stamp=lambda: "2026-12-07T00:00:00.000",
    open_stream=lambda *a, **kw: buf2,
)

max_phase_err = max(abs(ts - idx * 0.01) for idx, ts in enumerate(tick_starts))
print(json.dumps({
    "expected": tracker.expected,
    "collected": tracker.collected,
    "dropped": tracker.dropped,
    "first_wait": waits[0],
    "steady_waits_min": min(waits[1:]),
    "steady_waits_max": max(waits[1:]),
    "max_phase_err": round(max_phase_err, 6),
    "overrun_dropped": tracker2.dropped,
    "overrun_waits": waits2,
}))
`;

    const stdout = execFileSync("python3", ["-c", pyCode, scriptsDir], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const lastLine = stdout.trim().split("\n").at(-1) ?? "";
    const out = JSON.parse(lastLine) as {
      expected: number;
      collected: number;
      dropped: number;
      first_wait: number;
      steady_waits_min: number;
      steady_waits_max: number;
      max_phase_err: number;
      overrun_dropped: number;
      overrun_waits: number[];
    };

    // Full 100 ticks in 1.0s at 100Hz despite 3ms overshoot on every sleep
    expect(out.expected).toBe(100);
    expect(out.collected).toBe(100);
    expect(out.dropped).toBe(0);
    // First wait is 8ms (10ms - 2ms work); subsequent waits shrink to 5ms to cancel 3ms overshoot
    expect(out.first_wait).toBeCloseTo(0.008, 5);
    expect(out.steady_waits_min).toBeCloseTo(0.005, 5);
    expect(out.steady_waits_max).toBeCloseTo(0.005, 5);
    // Phase error stays bounded at the single-sleep overshoot (3ms), never accumulating
    expect(out.max_phase_err).toBeLessThanOrEqual(0.003001);

    // Overrun tick counts as dropped and next tick sleeps a full 8ms (not 0ms catch-up burst)
    expect(out.overrun_dropped).toBe(1);
    expect(out.overrun_waits[0]).toBeCloseTo(0.008, 5);
  });
});
