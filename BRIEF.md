# `antigravity-browser` (`browser-community`) — Project Brief & Architecture Handoff

> **Target GitHub repo**: `https://github.com/dreambel-tech/antigravity-browser`
> **Local path**: `C:\dev\open-source\antigravity\antigravity-browser`
> **Author / Org**: GuenoleK (`dreambel-tech`) — MIT License (`Copyright (c) 2026 GuenoleK (Dreambel Tech)`)
> **Workspace rules & skills**: Inherit `..\.agents\AGENTS.md` and `..\.agents\skills\react-scss-architecture\SKILL.md` (plus `agy-design-craft` and `penpot` skill when mocking up in Penpot).

---

## 1. Vision & User Requirements

Build a clean, open-source **Chromium MV3 Extension + Antigravity MCP Plugin** that lets Antigravity safely act inside the user's everyday Chromium browser (Chrome, Brave, Edge, Arc, Vivaldi) with first-class visual control and live conversation access:

1. **Browser Use in the user's real Chromium browser**:
   - Auto-create/reuse a colored Chrome **Tab Group** named **`Antigravity`** (`chrome.tabGroups`) whenever the agent opens or controls tabs.
   - **Strict Tab Group isolation**: the agent can ONLY inspect or act on tabs inside the `Antigravity` group (or tabs explicitly shared by the user with one click).
   - **In-page visual indicator & instant takeover**: closed Shadow DOM overlay on controlled tabs showing an animated viewport border glow, a compact floating status pill (*"Antigravity — Clicking..."*), and an always-reachable red **Stop / Take over** button that immediately detaches `chrome.debugger`, aborts the in-flight MCP call (`USER_TAKEOVER`), and sends `SIGINT` to any active Side Panel agent turn.
2. **Antigravity Conversations inside Chrome's Side Panel (`chrome.sidePanel`)**:
   - Live streaming multi-turn chat directly in Chrome, able to trigger browser-use tasks on the active/shared tab and access all of the user's installed Antigravity plugins.
   - 1-click **"Share active tab to Antigravity group"** control, conversation list & resume, and optional read-only live monitor for Antigravity App trajectories (`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`).
3. **Simplest UX for end users (v1)**:
   - Chromium first.
   - Loopback WebSocket (`127.0.0.1:18792`) with frictionless 1-time 6-character pairing code (zero Windows registry edits / Native Messaging host installer in v1).
4. **Frontend Stack & Design Process (Explicit User Choice)**:
   - **UI mockup first in Penpot** (via `penpot-community_mcp`) for the Side Panel, in-page Shadow DOM overlay, and Extension Popup/Pairing states before implementing the UI!
   - **Side Panel & Popup UI**: **React + Vite + strict TypeScript (`.ts`/`.tsx`) + co-located global SCSS + i18n** strictly following `..\.agents\skills\react-scss-architecture\SKILL.md` (no Tailwind, no CSS Modules, no CSS-in-JS).
   - **In-page Overlay**: lightweight TypeScript + CSS injected inside a **closed Shadow DOM** to guarantee zero CSS collision with host websites.
   - Build output bundled locally into `extension/dist/` (MV3 CSP compliant; repo keeps `extension/` ready to load unpacked).

---

## 2. Empirically Verified Technical Constraints (Tested on This Machine)

Verified on Windows (`Node.js v22.16.0`, `agy.exe v1.1.22`):

1. **Warm bidirectional `agy` streaming works cleanly (~2.1s/turn)**:
   - Command: `agy [--conversation <id>] --input-format stream-json --output-format stream-json`
   - Stdin NDJSON: `{"event":"user","message":{"content":"..."}}`
   - Stdout NDJSON events:
     - `init` (`conversation_id`, `init.cwd`, `init.tools`, `init.permission_mode`)
     - `step_update` (`step_index`, `state: "ACTIVE"|"DONE"`, `step_type`, `text_delta`, `tool_name`, `tool_info`, `duration_seconds`, `usage`)
     - `result` (`conversation_id`, `status`, `response`, `duration_seconds`, `num_turns`, `usage`)
   - Resuming previous CLI/Side-Panel sessions works via `--conversation <id>`.
2. **App vs. CLI conversation stores are separate (be honest in UI)**:
   - Antigravity App stores trajectories in `~/.gemini/antigravity/` (no public `SendMessage` RPC).
   - `agy` CLI stores trajectories in `~/.gemini/antigravity-cli/`.
   - **Plugins ARE shared** across App and CLI (`~/.gemini/config/plugins/`).
   - Therefore: Side Panel interactive multi-turn chat runs via warm `agy` stream-json; App conversations can optionally be listed/tailed as clearly badged **Read-Only (Antigravity App)**.
3. **Important empirical gotchas**:
   - **Never spawn `agy models` headlessly** (hangs waiting for TTY).
   - **Headless permissions**: `agy` in `stream-json` rejects interactive permission prompts; never hardcode `--dangerously-skip-permissions`. Document scoped `permissions.allow` rules for `mcp(browser-community_mcp/*)` in `~/.gemini/antigravity-cli/settings.json`.
   - **Zero runtime npm dependencies in `scripts/`**: `agy plugin install <github-url>` does NOT run `npm install`. All plugin MCP scripts (`scripts/`) must use pure Node.js v22 built-ins (`node:http`, `node:net`, `node:crypto`, `node:child_process`, `node:fs`, `node:readline` + minimal RFC 6455 WS server).
   - **No UTF-8 BOM** in `plugin.json` or any JSON file (`agy plugin validate` rejects BOM).

---

## 3. Multi-Client Bridge Architecture (Solves `EADDRINUSE` Across App + `agy` CLI)

