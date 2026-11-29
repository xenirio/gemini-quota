# Changelog

All notable changes to the **Gemini Quota Status Bar** (`gemini-quota-statusbar`) extension will be documented in this file.

## [0.2.0] - 2026-11-28

### Added
- Interactive Webview **Quota Details** dashboard (`geminiQuota.showDetails`) with circular quota gauge, plan/account badges, per-pool quota cards, live ticking reset countdowns, and Pools vs. All Models view toggle.
- Keyboard-friendly **Quick Overview** QuickPick menu (`geminiQuota.showQuickPick`) and configurable `geminiQuota.clickAction` (`dashboard`, `quickPick`, `refresh`).
- Google OAuth sign-in/sign-out commands (`geminiQuota.signIn`, `geminiQuota.signOut`) using VS Code SecretStorage for Google Cloud Code quota fallback.
- Snapshot mode support (`~/.gemini-quota/quota.json` via `scripts/snapshot-quota.js`) and in-place extension reload signaling.
- Extension icon (`assets/icon.png`), `LICENSE`, and `CHANGELOG.md` packaging assets.

## [0.1.4] - 2026-11-28

### Added
- Initial VS Code status bar quota indicator with background polling, threshold warning/error highlighting, rich hover tooltip, and local Antigravity language server discovery.
