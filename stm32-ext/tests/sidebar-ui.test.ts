// Runs the sidebar webview script for real: renderSidebar() -> a stub DOM
// parsed from that exact HTML -> node:vm -> postMessage. Everything asserted
// here is observed DOM state, not a regex over source.
import { describe, expect, it } from "vitest";
import { Script, createContext } from "node:vm";
import { readFileSync } from "node:fs";
import {
  renderSidebar,
  parseSidebarMessage,
  SIDEBAR_SCRIPT,
  SIDEBAR_PANEL_DEFAULT_STATE,
  type SidebarState,
} from "../src/panels/sidebar.js";

describe("sidebar: font size is a user setting, and the columns follow it", () => {
  it("injects the configured size as a CSS variable", () => {
    expect(renderSidebar(undefined as never, 16)).toContain("--stm32ext-ui-font:16px");
    expect(renderSidebar(undefined as never, 12)).toContain("--stm32ext-ui-font:12px");
  });

  it("clamps a nonsensical setting instead of emitting broken CSS", () => {
    // A raw value would otherwise become `--stm32ext-ui-font:NaNpx`, which
    // silently invalidates every width derived from it. Out-of-range numbers
    // clamp to the bounds; a non-finite one falls back to the default.
    expect(renderSidebar(undefined as never, 0)).toContain("--stm32ext-ui-font:12px");
    expect(renderSidebar(undefined as never, 999)).toContain("--stm32ext-ui-font:16px");
    expect(renderSidebar(undefined as never, Number.NaN)).toContain("--stm32ext-ui-font:15px");
    for (const bad of [0, 999, Number.NaN, Number.POSITIVE_INFINITY]) {
      // Scoped to the CSS value, not the whole document: the inlined webview
      // script legitimately contains the `NaN` literal (numeric parse failure
      // in the shared name-path comparator), and a blanket ban on the
      // substring cannot tell that apart from a broken custom property.
      expect(renderSidebar(undefined as never, bad)).not.toContain("NaNpx");
    }
  });

  it("no table column CSS remains now the table lives in the tab", () => {
    // The 変数 table moved to the editor-area tab (variablePanel): the
    // sidebar keeps only status + controls + the tab link, so fixed column
    // vars and cell-width rules would be dead weight.
    const css = renderSidebar(undefined as never, 15);
    expect(css).not.toContain("table.live");
    expect(css).not.toContain("--valw");
    expect(css).not.toContain("--wrw");
    expect(css).not.toContain("--opw");
    expect(css).not.toContain("td.v");
    expect(css).not.toContain("td.o");
    expect(css).not.toContain("td.w");
  });

  it("sizes the text from the SAME variable the columns are sized from", () => {
    // The trap this closes: body was max(vscode-font-size, uiFontPx) while
    // the columns used uiFontPx alone, so anyone on a 16px editor font got
    // 16px glyphs in a 15px column and lost 5px of the rightmost control at
    // the DEFAULT setting. Two sources can disagree; one cannot.
    const css = renderSidebar(SIDEBAR_PANEL_DEFAULT_STATE, 15);
    const body = /body\{[^}]*font-size:([^;}]+)/.exec(css);
    expect(body?.[1]).toBe("var(--stm32ext-ui-font,15px)");
    // No second font-size source may creep back into the body rule.
    expect(body?.[1]).not.toContain("max(");
    expect(body?.[1]).not.toContain("vscode-font-size");
  });

  it("caps at 16px, and the cap is the same number in the schema", () => {
    // The name column is whatever the two fixed columns leave over, and both
    // grow with the font: name = 284 - 11.2*font at a 300px sidebar. Measured
    // in a real browser that is 13 monospace characters at the 15px default,
    // 11 at 16px, 8 at 18px and only 5 at 20px, where a 27-character name
    // reduces to "req…". The cap sits where a typical name still shows its
    // meaningful part, not merely where the layout holds together. Raising it
    // means re-running that measurement, and the schema and the clamp must
    // not drift apart while doing so.
    const css = renderSidebar(SIDEBAR_PANEL_DEFAULT_STATE, 16);
    expect(css).toContain("--stm32ext-ui-font:16px");
    // Anything larger is pulled back to the same bound.
    expect(renderSidebar(SIDEBAR_PANEL_DEFAULT_STATE, 20)).toContain("--stm32ext-ui-font:16px");
    // ...and the Settings UI offers the same range the code enforces.
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    const schema = pkg.contributes.configuration.properties["stm32ext.uiFontPx"];
    expect(schema.minimum).toBe(12);
    expect(schema.maximum).toBe(16);
  });
});

