# Contributing to goodbye_cubeide

Thank you for your interest in contributing to `goodbye_cubeide`.

## Development Setup

1. Clone the repository and install extension dependencies:
   ```bash
   git clone https://github.com/sosukigara/goodbye_cubeide.git
   cd goodbye_cubeide/stm32-ext
   npm ci --include=dev
   ```
2. Install Python test dependencies (optional, required for running the Python sidecar test suite):
   ```bash
   pip install pytest pyelftools
   ```

## Verification Before Opening a PR

Run the full verification pipeline from `stm32-ext/`:

```bash
npm run verify
```

This executes `typecheck`, `typecheck:tests`, `compile`, `vitest`, and `pytest` (with `PYTEST_DISABLE_PLUGIN_AUTOLOAD=1` so global ROS or third-party pytest plugins do not interfere). Hardware-dependent tests skip cleanly when no firmware ELF or cross-compiler is present.

To verify VSIX packaging locally:

```bash
npx vsce ls --no-yarn
npm run package
```

## Guidelines

- **Keep `.cproject` read-only:** Never mutate STM32CubeMX project files (`.ioc`, `.cproject`) or bundle vendor binaries/generated code.
- **No hardcoded local paths:** Use relative paths, environment variables, or `os.tmpdir()` / XDG state directories in scripts and tests.
- **Preserve write-safety invariants:** Any change to live memory writes must maintain ELF symbol resolution, bounds/width checks (`1`/`2`/`4`/`8` bytes), confirmation prompts, and audit logging.
- **Conventional Commits:** Prefer clear commit prefixes such as `feat:`, `fix:`, `docs:`, `test:`, and `chore:`.

## Pull Requests

- Keep pull requests focused on a single feature or fix.
- Include unit tests (Vitest for TypeScript, Pytest for Python scripts) covering new behavior or bug fixes.
- Ensure GitHub Actions CI passes before requesting review.
