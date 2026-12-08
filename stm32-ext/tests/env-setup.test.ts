// First-run environment setup. These assert the decisions, not the machine:
// every filesystem and subprocess effect is injected, because "ninja is
// missing here" is a property of whoever ran the suite, and a test that
// depends on that stops meaning anything the moment it runs somewhere else.
import { describe, expect, it } from "vitest";
import {
  AUTO_PACKAGES,
  ensureVenv,
  installPackages,
  packagesFor,
  planSetup,
  setVenvDir,
  sidecarPython,
  systemPythonFor,
  venvBinDir,
  venvExtraDirs,
  venvPython,
  venvReady,
  venvToolPath,
} from "../src/env/venv.js";
import type { SpawnResult } from "../src/flash/spawn.js";

const ok = (stdout = ""): SpawnResult => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr: string): SpawnResult => ({ exitCode: 1, stdout: "", stderr });

describe("setup: which tools a wheel can honestly provide", () => {
  it("covers ninja, pyocd and pyelftools, and nothing else", () => {
    expect(AUTO_PACKAGES.map((c) => c.tool)).toEqual(["ninja", "pyocd", "pyelftools"]);
  });

  it("maps only the missing tools to pinned package specs", () => {
    expect(packagesFor(["ninja", "ccache"])).toEqual(["ninja>=1.11,<2.0"]);
    expect(packagesFor(["pyocd", "pyelftools"])).toEqual(["pyocd>=0.36,<1.0", "pyelftools>=0.31,<1.0"]);
    expect(packagesFor([])).toEqual([]);
  });

  it("keeps the cross toolchain and the interpreter out of the plan", () => {
    // Neither can be provisioned by pip: gcc-arm-none-eabi is a large
    // root-owned package, and python3 cannot install a venv without already
    // existing. Reporting them as installable would be a lie the user
    // discovers only after a long, failing download.
    const plan = planSetup(["arm-none-eabi-gcc", "python3", "ccache"]);
    expect(plan.packages).toEqual([]);
    expect(plan.manual).toEqual(["arm-none-eabi-gcc", "python3", "ccache"]);
    expect(plan.ready).toBe(false);
  });

  it("splits a mixed shortfall into installable and manual", () => {
    const plan = planSetup(["ninja", "arm-none-eabi-gcc"]);
    expect(plan.packages).toEqual(["ninja>=1.11,<2.0"]);
    expect(plan.manual).toEqual(["arm-none-eabi-gcc"]);
  });

  it("is ready only when nothing at all is missing", () => {
    expect(planSetup([]).ready).toBe(true);
  });
});

describe("setup: venv paths", () => {
  it("uses bin/ on posix and Scripts/ on win32", () => {
    // Built with the target platform's own join: on Linux, path.join would
    // produce "C:\v/Scripts" and a test asserting that shape would be
    // pinning a path Windows would reject.
    expect(venvBinDir("/v", "linux")).toBe("/v/bin");
    expect(venvBinDir("C:\\v", "win32")).toBe("C:\\v\\Scripts");
    expect(venvPython("/v", "linux")).toBe("/v/bin/python");
    expect(venvPython("C:\\v", "win32")).toBe("C:\\v\\Scripts\\python.exe");
  });

  it("treats a missing pyvenv.cfg or missing venv python as not built", () => {
    // Both pyvenv.cfg and the interpreter must exist: a half-created venv left
    // by ensurepip failure or a dangling symlink must be rebuilt, not adopted.
    expect(venvReady("/v", () => false, "linux")).toBe(false);
    expect(venvReady("/v", (p) => p === "/v/pyvenv.cfg", "linux")).toBe(false);
    expect(venvReady("/v", (p) => p === "/v/bin/python", "linux")).toBe(false);
    expect(venvReady("/v", (p) => p === "/v/pyvenv.cfg" || p === "/v/bin/python", "linux")).toBe(true);
  });

  it("resolves a tool inside the venv only once it is built", () => {
    expect(venvToolPath("/v", "ninja", "linux", () => false)).toBeUndefined();
    const found = (p: string) =>
      p === "/v/pyvenv.cfg" || p === "/v/bin/python" || p === "/v/bin/ninja";
    expect(venvToolPath("/v", "ninja", "linux", found)).toBe("/v/bin/ninja");
  });

  it("finds ninja.exe on win32 without doubling the extension", () => {
    const found = (p: string) =>
      p === "C:\\v\\pyvenv.cfg" || p === "C:\\v\\Scripts\\python.exe" || p === "C:\\v\\Scripts\\ninja.exe";
    expect(venvToolPath("C:\\v", "ninja", "win32", found)).toBe("C:\\v\\Scripts\\ninja.exe");
  });
});

