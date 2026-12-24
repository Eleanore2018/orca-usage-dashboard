# Repository Guidelines & Release Checklist

## Build & Test

- Sidebar UI sources live in `preview/{i18n.js,renderer.js,pagination.js,bridge.js}`. Always run `npm run build:preview` after editing any of them so `preview/usage.js` stays in sync.
- Run `npm test` (zero runtime dependencies, Node.js `>=22.18.0`) before every release.
- Validate manifest and assets with `orca plugin validate . --json` and `orca plugin inspect . --json`.

## Permissions & Security Invariants

- Keep `capabilities` minimal (`storage:own`, `settings:own`). Never add unused capabilities (e.g. `workspace:read`).
- Keep `preview/usage.js` strictly free of network calls (`fetch`, HTTP, `/api/`).
- Never include private or company repository names, internal ticket IDs, or personal paths in `assets/`, screenshots, tests, or documentation.

## Orca Plugin Marketplace Sync Checklist (Required on Every Release)

Whenever shipping a new version or UI/feature update, always keep the Orca Plugin Marketplace listing in sync before tagging:

1. **Manifest (`orca-plugin.json`)**:
   - Bump `version` (matching `package.json`) and verify `description` accurately reflects the latest headline capabilities in 1–2 crisp sentences.
   - Verify `capabilities`, `contributes`, `cover`, and `screenshots` pass `orca plugin validate . --json` with zero errors.
2. **Marketplace Visual Assets (`assets/`)**:
   - Keep `assets/cover.png` & `assets/cover.zh-CN.png` at **`1600×1000` (16:10)** with generous safe horizontal margins (`>= 64px`) so Orca's marketplace card never crops text (`<= 1024 KB` per cover; `cover.alt` and `screenshots[].alt` `<= 160` chars).
   - Keep `screenshots` entries in `orca-plugin.json` at **`1600×1000` (16:10)** (`<= 1536 KB` each; all plugin images combined `<= 8 MB`) and refresh them whenever major UI flows change.
   - Update `preview/bridge.js` / `preview/index.html` / `preview/i18n.js` onboarding card (`WHATS_NEW_VERSION`) when shipping notable user-facing changes.
3. **Docs & Release Notes**:
   - Update `CHANGELOG.md`, `README.md`, and `README.zh-CN.md` (including permission table and feature highlights).
   - After pushing the release tag, run `orca plugin release-entry . --json` if updating an Orca Community Plugins catalog entry.
