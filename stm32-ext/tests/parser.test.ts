// todo2 parser tests: 3 real-project fixtures must match expected JSON verbatim,
// plus synthetic divergence / multi-root / unknown-MCU cases.
// Firmware tree is read-only: fixtures are byte-identical copies under tests/fixtures.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  eclipseWorkspaceRoot,
  lookupMcu,
  mergeWithIoc,
  parseCproject,
  parseIoc,
  resolveWorkspaceLoc,
} from "../src/parser/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = (name: string): string => readFileSync(join(HERE, "fixtures", name), "utf8");

// Canonical MCU argv (build_check/CMakeLists.txt:25-28, verbatim — no reinterpretation).
const G474_ARGV = ["-mcpu=cortex-m4", "-mthumb", "-mfloat-abi=hard", "-mfpu=fpv4-sp-d16"];
const G474_INCLUDES = [
  "../Core/Inc",
  "../../shared",
  "../../tr",
  "../Drivers/STM32G4xx_HAL_Driver/Inc",
  "../Drivers/STM32G4xx_HAL_Driver/Inc/Legacy",
  "../Drivers/CMSIS/Device/ST/STM32G4xx/Include",
  "../Drivers/CMSIS/Include",
];
const G474_DEFINES = ["DEBUG", "USE_HAL_DRIVER", "STM32G474xx", "TR_HAL_ENABLED"];

describe("real-project fixtures match expected JSON", () => {
  it("unit_omni3: full Debug extraction", () => {
    const cfg = parseCproject(FIX("unit_omni3.cproject"), { projectNameHint: "unit_omni3" });
    expect(cfg.projectName).toBe("unit_omni3");
    expect(cfg.mcu).toBe("STM32G474RETx");
    expect(cfg.fpu).toBe("fpv4-sp-d16");
    expect(cfg.floatAbi).toBe("hard");
    expect(cfg.toolchainPrefix).toBe("arm-none-eabi-");
    expect(cfg.cpuClockMHz).toBe(160);
    expect([...cfg.includes]).toEqual(G474_INCLUDES);
    expect([...cfg.defines]).toEqual(G474_DEFINES);
    expect(cfg.linkerScriptRaw).toBe("${workspace_loc:/${ProjName}/STM32G474RETX_FLASH.ld}");
    expect([...cfg.mcuFlags.argv]).toEqual(G474_ARGV);
    expect(cfg.sourceEntries).toContain("Core");
    expect(cfg.sourceEntries).toContain("Drivers");
    // omni-only trap: --allow-multiple-definition present (Debug :88-89 and Release).
    expect(cfg.otherLinkerFlags).toContain("-Wl,--allow-multiple-definition");
    const debug = cfg.configurations.find((c) => c.name === "Debug");
    expect(debug?.debugLevel).toBe("g3");
    expect(debug?.cppStandard).toBe("gnupp20");
    expect(debug?.noExceptions).toBe(false);
    expect(cfg.configurations.map((c) => c.name).sort()).toEqual(["Debug", "Release"]);
  });

  it("unit_pc-stm: same G4 core, no allow-multiple-definition", () => {
    const cfg = parseCproject(FIX("unit_pc-stm.cproject"), { projectNameHint: "unit_pc-stm" });
    expect(cfg.projectName).toBe("unit_pc-stm");
    expect(cfg.mcu).toBe("STM32G474RETx");
    expect(cfg.fpu).toBe("fpv4-sp-d16");
    expect(cfg.floatAbi).toBe("hard");
    expect([...cfg.includes]).toEqual(G474_INCLUDES);
    expect([...cfg.defines]).toEqual(G474_DEFINES);
    expect(cfg.linkerScriptRaw).toBe("${workspace_loc:/${ProjName}/STM32G474RETX_FLASH.ld}");
    expect([...cfg.mcuFlags.argv]).toEqual(G474_ARGV);
    expect(cfg.otherLinkerFlags).not.toContain("-Wl,--allow-multiple-definition");
    const debug = cfg.configurations.find((c) => c.name === "Debug");
    expect(debug?.debugLevel).toBe("g3");
    expect(debug?.noExceptions).toBe(false);
  });

  it("pid_tuner_stm_bridge: empty name='' sourcePath maps to project root '.' (:104)", () => {
    const cfg = parseCproject(FIX("pid_tuner_stm_bridge.cproject"), {
      projectNameHint: "pid_tuner_stm_bridge",
    });
    expect(cfg.projectName).toBe("pid_tuner_stm_bridge");
    expect(cfg.mcu).toBe("STM32G474RETx");
    expect([...cfg.mcuFlags.argv]).toEqual(G474_ARGV);
    expect([...cfg.includes]).toEqual(G474_INCLUDES);
    expect([...cfg.defines]).toEqual(G474_DEFINES);
    // In Eclipse CDT, <entry kind="sourcePath" name=""/> means the project root.
    expect(cfg.sourceEntries).toEqual(["."]);
    expect(cfg.otherLinkerFlags).not.toContain("-Wl,--allow-multiple-definition");
  });

  it("real .ioc files agree with .cproject (no divergence warning)", () => {
    const pairs: Array<[string, string]> = [
      ["unit_omni3.cproject", "unit_omni3.ioc"],
      ["unit_pc-stm.cproject", "unit_pc-stm.ioc"],
      ["pid_tuner_stm_bridge.cproject", "pid_tuner_stm_bridge.ioc"],
    ];
    for (const [cproject, ioc] of pairs) {
      const cfg = parseCproject(FIX(cproject));
      const parsed = parseIoc(FIX(ioc));
      // CPN STM32G474RET3 matches cproject STM32G474RETx (same device family).
      expect(parsed.mcuCpn).toBe("STM32G474RET3");
      const merged = mergeWithIoc(cfg, parsed);
      expect(merged.warnings.filter((w) => w.includes("divergence"))).toEqual([]);
      expect(merged.config.mcu).toBe("STM32G474RETx");
    }
  });
});