describe("setup: the sidecar interpreter", () => {
  it("falls back to platform system python when no venv exists", () => {
    expect(systemPythonFor("linux")).toBe("python3");
    expect(systemPythonFor("win32")).toBe("python");
    expect(sidecarPython(undefined, "linux")).toBe("python3");
    expect(sidecarPython("/v", "linux", () => false)).toBe("python3");
    expect(sidecarPython(undefined, "win32")).toBe("python");
    expect(sidecarPython("C:\\v", "win32", () => false)).toBe("python");
  });

  it("prefers the venv python when it is built", () => {
    expect(sidecarPython("/v", "linux", (p) => p === "/v/bin/python")).toBe("/v/bin/python");
  });

  it("contributes no search directory before setup is configured", () => {
    setVenvDir(undefined);
    expect(venvExtraDirs("linux")).toEqual([]);
    setVenvDir("/v");
    expect(venvExtraDirs("linux")).toEqual(["/v/bin"]);
    setVenvDir(undefined);
  });
});

describe("setup: running it", () => {
  it("creates the venv and installs into it", async () => {
    const calls: string[][] = [];
    // The venv "appears" only once python3 -m venv has been asked for, so the
    // post-create check sees what it would actually see in the field.
    let built = false;
    const exists = (p: string) => (built ? p === "/v/pyvenv.cfg" || p === "/v/bin/python" : false);
    const run = async (bin: string, args: string[]): Promise<SpawnResult> => {
      calls.push([bin, ...args]);
      if (args[0] === "-m" && args[1] === "venv") {
        built = true;
      }
      return ok();
    };
    const created = await ensureVenv("/v", "python3", run, "linux", 1000, exists);
    expect(created.result.ok).toBe(true);
    expect(created.python).toBe("/v/bin/python");
    expect(calls[0]).toEqual(["python3", "-m", "venv", "/v"]);

    const installed = await installPackages("/v/bin/python", ["ninja", "pyocd"], run);
    expect(installed.ok).toBe(true);
    // The venv's own pip, not the system one — that is what makes this work
    // on a PEP 668 host, where `pip install --user` is refused outright.
    expect(calls[1]?.[0]).toBe("/v/bin/python");
    expect(calls[1]).toContain("install");
    expect(calls[1]?.slice(-2)).toEqual(["ninja", "pyocd"]);
  });

  it("reuses an existing venv instead of recreating it", async () => {
    const calls: string[][] = [];
    const run = async (bin: string, args: string[]): Promise<SpawnResult> => {
      calls.push([bin, ...args]);
      return ok();
    };
    const alreadyThere = (p: string) => p === "/v/pyvenv.cfg" || p === "/v/bin/python";
    const r = await ensureVenv("/v", "python3", run, "linux", 1000, alreadyThere);
    // pyvenv.cfg is present, so no spawn at all.
    expect(calls).toEqual([]);
    expect(r.result.ok).toBe(true);
    expect(r.python).toBe("/v/bin/python");
  });

  it("reports a failure instead of pretending the venv exists", async () => {
    const run = async (): Promise<SpawnResult> => fail("No module named venv");
    const r = await ensureVenv("/v", "python3", run, "linux", 1000, () => false);
    expect(r.python).toBeUndefined();
    expect(r.result.ok).toBe(false);
    expect(r.result.detail).toContain("No module named venv");
  });

  it("installs nothing when there is nothing to install", async () => {
    let called = false;
    const run = async (): Promise<SpawnResult> => {
      called = true;
      return ok();
    };
    const r = await installPackages("/v/bin/python", [], run);
    expect(r.ok).toBe(true);
    expect(called).toBe(false);
  });

  it("surfaces ERROR: lines over trailing pip notices, passes --no-input, and handles timeouts", async () => {
    const calls: string[][] = [];
    const run = async (bin: string, args: string[]): Promise<SpawnResult> => {
      calls.push([bin, ...args]);
      return fail(
        "ERROR: Could not find a version that satisfies the requirement pyocd\n"
        + "[notice] A new release of pip is available: 24.0 -> 25.0\n",
      );
    };
    const r = await installPackages("/v/bin/python", ["pyocd>=0.36,<1.0"], run);
    expect(r.ok).toBe(false);
    expect(calls[0]).toContain("--no-input");
    expect(r.detail).toContain("ERROR: Could not find a version");
    expect(r.detail).not.toContain("[notice]");

    const timedOut = await installPackages(
      "/v/bin/python",
      ["pyocd>=0.36,<1.0"],
      async () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: true }),
      5000,
    );
    expect(timedOut.ok).toBe(false);
    expect(timedOut.detail).toContain("timed out");
  });

  it("cleans up partial venv directory when ensureVenv fails", async () => {
    const cleaned: string[] = [];
    const run = async (): Promise<SpawnResult> => fail("ensurepip is not available");
    const r = await ensureVenv("/v", "python3", run, "linux", 1000, () => false, (d) => cleaned.push(d));
    expect(r.result.ok).toBe(false);
    expect(cleaned).toEqual(["/v"]);
  });
});
