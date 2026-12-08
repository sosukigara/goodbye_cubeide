// Live CSV export: the session CSV -> the workspace copy. Kept vscode-free so
// the chunking contract (bounded reads, event-loop yields, byte-exact copy) is
// testable without a VSCode host. src/extension.ts owns the UI around it.

import { closeSync, fstatSync, ftruncateSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { assertCsvHeader, CSV_HEADER } from "./poller.js";

/** Read/write granularity of the copy. One chunk is one event-loop stall. */
export const CSV_EXPORT_CHUNK_BYTES = 4 * 1024 * 1024;

/** Upper bound on header line length before failing fast as schema mismatch. */
const MAX_HEADER_BYTES = Math.max(256, CSV_HEADER.length * 4);

export interface CsvCopyOptions {
  /** Chunk size; defaults to CSV_EXPORT_CHUNK_BYTES. */
  readonly chunkBytes?: number;
  /** Called after every chunk with (bytes copied, total bytes). */
  readonly onProgress?: (bytesDone: number, bytesTotal: number) => void;
}

export type CsvCopyFailure =
  /** The session CSV is not there (no session, or the sidecar never wrote it). */
  | "missing"
  /** First line is not the frozen schema, so the file is not exportable. */
  | "schema"
  /** The copy itself failed (source vanished mid-read, destination unwritable). */
  | "io";

export type CsvCopyResult =
  | { readonly ok: true; readonly rows: number; readonly bytes: number }
  | { readonly ok: false; readonly cause: CsvCopyFailure; readonly reason: string };

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Hand the loop back so timers, IPC and rendering run between chunks. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function writeAll(fd: number, buf: Uint8Array, len: number): void {
  let off = 0;
  while (off < len) {
    off += writeSync(fd, buf, off, len - off);
  }
}

/**
 * Copy the session CSV to `dest` in bounded chunks, yielding to the event loop
 * between them, and report how many data rows landed.
 *
 * The destination is the whole current generation of `src`: rotation rewrites
 * live.csv in place, so copying it whole is what "including rotated
 * generations" means. Bytes are copied verbatim (CRLF included); the only
 * normalisation is the single trailing "\n" the old readFileSync path added, so
 * a file caught mid-flush still ends on a line boundary.
 *
 * The first chunk's header is validated before any byte reaches `dest`, so a
 * file that is not the frozen schema never leaves a partial export behind.
 */
export async function copyCsvToFile(
  src: string,
  dest: string,
  opts: CsvCopyOptions = {},
): Promise<CsvCopyResult> {
  const chunkBytes = Math.max(1, Math.floor(opts.chunkBytes ?? CSV_EXPORT_CHUNK_BYTES));
  let srcFd = -1;
  let total: number;
  try {
    srcFd = openSync(src, "r");
    total = fstatSync(srcFd).size;
  } catch (err) {
    if (srcFd >= 0) {
      try {
        closeSync(srcFd);
      } catch {
        // Best-effort close on stat failure.
      }
    }
    return { ok: false, cause: "missing", reason: reason(err) };
  }

  const chunk = Buffer.allocUnsafe(chunkBytes);
  /** Opened only once the header is known good: -1 means "never opened". */
  let destFd = -1;
  let readPos = 0;
  let bytesWritten = 0;
  let lastCompleteBytes = 0;
  let wroteAnything = false;
  let finished = false;
  let rows = 0;
  let headerChecked = false;
  let lineHasNonWs = false;
  const headerBytes: number[] = [];

  const validateHeader = (): CsvCopyResult | undefined => {
    let end = headerBytes.length;
    if (end > 0 && headerBytes[end - 1] === 0x0d) {
      end -= 1;
    }
    const header = Buffer.from(headerBytes.slice(0, end)).toString("utf8");
    try {
      assertCsvHeader(header);
      return undefined;
    } catch (err) {
      return { ok: false, cause: "schema", reason: reason(err) };
    }
  };

  try {
    while (readPos < total) {
      const want = Math.min(chunkBytes, total - readPos);
      const got = readSync(srcFd, chunk, 0, want, readPos);
      if (got <= 0) {
        break;
      }
      const view = chunk.subarray(0, got);
      readPos += got;

      let scanStart = 0;
      let headerNlInChunk = -1;
      if (!headerChecked) {
        const nlIdx = view.indexOf(0x0a);
        if (nlIdx < 0) {
          for (let i = 0; i < got; i += 1) {
            headerBytes.push(view[i]!);
          }
          if (headerBytes.length > MAX_HEADER_BYTES) {
            const err = validateHeader();
            if (err !== undefined) {
              return err;
            }
          }
          opts.onProgress?.(readPos, total);
          await yieldToEventLoop();
          continue;
        }
        for (let i = 0; i < nlIdx; i += 1) {
          headerBytes.push(view[i]!);
        }
        const err = validateHeader();
        if (err !== undefined) {
          return err;
        }
        headerChecked = true;
        headerNlInChunk = nlIdx;
        scanStart = nlIdx + 1;
      }

      let lastNlInChunk = headerNlInChunk;
      // Zero-allocation byte scan for non-blank data rows across chunk boundaries.
      for (let i = scanStart; i < got; i += 1) {
        const b = view[i]!;
        if (b === 0x0a) {
          lastNlInChunk = i;
          if (lineHasNonWs) {
            rows += 1;
            lineHasNonWs = false;
          }
        } else if (b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0b && b !== 0x0c) {
          lineHasNonWs = true;
        }
      }

      if (destFd < 0) {
        destFd = openSync(dest, "w");
        // If the header spanned multiple tiny chunks, flush buffered prefix bytes first.
        const prefixLen = headerBytes.length - (scanStart > 0 ? scanStart - 1 : 0);
        if (prefixLen > 0) {
          const prefixBuf = Buffer.from(headerBytes.slice(0, prefixLen));
          writeAll(destFd, prefixBuf, prefixBuf.length);
          bytesWritten += prefixBuf.length;
        }
      }
      const destOffsetBeforeChunk = bytesWritten;
      writeAll(destFd, view, got);
      bytesWritten += got;
      if (lastNlInChunk >= 0) {
        lastCompleteBytes = destOffsetBeforeChunk + lastNlInChunk + 1;
      }
      wroteAnything = true;
      opts.onProgress?.(readPos, total);
      await yieldToEventLoop();
    }

    if (!headerChecked) {
      // Empty file or header-only file without a trailing newline.
      const err = validateHeader();
      if (err !== undefined) {
        return err;
      }
      destFd = openSync(dest, "w");
      const hdrBuf = Buffer.from(headerBytes);
      writeAll(destFd, hdrBuf, hdrBuf.length);
      bytesWritten += hdrBuf.length;
      writeSync(destFd, "\n");
      bytesWritten += 1;
      wroteAnything = true;
      finished = true;
      return { ok: true, rows: 0, bytes: bytesWritten };
    }
    finished = true;

    // If the sidecar was caught mid-row (trailing bytes after the last LF),
    // trim the incomplete trailing line instead of appending "\n" to a partial row.
    if (bytesWritten > lastCompleteBytes) {
      ftruncateSync(destFd, lastCompleteBytes);
      bytesWritten = lastCompleteBytes;
    }
    return { ok: true, rows, bytes: bytesWritten };
  } catch (err) {
    return { ok: false, cause: "io", reason: reason(err) };
  } finally {
    if (destFd >= 0) {
      try {
        closeSync(destFd);
      } catch {
        // Independent cleanup so srcFd and unlink still run.
      }
    }
    if (srcFd >= 0) {
      try {
        closeSync(srcFd);
      } catch {
        // Best-effort close.
      }
    }
    if (destFd >= 0 && wroteAnything && !finished) {
      // Half a copy is worse than none: drop the truncated export.
      try {
        unlinkSync(dest);
      } catch {
        // Nothing to clean up.
      }
    }
  }
}
