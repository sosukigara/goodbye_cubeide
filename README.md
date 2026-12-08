# goodbye_cubeide

[![CI](https://github.com/sosukigara/goodbye_cubeide/actions/workflows/ci.yml/badge.svg)](https://github.com/sosukigara/goodbye_cubeide/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.85.0-007ACC.svg)](https://code.visualstudio.com/)

Build, flash, live-monitor, and plot STM32 firmware directly inside VS Code — **without STM32CubeIDE**.

`goodbye_cubeide` reads your existing `.cproject` as-is (read-only), so you keep STM32CubeMX code generation intact while replacing the heavy Eclipse IDE with Ninja + `ccache`, `clangd` IntelliSense, pyOCD flashing, hierarchical live struct expressions, and a 200 Hz oscilloscope graph.

## Architecture

```mermaid
flowchart LR
    CP[".cproject (read-only)"] --> Ext["VS Code Extension (stm32-ext)"]
    Ext --> Build["Ninja + ccache + compile_commands.json"]
    Build --> ELF["build-ext/*.elf (DWARF)"]
    ELF --> Resolver["elf_resolve.py (cached DWARF)"]
    Ext --> UI["Command Center Sidebar / Variables / Graph"]
    Ext --> DAP["stm32_dap.py (VS Code Run & Debug)"]
    Ext --> CLI["stm32 CLI (JSON stdout)"]
    Resolver --> Sidecar["live_poll.py / live_write.py (pyOCD)"]
    DAP --> Sidecar
    CLI --> Sidecar
    Sidecar <-->|No-halt SWD| MCU["STM32 Target (ST-LINK)"]
```

## Features

| Area | Capabilities |
|---|---|
| **Fast Build & IntelliSense** | Parses `.cproject` into `build-ext/build.ninja` (`ninja` + `ccache`) and emits `build-ext/compile_commands.json` for `clangd`, with live progress and VS Code Problems integration |
| **Safe Flash** | Verified flashing via `pyOCD` (default) or `STM32_Programmer_CLI`, modal confirmation, and probe-conflict detection with automatic live-session resume |
| **Struct Live Expressions** | No-halt SWD polling (100 Hz default, up to 200 Hz) with collapsible hierarchical struct/array trees and full DWARF decoding (`bool`, `float`/`double`, `enum`, signed/unsigned integers, bitfields, UTF-8 strings) |
| **Command Center & Oscilloscope Graph** | Redesigned sidebar plus dedicated editor-area Variables and Graph panels: 1/5/10/30/60s windows (`1`–`5`), min-max envelope decimation, hover crosshair readout, freeze/resume (`Space`), Y-axis lock (`Y`), enum step lanes, and CSV export |
| **Native Debug (DAP)** | `stm32-dap` attach adapter supporting live struct Watch and hover evaluation in VS Code Run & Debug without halting the target |
| **Typed Live Write** | 1/2/4/8-byte writes to any ELF-resolved symbol with modal confirmation, width/bounds verification, motor-actuation warnings, and audit logging |
| **Standalone `stm32` CLI** | Agent- and automation-ready CLI (`info`, `ls`, `get`, `set`, `poll`, `flash`, `setup`) emitting strict single-object JSON on `stdout` |

For complete documentation — settings, commands, CLI reference, write-safety rules, and troubleshooting — see **[stm32-ext/README.md](stm32-ext/README.md)**.

## Quick Start

```bash
git clone https://github.com/sosukigara/goodbye_cubeide.git
cd goodbye_cubeide/stm32-ext
npm ci --include=dev
npm run verify        # typecheck -> typecheck:tests -> compile -> vitest -> pytest
```

`npm run verify` passes immediately on a fresh clone without prebuilt firmware artifacts. Tests requiring optional hardware or cross-compilers skip cleanly.

### Install into VS Code

```bash
npm run package       # builds stm32-ext-<version>.vsix
code --install-extension stm32-ext-*.vsix
```

Run **`Developer: Reload Window`** in VS Code, then run **`STM32: Diagnose`** from the Command Palette to verify your local toolchain. Default settings (`pyOCD` / `ST-LINK` / `SWD` / `connect-under-reset` / `100 Hz`) work out of the box.

## Requirements

Packaging requires only **Node.js 18+** and **npm**. Building firmware and connecting to hardware uses the tools below:

| Tool | Required | Purpose |
|---|---|---|
| Node.js 18+ / npm | Yes | Extension build & packaging |
| `arm-none-eabi-gcc` | Yes (for firmware build) | ARM Cortex-M cross-compilation |
| `ninja` | Yes (auto-installed in venv if missing) | Fast parallel builds |
| `python3` | Yes | DWARF type resolution & live SWD polling sidecar |
| `pyocd` | Optional (auto-installed in venv) | Default flashing & no-halt SWD live monitoring |
| `pyelftools` | Optional (auto-installed in venv) | Full DWARF type decoding (falls back to `nm`/`readelf` if absent) |
| `ccache` | Optional | Compiler cache for fast incremental rebuilds |
| ST-LINK | Hardware only | Target SWD connection |

Example Debian/Ubuntu install:

```bash
sudo apt install gcc-arm-none-eabi ninja-build python3 ccache python3-pyelftools
```

> **Note:** On activation (`stm32ext.autoSetup = true`), missing `ninja`, `pyocd`, and `pyelftools` are automatically installed into an isolated extension-owned Python virtual environment (PEP 668 safe — never touches system Python). **GDB (`arm-none-eabi-gdb`) is not required.**

## Repository Layout

| Path | Description |
|---|---|
| `stm32-ext/` | VS Code extension & `stm32` CLI (TypeScript + Python). See [`stm32-ext/README.md`](stm32-ext/README.md) |
| `.github/workflows/ci.yml` | GitHub Actions CI (typecheck, Vitest, Pytest, VSIX packaging) |
| `CONTRIBUTING.md` | Development setup and pull request guidelines |
| `SECURITY.md` | Safety model and vulnerability reporting policy |
| `LICENSE` | MIT License |

## License & Disclaimer

MIT License (see [LICENSE](LICENSE)). Copyright (c) 2026 so sukigara.

This repository does **not** bundle or redistribute any STM32CubeIDE, STM32CubeMX, or STM32CubeProgrammer binaries, libraries, or generated code. External vendor tools installed by the user are invoked only via subprocess, and `.ioc` / `.cproject` files are read-only inputs. `STM32` is a trademark of STMicroelectronics; this project is independent and not affiliated with or endorsed by STMicroelectronics.