describe("synthetic cases", () => {
  it("divergence: .cproject wins over .ioc with warning", () => {
    const cfg = parseCproject(FIX("unit_omni3.cproject"));
    const ioc = parseIoc("Mcu.CPN=STM32F407VGTx\nMcu.Family=STM32F4\nMcu.Name=STM32F407VGTx\n");
    const merged = mergeWithIoc(cfg, ioc);
    expect(merged.config.mcu).toBe("STM32G474RETx"); // .cproject kept
    expect([...merged.config.mcuFlags.argv]).toEqual(G474_ARGV); // flags NOT reinterpreted
    expect(merged.warnings.some((w) => w.includes("divergence") && w.includes(".cproject"))).toBe(true);
  });

  it("multi-root: ${workspace_loc} resolves per project root", () => {
    const cfg = parseCproject(FIX("unit_omni3.cproject"), {
      projectNameHint: "unit_omni3",
      workspaceRoots: {
        unit_omni3: "/ws/main/unit_omni3",
        "unit_pc-stm": "/ws/other/unit_pc-stm",
      },
    });
    // ${workspace_loc:/${ProjName}/STM32G474RETX_FLASH.ld} with ProjName=unit_omni3.
    expect(cfg.linkerScriptResolved).toBe("/ws/main/unit_omni3/STM32G474RETX_FLASH.ld");
    const debug = cfg.configurations.find((c) => c.name === "Debug");
    expect(debug?.buildPathResolved).toBe("/ws/main/unit_omni3/Debug");
    // A second project resolves to its own root (no cross-contamination).
    const other = parseCproject(FIX("unit_pc-stm.cproject"), {
      projectNameHint: "unit_pc-stm",
      workspaceRoots: {
        unit_omni3: "/ws/main/unit_omni3",
        "unit_pc-stm": "/ws/other/unit_pc-stm",
      },
    });
    expect(other.linkerScriptResolved).toBe("/ws/other/unit_pc-stm/STM32G474RETX_FLASH.ld");
  });

  it("unknown MCU: warn-and-continue, never throw", () => {
    const xml = FIX("unit_omni3.cproject").replaceAll("STM32G474RETx", "STM32ZZ999xx");
    const cfg = parseCproject(xml, { projectNameHint: "unit_omni3" });
    expect(cfg.mcu).toBe("STM32ZZ999xx");
    // Verbatim FPU/ABI survive; parsing continues.
    expect(cfg.fpu).toBe("fpv4-sp-d16");
    expect(cfg.floatAbi).toBe("hard");
    expect([...cfg.defines]).toEqual(G474_DEFINES);
    expect(cfg.warnings.some((w) => w.includes("unknown MCU"))).toBe(true);
  });

  it("garbage input throws a clear error", () => {
    expect(() => parseCproject("<not-a-cproject/>")).toThrow(/no <configuration> blocks/);
  });
});