// --------------------------------------------------------------- DOM stub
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
  width = 300;
  height = 150;
  __w = 0;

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
      remove: (c: string) => self.setAttribute("class", (self.getAttribute("class") ?? "").split(/\s+/).filter((x) => x !== c).join(" ")),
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
    return this.childNodes.map((c) => (c.nodeType === 3 ? (c as StubText).data : (c as StubEl).textContent)).join("");
  }
  set textContent(v: string) {
    this.__w += 1;
    this.childNodes = v === "" ? [] : [new StubText(String(v))];
  }
  set innerHTML(v: string) {
    this.__w += 1;
    docStats.innerHtml += 1;
    this.childNodes = [new StubText(String(v))];
  }
  get innerHTML(): string {
    return this.textContent;
  }
  getAttribute(n: string): string | null {
    return this.attrs.has(n) ? this.attrs.get(n) ?? "" : null;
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
  insertBefore<T extends StubEl | StubText>(c: T, ref: StubEl | StubText): T {
    const i = this.childNodes.indexOf(ref);
    c.parentNode?.removeChild(c);
    c.parentNode = this;
    if (i < 0) {
      this.childNodes.push(c);
    } else {
      this.childNodes.splice(i, 0, c);
    }
    return c;
  }
  removeChild<T extends StubEl | StubText>(c: T): T {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const a = this.listeners.get(type) ?? [];
    a.push(fn);
    this.listeners.set(type, a);
  }
  dispatchEvent(ev: Record<string, unknown>): boolean {
    if (typeof ev.preventDefault !== "function") ev.preventDefault = () => undefined;
    const start = ev.target as StubEl | StubText;
    let node: StubEl | null = (start.nodeType === 1 ? start : start.parentElement) as StubEl | null;
    while (node) {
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
  focus(): void {
    activeEl = this;
  }
  blur(): void {
    if (activeEl === this) activeEl = null;
  }
}

const docStats = { innerHtml: 0 };
let activeEl: StubEl | null = null;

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
      // CSS puts the operator before the "=": [a^="v"], so the key ends one
      // character earlier whenever an operator is present.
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

// --------------------------------------------------------- HTML mini parser
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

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

// -------------------------------------------------------------- boot harness
interface Booted {
  readonly doc: StubEl;
  readonly body: StubEl;
  readonly posted: Record<string, unknown>[];
  readonly prompts: { message: string; initial: string }[];
  answer(v: string | null): void;
  send(data: unknown): void;
  tick(): void;
  flushRaf(): void;
  $(sel: string): StubEl | null;
  $$(sel: string): StubEl[];
}

function boot(state: SidebarState = SIDEBAR_PANEL_DEFAULT_STATE): Booted {
  docStats.innerHtml = 0;
  const root = parseHtml(renderSidebar(state));
  const body = root.querySelector("body") ?? root;
  const posted: Record<string, unknown>[] = [];
  const prompts: { message: string; initial: string }[] = [];
  const raf: (() => void)[] = [];
  const winListeners: ((ev: unknown) => void)[] = [];

  const document = {
    get body() {
      return body;
    },
    get activeElement() {
      return activeEl;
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
    prompt: (message: string, initial?: string) => {
      prompts.push({ message, initial: String(initial) });
      return promptAnswer;
    },
  };
  let promptAnswer: string | null = null;
  const timers: { fn: () => void; at: number }[] = [];
  let clock = 0;
  const ctx = createContext({
    acquireVsCodeApi: () => ({ postMessage: (m: Record<string, unknown>) => posted.push(m) }),
    document,
    window,
    console,
    TextDecoder,
    setTimeout: (fn: () => void, ms: number) => {
      timers.push({ fn, at: clock + (ms ?? 0) });
      return timers.length;
    },
    clearTimeout: (id: number) => {
      const i = timers.findIndex((_, k) => k === id - 1);
      if (i >= 0) timers.splice(i, 1);
    },
    requestAnimationFrame: (fn: () => void) => {
      raf.push(fn);
      return raf.length;
    },
  });
  new Script(SIDEBAR_SCRIPT).runInContext(ctx);

  return {
    doc: root,
    body,
    posted,
    prompts,
    answer: (v) => { promptAnswer = v; },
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
      while (raf.length > 0) (raf.shift() as () => void)();
    },
    flushRaf() {
      while (raf.length > 0) (raf.shift() as () => void)();
    },
    $: (s: string) => root.querySelector(s),
    $$: (s: string) => root.querySelectorAll(s),
  };
}

// ------------------------------------------------------------------ fixtures
interface Leaf {
  readonly path: string;
  readonly size: number;
  readonly kind: string;
  readonly signed?: boolean;
  readonly type?: string;
  readonly enumerators?: { name: string; value: number }[];
  readonly length?: number;
  readonly bit_size?: number;
  readonly bit_offset?: number;
}

function leaf(l: Leaf): Record<string, unknown> {
  // No kind default: Leaf.kind is required so the spread always carries it;
  // the old "scalar" literal was dead (always overwritten), which TS2783 flags.
  return { children: [], signed: false, type: "int", ...l, name: l.path.split(".").pop() };
}

function node(name: string, type: string, children: unknown[]): Record<string, unknown> {
  return { name, type, kind: "struct", size: 16, address: "0x20000000", children };
}

function indexOf(leaves: Leaf[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const l of leaves) {
    const { path, ...meta } = l;
    out[path] = meta;
  }
  return out;
}

const TYPE_TREE: { tree: Record<string, unknown>; index: Record<string, unknown> } = (() => {
  const leaves: Leaf[] = [
    { path: "sys.loop_hz", size: 4, kind: "scalar", signed: true, type: "int32_t" },
    { path: "sys.bias", size: 4, kind: "float", type: "float" },
    { path: "sys.stamp_ns", size: 8, kind: "scalar", signed: false, type: "uint64_t" },
    { path: "sys.tag", size: 4, kind: "string", type: "char[4]", length: 4 },
    { path: "drive.mode", size: 4, kind: "enum", type: "drive_mode_t", enumerators: [{ name: "MODE_IDLE", value: 0 }, { name: "MODE_FOLLOW", value: 2 }] },
    { path: "drive.motor_timeout", size: 1, kind: "scalar", signed: false, type: "uint8_t" },
    { path: "drive.emergency.req", size: 1, kind: "bool", type: "_Bool" },
    { path: "drive.emergency.flag", size: 1, kind: "scalar", signed: false, type: "uint8_t" },
    { path: "drive.controller.up", size: 1, kind: "bool", type: "_Bool" },
    { path: "drive.controller.down", size: 1, kind: "bool", type: "_Bool" },
    { path: "drive.kp", size: 4, kind: "float", type: "float" },
  ];
  const tree = {
    name: "DebugGlobal",
    type: "DebugGlobal",
    kind: "struct",
    size: 976,
    children: [
      node("sys", "SysState", leaves.filter((l) => l.path.startsWith("sys.")).map(leaf)),
      {
        name: "drive",
        type: "DriveState",
        kind: "struct",
        size: 64,
        children: [
          leaf({ path: "drive.mode", size: 4, kind: "enum", type: "drive_mode_t", enumerators: [{ name: "MODE_IDLE", value: 0 }, { name: "MODE_FOLLOW", value: 2 }] }),
          leaf({ path: "drive.motor_timeout", size: 1, kind: "scalar", signed: false, type: "uint8_t" }),
          node("emergency", "Emergency", [leaf({ path: "drive.emergency.req", size: 1, kind: "bool", type: "_Bool" }), leaf({ path: "drive.emergency.flag", size: 1, kind: "scalar", signed: false, type: "uint8_t" })]),
          node("controller", "Controller", [leaf({ path: "drive.controller.up", size: 1, kind: "bool", type: "_Bool" }), leaf({ path: "drive.controller.down", size: 1, kind: "bool", type: "_Bool" })]),
          leaf({ path: "drive.kp", size: 4, kind: "float", type: "float" }),
        ],
      },
    ],
  };
  return { tree, index: indexOf(leaves) };
})();

function bigTree(group: string, n: number): { tree: Record<string, unknown>; index: Record<string, unknown> } {
  const leaves: Leaf[] = [];
  const children: unknown[] = [];
  for (let i = 0; i < n; i += 1) {
    leaves.push({ path: `${group}.leaf${i}`, size: 4, kind: "scalar", signed: false, type: "uint32_t" });
    children.push(leaf({ path: `${group}.leaf${i}`, size: 4, kind: "scalar", signed: false, type: "uint32_t" }));
  }
  return {
    tree: { name: "DebugGlobal", type: "DebugGlobal", kind: "struct", size: 976, children: [node(group, "Periph", children)] },
    index: indexOf(leaves),
  };
}

function sample(name: string, value: string): Record<string, string> {
  return { timestamp: "2026-09-28T01:22:52.037", address: "0x200000b4", name, value };
}

const withTree = (b: Booted, t = TYPE_TREE): Booted => {
  b.send({ kind: "live-types", tree: t.tree, index: t.index });
  return b;
};

/**
 * The shape the real resolver emits, measured on `build-ext/unit_omni3.elf`
 * with `--all-members`: 327 leaf nodes, none of whose `name` contains a dot
 * (they carry the last segment) alongside a `path` with the full dotted path,
 * and most nested types NAMELESS (`struct <anonymous>`). The earlier fixture
 * gave every type a name and no node a `path`, which is why a rendering defect
 * shipped: every leaf row drew an EMPTY name column while its value column
 * filled in normally.
 */
function realTree(): { tree: Record<string, unknown>; index: Record<string, unknown> } {
  const anon = (name: string, children: unknown[]): Record<string, unknown> =>
    ({ name, type: "struct <anonymous>", kind: "struct", size: 16, address: "0x20000000", children });
  const leaves: Leaf[] = [];
  const group = (name: string, n: number, size: number, type: string): Record<string, unknown> => {
    const children: unknown[] = [];
    for (let i = 0; i < n; i += 1) {
      const l: Leaf = { path: `${name}.m${i}`, size, kind: size === 1 ? "bool" : "scalar", type };
      leaves.push(l);
      children.push(leaf(l));
    }
    return anon(name, children);
  };
  return {
    tree: {
      name: "debug",
      type: "DebugGlobal",
      kind: "struct",
      size: 976,
      children: [
        group("sys", 14, 4, "uint32_t"),
        group("comm", 11, 1, "_Bool"),
        { name: "drive", type: "struct <anonymous>", kind: "struct", size: 64, address: "0x20000100",
          children: [group2("controller", 16, 1, "_Bool"), { name: "mode", type: "int", kind: "scalar", size: 4, children: [] }] },
      ],
    },
    index: indexOf(leaves),
  };
  function group2(name: string, n: number, size: number, type: string): Record<string, unknown> {
    const children: unknown[] = [];
    for (let i = 0; i < n; i += 1) {
      const l: Leaf = { path: `drive.${name}.m${i}`, size, kind: "bool", type };
      children.push(leaf(l));
    }
    return { name, type: "Controller", kind: "struct", size: 16, address: "0x20000108", children };
  }
}


// --------------------------------------------------------------------- tests






describe("sidebar: states and affordances", () => {
  
  it("pause is one toggle and is visible on screen in both states", () => {
    const b = withTree(boot());
    b.send({ kind: "live-status", state: "running" });
    const t = b.$('[data-testid="live-pause-toggle"]');
    expect(b.$$('[data-testid="live-pause-toggle"]').length).toBe(1);
    expect(t?.textContent).toBe("一時停止");
    expect(b.$('[data-testid="live-state"]')?.textContent).toBe("監視中");
    t?.dispatchEvent({ type: "click", target: t });
    expect(b.posted.at(-1)).toEqual({ kind: "live-pause" });
    b.send({ kind: "live-status", state: "paused" });
    expect(t?.textContent).toBe("再開");
    expect(b.$('[data-testid="live-state"]')?.textContent).toBe("一時停止");
    t?.dispatchEvent({ type: "click", target: t });
    expect(b.posted.at(-1)).toEqual({ kind: "live-resume" });
  });

  it("shows the host's error text and detail instead of a bare state word", () => {
    // The host funnels every failure explanation through postStatus(text, detail)
    // (extension.ts:485-487, and :755 / :904 / :999 are the real call sites).
    const b = boot();
    b.send({ kind: "live-status", state: "error", text: "USBError: [Errno 110] Operation timed out" });
    expect(b.$('[data-testid="live-status-text"]')?.textContent).toBe("USBError: [Errno 110] Operation timed out");
    expect(b.$('[data-testid="live-state"]')?.textContent).toBe("エラー");
    b.send({
      kind: "live-status",
      state: "error",
      text: "プローブ競合のため開始しませんでした",
      detail: "別のセッションが ST-LINK を掴んでいます。サイドバー「停止」で解放してください。",
    });
    expect(b.$('[data-testid="live-status-text"]')?.textContent).toBe("プローブ競合のため開始しませんでした");
    expect(b.$('[data-testid="live-detail"]')?.textContent).toContain("別のセッションが ST-LINK を掴んでいます");
    // A later state push must not resurrect the stale reason.
    b.send({ kind: "live-status", state: "idle", text: "停止しました (プローブ解放)" });
    expect(b.$('[data-testid="live-status-text"]')?.textContent).toBe("停止しました (プローブ解放)");
    expect(b.$('[data-testid="live-detail"]')?.textContent).toBe("");
  });

  it("an empty watchlist routes 監視開始 into the variable-add flow", () => {
    const b = boot();
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, selectedDir: "/fw/a" } });
    const start = b.$('[data-testid="live-start"]');
    expect(start?.disabled).toBe(false);
    start?.dispatchEvent({ type: "click", target: start });
    expect(b.posted.at(-1)).toEqual({ kind: "live-add-watch" });
    b.send({ kind: "live-watchlist", names: ["sys.loop_hz"] });
    b.$('[data-testid="live-start"]')?.dispatchEvent({ type: "click", target: b.$('[data-testid="live-start"]') });
    expect(b.posted.at(-1)).toEqual({ kind: "live-start" });
  });

  it("監視開始 with no project still refuses instead of opening anything", () => {
    const b = boot();
    const start = b.$('[data-testid="live-start"]');
    expect(start?.disabled).toBe(true);
    start?.dispatchEvent({ type: "click", target: start });
    expect(b.posted).toHaveLength(0);
  });

  it("disables the eight live buttons and states why", () => {
    const b = boot();
    const why = (): string => b.$('[data-testid="live-why"]')?.textContent ?? "";
    expect(b.$('[data-testid="live-start"]')?.disabled).toBe(true);
    expect(why()).toContain("プロジェクト未選択");
    expect(b.$('[data-testid="live-export-csv"]')?.disabled).toBe(true);
    expect(b.$('[data-testid="live-stop"]')?.title).toBe("監視していません");
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, selectedDir: "/fw/a" } });
    // An empty watchlist no longer disables the button: pressing it opens the
    // variable-add flow, so the hint names what the press will do.
    expect(b.$('[data-testid="live-start"]')?.disabled).toBe(false);
    expect(why()).toContain("監視開始で「変数追加」が開きます");
    b.send({ kind: "live-watchlist", names: ["sys.loop_hz"] });
    expect(b.$('[data-testid="live-start"]')?.disabled).toBe(false);
    expect(why()).not.toContain("プロジェクト未選択");
    expect(why()).not.toContain("監視する変数がありません");
    withTree(b);
    b.send({ kind: "live-status", state: "running" });
    expect(b.$('[data-testid="live-start"]')?.disabled).toBe(true);
    expect(b.$('[data-testid="live-stop"]')?.disabled).toBe(false);
    expect(b.$('[data-testid="live-export-csv"]')?.disabled).toBe(false);
    expect(why()).toContain("監視中です");
  });

  it("flash-retry is revealed by a failure and hidden again on the next attempt", () => {
    const b = boot();
    const retry = b.$('[data-testid="flash-retry"]');
    expect(retry?.hidden).toBe(true);
    b.send({ kind: "flash-progress", phase: "書き込み中 (verify 付き)…", percent: null });
    expect(retry?.hidden).toBe(true);
    b.send({ kind: "flash-progress", phase: "書き込み失敗: probe busy", percent: null });
    expect(retry?.hidden).toBe(false);
    expect(retry?.disabled).toBe(false);
    // extension.ts:2283 reports a missing configuration as a phase. It is not
    // a flash attempt, so 書込 must be usable again, not stuck on 書き込み中です.
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, elfPath: "build-ext/fw.elf" } });
    b.send({ kind: "flash-progress", phase: "設定不足: probe / interface / resetMode を設定してください", percent: null });
    expect(b.$('[data-testid="flash-start"]')?.disabled).toBe(false);
    expect(retry?.hidden).toBe(true);
    b.send({ kind: "flash-progress", phase: "先にビルドしてください", percent: null });
    expect(b.$('[data-testid="flash-start"]')?.disabled).toBe(false);
    b.send({ kind: "flash-progress", phase: "書き込み中 (verify 付き)…", percent: null });
    expect(b.$('[data-testid="flash-start"]')?.disabled).toBe(true);
    expect(b.$('[data-testid="flash-why"]')?.textContent).toContain("書き込み中");
    b.send({ kind: "flash-progress", phase: "failed", percent: null });
    expect(retry?.hidden).toBe(false);
    b.send({ kind: "flash-progress", phase: "erasing", percent: 0 });
    expect(retry?.hidden).toBe(true);
  });

  it("a successful flash leaves 書込 clickable again", () => {
    const b = boot();
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, elfPath: "build-ext/fw.elf" } });
    b.send({ kind: "flash-progress", phase: "書き込み成功 (verify OK)", percent: 100 });
    expect(b.$('[data-testid="flash-start"]')?.disabled).toBe(false);
    expect(b.$('[data-testid="flash-retry"]')?.hidden).toBe(true);
  });

  it("flash-start explains a missing ELF instead of silently doing nothing", () => {
    const b = boot();
    expect(b.$('[data-testid="flash-start"]')?.disabled).toBe(true);
    expect(b.$('[data-testid="flash-why"]')?.textContent).toContain("ELF がありません");
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, elfPath: "build-ext/fw.elf" } });
    expect(b.$('[data-testid="flash-start"]')?.disabled).toBe(false);
  });

  it("build progress reaches the screen and blocks a second build", () => {
    const b = boot();
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, selectedDir: "/fw/a" } });
    b.send({ kind: "build-progress", phase: "CC foo.c", percent: 40, done: 4, total: 10 });
    expect(b.$('[data-testid="build-pct"]')?.textContent).toBe("4/10 40%");
    expect(b.$('[data-testid="build-bar"]')?.getAttribute("value")).toBe("40");
    expect(b.$('[data-testid="build-pill"]')?.textContent).toBe("CC foo.c");
    expect(b.$('[data-testid="build-run"]')?.disabled).toBe(true);
  });

  it("project-select posts the dir of the row that was clicked", () => {
    const b = boot();
    b.send({
      kind: "live-bootstrap",
      project: "/fw/a",
      hz: 100,
      state: { ...SIDEBAR_PANEL_DEFAULT_STATE, selectedDir: "/fw/a", projects: [{ name: "a", dir: "/fw/a" }, { name: "b", dir: "/fw/b" }] },
    });
    const row = b.$('[data-dir="/fw/b"]');
    row?.dispatchEvent({ type: "click", target: row });
    expect(b.posted.at(-1)).toEqual({ kind: "project-select", dir: "/fw/b" });
  });

  it("drop and log land as differences, and removed nodes stay silent", () => {
    const b = boot();
    b.send({ kind: "live-drop", summary: "ticks=790 collected=787" });
    expect(b.$('[data-testid="live-drop-rate"]')?.textContent).toBe("ticks=790 collected=787");
    b.send({ kind: "live-unresolved", names: ["sys.gone"] });
    expect(b.$('[data-testid="live-unresolved"]')).toBeNull();
    b.send({ kind: "live-write-result", message: "書き込ました" });
    expect(b.$('[data-testid="live-write-result"]')).toBeNull();
    b.send({ kind: "log-append", lines: ["[live] started", "[live] tick"] });
    expect(b.$('[data-testid="log-tail"]')?.textContent).toContain("[live] started");
    expect(docStats.innerHtml).toBe(0);
  });

  it("live section is status + controls + tab link, and stray table messages stay silent", () => {
    const b = boot();
    const section = b.$('[data-section="live"]');
    expect(section).not.toBeNull();
    for (const id of ["live-state", "live-source", "live-hz", "live-drop-rate",
      "live-start", "live-stop", "live-pause-toggle", "live-reconnect",
      "live-add-watch", "live-export-csv", "variable-open",
      "live-why", "live-status-text", "live-detail"]) {
      expect(b.$(`[data-testid="${id}"]`)).not.toBeNull();
    }
    for (const id of ["live-write-result", "live-unresolved", "live-search",
      "live-tree", "live-rows", "live-empty", "live-add-note"]) {
      expect(b.$(`[data-testid="${id}"]`)).toBeNull();
    }
    expect(b.$('[data-testid="variable-open"]')?.getAttribute("href")).toBe("command:stm32ext.showVariables");
    b.send({ kind: "live-types", tree: TYPE_TREE.tree, index: TYPE_TREE.index });
    b.send({ kind: "live-sample", samples: [sample("sys.loop_hz", "0x00000064")] });
    b.send({ kind: "live-unresolved", names: ["sys.gone"] });
    b.send({ kind: "live-write-result", message: "書き込ました" });
    expect(b.$('[data-testid="live-status-text"]')?.textContent).toBe("");
  });

  it("writes to no testid its own HTML cannot contain", () => {
    // The defect is invisible by construction — el() returns null and setText
    // guards, so the two messages were accepted and thrown away while the code
    // still claimed to report them. Both ids are in the absent list asserted
    // above, and the write feedback surface is the editor-area variable tab
    // (variablePanel), which already handles both. So the writes go; the
    // elements do not come back.
    for (const id of ["live-unresolved", "live-write-result"]) {
      expect(SIDEBAR_SCRIPT, `el('${id}') has no element to write to`).not.toContain(`el('${id}')`);
    }
  });

  it("the log offers clear, local filtering without dead host messages, and an Output link", () => {
    const b = boot();
    expect(b.$('[data-testid="log-open"]')?.getAttribute("href")).toBe("command:stm32ext.showLog");
    expect(b.$('[data-testid="log-copy"]')?.disabled).toBe(true);
    b.send({ kind: "log-append", lines: ["[live] started", "[diag] probing"] });
    expect(b.$('[data-testid="log-copy"]')?.disabled).toBe(false);
    const filter = b.$('[data-testid="log-filter"]');
    filter!.value = "diag";
    filter?.dispatchEvent({ type: "input", target: filter });
    expect(b.$('[data-testid="log-tail"]')?.textContent).toBe("[diag] probing\n");
    b.tick();
    expect(b.posted.some((m) => m.kind === "log-filter")).toBe(false);
    const clr = b.$('[data-testid="log-clear"]');
    clr?.dispatchEvent({ type: "click", target: clr });
    expect(b.posted.at(-1)).toEqual({ kind: "log-clear" });
    expect(b.$('[data-testid="log-tail"]')?.textContent).toBe("");
    expect(b.$('[data-testid="log-copy"]')?.disabled).toBe(true);
  });
});

