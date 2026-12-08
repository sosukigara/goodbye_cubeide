// todo5b: SWD polling model — CSV schema, drop-rate accounting and the
// single value decoder the host and the webview must agree on. Transport
// lives in scripts/live_poll.py (pyOCD primary, --mock for CI); this module
// holds the host-side contracts both sides assert.

export const CSV_HEADER = "timestamp,address,name,value";

export const DEFAULT_POLL_HZ = 100;

export interface LiveSample {
  readonly timestamp: string;
  readonly address: string;
  readonly name: string;
  readonly value: string;
}

function escapeCsvField(field: string): string {
  if (field.includes(",") || field.includes('"') || field.includes("\n") || field.includes("\r")) {
    return `"${field.replace(/"/g, '""')}"`;
  }
  return field;
}

export function formatCsvRow(s: LiveSample): string {
  return `${escapeCsvField(s.timestamp)},${escapeCsvField(s.address)},${escapeCsvField(s.name)},${escapeCsvField(s.value)}`;
}

export function formatCsv(rows: readonly LiveSample[]): string {
  return [CSV_HEADER, ...rows.map(formatCsvRow)].join("\n") + "\n";
}

/**
 * Collapse one tail batch to the latest sample per name, preserving the
 * order of last occurrence.
 *
 * The sidecar logs one CSV row per leaf per tick (N leaves x Hz rows/s),
 * but a display only needs the newest value per name. Forwarding every row
 * to 3 webviews at 100Hz x 155 leaves meant ~40 postMessage/s x ~387 rows
 * and a DOM write per row — the "使っていると重い" report. The CSV file on
 * disk keeps the full rate; only the in-memory display path is coalesced.
 */
export function coalesceSamples(samples: readonly LiveSample[]): LiveSample[] {
  const n = samples.length;
  if (n <= 1) {
    return samples as LiveSample[];
  }
  // Single reverse pass preserves exact order of last occurrence without Map
  // delete/set churn.
  const seen = new Set<string>();
  const rev: LiveSample[] = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    const s = samples[i]!;
    if (!seen.has(s.name)) {
      seen.add(s.name);
      rev.push(s);
    }
  }
  if (rev.length === n) {
    return samples as LiveSample[];
  }
  rev.reverse();
  return rev;
}

/**
 * The CSV header is a frozen acceptance contract, so a mismatch is reported
 * instead of being parsed as data (a rotated-in header row used to show up
 * as a bogus `name`/`value` sample).
 */
export function assertCsvHeader(firstLine: string): void {
  if (firstLine !== CSV_HEADER) {
    throw new Error(`CSV schema mismatch: want exactly "${CSV_HEADER}", got "${firstLine}"`);
  }
}

export interface DropStats {
  readonly expected: number;
  readonly collected: number;
  readonly dropped: number;
  readonly dropRate: number;
}

export function dropStats(expected: number, collected: number): DropStats {
  const dropped = Math.max(0, expected - collected);
  return {
    expected,
    collected,
    dropped,
    dropRate: expected > 0 ? dropped / expected : 0,
  };
}

export function formatDropSummary(stats: DropStats): string {
  return `ticks=${stats.expected} collected=${stats.collected} ` +
    `dropped=${stats.dropped} drop_rate=${(stats.dropRate * 100).toFixed(4)}% ` +
    `(budget: <1% required)`;
}

/**
 * Per-leaf type metadata (spec §3.3 `live-types.index`). `size` is the leaf
 * width in bytes and is what the write path must send to the sidecar.
 */
export interface LeafMeta {
  readonly size: number;
  readonly kind: string;
  readonly signed: boolean;
  readonly type: string;
  readonly enumerators?: readonly { readonly name: string; readonly value: number }[];
  readonly length?: number;
  readonly bitSize?: number;
  readonly bitOffset?: number;
}

