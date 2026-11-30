# Gemini Quota Status Bar (`gemini-quota-statusbar`)

A lightweight, zero-dependency VS Code extension that displays your current **Google AI Pro / Antigravity** remaining quota and reset countdown in the bottom-right VS Code status bar, with an interactive full-details dashboard on click and automatic background polling.

## Features

- **Live Status Bar Indicator:** Displays your selected models and their remaining quota percentages in the bottom-right status bar (e.g., `$(sparkle) Gemini 2.5 Pro: 75% | Gemini 2.5 Flash: 95%` or `$(sparkle) Gemini Models · Weekly: 80% | Gemini Models: 90% · 2h 15m | Claude / GPT · Weekly: 100%`).
- **Customizable Status Bar Models:** Choose which models or quota pools to show or hide in the status bar via **Gemini Quota: Select Status Bar Models**, inline toggles in the dashboard, or the `geminiQuota.hiddenModels` setting.
- **Click-to-View Full Details Dashboard:** Clicking the status bar item opens a native-themed VS Code Webview dashboard (inspired by Antigravity Cockpit) featuring:
  - Circular remaining quota gauge, plan tier & account badges, health status pill, and active source metadata.
  - Per-pool quota cards with color-coded progress bars, live ticking reset countdowns, exact local reset times, and included model tags.
  - Toggleable **Pools** vs **All Models** breakdown table.
  - One-click **Refresh Now**, **Sign In / Sign Out**, **Quick Menu**, and **Settings** actions.
- **Keyboard-Friendly Quick Overview (`QuickPick`):** Switch `geminiQuota.clickAction` to `"quickPick"` (or run **Gemini Quota: Quick Overview**) for a fast native dropdown with progress bars, reset times, and toolbar buttons.
- **Threshold Highlighting:** Automatically applies VS Code's warning background below `warningThreshold` (default `20%`) and error background at `<= 5%`.
- **Rich Hover Tooltip:** Shows compact progress bars, per-group remaining percentages, reset countdowns with exact local reset times, and last updated timestamp.
- **Zero Dependencies:** Uses only Node.js built-ins (`child_process`, `crypto`, `fs`, `http`, `https`) and the VS Code API.
- **Automatic Discovery:** Connects to the local Antigravity language server (`ANTIGRAVITY_LS_ADDRESS` / running `language_server_macos_arm` process) via `/exa.language_server_pb.LanguageServerService/GetUserStatus`, reads fresh snapshots from `~/.gemini-quota/quota.json`, falls back to Google Cloud Code API (`cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota`), and supports an optional CLI fallback (`geminiQuota.cliCommand`).
- **Graceful Offline Handling:** Displays `$(sparkle) Gemini: Offline` without throwing errors and surfaces guided troubleshooting & one-click Google sign-in inside the details view.

## Configuration

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `geminiQuota.clickAction` | `string` | `"dashboard"` | Action on status bar click: `"dashboard"` (full Webview panel), `"quickPick"` (keyboard menu), or `"refresh"` (silent refresh). |
| `geminiQuota.pollIntervalSeconds` | `number` | `120` (min `30`) | Background refresh interval in seconds. Updates dynamically without reloading VS Code. |
| `geminiQuota.warningThreshold` | `number` | `20` | Remaining percentage below which the status bar highlights in warning yellow (`<= 5%` highlights red). |
| `geminiQuota.cliCommand` | `string` | `""` | Optional shell command returning JSON or plain-text quota output as a fallback if no local Antigravity language server is found. |
| `geminiQuota.hiddenModels` | `string[]` | `[]` | Model or quota pool names (or model IDs) to hide from the status bar. Managed interactively via **Gemini Quota: Select Status Bar Models** or dashboard toggles. |

## Commands

- **Gemini Quota: Show Full Details** (`geminiQuota.showDetails`) — Opens or reveals the full interactive Quota Details dashboard panel.
- **Gemini Quota: Quick Overview** (`geminiQuota.showQuickPick`) — Opens the compact native QuickPick menu with quota bars and quick actions.
- **Gemini Quota: Select Status Bar Models** (`geminiQuota.selectStatusBarModels`) — Opens a multi-select picker to choose which models/pools are shown or hidden in the status bar.
- **Gemini Quota: Refresh Now** (`geminiQuota.refresh`) — Manually refreshes quota immediately.
- **Gemini Quota: Sign In with Google** (`geminiQuota.signIn`) — Connects directly to Google Cloud Code quota API and stores credentials securely in VS Code SecretStorage (works even when Antigravity IDE is closed).
- **Gemini Quota: Sign Out** (`geminiQuota.signOut`) — Clears stored Google OAuth credentials from VS Code SecretStorage.

## Local Installation

```bash
ln -sfn "$(pwd)" ~/.vscode/extensions/gemini-quota-statusbar
```

Then reload VS Code via `Cmd+Shift+P` → **Developer: Reload Window**.

## Snapshot mode (Google AI Pro / Antigravity)

The Gemini CLI Google sign-in returns HTTP 403 for Google AI Pro quota. Instead, run inside an `agy` session:

```bash
node scripts/snapshot-quota.js --watch
```

This writes `~/.gemini-quota/quota.json`, which the extension reads (snapshots older than 24h are ignored).
