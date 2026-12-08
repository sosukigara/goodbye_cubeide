// Coalesces watchlist changes into one host call per burst.
//
// Both surfaces post ONE MESSAGE PER NAME: adding a struct name expands to
// every leaf under it (hundreds of `add-names` messages for one click) and
// the sidebar loops the same way over a comma-separated input. Each one
// reached `addNames` -> `restart()` -> `startSession()` -> stop + spawn, so
// one user action could restart the sidecar once per leaf. Consecutive
// stop/spawn against the same probe is what makes the USB claim race and fail
// with `Errno 16 Resource busy`.
//
// The batch therefore keeps only the FINAL intent per name (add-then-remove
// is a remove) and flushes one `add-names` and one `remove-names` call. The
// delay only has to outlast the IPC gap between two webview messages, not a
// user gesture.

import { isUnder } from "./namePath.js";

export interface WatchBatcherOptions {
  /** Window in ms within which changes collapse into one flush. */
  readonly delayMs?: number;
  /** Receives the coalesced change: names to watch, names to drop. */
  readonly sink: (add: readonly string[], remove: readonly string[]) => void;
}

const DEFAULT_DELAY_MS = 50;

export class WatchBatcher {
  private readonly pending = new Map<string, boolean>();
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;
  private readonly delayMs: number;
  private readonly sink: (add: readonly string[], remove: readonly string[]) => void;

  constructor(options: WatchBatcherOptions) {
    this.sink = options.sink;
    this.delayMs = Math.max(0, options.delayMs ?? DEFAULT_DELAY_MS);
  }

  /** Record one name's final intent and (re)arm the flush. Hierarchy-aware via isUnder. */
  push(name: string, add: boolean): void {
    if (this.disposed) {
      return;
    }
    const n = name.trim();
    if (n === "") {
      return;
    }
    // A parent struct/array add or remove supersedes any earlier pending
    // intents for its descendants within the same burst.
    for (const key of [...this.pending.keys()]) {
      if (key !== n && isUnder(key, n)) {
        this.pending.delete(key);
      }
    }
    this.pending.set(n, add);
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => { this.flush(); }, this.delayMs);
  }

  /** Emit the coalesced change now. Safe to call with nothing pending. */
  flush(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.disposed || this.pending.size === 0) {
      return;
    }
    const add: string[] = [];
    const remove: string[] = [];
    for (const [name, keep] of this.pending) {
      (keep ? add : remove).push(name);
    }
    this.pending.clear();
    this.sink(add, remove);
  }

  /** Drop pending work without emitting it (panel teardown). */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending.clear();
  }

  /** Names waiting to be flushed, for assertions and diagnostics. */
  get size(): number {
    return this.pending.size;
  }
}
