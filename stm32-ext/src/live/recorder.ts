// Decoupled Recording & Display Rate controller + RFC-4180 CSV export/import
// for STM32 Studio (pure, vscode-free). Mirrors core logic via RECORDER_JS for
// the webview so both sides agree on CSV formatting, actual-Hz calculation, and
// rate clamping.

export const DEFAULT_RECORD_HZ = 100;
export const DEFAULT_DISPLAY_HZ = 100;
export const MAX_RECORD_FRAMES = 600_000;
export const RECORD_RATE_PRESETS: readonly number[] = [10, 20, 50, 100, 200, 500];
export const DISPLAY_RATE_PRESETS: readonly number[] = [10, 20, 30, 60, 100];

export interface RecordedFrame {
  readonly tMs: number;
  readonly values: Readonly<Record<string, number | string>>;
}

export interface RecordedDataset {
  readonly columns: readonly string[];
  readonly frames: readonly RecordedFrame[];
}

export function clampRateHz(hz: unknown, fallback: number, min = 1, max = 1000): number {
  const n = typeof hz === "number" ? hz : Number(hz);
  if (!Number.isFinite(n) || n <= 0) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function shouldFlushDisplay(nowMs: number, lastFlushMs: number, displayRateHz: number): boolean {
  const hz = clampRateHz(displayRateHz, DEFAULT_DISPLAY_HZ, 1, 240);
  const intervalMs = 1000 / hz;
  return nowMs - lastFlushMs >= intervalMs - 0.5;
}

/** Compute sliding-window actual Hz over the last 1 second of frame timestamps (ms). */
export function computeActualHz(timestampsMs: readonly number[], windowMs = 1000): number {
  if (timestampsMs.length < 2) {
    return 0;
  }
  const latest = timestampsMs[timestampsMs.length - 1]!;
  const cutoff = latest - windowMs;
  let firstIdx = timestampsMs.length - 1;
  while (firstIdx > 0 && timestampsMs[firstIdx - 1]! >= cutoff) {
    firstIdx -= 1;
  }
  const count = timestampsMs.length - 1 - firstIdx;
  if (count <= 0) {
    return 0;
  }
  const spanMs = latest - timestampsMs[firstIdx]!;
  if (spanMs <= 0) {
    return 0;
  }
  return Math.round((count * 10000) / spanMs) / 10;
}

export function isUnderTargetRate(actualHz: number, targetHz: number): boolean {
  return actualHz > 0 && targetHz > 0 && actualHz < targetHz * 0.85;
}

function escapeCsvCell(v: unknown): string {
  const s = v === undefined || v === null ? "" : String(v);
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** Serialize recorded frames into standard RFC-4180 CSV (`t_ms,<col1>,<col2>,...`). */
export function serializeRecordedCsv(dataset: RecordedDataset): string {
  const header = ["t_ms", ...dataset.columns].map(escapeCsvCell).join(",");
  const lines = [header];
  for (let i = 0; i < dataset.frames.length; i += 1) {
    const f = dataset.frames[i]!;
    const row = [f.tMs.toFixed(2)];
    for (let c = 0; c < dataset.columns.length; c += 1) {
      const col = dataset.columns[c]!;
      row.push(escapeCsvCell(f.values[col]));
    }
    lines.push(row.join(","));
  }
  return lines.join("\n") + "\n";
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line.charAt(i + 1) === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/** Parse RFC-4180 recorded CSV back into a dataset for REPLAY mode. */
export function parseRecordedCsv(csvText: string): RecordedDataset {
  const lines = String(csvText || "")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "");
  if (lines.length === 0) {
    return { columns: [], frames: [] };
  }
  const header = splitCsvLine(lines[0]!);
  if (header[0]?.trim() !== "t_ms") {
    throw new Error(`Invalid recorded CSV header: expected "t_ms,..." but got "${lines[0]}"`);
  }
  const columns = header.slice(1).map((c) => c.trim()).filter((c) => c !== "");
  const frames: RecordedFrame[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = splitCsvLine(lines[i]!);
    const tMs = Number(cells[0]);
    if (!Number.isFinite(tMs)) {
      continue;
    }
    const values: Record<string, number | string> = Object.create(null);
    for (let c = 0; c < columns.length; c += 1) {
      const raw = cells[c + 1] ?? "";
      if (raw === "") {
        continue;
      }
      const num = Number(raw);
      values[columns[c]!] = Number.isFinite(num) ? num : raw;
    }
    frames.push({ tMs, values });
  }
  return { columns, frames };
}

export class RecordingSession {
  private active = false;
  private t0Ms = 0;
  private columns: string[] = [];
  private colSet = new Set<string>();
  private frames: RecordedFrame[] = [];
  private maxFrames: number;
  private truncated = false;

  constructor(maxFrames = MAX_RECORD_FRAMES) {
    this.maxFrames = Math.max(1, maxFrames);
  }

  get isRecording(): boolean {
    return this.active;
  }

  get isTruncated(): boolean {
    return this.truncated;
  }

  get frameCount(): number {
    return this.frames.length;
  }

  start(t0Ms: number, initialColumns: readonly string[] = []): void {
    this.active = true;
    this.t0Ms = t0Ms;
    this.columns = [];
    this.colSet.clear();
    this.frames = [];
    this.truncated = false;
    for (const c of initialColumns) {
      if (c && !this.colSet.has(c)) {
        this.colSet.add(c);
        this.columns.push(c);
      }
    }
  }

  pushFrame(tAbsMs: number, values: Readonly<Record<string, number | string>>): boolean {
    if (!this.active) {
      return false;
    }
    if (this.frames.length >= this.maxFrames) {
      this.truncated = true;
      return false;
    }
    const snap: Record<string, number | string> = Object.create(null);
    for (const k of Object.keys(values)) {
      if (!this.colSet.has(k)) {
        this.colSet.add(k);
        this.columns.push(k);
      }
      snap[k] = values[k]!;
    }
    const tMs = Math.max(0, tAbsMs - this.t0Ms);
    this.frames.push({ tMs, values: snap });
    return true;
  }

  stop(): RecordedDataset {
    this.active = false;
    return this.snapshot();
  }

  snapshot(): RecordedDataset {
    return {
      columns: this.columns.slice(),
      frames: this.frames.slice(),
    };
  }
}

/**
 * Inlined JS helpers for the STM32 Studio webview (zero backticks, zero template
 * literals, zero `</script>`).
 */
export const RECORDER_JS: string = [
  "function recClampHz(v, fallback, minV, maxV) {",
  "  var n = Number(v);",
  "  if (!isFinite(n) || n <= 0) return fallback;",
  "  var lo = minV > 0 ? minV : 1;",
  "  var hi = maxV > 0 ? maxV : 1000;",
  "  return Math.max(lo, Math.min(hi, Math.round(n)));",
  "}",
  "function recComputeActualHz(tsArr, windowMs) {",
  "  var n = tsArr.length;",
  "  if (n < 2) return 0;",
  "  var win = windowMs > 0 ? windowMs : 1000;",
  "  var latest = tsArr[n - 1];",
  "  var cutoff = latest - win;",
  "  var firstIdx = n - 1;",
  "  while (firstIdx > 0 && tsArr[firstIdx - 1] >= cutoff) firstIdx -= 1;",
  "  var count = n - 1 - firstIdx;",
  "  if (count <= 0) return 0;",
  "  var span = latest - tsArr[firstIdx];",
  "  if (span <= 0) return 0;",
  "  return Math.round((count * 10000) / span) / 10;",
  "}",
  "function recEscapeCsv(v) {",
  "  var s = (v === undefined || v === null) ? '' : String(v);",
  "  if (s.indexOf(',') >= 0 || s.indexOf('\"') >= 0 || s.indexOf('\\n') >= 0 || s.indexOf('\\r') >= 0) {",
  "    return '\"' + s.replace(/\"/g, '\"\"') + '\"';",
  "  }",
  "  return s;",
  "}",
  "function recToCsv(cols, frames) {",
  "  var hdr = ['t_ms'];",
  "  for (var c = 0; c < cols.length; c += 1) hdr.push(recEscapeCsv(cols[c]));",
  "  var lines = [hdr.join(',')];",
  "  for (var i = 0; i < frames.length; i += 1) {",
  "    var f = frames[i];",
  "    var row = [Number(f.tMs || 0).toFixed(2)];",
  "    for (var j = 0; j < cols.length; j += 1) row.push(recEscapeCsv(f.values[cols[j]]));",
  "    lines.push(row.join(','));",
  "  }",
  "  return lines.join('\\n') + '\\n';",
  "}",
].join("\n") + "\n";
