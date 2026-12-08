// Minimal .ioc key=value parser + G1 merge (.cproject always wins).
// .ioc is change-detection only: divergence yields warnings, never overrides.

import type { IocConfig, MergeResult, ProjectConfig } from "./types.js";

const STM32_LINE_RE = /^(STM32[A-Z]{1,3}\d{2,3})/;

function unescapePropValue(v: string): string {
  if (v.indexOf("\\") === -1) {
    return v;
  }
  return v.replace(/\\(?:u([0-9a-fA-F]{4})|([:=\\nrt ]))/g, (match, uni: string | undefined, ch: string | undefined) => {
    if (uni !== undefined) {
      return String.fromCharCode(Number.parseInt(uni, 16));
    }
    switch (ch) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        return ch ?? match;
    }
  });
}

function hasTrailingContinuation(line: string): boolean {
  let count = 0;
  for (let i = line.length - 1; i >= 0 && line.charCodeAt(i) === 92; i--) {
    count++;
  }
  return count % 2 === 1;
}

function findPropSeparator(line: string): number {
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 92) {
      i++; // skip escaped char
      continue;
    }
    if (c === 61 || c === 58) {
      // '=' or ':'
      return i;
    }
  }
  return -1;
}

export function parseIoc(iocText: string): IocConfig {
  const raw: Record<string, string> = {};
  const len = iocText.length;
  let pos = len > 0 && iocText.charCodeAt(0) === 0xfeff ? 1 : 0; // skip UTF-8 BOM

  while (pos < len) {
    let logical = "";
    let firstLine = true;
    while (pos < len) {
      let end = iocText.indexOf("\n", pos);
      if (end === -1) {
        end = len;
      }
      const lineEnd = end > pos && iocText.charCodeAt(end - 1) === 13 ? end - 1 : end;
      const chunk = iocText.slice(pos, lineEnd);
      pos = end + 1;

      if (firstLine) {
        const trimmed = chunk.trim();
        if (trimmed.length === 0) {
          logical = "";
          break;
        }
        const first = trimmed.charCodeAt(0);
        if (first === 35 || first === 33) {
          // '#' or '!' comment in Java .properties
          logical = "";
          break;
        }
        logical = trimmed;
        firstLine = false;
      } else {
        logical += chunk.trimStart();
      }

      if (!hasTrailingContinuation(logical)) {
        break;
      }
      logical = logical.slice(0, -1);
    }

    if (logical.length === 0) {
      continue;
    }
    const sepIdx = findPropSeparator(logical);
    if (sepIdx <= 0) {
      continue;
    }
    const key = unescapePropValue(logical.slice(0, sepIdx).trim());
    if (key.length > 0) {
      raw[key] = unescapePropValue(logical.slice(sepIdx + 1).trim());
    }
  }

  return {
    mcuCpn: raw["Mcu.CPN"],
    mcuName: raw["Mcu.Name"] ?? raw["Mcu.UserName"],
    mcuFamily: raw["Mcu.Family"],
    mcuPackage: raw["Mcu.Package"],
    raw,
  };
}

const IOC_CLOCK_KEYS = [
  "RCC.HCLKFreq_Value",
  "RCC.SYSCLKFreq_VALUE",
  "RCC.CortexFreq_Value",
  "RCC.FCLKCortexFreq_Value",
  "RCC.AHBFreq_Value",
] as const;

/** Extract CPU/HCLK clock in MHz from CubeMX .ioc RCC keys, or undefined if absent/invalid. */
export function extractIocClockMHz(ioc: IocConfig): number | undefined {
  for (let i = 0; i < IOC_CLOCK_KEYS.length; i++) {
    const val = ioc.raw[IOC_CLOCK_KEYS[i]!];
    if (val === undefined || val === "") {
      continue;
    }
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) {
      continue;
    }
    // CubeMX stores frequencies in Hz (e.g. 160000000 -> 160 MHz).
    if (n >= 1_000_000) {
      return Math.round((n / 1_000_000) * 1000) / 1000;
    }
    if (n < 10_000) {
      return n;
    }
  }
  return undefined;
}

/** Normalize CubeMX part names for family comparison: STM32G474RET3 vs STM32G474RETx vs STM32G474R(B-C-E)Tx. */
function sameMcuFamily(a: string | undefined, b: string): boolean {
  if (a === undefined || a === "") {
    return true; // nothing to compare against
  }
  const norm = (s: string): string =>
    s.toUpperCase().replace(/\([^)]*\)/g, "").replace(/X+$/g, "").trim();
  const na = norm(a);
  const nb = norm(b);
  if (na === "" || nb === "") {
    return true;
  }
  const ma = STM32_LINE_RE.exec(na);
  const mb = STM32_LINE_RE.exec(nb);
  if (ma !== null && mb !== null) {
    return ma[1] === mb[1];
  }
  const prefixLen = Math.min(9, na.length, nb.length);
  return na.slice(0, prefixLen) === nb.slice(0, prefixLen);
}

export function mergeWithIoc(config: ProjectConfig, ioc: IocConfig): MergeResult {
  const warnings: string[] = [...config.warnings];
  if (!sameMcuFamily(ioc.mcuCpn, config.mcu) || !sameMcuFamily(ioc.mcuName, config.mcu)) {
    const detail = ioc.mcuCpn ?? ioc.mcuName ?? "(unknown)";
    warnings.push(
      `divergence: .ioc suggests MCU "${detail}" but .cproject says "${config.mcu}"; ` +
        `keeping .cproject (possible CubeMX regeneration pending)`,
    );
  }

  let cpuClockMHz = config.cpuClockMHz;
  const iocClockMHz = extractIocClockMHz(ioc);
  if (iocClockMHz !== undefined) {
    if (cpuClockMHz === undefined) {
      cpuClockMHz = iocClockMHz;
    } else if (Math.abs(cpuClockMHz - iocClockMHz) > 0.5) {
      warnings.push(
        `clock divergence: .ioc suggests ${iocClockMHz} MHz but .cproject says ${cpuClockMHz} MHz; ` +
          `keeping .cproject`,
      );
    }
  }

  return { config: { ...config, cpuClockMHz, warnings }, warnings };
}
