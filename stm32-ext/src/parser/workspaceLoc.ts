// ${workspace_loc} multi-root resolution (G3). Pure string ops, no fs access.

import { dirname, join } from "node:path";

import type { ParseOptions } from "./types.js";

export interface ResolvedPath {
  readonly raw: string;
  readonly resolved: string;
}

/** Leaf name of a ${workspace_loc:/Proj/...} or ${workspace_loc:Proj/...} reference, e.g. "unit_omni3". */
export function workspaceProjectOf(raw: string): string | undefined {
  const m = /\$\{workspace_loc:(?:[/\\])?([^/\\}]+)/.exec(raw);
  return m?.[1];
}

export function resolveWorkspaceLoc(raw: string, opts?: ParseOptions): ResolvedPath {
  const roots = opts?.workspaceRoots ?? {};
  const defaultRoot = opts?.defaultRoot ?? "";
  const projHint = opts?.projectNameHint ?? "";
  const projDir = opts?.projectDir ?? (projHint !== "" ? roots[projHint] : undefined) ?? "";
  const configName = opts?.configName ?? "";

  let resolved = raw;

  // ${ProjName} -> hint (verbatim otherwise).
  if (projHint !== "") {
    resolved = resolved.split("${ProjName}").join(projHint);
  }

  // ${ProjDirPath} -> project directory (verbatim if unknown).
  if (projDir !== "") {
    resolved = resolved.split("${ProjDirPath}").join(projDir.replace(/[/\\]+$/, ""));
  }

  // ${ConfigName} -> active configuration name (verbatim if unknown).
  if (configName !== "") {
    resolved = resolved.split("${ConfigName}").join(configName);
  }

  // ${workspace_loc:/Proj/rest...} or ${workspace_loc:Proj/rest...} (with / or \) -> roots[Proj]/rest...
  resolved = resolved.replace(
    /\$\{workspace_loc:(?:[/\\])?([^/\\}]+)([/\\][^}]*)?\}/g,
    (_whole, proj: string, rest: string | undefined) => {
      const root = roots[proj];
      const suffix = rest !== undefined ? rest.replace(/\\/g, "/") : "";
      if (root !== undefined && root !== "") {
        return root.replace(/[/\\]+$/, "") + suffix;
      }
      if (defaultRoot !== "") {
        return defaultRoot.replace(/[/\\]+$/, "") + `/${proj}` + suffix;
      }
      // Best-effort: strip the variable, keep a root-anchored path verbatim.
      return `/${proj}${suffix}`;
    },
  );

  // Bare ${workspace_loc} (no project segment).
  if (resolved.includes("${workspace_loc}")) {
    const base = defaultRoot !== "" ? defaultRoot : projHint !== "" && roots[projHint] !== undefined
      ? (roots[projHint] as string)
      : "";
    resolved = resolved.split("${workspace_loc}").join(base.replace(/[/\\]+$/, ""));
  }

  return { raw, resolved };
}

/**
 * ${workspace_loc} names the Eclipse workspace root: the directory that holds
 * .metadata/, and therefore the PARENT of the project directory rather than the
 * project directory itself. `dirExists` is injected to keep this fs-free.
 */
export function eclipseWorkspaceRoot(startDir: string, dirExists: (path: string) => boolean): string {
  let dir = startDir;
  for (;;) {
    if (dirExists(join(dir, ".metadata"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  // No .metadata/ anywhere: an Eclipse workspace still CONTAINS its projects, so
  // fall back to the parent instead of the project dir itself. Returning startDir
  // made ${workspace_loc}/shared resolve to <project>/shared, which never exists,
  // so every include from a shared header directory failed to compile.
  const parent = dirname(startDir);
  return parent === startDir ? startDir : parent;
}
