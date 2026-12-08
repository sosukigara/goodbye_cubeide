# Security Policy

## Scope & Safety Model

`goodbye_cubeide` interacts directly with embedded STM32 hardware over SWD/JTAG (including flashing firmware and writing to live MCU RAM) and executes local toolchain subprocesses (`arm-none-eabi-gcc`, `ninja`, `pyocd`, `STM32_Programmer_CLI`).

Security-relevant areas include:

- **Live memory writes:** Enforcing ELF symbol resolution, strict address/width bounds (`1`/`2`/`4`/`8` bytes), confirmation prompts, motor-actuation warnings, and audit logging.
- **Subprocess & build invocation:** Avoiding shell injection when parsing `.cproject` flags, generating `build.ninja`, or invoking external tools.
- **VS Code Webviews:** Maintaining Content-Security-Policy (CSP) headers and avoiding unsafe DOM injection (`innerHTML`).
- **Local storage & temp files:** Keeping Python virtual environments, lockfiles, and audit logs isolated from untrusted locations.

## Supported Versions

Security fixes are applied to the latest minor release on the `main` branch.

| Version | Supported |
| --- | --- |
| `2.2.x` | Yes |
| `< 2.2.0` | No |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via **GitHub Security Advisories** ("Report a vulnerability" in the repository's **Security** tab):
https://github.com/sosukigara/goodbye_cubeide/security/advisories/new

Include:

- A clear description of the vulnerability and affected file(s)
- Reproduction steps or a minimal proof of concept
- Potential impact (e.g., arbitrary command execution, unintended hardware memory write, webview XSS)

You can expect an acknowledgment within 7 days and coordinated disclosure once a fix is ready.