describe("sidebar: graph section is a launcher plus a series list, not a second plot", () => {
  it("offers a launcher that routes to the real graph panel command", () => {
    const b = boot();
    const open = b.$('[data-testid="graph-open"]');
    expect(open?.getAttribute("href")).toBe("command:stm32ext.showGraph");
    expect(open?.getAttribute("role")).toBe("button");
    expect(open?.textContent).toBe("グラフを開く");
  });

  it("no longer renders a canvas, so there is exactly one plotter", () => {
    const b = boot();
    expect(b.$$("canvas").length).toBe(0);
    expect(b.$('[data-testid="graph-canvas"]')).toBeNull();
    expect(b.$('[data-section="graph"]')).not.toBeNull();
  });

  it("lists each series from graph-series with its visibility and colour", () => {
    const b = withTree(boot());
    b.send({
      kind: "graph-series",
      series: [
        { name: "sys.bias", color: "#4c9aff", visible: true },
        { name: "drive.mode", color: "#f78166", visible: false },
      ],
    });
    const rows = b.$$('[data-testid="graph-series"] li');
    expect(rows.map((r) => r.dataset.name)).toEqual(["sys.bias", "drive.mode"]);
    expect(rows.map((r) => r.dataset.visible)).toEqual(["1", "0"]);
    expect(rows[0]!.children[0]!.style.background).toBe("#4c9aff");
    expect(rows[1]!.children[3]!.textContent).toBe("非表示");
    // The list is the display. The input is a separate entry field and stays
    // empty, so nothing it holds can be mistaken for the current selection.
    expect(b.$('[data-testid="graph-input"]')?.value).toBe("");
  });

  it("shows the last DECODED value per series, updated in place, not the bit pattern", () => {
    const b = withTree(boot());
    b.send({ kind: "graph-series", series: [{ name: "sys.bias", color: "#4c9aff", visible: true }] });
    const li = b.$('[data-testid="graph-series"] li');
    expect(li?.children[2]?.textContent).toBe("—");
    const writesAtBuild = li?.children[2]?.__w ?? 0;
    b.send({ kind: "live-sample", samples: [sample("sys.bias", "0x3f800000")] });
    expect(li?.children[2]?.textContent).toBe("1.00000");
    b.send({ kind: "live-sample", samples: [sample("sys.bias", "0xc0490fdb")] });
    expect(li?.children[2]?.textContent).toBe("-3.14159");
    // Same <li> throughout, and only the value cell is rewritten: no re-render.
    expect(b.$('[data-testid="graph-series"] li')).toBe(li);
    expect((li?.children[2]?.__w ?? 0) - writesAtBuild).toBe(2);
  });

  it("an empty series set says so instead of showing a blank box", () => {
    const b = boot();
    expect(b.$('[data-testid="graph-series"] li')?.textContent).toBe("系列がありません");
    b.send({ kind: "graph-series", series: [{ name: "sys.loop_hz", color: "#4c9aff", visible: true }] });
    expect(b.$('[data-testid="graph-series"] li')?.dataset.name).toBe("sys.loop_hz");
  });

  it("keeps graph-add enabled for empty picker browsing, gates remove on text, and asks the host picker", () => {
    const b = boot();
    const add = b.$('[data-testid="graph-add"]');
    const rm = b.$('[data-testid="graph-remove"]');
    expect(add?.disabled).toBe(false);
    expect(rm?.disabled).toBe(true);
    expect(b.$('[data-testid="graph-why"]')?.textContent).toContain("変数名を入力");
    add?.dispatchEvent({ type: "click", target: add });
    expect(b.posted.at(-1)).toEqual({ kind: "var-pick", query: "" });
    const input = b.$('[data-testid="graph-input"]');
    input!.value = "sys.loop_hz";
    input?.dispatchEvent({ type: "input", target: input });
    expect(add?.disabled).toBe(false);
    expect(rm?.disabled).toBe(false);
    add?.dispatchEvent({ type: "click", target: add });
    expect(b.posted.at(-1)).toEqual({ kind: "var-pick", query: "sys.loop_hz" });
    rm?.dispatchEvent({ type: "click", target: rm });
    expect(b.posted.at(-1)).toEqual({ kind: "var-pick", query: "sys.loop_hz" });
    b.send({ kind: "graph-series", series: [{ name: "sys.loop_hz", color: "#4c9aff", visible: true }] });
    b.posted.length = 0;
    rm?.dispatchEvent({ type: "click", target: rm });
    expect(b.posted).toEqual([{ kind: "graph-remove", name: "sys.loop_hz" }]);
  });

  it("adding an already-plotted series is a no-op with a reason, not a second add", () => {
    // The box used to hold the plotted list, so 追加 re-posted every name in it.
    // The host's addSeries() dedups, which is why this produced no error and no
    // change either: the press looked broken. The webview is where the answer
    // has to be, and it has to be visible.
    const b = withTree(boot());
    b.send({ kind: "graph-series", series: [{ name: "sys.bias", color: "#4c9aff", visible: true }] });
    const input = b.$('[data-testid="graph-input"]');
    input!.value = "sys.bias";
    input?.dispatchEvent({ type: "input", target: input });
    b.posted.length = 0;
    b.$('[data-testid="graph-add"]')?.dispatchEvent({ type: "click", target: b.$('[data-testid="graph-add"]') });
    expect(b.posted).toEqual([]);
    expect(b.$('[data-testid="graph-note"]')?.textContent).toContain("sys.bias");
    expect(b.$('[data-testid="graph-note"]')?.textContent).toContain("追加済み");
  });

  it("deleting a series the graph does not have says so instead of doing nothing", () => {
    const b = withTree(boot());
    b.send({ kind: "graph-series", series: [{ name: "sys.bias", color: "#4c9aff", visible: true }] });
    const input = b.$('[data-testid="graph-input"]');
    input!.value = "sys.loop_hz";
    input?.dispatchEvent({ type: "input", target: input });
    b.posted.length = 0;
    b.$('[data-testid="graph-remove"]')?.dispatchEvent({ type: "click", target: b.$('[data-testid="graph-remove"]') });
    expect(b.posted).toEqual([]);
    expect(b.$('[data-testid="graph-note"]')?.textContent).toContain("sys.loop_hz");
  });

  it("the input is an entry field: the plotted list never lands in it", () => {
    // One control wearing two hats is the root cause: with the current series
    // list sitting in the box, a caret edit produces `sys.biassys.loop_hz`,
    // which the host accepts verbatim and which can then never receive a
    // sample — a blank legend entry with no error anywhere.
    const b = withTree(boot());
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, graphSeries: ["sys.bias", "sys.loop_hz"] } });
    const input = b.$('[data-testid="graph-input"]');
    expect(input?.value).toBe("");
    b.send({ kind: "graph-series", series: [{ name: "sys.bias", color: "#4c9aff", visible: true }] });
    expect(input?.value).toBe("");
    // The list is the display, and it still tracks the host.
    expect(b.$$('[data-testid="graph-series"] li').map((r) => r.dataset.name)).toEqual(["sys.bias"]);
    // A half-typed name survives every host push: nothing writes the box, so
    // the activeElement guard the input needed is no longer load-bearing.
    input!.value = "sys.l";
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, graphSeries: ["sys.loop_hz"] } });
    b.send({ kind: "graph-series", series: [{ name: "sys.bias", color: "#4c9aff", visible: true }] });
    expect(input?.getAttribute("value")).toBe("sys.l");
  });

  it("an unresolvable name is the host's to reject, not the sidebar's to add", () => {
    // The QuickPick only offers names livePanel.variableCandidates() knows, so
    // an unresolvable string has nothing to accept. Routing the ask through it
    // is what keeps a typo out of the series set.
    const b = withTree(boot());
    const input = b.$('[data-testid="graph-input"]');
    input!.value = "sys.biassys.loop_hz";
    input?.dispatchEvent({ type: "input", target: input });
    b.posted.length = 0;
    b.$('[data-testid="graph-add"]')?.dispatchEvent({ type: "click", target: b.$('[data-testid="graph-add"]') });
    expect(b.posted).toEqual([{ kind: "var-pick", query: "sys.biassys.loop_hz" }]);
  });

  
  it("the graph input offers completion for leaves and struct groups", () => {
    const b = withTree(boot());
    const values = b.$$('[data-testid="graph-names"] option').map((o) => o.getAttribute("value"));
    // Every leaf is offered...
    expect(values).toContain("sys.loop_hz");
    expect(values).toContain("drive.emergency.req");
    // ...and so is every struct node above them: `drive.emergency` is a valid
    // graph target (the host expands it to its leaves), so hiding the groups
    // made the picker look incapable of something it does.
    expect(values).toContain("drive");
    expect(values).toContain("drive.emergency");
    expect(values).toContain("drive.controller");
    // Groups precede leaves: when the option list is truncated, the names that
    // survive are the ones carrying a whole subtree. Plain lexicographic order
    // is deliberately not the contract any more.
    const isGroup = (v: string | null | undefined): boolean =>
      typeof v === "string" &&
      values.some((o) => typeof o === "string" && o !== v && (o.startsWith(v + ".") || o.startsWith(v + "[")));
    const firstLeaf = values.findIndex((v) => !isGroup(v));
    for (let i = 0; i < values.length && firstLeaf >= 0; i += 1) {
      if (isGroup(values[i])) {
        expect(i, values[i] + " is a group and must precede every leaf").toBeLessThan(firstLeaf);
      }
    }
  });

  it("the graph input is wired to the completion list", () => {
    const b = boot();
    expect(b.$('[data-testid="graph-input"]')?.getAttribute("list")).toBe("graph-name-list");
  });

  it("several series at once is the host picker's multi-select, not a comma list", () => {
    // The host used to seed this field with graphSeries.join(", ") and the
    // sidebar split it back apart. Splitting a seeded display is what made one
    // control look like two; the QuickPick is canSelectMany, so choosing three
    // rows there is the multi-name path now.
    const b = withTree(boot());
    const input = b.$('[data-testid="graph-input"]');
    input!.value = "sys.loop_hz, drive.mode ,  sys.bias ,";
    input?.dispatchEvent({ type: "input", target: input });
    b.posted.length = 0;
    b.$('[data-testid="graph-add"]')?.dispatchEvent({ type: "click", target: b.$('[data-testid="graph-add"]') });
    // The typed text reaches the picker verbatim, so a comma shows up in the
    // QuickPick filter and matches nothing instead of becoming a series called
    // "sys.loop_hz, drive.mode ,  sys.bias ,".
    expect(b.posted).toEqual([{ kind: "var-pick", query: "sys.loop_hz, drive.mode ,  sys.bias ," }]);
    // Nothing is added locally on a press: the host's graph-series echo is the
    // only writer of the list, so the two surfaces cannot disagree.
    expect(b.$('[data-testid="graph-series"] li')?.textContent).toBe("系列がありません");
  });

  it("a host state push does not wipe a name the user is typing", () => {
    const b = boot();
    const input = b.$('[data-testid="graph-input"]');
    input!.focus();
    input!.value = "sys.l";
    // The host pushes state on every build settle / project select / flash phase,
    // and publishSeries() fires again on every add/remove. None of them writes
    // this box, so the half-typed name is safe whether or not it has focus.
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, graphSeries: ["sys.loop_hz"] } });
    b.send({ kind: "graph-series", series: [{ name: "sys.loop_hz", color: "#4c9aff", visible: true }] });
    expect(input?.value).toBe("sys.l");
    // The list the push describes did land, though.
    expect(b.$('[data-testid="graph-series"] li')?.dataset.name).toBe("sys.loop_hz");
    input!.blur();
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, graphSeries: ["sys.loop_hz"] } });
    expect(input?.value).toBe("sys.l");
  });
});