describe("include paths that point outside the project", () => {
  // A CubeIDE project can sit next to its shared headers instead of above them:
  // haru-2026/unit_swerve stores &quot;${workspace_loc}/tr&quot;, so the path
  // arrives with a LITERAL pair of quotes around it (XML &quot;) and with a
  // macro no compiler understands. Passed through untouched, that becomes
  // -I"${workspace_loc}/tr" and every include from tr/ fails to resolve.
  const withExternalIncludes = (macro: string): string =>
    FIX("unit_omni3.cproject")
      .replaceAll("../../tr", `&quot;${macro}/tr&quot;`)
      .replaceAll("../../shared", `&quot;${macro}/shared&quot;`);

  it("expands a quoted ${workspace_loc} and leaves neither quotes nor macro behind", () => {
    const cfg = parseCproject(withExternalIncludes("${workspace_loc}"), {
      projectNameHint: "unit_omni3",
      workspaceRoots: { unit_omni3: "/ws/unit_omni3" },
      defaultRoot: "/ws",
    });
    expect(cfg.includes).toContain("/ws/tr");
    expect(cfg.includes).toContain("/ws/shared");
    expect(cfg.includes.filter((i) => i.includes('"'))).toEqual([]);
    expect(cfg.includes.filter((i) => i.includes("${"))).toEqual([]);
  });

  it("keeps a macro it cannot expand verbatim, and says which one", () => {
    const cfg = parseCproject(withExternalIncludes("${COMMON_DIR}"), {
      projectNameHint: "unit_omni3",
      workspaceRoots: { unit_omni3: "/ws/unit_omni3" },
      defaultRoot: "/ws",
    });
    // Dropping it instead would silently change which headers are visible.
    expect(cfg.includes).toContain("${COMMON_DIR}/tr");
    expect(cfg.warnings.some((w) => w.includes("${COMMON_DIR}/tr"))).toBe(true);
  });
});

describe("eclipseWorkspaceRoot", () => {
  // ${workspace_loc} names the Eclipse workspace root, the directory holding
  // .metadata/, which is the PARENT of the project directory. Anchoring it on
  // the project root resolves ${workspace_loc}/tr to a path that cannot exist.
  it("walks up to the .metadata marker", () => {
    const markers = new Set(["/ws/.metadata"]);
    expect(eclipseWorkspaceRoot("/ws/unit_omni3", (p) => markers.has(p))).toBe("/ws");
  });

  it("falls back to the parent of the project when no marker exists", () => {
    // An Eclipse workspace holds projects, so the project dir is never the root.
    expect(eclipseWorkspaceRoot("/ws/unit_omni3", () => false)).toBe("/ws");
    expect(eclipseWorkspaceRoot("/", () => true)).toBe("/");
    expect(eclipseWorkspaceRoot("/", () => false)).toBe("/");
  });
});

