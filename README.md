# Multi-Model Usage Dashboard (`multi-model-usage`)

English | [简体中文](./README.zh-CN.md)

A **local-first, read-only** [Orca](https://orca.so) plugin that aggregates token usage and estimated cost across six local AI coding agents inside an interactive HTML sidebar panel and trusted Node.js worker.

All source files and databases are opened **read-only**. No prompts, conversation transcripts, or usage metrics ever leave your machine.

![Multi-Model Usage Dashboard Cover](./assets/cover.png)

## Walkthrough

![Interactive Walkthrough](./assets/demo.gif)

## Features

- **Six local agent sources**: Antigravity, Claude Code, Codex, OpenCode, Gemini CLI, and pi — each toggleable independently in plugin settings.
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

## Quick Start

Requires **Orca** (`>=1.4.248`) and **Node.js** (`>=22.18.0`). Zero configuration is required out of the box.

### Install from GitHub (Recommended)

```bash
# 1. Install directly from GitHub (re-run with the printed --approve <fingerprint> on first install)
orca plugin install Eleanore2018/orca-usage-dashboard

# 2. Open the sidebar panel (or click the bottom status bar item)
orca plugin open eleanore2018.multi-model-usage --panel multi-model-usage

# Update later to the latest release
orca plugin update eleanore2018.multi-model-usage
```

### Load from a Local Clone (Development)

```bash
# 1. Validate plugin manifest
orca plugin validate .

# 2. Load as a development plugin (approve fingerprint on first load if prompted)
orca plugin dev load .

# 3. Open the sidebar panel
orca plugin open local.multi-model-usage --panel multi-model-usage
```

You can also invoke **Open Multi-Model Usage Dashboard** (`multi-model-usage.open`) or **Refresh Multi-Model Usage** (`multi-model-usage.refresh`) from the Orca command palette, or click the status bar item.

## Configuration

### Plugin Settings (`orca-plugin.json`)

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

The sidebar UI (`preview/renderer.js`, `preview/pagination.js`, `preview/bridge.js`) is self-contained and bundled into `preview/usage.js` with zero external dependencies.

```bash
# Rebuild the sidebar bundle after editing preview/renderer.js, pagination.js, or bridge.js
npm run build:preview

# Run Node.js unit test suite
npm test

# Run Orca plugin tests & manifest validation (when Orca CLI is installed)
orca plugin test .
orca plugin validate .
```

## License

[MIT](./LICENSE) © 2026 multi-model-usage contributors
