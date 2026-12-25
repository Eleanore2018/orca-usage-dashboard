# Changelog

All notable changes to **Multi-Model Usage Dashboard** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.2.4] — 2026-12-25

### Added
- **Optional Update Notifications (`checkUpdates`, Off by Default)**: Added a `checkUpdates` boolean plugin setting (defaults to `false`, preserving zero outbound network requests out of the box). When enabled, the Worker anonymously queries GitHub Latest Release every 6 hours (5-second timeout, silent failure on offline/rate-limit, strict SemVer comparison ignoring drafts & prereleases; sidebar UI remains strictly zero-network).
- **Status Bar & Sidebar One-Click Update**: When a newer stable release is available, appends `· ↑` and a localized version tooltip to the bottom status bar item, and shows a dismissible bilingual banner at the top of the sidebar with a one-click **Update now** button (invoking official `orca plugin update` via the Worker only on user click, automatically falling back to `--approve` / dev-mode command copy when approval is needed), plus manual command copy and a validated Release Notes link.
- **Per-Version Dismiss Persistence (`ui.dismissedUpdateVersion`)**: Dismissing the sidebar update banner suppresses only that specific version in `storage:own` so future newer releases surface automatically, while turning off `checkUpdates` clears all update hints immediately.

### Changed
- **Privacy & Permission Boundary Docs**: Updated bilingual `README.md` / `README.zh-CN.md` architecture diagram, privacy callout, permission audit table, and settings reference to clearly document the default zero-egress guarantee and opt-in `checkUpdates` scope.
- **First-Run Release Card (`v0.2.4`)**: Updated bilingual onboarding card highlights and release notes link.

---

## [0.2.3] — 2026-12-24

### Added
- **Adaptive 5-Tier Usage Heatmap**: Switch seamlessly between Line, Bar, and Heatmap modes with automatic layout adaptation across ranges — unified date-label × 24h matrix for Today (1 row) and Week / Last 7D (7 rows) with range total & peak summary, full-width 7-column soft monthly calendar for Last 30D (click any day for inline 24h drill-down), 26-week / 53-week GitHub-style contribution wall with year switcher for All-Time, plus a Weekday × 24h rhythm view.
- **Multi-Metric Heatmap Switching (`Tokens` / `Reqs` / `Cost`)**: Honest per-cell cost coverage with unpriced counts and unassigned day-aggregate token notices.

### Changed
- **Heatmap Visual Polish & High-Contrast Focus**: Added GitHub Primer-style subtle cell borders across all heatmap tiles, softened the 30D monthly tile palette (WCAG AA contrast in light & dark themes), and introduced a white-inner + green-outer double ring on Today and live-hour cells for crisp visibility over deep-blue levels.
- **Narrow Sidebar Layout Stability (380px)**: Anchored the `Tokens | Reqs | Cost` segmented control to the top-right row across every range (preventing position jumps when switching metrics/ranges), tightened narrow header spacing so `Refresh` never wraps when `Full Insights ↗` is visible, and renamed the sync badge copy to `Synced` / `已同步`.
- **First-Run Release Card (`v0.2.3`)**: Updated bilingual onboarding card highlights and release notes link.

---

## [0.2.2] — 2026-12-24

### Changed
- **Refactored Sidebar Filter Drawer & Single-Row Toolbar**: Kept the primary toolbar single-row across wide and narrow sidebars with a funnel trigger and active filter count badge; moved the optional **Full Insights** button to the top header; converted `#options` into a full-row structured filter drawer (`Source` with missing-source hints, `Scope`, and `Model` search) and added a collapsed active-filter chips bar with one-click removal and clear.
- **Minimal Permissions**: Removed the unused `workspace:read` capability from `orca-plugin.json` and bilingual READMEs, retaining only `storage:own` and `settings:own`.
- **Plugin Marketplace Listing & Visual Refresh**: Improved manifest metadata (`description`, `author`, `homepage`, `screenshots`), regenerated `1600×1000` (16:10) safe-margin bilingual covers (`assets/cover.png`, `assets/cover.zh-CN.png`), added two marketplace detail screenshots (`assets/screenshot-filters.png`, `assets/screenshot-zh.png`), and added a release sync checklist in `AGENTS.md`.
- **First-Run Release Card (`v0.2.2`)**: Updated bilingual onboarding card highlights and release notes link.