describe("audit fixes: cproject XML, MCU table, workspaceLoc, ioc", () => {
  it("omits -mfpu=none for non-FPU MCUs", () => {
    const xml = `
      <cproject>
        <project name="g0_app"/>
        <configuration name="Debug">
          <option superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.option.target_mcu" value="STM32G071RBTx"/>
          <option superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.option.fpu" value="com.st.stm32cube.ide.mcu.gnu.managedbuild.option.fpu.value.none"/>
          <option superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.option.floatabi" value="com.st.stm32cube.ide.mcu.gnu.managedbuild.option.floatabi.value.soft"/>
        </configuration>
      </cproject>
    `;
    const cfg = parseCproject(xml);
    expect(cfg.fpu).toBe("");
    expect(cfg.mcuFlags.mfpu).toBe("");
    expect(cfg.mcuFlags.argv).toEqual(["-mcpu=cortex-m0plus", "-mthumb", "-mfloat-abi=soft"]);
  });

  it("separates C and C++ language standards even when C appears first", () => {
    const xml = `
      <cproject>
        <project name="mixed_app"/>
        <configuration name="Debug">
          <option superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.option.target_mcu" value="STM32G474RETx"/>
          <option superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.tool.c.compiler.option.languagestandard" value="...value.gnu11"/>
          <option superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.tool.cpp.compiler.option.languagestandard" value="...value.gnupp20"/>
          <option superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.tool.cpp.compiler.option.noexceptions" value="true"/>
          <option superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.tool.cpp.compiler.option.nortti" value="false"/>
        </configuration>
      </cproject>
    `;
    const cfg = parseCproject(xml);
    const dbg = cfg.configurations[0]!;
    expect(dbg.cStandard).toBe("gnu11");
    expect(dbg.cppStandard).toBe("gnupp20");
    expect(dbg.noExceptions).toBe(true);
    expect(dbg.noRtti).toBe(false);
  });

  it("handles self-closing <configuration/>, XML comments, and '>' inside quoted attributes", () => {
    const xml = `
      <cproject>
        <!-- <configuration name="CommentedOut"><option superClass="option.target_mcu" value="STM32F030"/></configuration> -->
        <configuration configurationName="Debug"/>
        <configuration name="Debug">
          <option superClass="option.target_mcu" value="STM32F407VGTx"/>
          <option superClass="definedsymbols">
            <listOptionValue value="GT_EXPR=a>b"/>
          </option>
          <option superClass="linker.option.paths">
            <listOptionValue value="&quot;../Drivers/CMSIS/Lib/GCC&quot;"/>
          </option>
          <option superClass="linker.option.libs">
            <listOptionValue value="arm_cortexM4lf_math"/>
          </option>
          <sourceEntries>
            <entry kind="sourcePath" name="Core" excluding="Src/unused.c|Src/legacy/"/>
          </sourceEntries>
        </configuration>
      </cproject>
    `;
    const cfg = parseCproject(xml);
    expect(cfg.configurations).toHaveLength(1);
    expect(cfg.mcu).toBe("STM32F407VGTx");
    expect(cfg.defines).toContain("GT_EXPR=a>b");
    expect(cfg.libraryPaths).toEqual(["../Drivers/CMSIS/Lib/GCC"]);
    expect(cfg.libraries).toEqual(["arm_cortexM4lf_math"]);
    expect(cfg.sourceExclusions).toEqual(["Core/Src/unused.c", "Core/Src/legacy/"]);
  });

  it("emits both FPU and FloatABI divergence warnings when both diverge", () => {
    const xml = `
      <cproject>
        <configuration name="Debug">
          <option superClass="option.target_mcu" value="STM32G474RETx"/>
          <option superClass="option.fpu" value="...value.fpv5-d16"/>
          <option superClass="option.floatabi" value="...value.soft"/>
        </configuration>
      </cproject>
    `;
    const cfg = parseCproject(xml);
    expect(cfg.warnings.some((w) => w.includes("FPU divergence"))).toBe(true);
    expect(cfg.warnings.some((w) => w.includes("FloatABI divergence"))).toBe(true);
  });

  it("mcuTable matches longest prefix for STM32WBA, STM32WB0, STM32WL3, STM32F76/77, F2, L1, U0, U3, N6, MP1", () => {
    expect(lookupMcu("STM32WBA52CGUx").entry).toMatchObject({ mcpu: "cortex-m33", mfpu: "fpv5-sp-d16" });
    expect(lookupMcu("STM32WB09KEVx").entry).toMatchObject({ mcpu: "cortex-m0plus", mfpu: "", mfloatAbi: "soft" });
    expect(lookupMcu("STM32WL33CCVx").entry).toMatchObject({ mcpu: "cortex-m0plus", mfpu: "", mfloatAbi: "soft" });
    expect(lookupMcu("STM32F767ZITx").entry).toMatchObject({ mcpu: "cortex-m7", mfpu: "fpv5-d16" });
    expect(lookupMcu("STM32F746NGHx").entry).toMatchObject({ mcpu: "cortex-m7", mfpu: "fpv5-sp-d16" });
    expect(lookupMcu("STM32F207ZGTx").entry).toMatchObject({ mcpu: "cortex-m3", mfpu: "" });
    expect(lookupMcu("STM32L152RETx").entry).toMatchObject({ mcpu: "cortex-m3", mfpu: "" });
    expect(lookupMcu("STM32U083RCTx").entry).toMatchObject({ mcpu: "cortex-m0plus", mfpu: "" });
    expect(lookupMcu("STM32U385RGTx").entry).toMatchObject({ mcpu: "cortex-m33", mfpu: "fpv5-sp-d16" });
    expect(lookupMcu("STM32N657X0Hx").entry).toMatchObject({ mcpu: "cortex-m55", mfpu: "fpv5-d16" });
    expect(lookupMcu("STM32MP157CAAx").entry).toMatchObject({ mcpu: "cortex-m4", mfpu: "fpv4-sp-d16" });
  });

  it("resolveWorkspaceLoc supports ${ProjDirPath}, ${ConfigName}, and optional leading slash/backslash", () => {
    const opts = {
      projectNameHint: "app",
      projectDir: "/ws/app",
      configName: "Release",
      workspaceRoots: { app: "/ws/app", shared: "C:\\ws\\shared" },
    };
    expect(resolveWorkspaceLoc("${ProjDirPath}/Core/Inc", opts).resolved).toBe("/ws/app/Core/Inc");
    expect(resolveWorkspaceLoc("${ProjDirPath}/${ConfigName}", opts).resolved).toBe("/ws/app/Release");
    expect(resolveWorkspaceLoc("${workspace_loc:app/Drivers}", opts).resolved).toBe("/ws/app/Drivers");
    expect(resolveWorkspaceLoc("${workspace_loc:\\shared\\Inc}", opts).resolved).toBe("C:\\ws\\shared/Inc");
  });

  it("parseIoc handles line continuations, colon separators, and unicode escapes", () => {
    const ioc = parseIoc("Mcu.CPN: STM32G474\\\n  RET3\nNote=hello\\u0020world\n");
    expect(ioc.mcuCpn).toBe("STM32G474RET3");
    expect(ioc.raw["Note"]).toBe("hello world");
  });
});
