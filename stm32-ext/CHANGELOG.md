# Changelog

All notable changes to the **STM32 Extension (`goodbye_cubeide`)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.2.0] - 2026-12-08

### Added
- **Hierarchical Struct Live Expressions:** Collapsible struct and array trees in the Variables panel with real-time member decoding and inline write controls.
- **Redesigned Command Center Sidebar:** Streamlined single-view sidebar layout with clearer build, flash, live-watch, graph, and log controls.
- **DAP Struct Watch & Evaluate:** Native VS Code Run & Debug (`stm32-dap`) `evaluate` support for inspecting live globals, nested struct members, and hover expressions without halting the target.
- **`compile_commands.json` Generation:** Automatically emits `build-ext/compile_commands.json` from `.cproject` for zero-config `clangd` IntelliSense.
- **CI/CD & OSS Governance:** Added GitHub Actions CI workflow (TypeScript, Vitest, Pytest, VSIX packaging), `CONTRIBUTING.md`, `SECURITY.md`, and Marketplace metadata polish.

### Changed
- **Webview Security Hardening:** Added strict nonce-based Content-Security-Policy (CSP) headers across all Webviews (Sidebar, Variables, Graph, Build).
- **VSIX Packaging Hygiene:** Tightened `.vscodeignore` to exclude internal docs, test configs, sourcemaps, and hardware validation scripts from packaged `.vsix` files.

### Fixed
- Hardened DWARF resolution, `.cproject` build generation, pyOCD flashing, live polling/write safety, and `stm32` CLI edge cases.
- Removed hardcoded personal paths and internal scratch artifacts from tracked repository files.

## [2.1.0] - 2026-12-01

### Added
- Always-on VS Code status bar controls (`STM32 Build`, `Flash`, `Live`) and default keyboard shortcuts (`Ctrl+Alt+B`, `Ctrl+Alt+F`, `Ctrl+Alt+V`, `Ctrl+Alt+G`).
- Oscilloscope Graph panel enhancements: Y-axis scale lock (`Y`), freeze/resume (`Space`), 1/5/10/30/60s windows (`1`–`5`), min-max envelope decimation, hover crosshair readout, and enum step lanes.
- Variables panel UX improvements: Dec/Hex value toggle, value-change highlight, search shortcut (`/`), and **Watched only** filter.
- Content-fingerprinted disk cache for `elf_resolve.py` with O(log N) CU bisect lookup.

### Fixed
- Signed/negative integer decoding across live polling, graph plotting, and enum formatting.
- Own-session probe lock handling during live writes and consistent exit code `2` on failed CLI flashes.

## [2.0.0] - 2026-10-07

### Added
- Standalone `stm32` CLI (`info`, `ls`, `get`, `set`, `poll`, `flash`, `setup`) with strict single-object JSON output on `stdout`.
- `pyOCD` as default flash backend alongside `STM32_Programmer_CLI` fallback.
- Automatic PEP 668-safe extension-owned Python virtual environment setup (`stm32ext.autoSetup`).
- Native `stm32-dap` debug adapter for no-halt variable inspection in VS Code Run & Debug.
