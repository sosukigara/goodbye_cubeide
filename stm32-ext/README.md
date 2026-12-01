# STM32 Extension (goodbye_cubeide)

Build, flash, live-monitor, and plot STM32 firmware directly inside VS Code — without STM32CubeIDE.

## Quick Start

```bash
git clone https://github.com/sosukigara/goodbye_cubeide.git
cd goodbye_cubeide/stm32-ext
npm ci --include=dev
npm run verify     # typecheck -> typecheck:tests -> compile -> vitest -> pytest
```

`npm run verify` is green immediately after cloning without any prebuilt firmware ELF. Tests that depend on optional local artifacts or cross-compilers skip cleanly rather than failing:

| Skipped Suite | Condition | Marker |
|---|---|---|
| Firmware ELF Python tests | No `build-ext/*.elf` present | `needs_firmware_elf` |
| DWARF fixture tests | `arm-none-eabi-gcc` not installed | `GCC is None` |

If `pytest` is not installed, only the Python test stage is skipped (`npm run test:py`).

### Requirements

Packaging the extension requires only **Node.js 18+** and **npm**. Running builds and hardware sessions uses the tools below. Run **`STM32: Diagnose`** in the Command Palette for a full environment check with copy-paste install commands.

| Tool | Required | Purpose |
|---|---|---|
| Node.js 18+ / npm | Yes | Extension build & packaging |
| `arm-none-eabi-gcc` | Yes | Firmware compilation |
| `ninja` | Yes | Parallel build execution |
| `python3` | Yes | DWARF type resolver & live SWD polling sidecar |
| `pyocd` | Optional | Flashing & live SWD monitoring |
| `ccache` | Optional | Compiler cache (builds still work without it, just slower) |
| `pyelftools` | Optional | Full DWARF type resolution (without it, falls back to `nm`/`readelf` with limited type info) |
| ST-LINK | Hardware only | Target debug probe |

Example Debian/Ubuntu install:

```bash
sudo apt install gcc-arm-none-eabi ninja-build python3 ccache python3-pyelftools
```

Builds and DWARF type resolution work even without `pyocd` or an attached probe. Live monitoring runs via the Python/pyOCD sidecar — **`arm-none-eabi-gdb` is not required**.

### Automatic Environment Setup (PEP 668 Safe)

On activation, if `ninja`, `pyocd`, or `pyelftools` are missing and `stm32ext.autoSetup` is enabled (default `true`), the extension automatically creates a dedicated Python virtual environment inside its own storage directory and installs them via `pip` — never touching system Python or requiring `sudo`.

- **Auto-installed:** `ninja` (PyPI binary wheel), `pyocd`, `pyelftools`
- **Not auto-installed:** `arm-none-eabi-gcc` (large system toolchain), `python3` (required to bootstrap the venv), `ccache` (optional system package)

All setup logs appear under `[setup]` in the **STM32** Output Channel. Set `stm32ext.autoSetup` to `false` and reload the window to opt out.

### Install into VS Code

```bash
npm run package                                  # stm32-ext-<version>.vsix
code --install-extension stm32-ext-*.vsix
```

Run **`Developer: Reload Window`** after installing. Default settings (`ST-LINK`, `SWD`, `connect-under-reset`, `100 Hz`) work without editing `settings.json`.

## First-Time Workflow

1. **Select a project** — Click the STM32 icon in the Activity Bar and pick a folder containing `.cproject` (auto-detected if at workspace root).
2. **Build** — Click **Build**. Generates `build-ext/build.ninja` from `.cproject`, runs `ninja` with `ccache`, populates VS Code Problems, and resolves DWARF symbol types (cached on disk for instant repeat lookups).
3. **Flash** — Click **Flash** (or **Build & Flash**). Confirms via modal dialog, verifies flash contents, and resets the target.
4. **Live Watch & Graph** — Click **Start** to poll at 100 Hz (no target halt). Add variables via QuickPick or `+`, and open the dedicated **Graph** panel in the editor area (can be opened even before the first build).

> Close STM32CubeIDE before flashing or live monitoring so it does not hold an exclusive lock on the ST-LINK (`DEV_CONNECT_ERR`).

## UI Architecture

A single stacked **STM32** sidebar view contains 6 sections — **Project**, **Build**, **Flash**, **Variables**, **Graph**, and **Log** — plus dedicated editor-area panels for **STM32 Variables** and **STM32 Graph**.