/**
 * hex value string -> the exact text a user should read (spec §3.4).
 *
 * The CSV carries the member's integer value zero-padded to its width
 * (`0x` + `size*2` hex digits, most significant first), so scalars, bools
 * and enums are `BigInt(hex)` — no byte shuffling, and BigInt throughout so
 * 8-byte members do not fall apart on JS's 32-bit bitwise operators.
 *
 * float and string are the two kinds that are *interpreted* rather than
 * numbered: the integer is turned back into the little-endian bytes it came
 * from — the last hex digit pair is the least significant byte — and read as
 * IEEE-754 (or up to the first NUL). Worked example: an 8-byte member whose
 * memory bytes are 2C 0D F0 A4 B6 E2 05 01 is logged `0x0105e2b6a4f00d2c`
 * and must decode back to exactly those bytes. `0x3f800000` is 1.0f, not
 * four bytes 3f 80 00 00.
 *
 * Undecodable input falls back to the raw hex with a "type unknown" note —
 * never a wrong number.
 */
// Reusable scratch buffers for zero-allocation hot-path value decoding/encoding.
const DECODE_BUF = new ArrayBuffer(8);
const DECODE_U8 = new Uint8Array(DECODE_BUF);
const DECODE_DV = new DataView(DECODE_BUF);
const DECODE_UTF8 = new TextDecoder("utf-8");

const ENCODE_BUF = new ArrayBuffer(8);
const ENCODE_U8 = new Uint8Array(ENCODE_BUF);
const ENCODE_DV = new DataView(ENCODE_BUF);
const ENCODE_UTF8 = new TextEncoder();

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;       // '0'..'9'
  if (code >= 97 && code <= 102) return code - 87;      // 'a'..'f'
  if (code >= 65 && code <= 70) return code - 55;       // 'A'..'F'
  return -1;
}