describe("parseSidebarMessage: the messages the sidebar still sends", () => {
  it("accepts the log controls", () => {
    expect(parseSidebarMessage({ kind: "log-clear" })?.kind).toBe("log-clear");
    expect(parseSidebarMessage({ kind: "log-filter", text: "drop" })?.name).toBe("drop");
  });

  it("accepts var-pick with its query, and refuses a nameless one", () => {
    // The host routes this to the one QuickPick the graph panel already uses;
    // without a string seed there is nothing to filter the candidates with.
    expect(parseSidebarMessage({ kind: "var-pick", query: "sys." }))
      .toEqual({ kind: "var-pick", dir: "", name: "", value: "", query: "sys." });
    expect(parseSidebarMessage({ kind: "var-pick", query: "" })?.query).toBe("");
    expect(parseSidebarMessage({ kind: "var-pick" })).toBeNull();
    expect(parseSidebarMessage({ kind: "var-pick", query: 7 })).toBeNull();
  });

  it("keeps the four-field shape for every kind that carries no extra field", () => {
    // The rows' live-write / live-add / live-remove-names are gone with the
    // table that sent them; the write and watch surfaces are the variable tab
    // (var-write / var-add / var-remove) and the host picker (var-pick).
    expect(Object.keys(parseSidebarMessage({ kind: "project-select", dir: "/fw/a" }) as object))
      .toEqual(["kind", "dir", "name", "value"]);
    expect(parseSidebarMessage({ kind: "live-write", name: "a", value: "1" })).toBeNull();
    expect(parseSidebarMessage({ kind: "live-add", names: ["periph.a"] })).toBeNull();
    expect(parseSidebarMessage({ kind: "live-remove-names", names: ["periph"] })).toBeNull();
  });
});

