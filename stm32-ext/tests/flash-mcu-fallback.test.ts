// Flash MCU fallback: pyOCD needs a target id, and the Live resolution that
// normally supplies one only exists after a panel build. A firmware built by
// invoking ninja directly left it empty and refused the flash, so the flash
// path now falls back to the owning .cproject. These pin that lookup.
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, copyFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

vi.mock("vscode", () => ({
  window: {
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showQuickPick: vi.fn(),
    showInputBox: vi.fn(),
    showSaveDialog: vi.fn(),
    createOutputChannel: vi.fn(),
  },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, dflt: unknown) => dflt }),
    workspaceFolders: [],
  },
  Uri: { file: (p: string) => ({ fsPath: p }) },
  Range: class {},
  Selection: class {},
  Diagnostic: class {},
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
  ProgressLocation: { Notification: 15 },
  QuickPickItemKind: { Separator: -1 },
}));

import { mcuOfElfProject, mcuOfProject } from "../src/extension.js";

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const roots: string[] = [];

/** Temp project root holding `cproject` as its .cproject (omit for no project). */
function makeProject(cproject: string | undefined): string {
  const root = mkdtempSync(join(tmpdir(), "stm32ext-mcu-"));
  roots.push(root);
  if (cproject !== undefined) {
    copyFileSync(join(fixtureDir, cproject), join(root, ".cproject"));
  }
  return root;
}

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("mcuOfProject", () => {
  it("reads the MCU the .cproject declares", () => {
    expect(mcuOfProject(makeProject("unit_omni3.cproject"))).toBe("STM32G474RETx");
  });

  it("returns an empty string when there is no .cproject", () => {
    expect(mcuOfProject(makeProject(undefined))).toBe("");
  });

  it("returns an empty string for an unparseable .cproject", () => {
    const root = makeProject(undefined);
    writeFileSync(join(root, ".cproject"), "not xml <<<");
    expect(mcuOfProject(root)).toBe("");
  });
});

describe("mcuOfElfProject", () => {
  it("walks up from a build-ext ELF to the owning project", () => {
    const root = makeProject("unit_omni3.cproject");
    const buildExt = join(root, "build-ext");
    mkdirSync(buildExt, { recursive: true });
    expect(mcuOfElfProject(join(buildExt, "unit_omni3.elf"))).toBe("STM32G474RETx");
  });

  it("returns an empty string when no ancestor declares an MCU", () => {
    const root = makeProject(undefined);
    mkdirSync(join(root, "build-ext"), { recursive: true });
    expect(mcuOfElfProject(join(root, "build-ext", "firmware.elf"))).toBe("");
  });
});
