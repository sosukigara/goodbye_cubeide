# STM32 Extension (goodbye_cubeide)

[![CI](https://github.com/sosukigara/goodbye_cubeide/actions/workflows/ci.yml/badge.svg)](https://github.com/sosukigara/goodbye_cubeide/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/sosukigara/goodbye_cubeide/blob/main/LICENSE)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.85.0-007ACC.svg)](https://code.visualstudio.com/)

Build, flash, live-monitor, and plot STM32 firmware directly inside VS Code — **without STM32CubeIDE**.

Reads your existing `.cproject` as-is (read-only) to drive Ninja + `ccache` builds, generate `compile_commands.json` for `clangd`, flash via `pyOCD` (default) or `STM32_Programmer_CLI`, inspect hierarchical live struct expressions over no-halt SWD, and plot real-time waveforms at up to 200 Hz.

## Quick Start

```bash
git clone https://github.com/sosukigara/goodbye_cubeide.git
cd goodbye_cubeide/stm32-ext
npm ci --include=dev
npm run verify     # typecheck -> typecheck:tests -> compile -> vitest -> pytest
```

`npm run verify` passes immediately after cloning without prebuilt firmware artifacts. Hardware- and toolchain-dependent suites skip cleanly:

| Skipped Suite | Condition | Marker |
|---|---|---|
| Firmware ELF Python tests | No `build-ext/*.elf` present | `needs_firmware_elf` |
| DWARF fixture tests | `arm-none-eabi-gcc` not installed | `GCC is None` |

### Install into VS Code

```bash
npm run package                                  # builds stm32-ext-<version>.vsix
code --install-extension stm32-ext-*.vsix
```

Run **`Developer: Reload Window`** after installing. Default settings (`pyOCD`, `ST-LINK`, `SWD`, `connect-under-reset`, `100 Hz`) work without editing `settings.json`.

### Requirements

Packaging the extension requires only **Node.js 18+** and **npm**. Running firmware builds and hardware sessions uses the tools below. Run **`STM32: Diagnose`** in the Command Palette for a full environment check with copy-paste install commands.

| Tool | Required | Purpose |
|---|---|---|
| Node.js 18+ / npm | Yes | Extension build & packaging |
| `arm-none-eabi-gcc` | Yes (for firmware build) | Firmware cross-compilation |
| `ninja` | Yes (auto-installed in venv) | Parallel build execution |
| `python3` | Yes | DWARF type resolver & live SWD polling sidecar |
| `pyocd` | Optional (auto-installed in venv) | Default flashing & no-halt live SWD monitoring |
| `pyelftools` | Optional (auto-installed in venv) | Full DWARF type decoding (falls back to `nm`/`readelf` if absent) |
| `ccache` | Optional | Compiler cache for fast incremental rebuilds |
| ST-LINK | Hardware only | Target debug probe |

Example Debian/Ubuntu install:

```bash
sudo apt install gcc-arm-none-eabi ninja-build python3 ccache python3-pyelftools
```

Builds and DWARF type resolution work without `pyocd` or an attached probe. Live monitoring runs via the Python/pyOCD sidecar — **`arm-none-eabi-gdb` is not required**.

### Automatic Environment Setup (PEP 668 Safe)

On activation, when `stm32ext.autoSetup` is enabled (default `true`), missing `ninja`, `pyocd`, or `pyelftools` are automatically installed into a dedicated Python virtual environment inside the extension's own storage directory — never touching system Python or requiring `sudo`.

- **Auto-installed:** `ninja`, `pyocd`, `pyelftools`
- **Not auto-installed:** `arm-none-eabi-gcc`, `python3`, `ccache`

All setup logs appear under `[setup]` in the **STM32** Output Channel. Set `stm32ext.autoSetup` to `false` and reload to opt out.

## First-Time Workflow

1. **Select a project** — Click the STM32 icon in the Activity Bar and pick a folder containing `.cproject` (auto-detected if at workspace root).
2. **Build** — Click **Build** (`Ctrl+Alt+B`). Generates `build-ext/build.ninja` and `build-ext/compile_commands.json` from `.cproject`, compiles with `ninja` + `ccache`, populates VS Code Problems, and caches DWARF symbol types on disk.
3. **Flash** — Click **Flash** or **Build & Flash** (`Ctrl+Alt+F`). Prompts for modal confirmation, verifies flash contents, and resets the target.
4. **Live Watch & Graph** — Click **Start** to poll at 100 Hz without halting the MCU. Expand hierarchical structs in the **STM32 Variables** panel (`Ctrl+Alt+V`) and plot waveforms in the **STM32 Graph** panel (`Ctrl+Alt+G`).

> Close STM32CubeIDE before flashing or live monitoring so it does not hold an exclusive lock on the ST-LINK (`DEV_CONNECT_ERR`).

## Architecture & UI

```mermaid
flowchart LR
    CP[".cproject (read-only)"] --> Ext["Extension Host (TypeScript)"]
    Ext --> Ninja["build-ext/build.ninja + compile_commands.json"]
    Ext --> Sidebar["Command Center Sidebar"]
    Ext --> Vars["Variables Panel (Struct Trees)"]
    Ext --> Graph["Oscilloscope Graph Panel"]
    Ext --> DAP["stm32_dap.py (F5 Watch / Hover)"]
    Ext --> Sidecar["elf_resolve.py / live_poll.py / live_write.py"]
    Sidecar <-->|No-halt SWD| Target["STM32 Target"]
```

- **Command Center Sidebar:** Single stacked Webview rendered once at startup and updated incrementally via `postMessage` — preserving input focus and scroll position even at 200 Hz.
- **Editor-Area Panels:** Dedicated **STM32 Variables** (hierarchical struct trees, Dec/Hex toggle, inline writes) and **STM32 Graph** (oscilloscope canvas) tabs.

## Core Capabilities

### Project Discovery & Build System
- Auto-detects single-project workspaces (`.cproject` at root) or depth-1 multi-project workspaces (skipping `build-ext`, `Debug`, `Release`, `node_modules`, `.git`, `out`).
- Parses `.cproject` in a single pass, emitting verbatim C/C++/ASM/linker flags to `build-ext/build.ninja` (skipping rewrites when unchanged) and `build-ext/compile_commands.json` for `clangd`.
- Compiles via `ccache`, streams `[done/total]` progress, registers GCC diagnostics in VS Code Problems, and resolves DWARF types with content-fingerprinted disk caching (bypassable via `STM32_ELF_NO_CACHE=1`).

### Flashing
- Always requires modal confirmation before writing flash memory.
- `stm32ext.flashTool = "pyocd"` (default): runs `pyocd load --target <mcu> --format elf --connect <mode> <elf>`.
- `stm32ext.flashTool = "cubeprogr"`: runs `STM32_Programmer_CLI -c port=<interface> -w <elf> -v -rst`.
- Detects probe conflicts (running CubeIDE or another live session lock) and automatically resumes a paused live session after a successful flash.

### Hierarchical Struct Live Expressions
- Streams no-halt AHB-AP reads via `scripts/live_poll.py` to `build-ext/live.csv` (`timestamp,address,name,value`).
- Coalesces adjacent 32-bit block reads (merging leaves within 32-byte gap / 4096-byte span) with tear detection on multi-word members.
- Decodes nested structs, arrays, `bool`, IEEE-754 `float`/`double`, named `enum` (including negative enumerators), signed/unsigned integers, bitfields, and NUL-terminated UTF-8 strings.
- Inline write inputs commit strictly on **Enter** (`Esc` cancels; blur never submits) with modal confirmation and audit logging.

### Oscilloscope Graph Panel
- Canvas renderer with 1/5/10/30/60s windows (`1`–`5`), `devicePixelRatio` scaling, `requestAnimationFrame` batching, and min-max envelope decimation so transient spikes are never missed.
- Hover crosshair with live interpolated tooltip, **Freeze / Resume** (`Space`), **Y-axis scale lock** (`Y`), per-series visibility and min/max/last readouts, dedicated enum step lanes, and CSV export (`stm32-graph.csv`).

### Native Debug (F5 / DAP Struct Watch)
- Select **STM32 Attach** (`stm32-dap`) in Run & Debug to inspect live globals, nested struct members, and hover expressions in VS Code's native Debug UI via `scripts/stm32_dap.py` without halting the target (supports pause/continue and audited writes).

## Settings

| Setting | Type / Values | Default | Description |
|---|---|---|---|
| `stm32ext.flashTool` | `pyocd` \| `cubeprogr` | `pyocd` | Flash backend |
| `stm32ext.cliPath` | `string` | `STM32_Programmer_CLI` | CubeProgrammer CLI path (`cubeprogr` mode only) |
| `stm32ext.probe` | `ST-LINK` \| `J-LINK` | `ST-LINK` | Recorded probe label (backends auto-select attached probes) |
| `stm32ext.interface` | `SWD` \| `JTAG` | `SWD` | Debug interface (`cubeprogr` `port=` argument) |
| `stm32ext.resetMode` | `connect-under-reset` \| `software-reset` \| `hardware-reset` \| `core-reset` \| `none` | `connect-under-reset` | Reset strategy for `pyocd` backend |
| `stm32ext.pollHz` | `number` (1–200) | `100` | Live SWD polling rate in Hz |
| `stm32ext.uiFontPx` | `number` (12–16) | `15` | Sidebar base font size in px (requires window reload) |
| `stm32ext.autoSetup` | `boolean` | `true` | Auto-install missing Python tools into extension-owned venv |

## Commands & Shortcuts

Always-on status bar buttons (**STM32 Build**, **Flash**, **Live**) and default keybindings (`Cmd+Alt+*` on macOS):

- `Ctrl+Alt+B` — Build (`stm32ext.build`)
- `Ctrl+Alt+F` — Build & Flash (`stm32ext.buildAndFlash`)
- `Ctrl+Alt+V` — Open Variables Panel (`stm32ext.showVariables`; `/` focuses search, click value to toggle Dec/Hex, filter **Watched only**)
- `Ctrl+Alt+G` — Open Graph Panel (`stm32ext.showGraph`; `Space` freeze/resume, `Y` Y-axis lock, `1`–`5` time window)

Additional Command Palette actions: `STM32: Flash ELF`, `STM32: Select Target Project`, `STM32: Diagnose`, `STM32: Open Build Diagnostic Location`, and sidebar section focus commands (`Project`, `Build`, `Flash`, `Live`, `Log`).

## Write Safety Rules

Enforced in `src/live/allowlist.ts` and re-verified inside `scripts/live_write.py`:

1. Target symbol must be resolved from the current ELF with a known byte width (never guessed).
2. Write extent must stay strictly inside `[base, base + symbolSize)`.
3. Allowed widths: `1`, `2`, `4`, or `8` bytes only (sub-word writes use 32-bit read-modify-write with keep-mask and read-back verification).
4. Modal confirmation displaying decoded current and new values is mandatory; paths matching `drive`, `motor`, or `current` display an explicit motor-actuation warning.
5. Every allowed or refused write is logged as `[live-write] <timestamp> ALLOWED|REFUSED(...)`.

## CLI (`stm32`)

Designed for automation and AI agents (strict single JSON object on `stdout`; prompts, logs, and audit lines on `stderr`). After `npm run compile`, run via `node out/cli/stm32.js <command>` or install via `bin`:

| Command | Description | Example |
|---|---|---|
| `info` | Probe / pyOCD / ELF diagnostics (always exits `0`) | `stm32 info` |
| `ls` | List watchable/writable symbols (`--target` not required) | `stm32 ls --elf build-ext/fw.elf` |
| `get <name>` | Read one live symbol | `stm32 get sys.loop_hz --elf build-ext/fw.elf --target stm32g474retx` |
| `set <name> <val>` | Write one live symbol (TTY prompt or `--yes`) | `stm32 set drive.gain 1.25 --elf build-ext/fw.elf --target stm32g474retx --yes` |
| `poll <name...>` | Sample symbols N times with a single attach | `stm32 poll sys.loop_hz --count 20 --interval-ms 100 --elf ... --target ...` |
| `flash <elf>` | Flash firmware via pyOCD (`--yes`, `--dry-run`) | `stm32 flash build-ext/fw.elf --target stm32g474retx --yes` |
| `setup` | Install `pyocd` + `pyelftools` into CLI-owned venv | `stm32 setup` |

- Supports `STM32_ELF` and `STM32_TARGET` environment variables (CLI flags take precedence) and `--resolution <path>` for cached symbol JSON.
- Exit codes: `0` success, `2` usage/resolve/refused/flash/setup failure, `3` probe/pyocd missing, `5` USB error, `6` nothing pollable.
- Audit log persisted to `~/.local/state/stm32-cli/audit.log` (trimmed to last 5000 lines).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Probe busy / `Resource busy` | Another live session holds the probe lock or CubeIDE is open | Stop the other live session or fully quit STM32CubeIDE |
| `pyocd is not installed` (exit `3`) | Auto-setup disabled or failed | Check `[setup]` in Output Channel; enable `stm32ext.autoSetup` and reload |
| USB timeout on attach (exit `5`) | ST-LINK unresponsive or udev/cable issue | Replug ST-LINK, check udev rules for ST-LINK (`0483:3748`), click Reconnect |
| `ELF has no debug info` (exit `2`) | Stripped ELF or missing `-g` | Rebuild Debug configuration with `-g3` (`ninja -C build-ext`) |
| `0x... (unknown type)` | Resolved via `nm` without DWARF | Rebuild with `-g3` and ensure `pyelftools` is installed |
| `pytest` fails in ROS environments | Broken global `launch_testing` plugin | Run `npm run test:py` (sets `PYTEST_DISABLE_PLUGIN_AUTOLOAD=1`) |

## License & Disclaimer

MIT License. Copyright (c) 2026 so sukigara.

This extension does not bundle STM32CubeIDE, STM32CubeMX, or STM32CubeProgrammer binaries or generated code. `STM32` is a trademark of STMicroelectronics; this project is independent and not affiliated with or endorsed by STMicroelectronics.