describe("sidebar: inline struct live watch tree & audit fixes", () => {
  it("renders a collapsible struct watch tree, updates values in place, and plots structs/leaves", () => {
    const b = withTree(boot());
    b.send({
      kind: "live-watchlist",
      names: ["drive.emergency.req", "drive.emergency.flag", "drive.kp", "sys.bias"],
    });
    expect(b.$('[data-testid="live-watch-count"]')?.textContent).toBe("4");
    // Top-level struct groups render collapsed by default
    const groups = b.$$('[data-testid="live-watch-tree"] li[data-group="1"]');
    expect(groups.map((g) => g.dataset.path)).toEqual(["drive", "sys"]);
    expect(groups[0]?.getAttribute("aria-expanded")).toBe("false");

    // Incoming samples update collapsed struct summary and expanded leaf values in place
    b.send({ kind: "live-sample", samples: [sample("drive.emergency.req", "0x01"), sample("sys.bias", "0x3f800000")] });
    expect(groups[1]?.textContent).toContain("bias:1.00000");

    // Expand `drive` via click, then `drive.emergency` via Enter key
    groups[0]?.dispatchEvent({ type: "click", target: groups[0] });
    const emerg = b.$('[data-testid="live-watch-tree"] li[data-path="drive.emergency"]');
    expect(emerg).not.toBeNull();
    emerg?.dispatchEvent({ type: "keydown", key: "Enter", target: emerg });
    const reqVal = b.$('[data-testid="live-watch-tree"] li[data-path="drive.emergency.req"] .wt-val');
    expect(reqVal?.textContent).toBe("true");

    // Subsequent sample updates leaf textContent in place (no full rebuild)
    const beforeW = reqVal?.__w ?? 0;
    b.send({ kind: "live-sample", samples: [sample("drive.emergency.req", "0x00")] });
    expect(reqVal?.textContent).toBe("false");
    expect((reqVal?.__w ?? 0) - beforeW).toBe(1);

    // One-click plot on a struct posts var-pick; once plotted, clicking removes all leaves under it
    const plotDrive = b.$('[data-testid="watch-plot"][data-path="drive"]');
    b.posted.length = 0;
    plotDrive?.dispatchEvent({ type: "click", target: plotDrive });
    expect(b.posted).toEqual([{ kind: "var-pick", query: "drive" }]);

    b.send({
      kind: "graph-series",
      series: [
        { name: "drive.emergency.req", color: "#4c9aff", visible: true },
        { name: "drive.kp", color: "#f78166", visible: true },
      ],
    });
    b.posted.length = 0;
    const unplotDrive = b.$('[data-testid="watch-plot"][data-path="drive"]');
    unplotDrive?.dispatchEvent({ type: "click", target: unplotDrive });
    expect(b.posted).toEqual([
      { kind: "graph-remove", name: "drive.emergency.req" },
      { kind: "graph-remove", name: "drive.kp" },
    ]);
  });

  it("removes all plotted leaves under a struct prefix from graph-remove", () => {
    const b = withTree(boot());
    b.send({
      kind: "graph-series",
      series: [
        { name: "drive.controller.up", color: "#4c9aff", visible: true },
        { name: "drive.controller.down", color: "#f78166", visible: true },
        { name: "sys.bias", color: "#c586c0", visible: true },
      ],
    });
    const input = b.$('[data-testid="graph-input"]');
    input!.value = "drive.controller";
    input?.dispatchEvent({ type: "input", target: input });
    b.posted.length = 0;
    const rm = b.$('[data-testid="graph-remove"]');
    rm?.dispatchEvent({ type: "click", target: rm });
    expect(b.posted).toEqual([
      { kind: "graph-remove", name: "drive.controller.up" },
      { kind: "graph-remove", name: "drive.controller.down" },
    ]);
  });

  it("syncs liveConnected, clears stale project on refresh, and tracks flash percent/failure state", () => {
    // Booting while live is already connected preserves running state
    const b = boot({
      ...SIDEBAR_PANEL_DEFAULT_STATE,
      selectedDir: "/fw/a",
      liveConnected: true,
    });
    expect(b.$('[data-testid="live-state"]')?.textContent).toBe("監視中");
    expect(b.$('[data-testid="live-stop"]')?.disabled).toBe(false);

    // Clearing selectedDir via bootstrap clears st.project and disables build
    b.send({
      kind: "live-bootstrap",
      project: "",
      hz: 100,
      state: { ...SIDEBAR_PANEL_DEFAULT_STATE, selectedDir: undefined, flashProgress: "書き込み失敗: timeout", flashResult: "書き込み失敗: timeout" },
    });
    expect(b.$('[data-testid="build-run"]')?.disabled).toBe(true);
    expect(b.$('[data-testid="hero-project"]')?.textContent).toBe("未選択");
    // Flash failure state synced from applyState, without duplicating flashResult
    expect(b.$('[data-testid="flash-retry"]')?.hidden).toBe(false);
    expect(b.$('[data-testid="flash-result"]')?.textContent).toBe("");

    // flash-progress percent shows flash-bar
    b.send({ kind: "flash-progress", phase: "書き込み中…", percent: 55, busy: true });
    expect(b.$('[data-testid="flash-bar"]')?.hidden).toBe(false);
    expect(b.$('[data-testid="flash-bar"]')?.value).toBe("55");
  });

  it("guards against rapid double-click races on build and preserves log buffer across pushState", () => {
    const b = boot();
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, selectedDir: "/fw/a" } });
    b.posted.length = 0;
    const btn = b.$('[data-testid="build-run"]');
    btn?.dispatchEvent({ type: "click", target: btn });
    btn?.dispatchEvent({ type: "click", target: btn });
    expect(b.posted).toEqual([{ kind: "build-run" }]);

    // Existing log buffer is not overwritten by subsequent pushState
    b.send({ kind: "log-append", lines: ["line-1", "line-2"] });
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, selectedDir: "/fw/a", logTail: "stale-tail\n" } });
    expect(b.$('[data-testid="log-tail"]')?.textContent).toBe("line-1\nline-2\n");
  });

  it("supports keyboard-accessible section collapse and hero quick action bar", () => {
    const b = boot();
    b.send({ kind: "live-bootstrap", project: "/fw/a", hz: 100, state: { ...SIDEBAR_PANEL_DEFAULT_STATE, selectedDir: "/fw/a" } });
    const sec = b.$('section[data-section="log"]');
    const h2 = sec?.querySelector("h2");
    expect(h2?.getAttribute("aria-expanded")).toBe("true");
    h2?.dispatchEvent({ type: "keydown", key: "Enter", target: h2 });
    expect(sec?.dataset.collapsed).toBe("1");
    expect(h2?.getAttribute("aria-expanded")).toBe("false");

    b.posted.length = 0;
    const qaBuild = b.$('[data-testid="qa-build"]');
    qaBuild?.dispatchEvent({ type: "click", target: qaBuild });
    expect(b.posted).toEqual([{ kind: "build-run" }]);
  });
});

