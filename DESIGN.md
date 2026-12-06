# Design System — Antigravity Browser

This document defines the visual and UX standards for all Chromium extension surfaces in `antigravity-browser`: Side Panel (`sidepanel.html`), Extension Popup (`popup.html`), Window Confirmation (`confirm.html`), and in-page closed Shadow DOM overlays (`content-overlay.js`).

## 1. Philosophy

Quiet, high-trust browser tooling. Every surface should feel like a calm, native extension of Chromium—never a noisy marketing card or generic AI dashboard. Clarity, restraint, and immediate user control take precedence over decoration.

## 2. Six Non-Negotiable Principles

1. **Single Source of Truth**: Every extension page reuses [`extension/src/styles/_tokens.scss`](extension/src/styles/_tokens.scss), local `@fontsource-variable/figtree` (`--en-font`), and local `<Icon />` (`material-symbols/rounded.css`). Never hardcode off-palette colors, ad-hoc CSS variables, external CDN fonts, or inline duplicate icon sets.
2. **Zero Redundancy**: Never show the same information twice on a screen (for example, origin + identical full URL, repeated title, or the same icon in both body and button) and never offer duplicate actions.
3. **Strict Anti-Slop**:
   - No decorative status dots (`●`) or static glowing orbs.
   - No nested card-in-card boxes (such as a boxed `TARGET URL` panel inside a dialog card).
   - No gratuitous `<hr>` or full-width divider lines separating small cards.
   - No noisy `ALL CAPS` technical field labels (`TARGET URL`, `WINDOW 2 OF 2`, etc.).
4. **Ultra-Concise Micro-Copy**: Prefer **1 clear heading + at most 1 useful supporting line + short 2–3 word action labels** (`Open here`, `Share tab`, `Cancel`). Put all user-facing strings in [`extension/src/i18n/en.ts`](extension/src/i18n/en.ts).
5. **Chromatic & Optical Discipline**:
   - Neutral paper canvas in Light (`#ffffff` / `#f5f6f8`) and obsidian in Dark (`#0b0c10` / `#12141a` / `#171a22`).
   - Frosted glass (`backdrop-filter: blur(...)`) is reserved strictly for floating bars (e.g., Side Panel topbar).
   - Primary CTAs use monochrome high contrast (`--ink` background with `--canvas` text); secondary buttons use `--tonal` / `--tonal-hover`.
   - Azure (`--blue-400` / `--blue-500`) is reserved strictly for precise micro-indicators (active checkmark, focus ring, circular send button)—never saturated blue block CTA buttons or stray violet/indigo accents.
   - Optical light ([`_energy.scss`](extension/src/styles/_energy.scss) `.en-lit` / `.en-rim`) appears on **at most one** active element at a time (such as the live `Agent active in tab` capsule), recedes when idle, and respects `prefers-reduced-motion`.
6. **Native Light & Dark Parity**: Every surface must work seamlessly in both `prefers-color-scheme: light` and `dark` using semantic tokens (`--canvas`, `--surface`, `--elevated`, `--ink`, `--ink-2`, `--ink-3`, `--hairline`, `--tonal`, `--ok-*`, `--warn-*`, `--critical*`).

## 3. Surface Architecture

- **Extension Pages (`sidepanel.html`, `popup.html`, `confirm.html`)**:
  - Built with React + strict TypeScript (`.ts`/`.tsx` only) + Vite.
  - One directory per component with co-located global BEM SCSS (e.g., `ConfirmWindow/ConfirmWindow.tsx` + `ConfirmWindow.scss`). No Tailwind, CSS Modules, or CSS-in-JS.
  - All typography, radii (`--r-xs` through `--r-pill`), spacing (`--s-1` through `--s-6`), shadows, and motion curves (`--ease-standard`, `--dur-micro`, `--dur-short`) come from `_tokens.scss`.
- **In-Page Overlays (`extension/src/content/`)**:
  - Mounted inside a **closed Shadow DOM** (`attachShadow({ mode: 'closed' })`) with `all: initial` on `:host` so host websites never bleed into or break from extension styles.
  - Keep overlays lightweight, pointer-safe (`pointer-events: none` outside explicit controls), and aligned with the same light/dark palette and restraint.

## 4. UI Review Checklist

Before committing any UI change, verify:
- [ ] Uses only tokens from `_tokens.scss`, Figtree, and `<Icon />` (zero external fonts or CDN URLs).
- [ ] Looks clean and high-contrast in both Light and Dark modes.
- [ ] Passes the zero-redundancy and anti-slop checks (no decorative dots, nested boxes, ALL-CAPS labels, or blue block CTAs).
- [ ] All visible copy is concise, idiomatic English in `extension/src/i18n/en.ts`.
