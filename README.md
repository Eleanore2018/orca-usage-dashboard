<a id="top"></a>

<div align="center">

<img src="./assets/icon.svg" alt="Multi-Model Usage Dashboard Icon" width="84" height="84" />

# Multi-Model Usage Dashboard

**Local-first, 100% read-only token & cost analytics plugin for [Orca](https://orca.so)**<br />
Unify **Antigravity · Claude Code · Codex · OpenCode · Gemini CLI · pi** in one interactive sidebar panel.

[![Release](https://img.shields.io/badge/release-v0.2.4-58a6ff?style=flat-square&labelColor=161b22)](https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.4)
[![CI](https://img.shields.io/github/actions/workflow/status/Eleanore2018/orca-usage-dashboard/ci.yml?branch=main&style=flat-square&label=CI&labelColor=161b22)](https://github.com/Eleanore2018/orca-usage-dashboard/actions/workflows/ci.yml)
[![Orca](https://img.shields.io/badge/Orca-%3E%3D1.4.248-1f6feb?style=flat-square&labelColor=161b22)](https://orca.so)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18.0-3fb950?style=flat-square&labelColor=161b22)](https://nodejs.org)
<br />
[![Read-Only](https://img.shields.io/badge/sources-100%25%20read--only-2ea043?style=flat-square&labelColor=161b22)](#architecture--privacy)
[![Zero Dependencies](https://img.shields.io/badge/runtime%20deps-0-bc8cff?style=flat-square&labelColor=161b22)](#architecture--privacy)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-8b949e?style=flat-square&labelColor=161b22)](#faq--troubleshooting)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b949e?style=flat-square&labelColor=161b22)](./LICENSE)

<br />

**English** &nbsp;·&nbsp; [简体中文](./README.zh-CN.md) &nbsp;·&nbsp; [Changelog](./CHANGELOG.md)

[Highlights](#highlights) · [Installation](#installation) · [Walkthrough](#usage--interactive-walkthrough) · [Architecture](#architecture--privacy) · [Sources](#supported-sources) · [Pricing](#token-accounting--pricing) · [Configuration](#configuration) · [FAQ](#faq--troubleshooting)

<br />

<img src="./assets/cover.png" alt="Multi-Model Usage Dashboard Cover" width="100%" />

</div>

> [!IMPORTANT]
> **Privacy by architecture — zero outbound network requests by default.** Every source log and SQLite database is opened **read-only**. Prompts, conversation transcripts, and usage metrics never leave your machine. An optional `checkUpdates` setting (disabled by default) can be opted in to anonymously query GitHub's public Latest Release API every 6 hours from the Worker only — sending zero local paths or usage data.

---

## Highlights

Switching between six local AI coding agents fragments your spend, hides cache efficiency, and loses history when logs rotate. **Multi-Model Usage Dashboard** consolidates everything natively inside Orca with zero external dependencies.

<table>
  <tr>
    <td width="33%" valign="top">
      <strong>6 Local Agents, One View</strong><br />
      <sub>Aggregates Antigravity, Claude Code, Codex, OpenCode, Gemini CLI, and pi — each independently toggleable in settings.</sub>
    </td>
    <td width="33%" valign="top">
      <strong>Exact Token Invariant</strong><br />
      <sub>Never double-counts cache reads. Deduplicates streamed chunks, cumulative Codex totals, and overlapping daily snapshots.</sub>
    </td>
    <td width="33%" valign="top">
      <strong>Honest 4-Tier Pricing</strong><br />
      <sub>Preserves upstream reported costs, supports custom USD/CNY rates, and marks unknown models <code>Unpriced</code> — never fabricates dollar figures.</sub>
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <strong>Adaptive Heatmaps &amp; Git Branch Drill-Down</strong><br />
      <sub>Switch between Line, Bar, and adaptive 5-tier Heatmaps (24h strip, daily × 24h, 30D calendar, 53w wall &amp; weekday rhythm), plus per-workspace Git branch spend and paginated logs.</sub>
    </td>
    <td width="33%" valign="top">
      <strong>Bilingual EN / 中文 UI</strong><br />
      <sub>Follows Orca's UI locale automatically (<code>auto</code>) with a one-click header toggle and live-localized bottom status bar.</sub>
    </td>
    <td width="33%" valign="top">
      <strong>Private SQLite Ledger · 0 Deps</strong><br />
      <sub>Retains history across log rotations in a <code>0600</code> local SQLite ledger using Node.js 22+ built-ins only.</sub>
    </td>
  </tr>
</table>

### vs Traditional Single-Tool Trackers

| Dimension | Traditional Single-Tool / CLI Trackers | Multi-Model Usage Dashboard (Orca) |
| --- | --- | --- |
| **Agent Coverage** | One CLI tool or a single vendor's billing page | **6 local agents unified** (Antigravity, Claude Code, Codex, OpenCode, Gemini CLI, pi) |
| **Cache Token Accuracy** | Often double-counts `cachedInputTokens` or streamed chunks | **Strict invariant** (`cachedInputTokens ⊆ inputTokens`) with cross-source deduplication |
| **History Retention** | Lost when local session logs rotate or are pruned | **Private `0600` SQLite ledger** retains history across log rotations |
| **Pricing Transparency** | Hardcoded guesses or fabricated `$0.00` for unknown models | **4-tier pricing** (reported → custom USD/CNY → CC Switch → built-in); unknown marked `Unpriced` |
| **Workflow & Attribution** | Separate terminal command or browser tab with flat totals | **Native Orca sidebar & status bar** with **Git branch / workspace** and model drill-down |

---

## Installation

Requires **Orca** (`>=1.4.248`) and **Node.js** (`>=22.18.0`). Zero configuration required out of the box. Choose your preferred method below:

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

> [!NOTE]
> Because this plugin runs a local read-only `trusted-worker` (`storage:own`, `settings:own`), Orca prints the exact permission summary and `--approve <fingerprint>` command on first install before enabling it.

![CLI Installation Walkthrough](./assets/install.gif)

</details>

<a id="install-gui"></a>
<details>
<summary><strong>Tab 2 · Orca Desktop UI &amp; Community Plugins Marketplace</strong> — click to expand GUI &amp; onorca.dev guide</summary>

<br />

- **Install directly in Orca UI:** Open **Settings → Plugins** in the Orca desktop app, paste `Eleanore2018/orca-usage-dashboard` (or `https://github.com/Eleanore2018/orca-usage-dashboard`), review the read-only permissions, and click **Approve & Install**.
- **Orca Community Plugins Marketplace:** Search and install `Multi-Model Usage Dashboard` inside Orca, or visit [onorca.dev/plugins/Eleanore2018/orca-usage-dashboard](https://www.onorca.dev/plugins/Eleanore2018/orca-usage-dashboard).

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

---

## Usage & Interactive Walkthrough

Open the sidebar dashboard anytime in three ways:

- **Status bar:** Click `Today … tokens` in Orca's bottom-right status bar to slide out the right sidebar.
- **Command palette:** Run **Open Multi-Model Usage Dashboard** (`multi-model-usage.open`) or **Refresh Multi-Model Usage** (`multi-model-usage.refresh`).
- **CLI:**
  ```bash
  # Installed release
  orca plugin open eleanore2018.multi-model-usage --panel multi-model-usage

  # Local development load
  orca plugin open local.multi-model-usage --panel multi-model-usage
  ```

![Interactive Walkthrough](./assets/demo.gif)

*20 FPS walkthrough: status bar entry → v0.2.0 welcome card & Today 24h view → 7D multi-model trends & cache hit rate → Workspaces & Git branch breakdown → single-model drill-down → frozen paginated Request Details.*

---

## Architecture & Privacy

```mermaid
flowchart LR
  subgraph Sources["6 Local Sources (Read-Only)"]
    direction TB
    S1["Antigravity · Claude Code · Codex"]
    S2["OpenCode · Gemini CLI · pi"]
  end

  subgraph Worker["Trusted Worker (Zero Egress by Default)"]
    direction TB
    W1["Incremental Scan & Dedupe"]
    W2["Token Invariant & 4-Tier Pricing"]
    W3["Opt-In Update Check (Off by Default)"]
    W1 --> W2
  end

  subgraph Outputs["Private Local State & Orca UI"]
    direction TB
    L[("SQLite Ledger (0600)")]
    UI["Sidebar Panel & Status Bar (EN / 中文)"]
  end

  Sources -->|"read-only"| Worker
  Worker -->|"transactional commit"| L
  Worker -->|"bounded snapshot"| UI
```

### Permission & Data Boundary Audit

| Capability / Store | Scope | Purpose | Never Touched |
| --- | --- | --- | --- |
| `storage:own` | Plugin-private storage | Persist bounded v3 recovery snapshots, dismissed What's New version, & dismissed update version (`ui.dismissedUpdateVersion`) | Other plugins' storage |
| `settings:own` | Plugin-private settings | Store `language`, per-source toggles, optional `externalDashboardUrl`, and opt-in `checkUpdates` (`false` by default) | Host secrets or credentials |
| Local SQLite Ledger | `~/.local/share/orca-usage-ledger/usage.sqlite` | Retain token/cost history across log rotations (`0700`/`0600`, UID-checked, symlinks rejected) | Prompts, message text, or any data upload |
| Optional Update Check | Worker-only (`checkUpdates: true`) | Anonymous `GET` to GitHub's public `releases/latest` endpoint every 6h (5s timeout, silent on failure); sidebar UI makes zero network calls | Prompts, paths, tokens, or telemetry |

---

## Supported Sources

Every source file and SQLite database is opened strictly **read-only**.

| Source | Local Path(s) | Parsing & Deduplication Notes |
| --- | --- | --- |
| **Antigravity** | `~/.gemini/{antigravity,antigravity-cli}/brain`, Orca `agy-sessions/*/brain`, `conversation_summaries.db` | Detail turns preferred; falls back to low-confidence aggregate when only totals exist |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` & Orca `orca-claude-usage.json` | Merges streamed chunks per message via field max; daily snapshot only backfills uncovered `(date, model)` |
| **Codex** | `~/.codex/sessions` & Orca `codex-runtime-home` sessions | 64 KiB chunked reader supporting `>64 MiB` logs; deduplicates cumulative totals and mirrored copies |
| **OpenCode** | `~/.local/share/opencode/opencode.db` (`XDG_DATA_HOME` respected) & Orca `orca-opencode-usage.json` | Probes `session_message` then `message` read-only; falls back to snapshot if DB missing/empty |
| **Gemini CLI** | `~/.gemini/tmp/*/chats/*.json` | `tokens.input` already includes cached tokens; `thoughts` recorded as `reasoning` |
| **pi** | `~/.pi/agent/sessions/**/*.jsonl` | Supports both `camelCase` and `snake_case` payloads |

---

## Token Accounting & Pricing

### Token Invariant

```text
totalTokens = inputTokens + cacheWriteTokens + outputTokens + reasoningTokens
              └── includes cachedInputTokens (cache reads are never double-counted)
```

- Uncached input is computed as `max(0, inputTokens - cachedInputTokens)` before applying input rates.
- Reasoning tokens are priced at the model's output rate.

### 4-Tier Pricing Priority

| Tier | Source | Behavior |
| --- | --- | --- |
| **1** | Upstream reported cost (`reported`) | Preserved verbatim whenever the source log provides a cost |
| **2** | Custom local pricing (`pricing.json` & `pricingFiles`) | User-defined USD or CNY (with `usd_rate`) rates and model `aliases` |
| **3** | Local CC Switch DB (`~/.cc-switch/cc-switch.db`, read-only) | Optional fallback if CC Switch `model_pricing` exists locally |
| **4** | Built-in public model family table (`src/pricing.ts`) | Covers **Claude 4 / 4.5 / 3.5**, **GPT-5 / 4o / 4.1 / o1 / o3 / o4-mini**, **Gemini 2.5 / 3**, **DeepSeek V4**, and **Qwen 4** |

> [!TIP]
> Events without a matching price rule remain `null` (**Unpriced**) rather than fabricating `$0.00` or guessed costs. You can add private, proxy, or custom rates anytime in [`pricing.json`](#custom-pricing).

---

## Configuration

### Plugin Settings (`orca-plugin.json`)

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `language` | `"auto" \| "en" \| "zh-CN"` | `"auto"` | Display language for sidebar UI and status bar (`auto` follows Orca; also toggleable via header button) |
| `sources.<source>.enabled` | `boolean` | `true` | Independently enable or disable `antigravity`, `claude`, `codex`, `opencode`, `gemini`, or `pi` |
| `externalDashboardUrl` | `string` | `""` | Optional `http://` or `https://` web console URL; leave empty to hide the **Full Insights ↗** button |
| `checkUpdates` | `boolean` | `false` | Optional update check (every 6h in Worker against GitHub Latest Release); disabled by default for zero outbound network requests. When a newer stable release is found, adds `· ↑` to the status bar and shows a dismissible update banner with one-click update (via official `orca plugin update`, falling back to `--approve` command copy when permissions change) |

<details>
<summary><strong>Advanced · Local Config File (<code>~/.config/multi-model-usage/config.json</code>)</strong></summary>

<br />

Integrate an external dashboard, extra pricing files, or OpenCode routing logs without modifying plugin code (override path via `ORCA_USAGE_CONFIG`; defaults to `%APPDATA%\multi-model-usage\config.json` on Windows):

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

</details>

<a id="custom-pricing"></a>
<details>
<summary><strong>Advanced · Custom Model Pricing (<code>~/.config/multi-model-usage/pricing.json</code>)</strong></summary>

<br />

Rates are per **1M tokens** (USD by default, or CNY converted via `usd_rate`), with optional `aliases`:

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

</details>

<details>
<summary><strong>Advanced · Local Unix Socket IPC &amp; Branch-to-Ticket Reconciliation</strong></summary>

<br />

- **Unix Domain Socket IPC (`src/usage-link.ts`):** On macOS/Linux, the running worker exposes a single-request Unix socket inside user-private `~/.cache/orca-usage-v1/` (`0700`, UID-checked, no TCP ports). External local tools can read the worker's committed in-memory snapshot without re-scanning sources.
- **Branch-to-Ticket Reconciliation (`requirementLinks`):** `buildInsights` accepts an optional `requirementLinks: Array<{ reqId, projectPath, gitBranch }>` list to reconcile exact repo/branch token spend into `exclusive`, `shared`, and `unattributed` buckets without guessing by title similarity.

</details>

---

## FAQ & Troubleshooting

<details>
<summary><strong>Why does first install ask for <code>--approve &lt;fingerprint&gt;</code>?</strong></summary>

<br />

Orca's plugin security model requires explicit user consent before activating any `trusted-worker` plugin. On first install, Orca prints the exact 2 capabilities (`storage:own`, `settings:own`) and a fingerprint hash; re-running with `--approve <fingerprint>` (or clicking **Approve & Install** in the UI) enables the plugin.

</details>

<details>
<summary><strong>Why does a model show <code>Unpriced</code> instead of <code>$0.00</code>?</strong></summary>

<br />

By design, unknown, custom-routed, or subscription-only models never display fabricated dollar totals. Add a rate or alias in `~/.config/multi-model-usage/pricing.json` (see [Custom Model Pricing](#custom-pricing)) and click **Refresh** — pricing changes take effect immediately without rescanning raw logs.

</details>

<details>
<summary><strong>Why are my token totals lower than another tracker?</strong></summary>

<br />

Some trackers add `cachedInputTokens` on top of `inputTokens` even when the provider's `inputTokens` already includes cached reads. This plugin enforces the strict invariant `totalTokens = inputTokens + cacheWriteTokens + outputTokens + reasoningTokens` and deduplicates overlapping stream chunks, Codex cumulative counters, and daily fallback snapshots.

</details>

<details>
<summary><strong>One of my 6 agents shows no data — how do I check?</strong></summary>

<br />

1. Confirm the source is enabled in **Settings → Plugins → Multi-Model Usage Dashboard**.
2. Verify the local session path listed in [Supported Sources](#supported-sources) exists and has completed at least one turn.
3. Click **Refresh** in the sidebar header; if a source encounters a read error or aggregate-only fallback, a non-blocking status banner appears automatically below the toolbar.

</details>

<details>
<summary><strong>Does it work on macOS, Linux, and Windows? Where is the SQLite ledger stored?</strong></summary>

<br />

Yes — CI runs the full 218-test suite on `ubuntu-latest`, `macos-latest`, and `windows-latest`.
- **SQLite ledger:** `~/.local/share/orca-usage-ledger/usage.sqlite` (`%USERPROFILE%\.local\share\orca-usage-ledger\usage.sqlite` on Windows)
- **Optional config / custom pricing:** `~/.config/multi-model-usage/` (`$XDG_CONFIG_HOME/multi-model-usage/` on Linux, `%APPDATA%\multi-model-usage\` on Windows, or `ORCA_USAGE_CONFIG`)

</details>

---

## Development & Contributing

The sidebar UI (`preview/i18n.js`, `preview/renderer.js`, `preview/pagination.js`, `preview/bridge.js`) is self-contained and bundled into `preview/usage.js` with zero external dependencies.

```bash
# 1. Rebuild the self-contained sidebar bundle after editing preview/*.js
npm run build:preview

# 2. Run the full Node.js unit test suite (218 tests)
npm test

# 3. Run Orca plugin integration tests & manifest validation
orca plugin test .
orca plugin validate .
```

Contributions are welcome! To add a new local agent source parser (`src/sources/`) or update built-in public model pricing (`src/pricing.ts`), please open an [issue](https://github.com/Eleanore2018/orca-usage-dashboard/issues) or submit a pull request with matching unit tests in `tests/`.

---

<div align="center">

[Changelog](./CHANGELOG.md) · [Releases](https://github.com/Eleanore2018/orca-usage-dashboard/releases) · [Report an Issue](https://github.com/Eleanore2018/orca-usage-dashboard/issues) · [Back to Top ↑](#top)

<sub>Released under the <a href="./LICENSE">MIT License</a> © 2026 multi-model-usage contributors</sub>

</div>