```text
Antigravity App ──(stdio)──▶ scripts/mcp-server.mjs (Shim #1) ─┐
                                                                ├─(Local IPC + Hub Secret)─▶ scripts/bridge-hub.mjs (Single Instance)
agy CLI (Side Panel) ─(stdio)─▶ scripts/mcp-server.mjs (Shim #2)┘                             │  127.0.0.1:18792 (HTTP + WS)
                                                                                              ├─ /ws/extension ◀──▶ Chrome MV3 SW
                                                                                              └─ /ws/sidepanel ◀──▶ Chrome Side Panel
                                                                                                    └─ warm `agy` stream-json manager
```

- Every `mcp-server.mjs` shim checks `~/.antigravity-browser/hub.json` and pings `GET http://127.0.0.1:18792/health`.
- If unreachable, spawns `scripts/bridge-hub.mjs` detached (`windowsHide: true`). OS-level atomic port bind elects a single leader; losers immediately connect as shim clients.
- MV3 Service Worker liveness: Hub sends WS ping every 20s + `chrome.alarms` 1-min reconnect watchdog + Side Panel port.

---

## 4. Security & Google Antigravity TOS Compliance (Non-Negotiable)

- **TOS (`https://antigravity.google/terms/`)**:
  - Explicitly permitted: unmodified Antigravity harness wrapped with a third-party UI, `agy` CLI headless mode, and MCP plugins/skills/rules.
  - Strictly forbidden: reading/reusing Antigravity OAuth tokens outside the official runtime, modifying binaries, or building a raw model proxy.
- **Security Controls**:
  - Loopback-only (`127.0.0.1`), strict `Origin: chrome-extension://<pinned-ext-id>` pinning on pairing, 256-bit random token validated with `crypto.timingSafeEqual`.
  - Enforced Tab Group isolation inside the Extension Service Worker (`TAB_NOT_IN_GROUP` on any unshared tab).
  - Hard-blocked schemes (`chrome://`, `chrome-extension://`, `edge://`, `brave://`, `file://`, `about:`, `devtools://`, `javascript:`, `data:`) and default protected password-manager domains.
  - All page content returned to MCP wrapped in `<untrusted_page_content origin="...">...</untrusted_page_content>` (prompt-injection defense).
  - `rules/AGENTS.md` enforces confirmation before irreversible actions and strictly forbids bypassing CAPTCHAs / anti-bot gates.

---

## 5. Target Repository Layout & v1 MCP Tools

```text
antigravity-browser/
├── plugin.json                # name: "browser-community", displayName: "Browser (Community)"
├── mcp_config.json            # stdio: node "${PLUGIN_ROOT}/scripts/mcp-server.mjs"
├── assets/logo.svg            # Original MIT-licensed 128x128 SVG icon
├── rules/AGENTS.md            # Safety, Tab Group isolation, prompt-injection defense
├── skills/browser/SKILL.md    # AXTree-first workflow & real-browser guidance
├── scripts/                   # Zero-dependency Node.js v22 ESM (MCP shim + Hub + agy runner)
├── extension/                 # Chrome MV3 extension (React + Vite + TS + SCSS -> dist/)
├── tests/                     # node:test suite (WS, pairing, security, hub failover)
├── BRIEF.md                   # This design handoff
├── README.md                  # Crisp English docs + Google LLC non-affiliation disclaimer
├── SECURITY.md                # Threat model, origin pinning, vulnerability reporting
└── LICENSE                    # MIT — Copyright (c) 2026 GuenoleK (Dreambel Tech)
```

**16 v1 MCP Tools (`browser-community_mcp`)**:
`browser_status`, `browser_list_tabs`, `browser_open_tab`, `browser_close_tab`, `browser_navigate`, `browser_snapshot` (AXTree + `[e1]` refs), `browser_screenshot`, `browser_click`, `browser_type`, `browser_press_key`, `browser_select`, `browser_scroll`, `browser_wait`, `browser_console_logs`, `browser_network_requests`, `browser_evaluate`.

---

## 6. Recommended Execution Plan for the New Conversation

1. **Step 1 — Penpot UI Mockups**: Ask the user which Penpot file is open (or confirm active Penpot session via `penpot-community_mcp`), then design clean mockups for:
   - Side Panel (unpaired/pairing view, live streaming conversation view with active tool badges & shared-tab bar, conversation list/history)
   - In-page Overlay (viewport glow border + bottom status pill + red Stop/Take over button)
   - Extension Popup (quick status, open Side Panel, emergency Stop, blocked domains)
2. **Step 2 — Scaffold Project Structure**: Initialize `antigravity-browser/` cleanly (zero-dep Node `scripts/` + React/Vite/TS/SCSS `extension/` workspace + `tests/` + plugin metadata) so `agy plugin validate` passes from day 1.
3. **Step 3 — Milestone 1 (Bridge Hub + MCP Shim + Extension Core Control)**: Implement loopback WS + pairing + Hub/Shim failover + MV3 Service Worker (Tab Group `Antigravity`, CDP AXTree/click/type/screenshot) + Shadow DOM overlay with instant Stop/Take over + unit tests.
4. **Step 4 — Milestone 2 (Side Panel React/SCSS/TS + `agy` Warm Streaming)**: Implement `agy-runner.mjs` and build the Penpot-validated Side Panel & Popup following `react-scss-architecture`.
5. **Step 5 — Milestone 3 (Polish, Security Audit & Release)**: Full `agy plugin validate`, secret/PII scan, real Chromium E2E test, `README.md` / `SECURITY.md` / `LICENSE`.