The sidebar HTML is rendered **once** at startup and updated incrementally via `postMessage`, preserving input focus and scroll position even at 200 Hz.

## Core Capabilities

### Project Discovery
- Single-project mode if `.cproject` sits at the workspace root; container mode scanning depth-1 subdirectories otherwise (skipping `build-ext`, `Debug`, `Release`, `node_modules`, `.git`, `out`).

### Build System
- Parses `.cproject` in a single pass and emits verbatim C/C++/ASM/linker flags to `build-ext/build.ninja`.
- Skips rewriting `build.ninja` when unchanged so Ninja avoids unnecessary re-parsing.
- Compiles via `ccache`, streams `[done/total]` progress, and registers GCC diagnostics in VS Code Problems.
- Runs `scripts/elf_resolve.py <elf> --all-members --json` with content-fingerprinted disk caching (bypassable via `STM32_ELF_NO_CACHE=1`).

### Flashing
- Always requires modal confirmation before touching flash memory.
- `stm32ext.flashTool = "pyocd"` (default): runs `pyocd load --target <mcu> --format elf --connect <mode> <elf>`.
- `stm32ext.flashTool = "cubeprogr"`: runs `STM32_Programmer_CLI -c port=<interface> -w <elf> -v -rst`.
- Checks for probe conflicts (running CubeIDE or another live session lock at `/tmp/stm32ext-live.lock`) and automatically resumes a paused live session after a successful flash.

### Live Variables
- Runs `scripts/live_poll.py` (pyOCD no-halt AHB-AP reads) streaming to `build-ext/live.csv`.
- Uses cost-aware coalesced 32-bit block transfers (merging adjacent leaves within 32-byte gap / 4096-byte span) with automatic tear detection on multi-word members.
- Full DWARF decoding: `bool`, IEEE-754 `float`/`double`, named `enum` (including negative enumerators), signed/unsigned integers, bitfields, and NUL-terminated UTF-8 strings.
- Inline write inputs commit strictly on **Enter** (`Esc` cancels; blur never submits) with modal confirmation and audit logging.
- Pause freezes display only; CSV recording continues uninterrupted using the fixed 4-column schema `timestamp,address,name,value`.

### Live Graph Panel
- Editor-area canvas panel with 1/5/10/30/60s windows, `devicePixelRatio` scaling, `requestAnimationFrame` batching, and min-max envelope decimation so transient spikes are never missed.
- Hover crosshair with live interpolated value tooltip, **Freeze / Resume** toggle, per-series visibility and min/max/last readouts, dedicated enum step lanes, and CSV export (`stm32-graph.csv`).

### Native Debug (F5)
- Select **STM32 Attach** (`stm32-dap`) in Run and Debug to inspect globals in VS Code's native Variables/Watch/Hover UI via `scripts/stm32_dap.py` (no-halt reads, supports pause/continue and immediate writes with `[dap-write]` audit logs).

## Settings

| Setting | Type / Values | Default | Description |
|---|---|---|---|
| `stm32ext.flashTool` | `pyocd` \| `cubeprogr` | `pyocd` | Flash backend |
| `stm32ext.cliPath` | `string` | `STM32_Programmer_CLI` | CubeProgrammer CLI path (`cubeprogr` mode only) |
| `stm32ext.probe` | `ST-LINK` \| `J-LINK` | `ST-LINK` | Recorded probe label (probes are auto-selected by backends) |
| `stm32ext.interface` | `SWD` \| `JTAG` | `SWD` | Debug interface (used for CubeProgrammer `port=`) |
| `stm32ext.resetMode` | `connect-under-reset` \| `software-reset` \| `hardware-reset` \| `core-reset` \| `none` | `connect-under-reset` | Reset mode for `pyocd` backend |
| `stm32ext.pollHz` | `number` (1–200) | `100` | Live SWD polling rate in Hz |
| `stm32ext.uiFontPx` | `number` (12–16) | `15` | Sidebar base font size in px (requires window reload) |
| `stm32ext.autoSetup` | `boolean` | `true` | Auto-install missing Python tools into extension-owned venv |

## Commands

- `STM32: Show Project / Build / Flash / Live / Log Panel` — Focuses the corresponding sidebar section
- `STM32: Open Variables Panel` / `STM32: Open Graph Panel` — Opens editor-area panels
- `STM32: Build (Ninja + ccache)` / `STM32: Build & Flash` / `STM32: Flash ELF`
- `STM32: Select Target Project` / `STM32: Diagnose` / `STM32: Open Build Diagnostic Location`

