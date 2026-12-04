# Security Policy

## Architecture & Network Scope

- **Loopback-Only Transport**: The local bridge hub (`scripts/bridge-hub.mjs`) binds strictly to `127.0.0.1` (default port `18792`) and never exposes a public or LAN listener.
- **Origin Pinning & Token Authentication**: Extension pairing (`/pair`) and WebSocket channels (`/ws/extension`, `/ws/sidepanel`) pin the exact `Origin: chrome-extension://<extension-id>` header alongside a 256-bit random pairing token verified in constant time with `crypto.timingSafeEqual`.
- **Authenticated Local IPC**: Multi-client MCP shims (`scripts/mcp-server.mjs`) authenticate requests to `/ipc/*` with a per-session 256-bit `X-Antigravity-Hub-Secret` persisted in `~/.antigravity-browser/hub.json` with `0o600` file permissions.
- **Zero-Dependency Runtime**: `scripts/` uses Node.js built-ins only (`node:http`, `node:net`, `node:crypto`, `node:child_process`, `node:fs`, `node:readline`, `node:events`) with zero third-party `npm` dependencies.

## Browser Isolation & Safety Controls

- **Strict Tab Group Isolation (`host_permissions` Fail-Closed)**: Although MV3 requires `http://*/*` and `https://*/*` `host_permissions` to attach `chrome.debugger` and inject the closed Shadow DOM overlay on arbitrary user-selected sites, the Service Worker enforces fail-closed Tab Group isolation (`Antigravity` group) on every command. Any attempt to access an unshared tab fails with `TAB_NOT_IN_GROUP`.
- **Instant Takeover**: Controlled tabs render a closed Shadow DOM overlay with a clickable **Stop / Take over** button (mirrored in the Extension Popup and Side Panel) that detaches `chrome.debugger` immediately, cancels in-flight MCP automation (`USER_TAKEOVER`), and interrupts any active Side Panel `agy` turn.
- **Blocked URL Schemes**: Only `http:` and `https:` origins are allowed. Internal and dangerous schemes (`chrome://`, `chrome-extension://`, `edge://`, `brave://`, `file://`, `about:`, `devtools://`, `javascript:`, `data:`) are blocked before navigation.
- **Default Protected Domains**: Common credential and password-manager domains (`1password.com`, `bitwarden.com`, `vault.bitwarden.com`, `vault.proton.me`, `dashlane.com`, `lastpass.com`, `keepersecurity.com`, `nordpass.com`) are blocked by default.
- **Prompt-Injection Boundary**: Page content, accessibility snapshots, console logs, and evaluation outputs returned to MCP clients are wrapped inside `<untrusted_page_content origin="...">...</untrusted_page_content>` with breakout tag escaping, and `rules/AGENTS.md` requires treating page content as untrusted data.
- **Anti-Bot & Confirmation Guardrails**: `rules/AGENTS.md` prohibits solving or bypassing CAPTCHAs/anti-bot checks and requires explicit user confirmation before irreversible actions.

## Conversation History & CLI Execution

- **No Blank-Check CLI Permissions**: `scripts/agy-runner.mjs` never passes `--dangerously-skip-permissions` and never invokes `agy models` headlessly.
- **Restricted Local Persistence**: Side Panel chat history is persisted locally in `~/.antigravity-browser/conversations.json` (`0o600` mode, capped at 50 conversations).
- **Safe Read-Only App Transcript Viewer**: Reading Antigravity App trajectories strictly validates conversation IDs against `/^[a-zA-Z0-9_-]{4,128}$/` and resolves paths within `~/.gemini/antigravity/brain` to prevent directory traversal, while never mutating App files.

## Google Antigravity Terms of Service Compliance

- Interacts exclusively through official Antigravity interfaces (stdio MCP, plugin skills/rules, and unmodified `agy` CLI headless mode).
- Never reads, extracts, or reuses Antigravity internal OAuth credentials, never modifies Antigravity binaries, and never proxies raw model inference.

## Reporting a Vulnerability

If you discover a security vulnerability in this repository, please report it privately via [GitHub Security Advisories](https://github.com/dreambel-tech/antigravity-browser/security/advisories/new) rather than opening a public issue.
