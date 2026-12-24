<div align="center">

# Multi-Model Usage Dashboard

**Local-first, 100% read-only token & cost analytics plugin for [Orca](https://orca.so)**<br />
Aggregating **Antigravity · Claude Code · Codex · OpenCode · Gemini CLI · pi** in one interactive sidebar panel.

[![Release](https://img.shields.io/badge/release-v0.2.0-58a6ff?style=flat-square)](https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.0)
[![Orca](https://img.shields.io/badge/Orca-%3E%3D1.4.248-1f6feb?style=flat-square)](https://orca.so)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18.0-3fb950?style=flat-square)](https://nodejs.org)
[![Read-Only](https://img.shields.io/badge/sources-100%25%20read--only-2ea043?style=flat-square)](#supported-sources-all-read-only)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b949e?style=flat-square)](./LICENSE)

**English** · [简体中文](./README.zh-CN.md)

[Installation](#installation) · [Walkthrough](#usage--interactive-walkthrough) · [Features](#features) · [Supported Sources](#supported-sources-all-read-only) · [Configuration](#configuration)

<br />

<img src="./assets/cover.png" alt="Multi-Model Usage Dashboard Cover" width="100%" />

</div>

> **Privacy by architecture:** Every source file and SQLite database is opened **read-only**. No prompts, conversation transcripts, or usage metrics ever leave your machine.

## Installation

Requires **Orca** (`>=1.4.248`) and **Node.js** (`>=22.18.0`). Zero configuration is required out of the box. Choose one of the three installation tabs below (click any collapsed panel to view its steps and dedicated demo):

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <strong>1 · CLI One-Line Install</strong><br />
      <sub>Recommended · Fast &amp; versioned</sub><br /><br />
      <code>orca plugin install</code><br /><br />
      <a href="#install-cli">View steps &amp; demo ↓</a>
    </td>
    <td width="33%" align="center" valign="top">
      <strong>2 · Orca UI / Marketplace</strong><br />
      <sub>No terminal required</sub><br /><br />
      <strong>Settings → Plugins</strong> · <a href="https://www.onorca.dev/plugins/Eleanore2018/orca-usage-dashboard">onorca.dev</a><br /><br />
      <a href="#install-gui">View steps &amp; demo ↓</a>
    </td>
    <td width="33%" align="center" valign="top">
      <strong>3 · Local <code>git clone</code></strong><br />
      <sub>Development &amp; live reload</sub><br /><br />
      <code>orca plugin dev load .</code><br /><br />
      <a href="#install-dev">View steps &amp; demo ↓</a>
    </td>
  </tr>
</table>

<a id="install-cli"></a>
<details open>
<summary><strong>Tab 1 · CLI One-Line Install (Recommended)</strong> — install &amp; update directly from GitHub via Orca CLI</summary>

<br />

```bash
# 1. Install latest release tag from GitHub
# On first install, re-run with the printed --approve <fingerprint> to grant read-only worker permissions
orca plugin install Eleanore2018/orca-usage-dashboard

# 2. Update later to the latest release
orca plugin update eleanore2018.multi-model-usage

# Optional: uninstall
orca plugin uninstall eleanore2018.multi-model-usage
```

> **First-run approval:** Because this plugin runs a local read-only `trusted-worker` (`storage:own`, `settings:own`, `workspace:read`), Orca prints the exact permissions and `--approve <fingerprint>` command before enabling it.

![CLI Installation Walkthrough](./assets/install.gif)

</details>

<a id="install-gui"></a>
<details>
<summary><strong>Tab 2 · Orca Desktop UI &amp; Community Plugins Marketplace</strong> — click to expand GUI &amp; onorca.dev guide</summary>

<br />

- **Install directly in Orca UI:** Open **Settings → Plugins** in the Orca desktop app, paste `Eleanore2018/orca-usage-dashboard` (or `https://github.com/Eleanore2018/orca-usage-dashboard`), review the read-only permissions, and click **Approve & Install**.
- **Orca Community Plugins Marketplace:** Once indexed in **Orca Community Plugins**, search and install `Multi-Model Usage Dashboard` directly inside Orca, or visit the plugin listing page at [onorca.dev/plugins/Eleanore2018/orca-usage-dashboard](https://www.onorca.dev/plugins/Eleanore2018/orca-usage-dashboard).

![Orca Desktop UI & Community Marketplace Installation](./assets/install-gui.gif)

</details>

<a id="install-dev"></a>
<details>
<summary><strong>Tab 3 · Local <code>git clone</code> (Development)</strong> — click to expand local dev load &amp; live-reload guide</summary>

<br />

```bash
# 1. Clone the repository
git clone https://github.com/Eleanore2018/orca-usage-dashboard.git
cd orca-usage-dashboard

# 2. Validate plugin manifest
orca plugin validate .

# 3. Load as a development plugin (re-run with --approve <fingerprint> on first load if prompted)
orca plugin dev load .

# Optional: remove the development override when finished
orca plugin dev unload .
```

![Local Development Load Walkthrough](./assets/install-dev.gif)

</details>

## Usage & Interactive Walkthrough

Once installed, open the sidebar dashboard in any of three ways:

- **Status bar:** Click the bottom status bar item to slide out the right sidebar panel.
- **Command palette:** Run **Open Multi-Model Usage Dashboard** (`multi-model-usage.open`) or **Refresh Multi-Model Usage** (`multi-model-usage.refresh`).
- **CLI:**
  ```bash
  # For installed release
  orca plugin open eleanore2018.multi-model-usage --panel multi-model-usage

  # For local development load
  orca plugin open local.multi-model-usage --panel multi-model-usage
  ```

![Interactive Walkthrough](./assets/demo.gif)

*Walkthrough (20 FPS): clicking the bottom status bar entry to slide out the panel, reviewing the first-run welcome card & Today view, switching to Last 7 Days for multi-model trends and cache hit rate, exploring Workspaces, drilling into a model detail view, and browsing paginated Request Details.*

## Features

- **Six local agent sources**: Antigravity, Claude Code, Codex, OpenCode, Gemini CLI, and pi — each toggleable independently in plugin settings.
- **Bilingual UI (English & 简体中文)**: Automatically follows Orca's UI language (`auto`), with a one-click `EN / 中文` toggle in the sidebar header and synced bottom status bar copy.
- **Model-first & workspace-first analytics**: Breakdown by normalized model, agent source, workspace/project (with Git branch breakdown), hourly intraday trend, daily trend, and paginated request details.
- **Exact token accounting invariant**:
  `totalTokens = inputTokens + cacheWriteTokens + outputTokens + reasoningTokens`
  where `inputTokens` already includes `cachedInputTokens` (cache reads are never double-counted).
- **Honest pricing semantics**: Preserves upstream reported cost; falls back to user custom pricing (`pricing.json`), optional CC Switch `model_pricing`, and built-in public family prices. Unpriced events remain `null` and never fabricate dollar figures.
- **Local SQLite ledger & bounded recovery snapshots**: Retains history across log rotations in `~/.local/share/orca-usage-ledger/usage.sqlite` (`0700`/`0600`) while keeping Orca plugin storage strictly within host size limits.
- **Zero runtime dependencies**: Built purely on Node.js (`>=22.18.0`, built-in `node:sqlite` and native TypeScript execution).

## Supported Sources (All Read-Only)

| Source | Local Path(s) | Notes |
| --- | --- | --- |
| **Antigravity** | `~/.gemini/{antigravity,antigravity-cli}/brain` & Orca `agy-sessions/*/brain`, plus `conversation_summaries.db` | Detail turns preferred; falls back to low-confidence aggregate when only totals exist |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` & Orca `orca-claude-usage.json` | Merges streamed chunks per message; daily snapshot only backfills uncovered `(date, model)` |
| **Codex** | `~/.codex/sessions` & Orca `codex-runtime-home` sessions | 64 KiB chunked reader supporting `>64 MiB` logs; deduplicates cumulative totals and mirrored copies |
| **OpenCode** | `~/.local/share/opencode/opencode.db` (`XDG_DATA_HOME` respected) & Orca `orca-opencode-usage.json` | Tries `session_message` then `message` read-only; falls back to snapshot if DB missing/empty |
| **Gemini CLI** | `~/.gemini/tmp/*/chats/*.json` | `tokens.input` includes cached; `thoughts` recorded as `reasoning` |
| **pi** | `~/.pi/agent/sessions/**/*.jsonl` | Supports camelCase and snake_case fields |

## Configuration

### Plugin Settings (`orca-plugin.json`)

- `language` (`"auto" | "en" | "zh-CN"`, default `"auto"`): Display language for the sidebar UI and bottom status bar (`auto` follows Orca's UI locale; can also be toggled directly from the sidebar header).
- `sources.<source>.enabled` (`boolean`, default `true`): Enable or disable each of the 6 sources individually (`antigravity`, `claude`, `codex`, `opencode`, `gemini`, `pi`).
- `externalDashboardUrl` (`string`, default `""`): Optional `http://` or `https://` URL for an external web console. When empty, the "Full Insights" button in the sidebar stays hidden.

### Optional Local Config (`~/.config/multi-model-usage/config.json`)

For power users integrating an external dashboard, custom pricing files, or OpenCode routing logs without modifying plugin code (path can be overridden via `ORCA_USAGE_CONFIG`; on Windows defaults to `%APPDATA%\multi-model-usage\config.json`):

```json
{
  "externalDashboardUrl": "http://127.0.0.1:3000/#usage",
  "pricingFiles": [
    "~/path/to/custom-prices.json"
  ],
  "opencode": {
    "routingLogPath": "~/path/to/bot_routing_usage.jsonl",
    "routingConfigPath": "~/path/to/bot_routing.json"
  }
}
```

### Custom Model Pricing (`~/.config/multi-model-usage/pricing.json`)

Pricing lookup order:
1. Upstream reported cost (`reported`)
2. Local custom pricing (`~/.config/multi-model-usage/pricing.json` and any `pricingFiles` in `config.json`)
3. Local CC Switch `model_pricing` table (`~/.cc-switch/cc-switch.db`, read-only, if present)
4. Built-in public family table (`src/pricing.ts`)

Example `~/.config/multi-model-usage/pricing.json` (USD per 1M tokens, or CNY with `usd_rate`):

```json
{
  "aliases": {
    "my-model-alias": "my-custom-model"
  },
  "prices": {
    "my-custom-model": {
      "input": 2.5,
      "cached": 0.25,
      "cacheWrite": 3.0,
      "output": 10.0
    },
    "my-cny-model": {
      "currency": "CNY",
      "usd_rate": 7.0,
      "input": 7.0,
      "cache_read": 0.7,
      "cache_write": 7.0,
      "output": 21.0
    }
  }
}
```

## Optional Local IPC & Extension Points

- **Unix Domain Socket IPC (`src/usage-link.ts`)**: On macOS/Linux, the running worker exposes a single-request Unix socket inside user-private `~/.cache/orca-usage-v1/` (`0700`, UID-checked, no TCP ports). External local tools can query the worker's committed in-memory snapshot without re-scanning sources.
- **Branch-to-Ticket Reconciliation (`requirementLinks`)**: `buildInsights` accepts an optional `requirementLinks: Array<{ reqId, projectPath, gitBranch }>` list to reconcile exact branch/repo token spend into `exclusive`, `shared`, and `unattributed` buckets without guessing by title similarity.

## Development & Testing

The sidebar UI (`preview/i18n.js`, `preview/renderer.js`, `preview/pagination.js`, `preview/bridge.js`) is self-contained and bundled into `preview/usage.js` with zero external dependencies.

```bash
# Rebuild the sidebar bundle after editing preview/i18n.js, renderer.js, pagination.js, or bridge.js
npm run build:preview

# Run Node.js unit test suite
npm test

# Run Orca plugin tests & manifest validation (when Orca CLI is installed)
orca plugin test .
orca plugin validate .
```

## License

[MIT](./LICENSE) © 2026 multi-model-usage contributors