### Keyboard Shortcuts & Status Bar

Always-on status bar buttons (**STM32 Build**, **Flash**, **Live**) and default keybindings (`Cmd+Alt+*` on macOS):

- `Ctrl+Alt+B` — Build (`stm32ext.build`)
- `Ctrl+Alt+F` — Build & Flash (`stm32ext.buildAndFlash`)
- `Ctrl+Alt+V` — Open Variables Panel (`stm32ext.showVariables`; press `/` to focus search, click a value cell to toggle Dec/Hex, or check **Watched only**)
- `Ctrl+Alt+G` — Open Graph Panel (`stm32ext.showGraph`; press `Space` to freeze/resume, `Y` to lock Y-axis scale, `1`–`5` to switch time window)

## Write Safety Rules

Enforced in `src/live/allowlist.ts` and re-verified inside `scripts/live_write.py`:

1. Target symbol must be resolved from the current ELF with a known byte width (widths are never guessed).
2. Write extent must stay strictly inside `[base, base + symbolSize)`.
3. Allowed widths: 1, 2, 4, or 8 bytes only (sub-word writes use 32-bit read-modify-write with keep-mask and read-back verification).
4. Modal confirmation displaying decoded current and new values is mandatory; paths matching `drive`, `motor`, or `current` display an explicit motor-actuation warning.
5. Every allowed or refused write is logged as `[live-write] <timestamp> ALLOWED|REFUSED(...)`.

## CLI (`stm32`)

Designed primarily for AI agents and automation (strict single JSON object on `stdout`; human prompts, logs, and audit lines on `stderr`). After `npm run compile`, run via `node out/cli/stm32.js <command>` or install globally via `bin`:

| Command | Description | Example |
|---|---|---|
| `info` | Probe / pyOCD / ELF diagnostics (always exits 0) | `stm32 info` |
| `ls` | List watchable/writable symbols (`--target` not required) | `stm32 ls --elf build-ext/fw.elf` |
| `get <name>` | Read one live symbol | `stm32 get sys.loop_hz --elf build-ext/fw.elf --target stm32g474retx` |
| `set <name> <val>` | Write one live symbol (TTY prompt or `--yes`) | `stm32 set drive.gain 1.25 --elf build-ext/fw.elf --target stm32g474retx --yes` |
| `poll <name...>` | Sample symbols N times with a single attach | `stm32 poll sys.loop_hz --count 20 --interval-ms 100 --elf ... --target ...` |
| `flash <elf>` | Flash firmware via pyOCD (`--yes`, `--dry-run`) | `stm32 flash build-ext/fw.elf --target stm32g474retx --yes` |
| `setup` | Install `pyocd` + `pyelftools` into CLI-owned venv | `stm32 setup` |

- Environment variables `STM32_ELF` and `STM32_TARGET` are supported (CLI flags take precedence).
- `--resolution <path>` loads a pre-resolved JSON file without re-running `elf_resolve.py`.
- Exit codes: `0` success, `2` usage/resolve/refused/flash/setup failure, `3` probe/pyocd missing, `5` USB error, `6` nothing pollable.
- Audit log is persisted to `~/.local/state/stm32-cli/audit.log` (trimmed to last 5000 lines).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Probe busy / `Resource busy` | Another live session holds `/tmp/stm32ext-live.lock` or CubeIDE is open | Stop the other live session or fully quit STM32CubeIDE |
| `pyocd is not installed` (exit 3) | Auto-setup disabled or failed | Check `[setup]` in Output Channel; enable `stm32ext.autoSetup` and reload |
| USB timeout on attach (exit 5) | ST-LINK unresponsive or udev/cable issue | Replug ST-LINK, check udev rules for ST-LINK V2 (`0483:3748`), click Reconnect |
| `ELF has no debug info` (exit 2) | Stripped ELF or missing `-g` | Rebuild Debug configuration with `-g3` (`ninja -C build-ext`) |
| `0x... (unknown type)` | Resolved via `nm` without DWARF | Rebuild with `-g3` and ensure `pyelftools` is installed |
| `pytest` fails in ROS environments | Broken global `launch_testing` plugin | Run `npm run test:py` (sets `PYTEST_DISABLE_PLUGIN_AUTOLOAD=1`) |

## License

MIT License. Copyright (c) 2026 so sukigara.