export function decodeValue(hex: string, meta: LeafMeta | undefined): string {
  const trimmed = hex.trim();
  const start = (trimmed.length >= 2 && trimmed.charCodeAt(0) === 48
    && (trimmed.charCodeAt(1) === 120 || trimmed.charCodeAt(1) === 88)) ? 2 : 0;
  const len = trimmed.length - start;
  if (len === 0 || (len & 1) !== 0) {
    return String(hex);
  }
  // Fast validation + optional lowercase normalization only when needed.
  let hasUpper = false;
  for (let i = start; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    if (c >= 48 && c <= 57) continue;
    if (c >= 97 && c <= 102) continue;
    if (c >= 65 && c <= 70) { hasUpper = true; continue; }
    return String(hex);
  }
  const digits = (start === 0 && !hasUpper) ? trimmed : trimmed.slice(start).toLowerCase();
  if (meta === undefined) {
    return `0x${digits}`;
  }

  // Fast 32-bit integer path avoids BigInt heap allocation for <= 4-byte scalars/bools/enums/bitfields.
  if (len <= 8) {
    const kind = meta.kind;
    if (kind === "bool") {
      return Number.parseInt(digits, 16) !== 0 ? "true" : "false";
    }
    if (kind === "scalar") {
      const bits = meta.size > 0 ? meta.size * 8 : len * 4;
      if (bits <= 32) {
        const u = Number.parseInt(digits, 16) >>> 0;
        const mask = bits === 32 ? 0xffffffff : ((1 << bits) - 1) >>> 0;
        const masked = (u & mask) >>> 0;
        if (!meta.signed) {
          return String(masked);
        }
        const signed = bits === 32 ? (masked | 0) : ((masked << (32 - bits)) >> (32 - bits));
        return String(signed);
      }
    }
    if (kind === "enum") {
      const bits = meta.size > 0 ? meta.size * 8 : len * 4;
      if (bits <= 32) {
        const u = Number.parseInt(digits, 16) >>> 0;
        const mask = bits === 32 ? 0xffffffff : ((1 << bits) - 1) >>> 0;
        const enums = meta.enumerators;
        let allFit32 = true;
        if (enums !== undefined) {
          for (let i = 0; i < enums.length; i++) {
            const e = enums[i]!;
            if (!Number.isSafeInteger(e.value) || e.value < -2147483648 || e.value > 4294967295) {
              allFit32 = false;
              break;
            }
            if ((((e.value >>> 0) & mask) >>> 0) === u) {
              return e.name;
            }
          }
        }
        if (allFit32) {
          const shown = meta.signed
            ? (bits === 32 ? (u | 0) : ((u << (32 - bits)) >> (32 - bits)))
            : u;
          return `${shown} (unknown)`;
        }
      }
    }
    if (kind === "bitfield") {
      const width = meta.bitSize ?? len * 4;
      const at = meta.bitOffset ?? 0;
      if (width > 0 && width <= 31 && at >= 0 && at + width <= 32) {
        const u = Number.parseInt(digits, 16) >>> 0;
        const raw = (u >>> at) & ((1 << width) - 1);
        const val = meta.signed ? ((raw << (32 - width)) >> (32 - width)) : raw;
        return String(val);
      }
    }
    if (kind === "float") {
      if (len !== 8) {
        return `0x${digits} (型不明)`;
      }
      for (let i = 0; i < 4; i++) {
        const p = len - (i + 1) * 2;
        DECODE_U8[i] = (hexNibble(digits.charCodeAt(p)) << 4) | hexNibble(digits.charCodeAt(p + 1));
      }
      const n = DECODE_DV.getFloat32(0, true);
      return Number.isFinite(n) ? n.toPrecision(6) : String(hex);
    }
  }

  if (meta.kind === "float" || meta.kind === "string") {
    const byteLen = len >>> 1;
    if (meta.kind === "float") {
      if (byteLen !== 4 && byteLen !== 8) {
        return `0x${digits} (型不明)`;
      }
      for (let i = 0; i < byteLen; i++) {
        const p = len - (i + 1) * 2;
        DECODE_U8[i] = (hexNibble(digits.charCodeAt(p)) << 4) | hexNibble(digits.charCodeAt(p + 1));
      }
      const n = byteLen === 8 ? DECODE_DV.getFloat64(0, true) : DECODE_DV.getFloat32(0, true);
      const precision = byteLen === 8 ? 12 : 6;
      return Number.isFinite(n) ? n.toPrecision(precision) : String(hex);
    }
    const memory = byteLen <= 8 ? DECODE_U8.subarray(0, byteLen) : new Uint8Array(byteLen);
    let nul = -1;
    for (let i = 0; i < byteLen; i++) {
      const p = len - (i + 1) * 2;
      const b = (hexNibble(digits.charCodeAt(p)) << 4) | hexNibble(digits.charCodeAt(p + 1));
      if (b === 0) {
        nul = i;
        break;
      }
      memory[i] = b;
    }
    if (nul === 0) {
      return "";
    }
    return DECODE_UTF8.decode(nul < 0 ? memory : memory.subarray(0, nul));
  }

  const v = BigInt(`0x${digits}`);
  switch (meta.kind) {
    case "bool":
      return v !== 0n ? "true" : "false";
    case "enum": {
      const bits = meta.size > 0 ? meta.size * 8 : len * 4;
      const enums = meta.enumerators;
      if (enums !== undefined) {
        for (let i = 0; i < enums.length; i++) {
          const e = enums[i]!;
          if (BigInt.asUintN(bits, BigInt(e.value)) === v) {
            return e.name;
          }
        }
      }
      const shown = meta.signed ? BigInt.asIntN(bits, v) : v;
      return `${shown} (unknown)`;
    }
    case "bitfield": {
      const rawWidth = meta.bitSize ?? len * 4;
      const rawAt = meta.bitOffset ?? 0;
      if (rawWidth <= 0 || rawAt < 0) {
        return `0x${digits} (型不明)`;
      }
      const width = BigInt(rawWidth);
      const at = BigInt(rawAt);
      const raw = (v >> at) & ((1n << width) - 1n);
      return (meta.signed ? BigInt.asIntN(rawWidth, raw) : raw).toString(10);
    }
    case "scalar": {
      const bits = meta.size > 0 ? meta.size * 8 : len * 4;
      const masked = BigInt.asUintN(bits, v);
      return (meta.signed ? BigInt.asIntN(bits, masked) : masked).toString(10);
    }
    default:
      return `0x${digits} (型不明)`;
  }
}

/**
 * Parse a decimal (`123`, `-1`) or hexadecimal (`0xff`, `-0x1`) integer string.
 * Returns `undefined` if the text is not a valid integer literal.
 */
