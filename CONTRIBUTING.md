# Contributing & Agent Guide

This file defines repository-level conventions for contributors and coding agents working on `antigravity-browser` (`browser-community`).

> For runtime AI safety rules loaded by Antigravity when using this plugin, see [`rules/AGENTS.md`](rules/AGENTS.md) and [`skills/browser/SKILL.md`](skills/browser/SKILL.md).

## 1. Repository Map

- `scripts/` — Zero-dependency Node.js 22+ ESM runtime (`mcp-server.mjs` stdio shim, `bridge-hub.mjs` loopback leader on `127.0.0.1:18792`, `agy-runner.mjs` warm `stream-json` runner, plus `scripts/shared/`). **Never add third-party npm dependencies to `scripts/`** (`agy plugin install` does not run `npm install`).
- `extension/` — Chromium MV3 extension (React 19 + Vite + strict TypeScript + co-located BEM SCSS). Entrypoints: `sidepanel.html`, `popup.html`, `confirm.html`, `background.js`, and `content-overlay.js`.
- `tests/` — Native `node:test` suite (`tests/*.test.mjs`).
- `rules/AGENTS.md` & `skills/browser/SKILL.md` — Plugin instructions (keep exactly 1 clear skill + 1 safety rules file).
- `DESIGN.md` — Mandatory visual and UX design system for all extension surfaces.

## 2. UI & Design Changes

Before creating or editing any extension UI (`extension/src/`), **read and follow [`DESIGN.md`](DESIGN.md)**:
- Reuse `extension/src/styles/_tokens.scss`, local Figtree, and `<Icon />` (Material Symbols Rounded).
- Keep strict TypeScript, co-located global BEM SCSS (no Tailwind / CSS Modules / CSS-in-JS), and `extension/src/i18n/en.ts` for all copy.
- Isolate any in-page injected UI inside a closed Shadow DOM (`mode: 'closed'`).

## 3. Code Quality, Security & Compliance

- Write all repository files, UI copy, comments, and commit messages in clear, idiomatic **English**.
- Keep JSON manifests (`plugin.json`, `mcp_config.json`, `extension/public/manifest.json`) strictly **UTF-8 without BOM**.
- Never commit secrets, tokens, emails, workspace IDs, local filesystem paths, or external CDN fonts/assets.
- Preserve fail-closed Tab Group isolation (`TAB_NOT_IN_GROUP`), URL guardrails (`isUrlAllowed`), `<untrusted_page_content>` wrapping, and Google Antigravity Terms of Service compliance (official MCP, skills/rules, and unmodified `agy` CLI headless mode only).

## 4. Verification Before Commit

Run all checks from the repository root:

```bash
node --test tests/*.test.mjs
npm --prefix extension run typecheck
npm --prefix extension run build
agy plugin validate .
```

When testing local changes in a live Antigravity installation, sync updated plugin runtime files (`scripts/`, `skills/`, `rules/`, `plugin.json`, `mcp_config.json`) to `~/.gemini/config/plugins/browser-community/` and reload the unpacked extension from `extension/dist/`.
