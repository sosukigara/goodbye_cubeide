// Multi-project discovery (generic app): an opened folder may be a single
// STM32 project (has .cproject at root) or a container of several projects
// (e.g. main/ holding unit_omni3/, unit_pc-stm/, ...). Pure fs logic so
// vitest can assert against the real firmware tree (read-only).

import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";

export interface DiscoveredProject {
  readonly name: string;
  readonly dir: string;
}

/** Directories never descended into during discovery. */
const SKIP_DIRS = new Set(["node_modules", ".git", "build-ext", "Debug", "Release", "Debug-fast", ".vscode", "out"]);

/** Default maximum recursion depth under container roots. */
export const DEFAULT_DISCOVER_MAX_DEPTH = 3;

/**
 * Find all STM32 projects under rootDir.
 * - root itself has .cproject -> [root] (single-project mode)
 * - otherwise recursively descends up to `maxDepth` (default 3), skipping
 *   build/VCS/tool directories and not descending inside discovered projects.
 * Sorted with natural case-insensitive ordering for stable UI order. Never writes.
 */
export function discoverProjects(
  rootDir: string,
  maxDepth: number = DEFAULT_DISCOVER_MAX_DEPTH,
): DiscoveredProject[] {
  let rootStat;
  try {
    rootStat = statSync(rootDir);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory()) {
    return [];
  }
  if (existsSync(join(rootDir, ".cproject"))) {
    return [{ name: basename(rootDir), dir: rootDir }];
  }
  const found: DiscoveredProject[] = [];
  const visited = new Set<string>();
  try {
    visited.add(realpathSync(rootDir));
  } catch {
    visited.add(rootDir);
  }

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of entries) {
      const entry = dirent.name;
      if (SKIP_DIRS.has(entry)) {
        continue;
      }
      const full = join(dir, entry);
      let isDir = dirent.isDirectory();
      if (!isDir && dirent.isSymbolicLink()) {
        try {
          isDir = statSync(full).isDirectory();
        } catch {
          continue;
        }
      }
      if (!isDir) {
        continue;
      }
      let real: string;
      try {
        real = realpathSync(full);
      } catch {
        real = full;
      }
      if (visited.has(real)) {
        continue;
      }
      visited.add(real);
      if (existsSync(join(full, ".cproject"))) {
        found.push({ name: entry, dir: full });
        continue;
      }
      if (depth < maxDepth) {
        walk(full, depth + 1);
      }
    }
  };

  walk(rootDir, 1);
  found.sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
      || a.dir.localeCompare(b.dir),
  );
  return found;
}

/** Currently selected project dir (module state; cleared when workspace changes). */
let selectedDir: string | undefined;

export function getSelectedDir(): string | undefined {
  return selectedDir;
}

export function setSelectedDir(dir: string | undefined): void {
  selectedDir = dir;
}

/** Host-side message kinds posted by the project section. */
export type ProjectPanelMessageKind = "select-project" | "refresh";

export function parseProjectPanelMessage(raw: unknown): ProjectPanelMessageKind | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const kind = (raw as Record<string, unknown>)["kind"];
  return kind === "select-project" || kind === "refresh" ? kind : null;
}