---

## [0.2.1] — 2026-12-24

### Added
- **Unified Brand Icon (`assets/icon.png`, `assets/icon.svg`)**: Configured top-level `icon` in `orca-plugin.json` for Orca Settings & marketplace listings, and upgraded the sidebar header logo to match.

### Fixed
- **Status Bar Click on Installed Plugins**: Dynamically resolve the installed plugin key (`eleanore2018.multi-model-usage` or any fork `<publisher>.multi-model-usage`) in `multi-model-usage.open`, prioritize `ORCA_CLI_COMMAND` / app bundle CLI paths, and cache the winning open target for instant subsequent clicks.
- **Narrow Sidebar Trend Header Overlap**: Scoped the floating `Total` / `Other` legend rule in `preview/sidebar.css` via `:not(:has(.label-ok))` so it never collides with the green live-hour badge in Today view.

---

## [0.2.0] — 2026-12-24

### Added
- **Bilingual English & 简体中文 UI (`preview/i18n.js`)**: Automatically follows Orca's UI locale (`window.orca.locale`) by default (`auto`), with a one-click `EN / 中文` switcher in the sidebar header and a `language` plugin setting (`auto` / `en` / `zh-CN`).
- **Live Localized Status Bar & Commands**: Bottom status bar text and tooltip (`Today … tokens` / `今日 … tokens`) update immediately when language changes, with zero extra permissions and zero redundant storage writes.
- **Dedicated Bilingual Visual Assets**: Separate English (`assets/{cover.png,demo.gif,install.gif,install-gui.gif,install-dev.gif}`) and Simplified Chinese (`assets/*.zh-CN.{png,gif}`) covers, 20 FPS walkthroughs, and install demos synced to `v0.2.0`.
- **i18n Test Coverage**: Expanded unit test suite to 207 passing tests covering panel locale detection, header toggle, settings sync, and worker status bar localization.

### Changed
- **Internationalized Manifest (`orca-plugin.json`)**: Updated plugin display name, commands, and setting titles to clean English for Orca Community Plugins marketplace discoverability.
- **First-Run Release Card**: Updated onboarding card to highlight `v0.2.0` bilingual capabilities.

---

## [0.1.0] — 2026-12-24

### Added
- **Six Read-Only Local Agent Sources**: Antigravity, Claude Code, Codex, OpenCode, Gemini CLI, and pi, each toggleable in plugin settings.
- **Interactive Orca Sidebar Panel & Status Bar**: Model-first and workspace-first analytics, Git branch breakdown, 24h intraday trend, multi-day trend, model/workspace drill-down, and frozen paginated request logs.
- **Exact Token Accounting & Honest 4-Tier Pricing**: Unified `totalTokens = inputTokens + cacheWriteTokens + outputTokens + reasoningTokens` invariant (never double-counting cached input), upstream reported cost preservation, local `pricing.json` (USD/CNY), CC Switch read-only fallback, and built-in public model family prices.
- **Private Local SQLite Ledger & Bounded Recovery Snapshots**: Transactional history retention in `~/.local/share/orca-usage-ledger/usage.sqlite` (`0700`/`0600`) with host-bounded v3 recovery snapshots and optional local Unix Domain Socket IPC (`src/usage-link.ts`).
- **Zero Runtime Dependencies**: Pure Node.js (`>=22.18.0`, built-in `node:sqlite` and native TypeScript execution) with cross-platform CI (`macOS`, `Linux`, `Windows`).

[0.2.4]: https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.4
[0.2.3]: https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.3
[0.2.2]: https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.2
[0.2.1]: https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.1
[0.2.0]: https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.2.0
[0.1.0]: https://github.com/Eleanore2018/orca-usage-dashboard/releases/tag/v0.1.0