describe("sidebar: error log copy buttons & workbench launcher", () => {
  it("reveals and copies build, flash, live, and log-extracted error logs with feedback", () => {
    const b = boot();
    // Workbench launcher present in hero
    expect(b.$('[data-testid="workbench-open"]')?.getAttribute("href")).toBe("command:stm32ext.openWorkbench");

    // Seed mixed log lines
    b.send({ kind: "log-append", lines: ["[info] build started", "src/main.c:10: error: missing ';'", "[ok] done", "USBError: timeout"] });

    // 1. Build error copy
    const bce = b.$('[data-testid="build-copy-error"]');
    expect(bce?.hidden).toBe(true);
    b.send({
      kind: "live-bootstrap",
      project: "/fw/a",
      hz: 100,
      state: {
        ...SIDEBAR_PANEL_DEFAULT_STATE,
        selectedDir: "/fw/a",
        buildStatus: "failed",
        diagnostics: [{ file: "src/main.c", line: 10, col: 3, kind: "error", message: "missing ';'", raw: "src/main.c:10:3: error: missing ';'" }],
      },
    });
    expect(bce?.hidden).toBe(false);
    b.posted.length = 0;
    bce?.dispatchEvent({ type: "click", target: bce });
    expect(bce?.textContent).toBe("コピー完了 ✓");
    expect(b.posted.at(-1)?.kind).toBe("copy-error-log");
    expect(b.posted.at(-1)?.scope).toBe("build");
    expect(String(b.posted.at(-1)?.text)).toContain("src/main.c:10:3: missing ';'");
    expect(String(b.posted.at(-1)?.text)).toContain("USBError: timeout");

    // 2. Flash error copy
    const fce = b.$('[data-testid="flash-copy-error"]');
    expect(fce?.hidden).toBe(true);
    b.send({ kind: "flash-progress", phase: "書き込み失敗: ST-LINK busy", percent: null });
    expect(fce?.hidden).toBe(false);
    b.posted.length = 0;
    fce?.dispatchEvent({ type: "click", target: fce });
    expect(fce?.textContent).toBe("コピー完了 ✓");
    expect(b.posted.at(-1)?.scope).toBe("flash");
    expect(String(b.posted.at(-1)?.text)).toContain("書き込み失敗: ST-LINK busy");

    // 3. Live error copy
    const lce = b.$('[data-testid="live-copy-error"]');
    expect(lce?.hidden).toBe(true);
    b.send({ kind: "live-status", state: "error", text: "プローブ競合", detail: "ST-LINK を解放してください" });
    expect(lce?.hidden).toBe(false);
    b.posted.length = 0;
    lce?.dispatchEvent({ type: "click", target: lce });
    expect(lce?.textContent).toBe("コピー完了 ✓");
    expect(b.posted.at(-1)?.scope).toBe("live");
    expect(String(b.posted.at(-1)?.text)).toContain("プローブ競合");
    expect(String(b.posted.at(-1)?.text)).toContain("ST-LINK を解放してください");

    // 4. Log error-only copy filters out non-error lines
    const logErrBtn = b.$('[data-testid="log-copy-errors"]');
    expect(logErrBtn?.disabled).toBe(false);
    b.posted.length = 0;
    logErrBtn?.dispatchEvent({ type: "click", target: logErrBtn });
    expect(logErrBtn?.textContent).toBe("コピー完了 ✓");
    expect(b.posted.at(-1)?.scope).toBe("log");
    const copiedLogErrs = String(b.posted.at(-1)?.text);
    expect(copiedLogErrs).toContain("src/main.c:10: error: missing ';'");
    expect(copiedLogErrs).toContain("USBError: timeout");
    expect(copiedLogErrs).not.toContain("[info] build started");
    expect(copiedLogErrs).not.toContain("[ok] done");

    // parseSidebarMessage accepts copy-error-log
    expect(parseSidebarMessage({ kind: "copy-error-log", scope: "build", text: "err" }))
      .toEqual({ kind: "copy-error-log", dir: "", name: "build", value: "err" });
  });
});
