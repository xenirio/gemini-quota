# GEMINI.md

Project instructions and context for **Gemini Quota Status Bar** (`gemini-quota-statusbar`).

## Overview

A zero-dependency CommonJS VS Code extension (`engines.vscode: ^1.95.0`) that displays Google AI Pro / Antigravity remaining quota and reset countdowns in the VS Code status bar, with an interactive Webview dashboard and QuickPick overview.

## Repository Layout

- `package.json` — Extension manifest, commands, configuration schema, and npm scripts (`package`, `hooks`).
- `extension.js` — Main extension entry point: status bar lifecycle, background polling, and quota discovery/parsing (`agy -p /quota`, local Antigravity language server, Google Cloud Code API via OAuth, optional `geminiQuota.cliCommand`).
- `detailsView.js` — Pure UI/formatting helpers for the Webview dashboard HTML, QuickPick items, progress bars, and reset timestamps.
- `assets/icon.png` — Extension icon (256x256 PNG) referenced in `package.json` and packaged into the VSIX.
- `scripts/package-vsix.js` — Packages `package.json`, `extension.js`, `detailsView.js`, `README.md`, `CHANGELOG.md`, `LICENSE`, and `assets/icon.png` into `dist/<name>-<version>.vsix` using system `zip` (no `vsce` dependency).
- `Makefile` — Build, validation, installation, versioning, and release targets.
- `README.md`, `CHANGELOG.md`, `LICENSE` — User-facing documentation, release notes, and MIT license.

## Development & Verification

- **Zero dependencies:** Use only Node.js built-ins and the `vscode` API (guarded with `try { require('vscode') } catch` in `extension.js` so modules can be syntax-checked and dry-run in plain Node.js).
- **Syntax & manifest checks:**
  ```bash
  make check
  ```
- **Package VSIX:**
  ```bash
  npm run package
  ```
- **Packaging note:** If adding new runtime source files, include them in `filesToInclude` in `scripts/package-vsix.js`.

## Conventions

- CommonJS (`'use strict';`) with no build/transpile step.
- Escape all dynamic values rendered into Webview HTML (use `escapeHtml` in `detailsView.js`).
- Keep offline/unauthenticated states non-throwing and graceful (`$(sparkle) Gemini: Offline`).
- Do not commit generated `.vsix` bundles.
- **Commit messages:** Must be a single line starting with a Conventional Commit prefix (`feat`, `fix`, `chore`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `revert`), e.g. `feat: add model filter` or `fix(ui): align countdown`. Enforced by `.githooks/commit-msg` (run `make hooks` or `npm run hooks` on fresh clones) and configured in `.vscode/settings.json`.
