# GEMINI.md

Project instructions and context for **Gemini Quota Status Bar** (`gemini-quota-statusbar`).

## Overview

A zero-dependency CommonJS VS Code extension (`engines.vscode: ^1.95.0`) that displays Google AI Pro / Antigravity remaining quota and reset countdowns in the VS Code status bar, with an interactive Webview dashboard and QuickPick overview.

## Repository Layout

- `package.json` — Extension manifest, commands, configuration schema, and npm scripts (`package`, `rebuild`).
- `extension.js` — Main extension entry point: status bar lifecycle, background polling, quota discovery/parsing (local Antigravity language server, `~/.gemini-quota/quota.json` snapshot, Google Cloud Code API via OAuth, optional `geminiQuota.cliCommand`), and reload-signal listener.
- `detailsView.js` — Pure UI/formatting helpers for the Webview dashboard HTML, QuickPick items, progress bars, and reset timestamps.
- `assets/icon.png` — Extension icon (256x256 PNG) referenced in `package.json` and packaged into the VSIX.
- `scripts/package-vsix.js` — Packages `package.json`, `extension.js`, `detailsView.js`, `README.md`, `CHANGELOG.md`, `LICENSE`, and `assets/icon.png` into `dist/<name>-<version>.vsix` using system `zip` (no `vsce` dependency).
- `scripts/hook-auto-rebuild.js` — Auto-rebuilds the VSIX, installs it into VS Code, and triggers an in-place extension restart via `/tmp/gemini-quota-statusbar-reload.json`. Wired to `.agents/hooks.json` (`PostToolUse` + `Stop`) for changes to `extension.js`, `detailsView.js`, `package.json`, `assets/icon.png`, or `scripts/package-vsix.js`.
- `scripts/snapshot-quota.js` — Helper script to snapshot local Antigravity quota into `~/.gemini-quota/quota.json` (`--watch` supported).
- `README.md`, `CHANGELOG.md`, `LICENSE` — User-facing documentation, release notes, and MIT license.
- `PLAN.md` — Original project plan.

## Development & Verification

- **Zero dependencies:** Use only Node.js built-ins and the `vscode` API (guarded with `try { require('vscode') } catch` in `extension.js` so modules can be syntax-checked and dry-run in plain Node.js).
- **Syntax & manifest checks:**
  ```bash
  node --check extension.js && node --check detailsView.js
  node -e "JSON.parse(require('fs').readFileSync('package.json', 'utf8'))"
  ```
- **Package VSIX:**
  ```bash
  npm run package
  ```
- **Manual rebuild & reload in VS Code:**
  ```bash
  npm run rebuild
  ```
- **Packaging note:** If adding new runtime source files, include them in `filesToInclude` in `scripts/package-vsix.js` and `WATCHED_FILES` in `scripts/hook-auto-rebuild.js`.

## Conventions

- CommonJS (`'use strict';`) with no build/transpile step.
- Escape all dynamic values rendered into Webview HTML (use `escapeHtml` in `detailsView.js`).
- Keep offline/unauthenticated states non-throwing and graceful (`$(sparkle) Gemini: Offline`).
- Do not commit generated `.vsix` bundles or `.agents/rebuild.log`.
- **Commit messages:** Must be a single line starting with a Conventional Commit prefix (`feat`, `fix`, `chore`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `revert`), e.g. `feat: add model filter` or `fix(ui): align countdown`. Enforced by `.githooks/commit-msg` (run `make hooks` or `npm run hooks` on fresh clones) and configured in `.vscode/settings.json`.