function parseIntegerInput(raw: string): { readonly value: bigint; readonly isHex: boolean } | undefined {
  if (/^[+-]?\d+$/.test(raw)) {
    return { value: BigInt(raw), isHex: false };
  }
  const hexMatch = /^([+-]?)0[xX]([0-9a-fA-F]+)$/.exec(raw);
  if (hexMatch !== null) {
    const mag = BigInt(`0x${hexMatch[2]}`);
    return { value: hexMatch[1] === "-" ? -mag : mag, isHex: true };
  }
  return undefined;
}

/**
 * The exact inverse of `decodeValue` for the write path: the text a user types
 * in the write prompt -> the member's integer value, as a decimal string ready
 * for the sidecar's integer-only write protocol.
 *
 * This exists because the prompt is seeded with the DECODED text (the same
 * decoder draws the table), while `scripts/live_write.py` accepts integers
 * only. Without the encoder every `bool` leaf was refused with
 * `bad value: 'true'`, and a whole-number `float` such as 1.0 was accepted
 * and stored as the integer 1 — the member then read back as 1.4e-45.
 *
 * Refuses rather than guessing whenever the text cannot be represented
 * exactly in the member's width: an out-of-range integer, a non-finite float,
 * a bitfield (whose neighbours would have to be rewritten), or text longer
 * than a char array.
 */
export type WriteEncoding =
  | {
    readonly ok: true;
    readonly bits: string;
    readonly note?: string;
    readonly bitOffset?: number;
    readonly bitSize?: number;
  }
  | { readonly ok: false; readonly reason: string };

