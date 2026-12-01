# goodbye_cubeide

Build, flash, live-monitor, and plot STM32 firmware directly inside VS Code — **without STM32CubeIDE**.

```
[ VS Code Sidebar ]  Project -> Build -> Flash -> Live Variables -> Graph -> Log
[ Python Sidecar  ]  No-halt SWD reads via pyOCD with full DWARF type decoding
```

`goodbye_cubeide` reads your existing `.cproject` as-is, so you never have to re-run or replace CubeMX code generation. Run **`STM32: Diagnose`** from the Command Palette to check for any missing tools.

## Features

| Area | Capabilities |
|---|---|
| **Fast Build** | Generates `build-ext/build.ninja` directly from `.cproject` and builds with `ninja` + `ccache`, live progress bar, mtime-preserving incremental updates, and VS Code Problems integration |
| **Safe Flash** | Confirmation modal + verified flashing via `pyOCD` (default) or `STM32_Programmer_CLI`, with probe-conflict detection |
| **Live Watch** | No-halt SWD polling of DWARF-typed variables (100 Hz default, up to 200 Hz): `bool`, `float`/`double`, `enum`, signed/unsigned integers, bitfields, and UTF-8 strings |
| **Oscilloscope Graph** | Dedicated editor-area panel with 1/5/10/30/60s windows (`1`–`5`), min-max envelope decimation, hover crosshair readout, freeze/resume (`Space`), Y-axis scale lock (`Y`), enum step lanes, and CSV export |
| **Status Bar & Shortcuts** | Always-on VS Code status bar buttons (`STM32 Build`, `Flash`, `Live`) and keybindings (`Ctrl+Alt+B`, `Ctrl+Alt+F`, `Ctrl+Alt+V`, `Ctrl+Alt+G`) |
| **Typed Live Write** | 1/2/4/8-byte writes to any ELF-resolved symbol (not limited to `DebugGlobal`), guarded by modal confirmation, width/bounds verification, and audit logging |
| **Cached DWARF Resolver** | Fast content-fingerprinted disk cache for `elf_resolve.py` with O(log N) CU bisect lookup and selective C++ demangling |
| **Agent-Ready CLI** | `stm32` CLI (`info`, `ls`, `get`, `set`, `poll`, `flash`, `setup`) emitting strict single-object JSON on stdout |

For complete documentation — settings, commands, CLI reference, write-safety rules, and troubleshooting — see **[stm32-ext/README.md](stm32-ext/README.md)**.

## Quick Start

```bash
git clone https://github.com/sosukigara/goodbye_cubeide.git
cd goodbye_cubeide/stm32-ext
npm ci --include=dev
npm run verify        # typecheck -> vitest -> pytest -> compile
```

`npm run verify` passes right after a fresh clone (no firmware build artifacts required). Tests requiring optional hardware/toolchain binaries are automatically skipped and reported in the summary.

### Install into VS Code

```bash
npm run package       # builds stm32-ext-<version>.vsix
code --install-extension stm32-ext-*.vsix
```

Then run **`Developer: Reload Window`** in VS Code.

**No manual configuration required:** `probe`, `interface`, `resetMode`, and `pollHz` work out of the box with their defaults (`ST-LINK` / `SWD` / `connect-under-reset` / `100 Hz`).

## Requirements

Only **Node.js 18+** and **npm** are required to build and package the extension. For compiling and running against real hardware, the following tools are used (`STM32: Diagnose` lists exact install commands for anything missing):

| Tool | Required | Purpose |
|---|---|---|
| Node.js 18+ / npm | Yes | Extension build & packaging |
| `arm-none-eabi-gcc` | Yes | Firmware cross-compilation |
| `ninja` | Yes | Fast parallel builds (auto-installed into extension venv if missing) |
| `python3` | Yes | DWARF type resolution & live SWD polling sidecar |
| `pyocd` | Optional | Flashing & live SWD monitoring (auto-installed into extension venv) |
| `ccache` | Optional | Compiler cache for fast rebuilds |
| `pyelftools` | Optional | DWARF type decoding (falls back to `nm`/`readelf` without types if absent) |
| ST-LINK | Hardware only | Target SWD connection |

Example setup on Debian/Ubuntu:

```bash
sudo apt install gcc-arm-none-eabi ninja-build python3 ccache python3-pyelftools
```

> **Note:** Live monitoring uses a dedicated Python/pyOCD sidecar over SWD — **GDB (`arm-none-eabi-gdb`) is not required**.

## Repository Layout

| Path | Description |
|---|---|
| `stm32-ext/` | VS Code extension & `stm32` CLI (TypeScript + Python). See `stm32-ext/README.md` for full specs |
| `stm32-cubeide-alt.md` | Original architecture & implementation plan |
| `docs/` | Design notes, audit reports, and verification logs |
| `LICENSE` | MIT License |

## License & Disclaimer

MIT License (see [LICENSE](LICENSE)). Copyright (c) 2026 so sukigara.

This repository does **not** bundle or redistribute any STM32CubeIDE, STM32CubeMX, or STM32CubeProgrammer binaries, libraries, or generated code. External vendor tools installed by the user are invoked only via subprocess, and `.ioc` / `.cproject` files are read-only inputs. `STM32` is a trademark of STMicroelectronics; this project is independent and not affiliated with or endorsed by STMicroelectronics.