export function encodeWriteValue(
  text: string,
  meta: LeafMeta | undefined,
  size: number,
): WriteEncoding {
  const raw = text.trim();
  const width = meta?.size ?? size;
  if (!Number.isInteger(width) || width <= 0) {
    return { ok: false, reason: `不正なバイト幅です: ${width}` };
  }
  const limit = 1n << BigInt(width * 8);
  const minSigned = -(limit >> 1n);
  const maxSigned = (limit >> 1n) - 1n;

  const asUnsigned = (v: bigint, what: string): WriteEncoding => {
    if (v < 0n || v >= limit) {
      return { ok: false, reason: `${what} は ${width} バイトに収まりません (0..${limit - 1n})` };
    }
    return { ok: true, bits: v.toString(10) };
  };

  const encodeInt = (
    parsed: { readonly value: bigint; readonly isHex: boolean },
    signed: boolean,
    typeName: string,
  ): WriteEncoding => {
    let v = parsed.value;
    if (v < 0n) {
      if (!signed) {
        return { ok: false, reason: `${typeName} は符号なしです: ${raw}` };
      }
      if (v < minSigned) {
        return { ok: false, reason: `値 は ${width} バイト符号付きに収まりません (${minSigned}..${maxSigned})` };
      }
      v += limit; // two's complement
    } else if (signed && !parsed.isHex && v > maxSigned) {
      return { ok: false, reason: `値 は ${width} バイト符号付きに収まりません (${minSigned}..${maxSigned})` };
    }
    return asUnsigned(v, "値");
  };

  // No type metadata (an nm-resolved symbol, or an older resolver): the value
  // is the integer, supporting both decimal and 0x-hex literals.
  if (meta === undefined) {
    const parsed = parseIntegerInput(raw);
    if (parsed === undefined) {
      return { ok: false, reason: `整数を入力してください (型情報が無いため): ${raw}` };
    }
    return asUnsigned(parsed.value, "値");
  }

  switch (meta.kind) {
    case "bool": {
      const t = raw.toLowerCase();
      if (["true", "1", "yes", "on"].includes(t)) {
        return { ok: true, bits: "1" };
      }
      if (["false", "0", "no", "off"].includes(t)) {
        return { ok: true, bits: "0" };
      }
      return { ok: false, reason: `bool には true / false (または 1 / 0) を入力してください: ${raw}` };
    }
    case "float": {
      const f = Number(raw);
      if (raw === "" || !Number.isFinite(f)) {
        return { ok: false, reason: `有限の実数を入力してください: ${raw}` };
      }
      if (width === 8) {
        ENCODE_DV.setFloat64(0, f, true);
      } else {
        if (width !== 4) {
          return { ok: false, reason: `float の幅 ${width} は書き込み未対応 (4 / 8 のみ)` };
        }
        // Reject finite JS numbers that overflow IEEE-754 float32 to ±Infinity (F-14 parity).
        const f32 = Math.fround(f);
        if (!Number.isFinite(f32)) {
          return { ok: false, reason: `float32 の範囲を超えています: ${raw}` };
        }
        ENCODE_DV.setFloat32(0, f32, true);
      }
      // Little-endian bytes -> the integer the CSV/log convention uses.
      let bits = 0n;
      for (let i = width - 1; i >= 0; i--) {
        bits = (bits << 8n) | BigInt(ENCODE_U8[i]!);
      }
      return { ok: true, bits: bits.toString(10), note: `float ${f} → 0x${bits.toString(16)}` };
    }
    case "enum": {
      const hit = (meta.enumerators ?? []).find((e) => e.name === raw);
      if (hit !== undefined) {
        // A negative enumerator is stored two's complement; `asUnsigned` then
        // only has to prove it fits the member's width.
        return asUnsigned(
          BigInt.asUintN(width * 8, BigInt(hit.value)),
          `列挙子 ${raw}`,
        );
      }
      const parsed = parseIntegerInput(raw);
      if (parsed === undefined) {
        const names = (meta.enumerators ?? []).map((e) => e.name).join(", ");
        return {
          ok: false,
          reason: `enum には名前か整数を入力してください (${names === "" ? "列挙子なし" : names}): ${raw}`,
        };
      }
      return encodeInt(parsed, meta.signed, meta.type);
    }
    case "string": {
      // Preserve intentional leading/trailing whitespace; require room for NUL terminator.
      const bytes = ENCODE_UTF8.encode(text);
      if (bytes.length >= width) {
        return {
          ok: false,
          reason: `文字列 (NUL 終端含む) は ${width} バイトに収まりません (${bytes.length + 1} バイト)`,
        };
      }
      let bits = 0n;
      for (let i = bytes.length - 1; i >= 0; i--) {
        bits = (bits << 8n) | BigInt(bytes[i]!);
      }
      return { ok: true, bits: bits.toString(10), note: `"${text}" → ${bytes.length} バイト` };
    }
    case "bitfield": {
      const bitSize = meta.bitSize;
      const bitOffset = meta.bitOffset ?? 0;
      if (bitSize === undefined || !Number.isInteger(bitSize) || bitSize <= 0
          || !Number.isInteger(bitOffset) || bitOffset < 0
          || bitOffset + bitSize > width * 8) {
        return { ok: false, reason: `不正な bitfield 定義です (${meta.type})` };
      }
      const parsed = parseIntegerInput(raw);
      if (parsed === undefined) {
        return { ok: false, reason: `bitfield には整数を入力してください: ${raw}` };
      }
      const span = 1n << BigInt(bitSize);
      const minBf = -(span >> 1n);
      const maxBf = (span >> 1n) - 1n;
      let v = parsed.value;
      if (v < 0n) {
        if (!meta.signed) {
          return { ok: false, reason: `bitfield (${meta.type}) は符号なしです: ${raw}` };
        }
        if (v < minBf) {
          return { ok: false, reason: `bitfield は ${bitSize} ビット符号付き (${minBf}..${maxBf}) に収まりません` };
        }
        v += span;
      } else if (meta.signed && !parsed.isHex && v > maxBf) {
        return { ok: false, reason: `bitfield は ${bitSize} ビット符号付き (${minBf}..${maxBf}) に収まりません` };
      } else if (v >= span) {
        return { ok: false, reason: `bitfield は ${bitSize} ビットなので 0..${span - 1n} を入力してください` };
      }
      return { ok: true, bits: v.toString(10), bitOffset, bitSize };
    }
    default: {
      const parsed = parseIntegerInput(raw);
      if (parsed === undefined) {
        return { ok: false, reason: `整数を入力してください (${meta.type}): ${raw}` };
      }
      return encodeInt(parsed, meta.signed, meta.type);
    }
  }
}
