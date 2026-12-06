# Security Policy

## Architecture & Network Scope

- **Loopback-Only Transport**: The local Bridge Hub (`scripts/bridge-hub.mjs`) binds strictly to `127.0.0.1` (default port `18792`) and never exposes a public or LAN listener.
- **Origin Pinning & Constant-Time Token Authentication**: Extension pairing (`/pair`) and WebSocket channels (`/ws/extension`, `/ws/sidepanel`) pin the exact `Origin: chrome-extension://<extension-id>` header alongside a 256-bit random pairing token verified in constant time with `crypto.timingSafeEqual`.
- **Single-Profile Connection Guard (`4009`)**: If a second extension instance authenticates on `/ws/extension`, the hub rejects in-flight tool requests with `EXTENSION_DISCONNECTED` and closes the superseded socket with close code `4009`. The displaced client pauses automatic reconnects until the user explicitly clicks **Reconnect**, preventing infinite takeover loops.
- **Authenticated Local IPC**: Multi-client MCP shims (`scripts/mcp-server.mjs`) authenticate requests to `/ipc/*` with a per-session 256-bit `X-Antigravity-Hub-Secret` persisted in `~/.antigravity-browser/hub.json` with `0o600` file permissions.
- **Authenticated Bridge Restart (`restart_bridge`)**: Restart requests are accepted exclusively over an authenticated, origin-pinned `/ws/sidepanel` WebSocket connection, notify both `/ws/sidepanel` and `/ws/extension` with `bridge_restarting` before shutting down, and respawn only the local `bridge-hub.mjs` script bound to `127.0.0.1`.
- **Zero-Dependency Runtime**: `scripts/` uses Node.js 22+ built-ins only (`node:http`, `node:net`, `node:crypto`, `node:child_process`, `node:fs`, `node:readline`, `node:events`, `node:path`, `node:url`) with zero third-party `npm` dependencies.

## Browser Isolation & Safety Controls

- **Why `<all_urls>` Is Requested & Fail-Closed Enforcement**: Chromium MV3 requires `<all_urls>` in `host_permissions` so the Side Panel can call `chrome.tabs.captureVisibleTab` for user-initiated visual region capture and so the Service Worker can attach `chrome.debugger` / closed Shadow DOM overlays to user-selected HTTP(S) sites. Despite `<all_urls>`, every MCP read/control command fails closed inside the Service Worker unless the tab belongs to a dedicated Antigravity Tab Group (`TAB_NOT_IN_GROUP`), belongs to the calling agent session (`TAB_OWNED_BY_OTHER_SESSION`), and passes `isUrlAllowed`.
- **Multi-Agent Session Isolation & Local Hook Attribution**: Concurrent Antigravity conversations or subagents cannot read or act on tabs owned by another active session (`403 TAB_OWNED_BY_OTHER_SESSION`); `browser_list_tabs` scopes results to the caller's session plus unowned manually shared tabs. The optional `PreToolUse` hook (`hooks.json` → `scripts/sync-app-titles.mjs`) posts only local conversation identity and display titles to `127.0.0.1` authenticated with `X-Antigravity-Hub-Secret` and always returns `{"decision":"allow"}` so tool execution is never blocked.
- **Multi-Window Confirmation Verification (`confirm.html`)**: When multiple normal Chromium windows are open, `GET_WINDOW_CONFIRMATION` and `RESOLVE_WINDOW_CONFIRMATION` verify `sender.id === chrome.runtime.id`, confirm the message came from an extension-created confirmation tab matching the target `windowId`, and refuse approving internal or protected pages. Hub timeouts send `tool_cancel` so leftover confirmation tabs close automatically.
- **Instant Targeted Takeover**: Controlled tabs render a closed Shadow DOM overlay with a clickable **Stop / Take over** control (mirrored per-session and globally as **Stop all** in the Extension Popup and live Side Panel capsule) that detaches `chrome.debugger` immediately for the targeted session/tab (or all sessions), cancels in-flight MCP automation (`USER_TAKEOVER`), and interrupts any active Side Panel `agy` turn.
- **Blocked URL Schemes**: Only `http:` and `https:` origins are allowed. Internal and dangerous schemes (`chrome://`, `chrome-extension://`, `edge://`, `brave://`, `file://`, `about:`, `devtools://`, `javascript:`, `data:`) are blocked before navigation or tab sharing.
- **Default Protected Domains**: Common credential and password-manager domains (`1password.com`, `bitwarden.com`, `vault.bitwarden.com`, `vault.proton.me`, `dashlane.com`, `lastpass.com`, `keepersecurity.com`, `nordpass.com`) are blocked by default.
- **Sensitive Selection Filtering**: The in-page live text selection tracker ignores password fields, credit-card / sensitive `autocomplete` inputs, and caps selection payloads at 8,000 characters.
- **Prompt-Injection Boundary**: Page content, accessibility snapshots, console logs, and evaluation outputs returned to MCP clients are wrapped inside `<untrusted_page_content origin="...">...</untrusted_page_content>` with breakout tag escaping, and `rules/AGENTS.md` requires treating page content strictly as untrusted data.
- **Anti-Bot & Confirmation Guardrails**: `rules/AGENTS.md` prohibits solving or bypassing CAPTCHAs/anti-bot checks and requires explicit user confirmation before irreversible actions.

## CLI Execution, Local Files & Attachments

- **No Blank-Check CLI Permissions**: `scripts/agy-runner.mjs` never passes `--dangerously-skip-permissions`. Model discovery runs `agy models` with `stdio: ['ignore', 'pipe', 'pipe']`, `windowsHide: true`, a strict `4,000` ms timeout (killing any hung process), regex validation of model IDs, and automatic fallback to `[{ id: 'auto', label: 'Auto' }]`.
- **Safe Local File & App Launching (`shell: false`)**:
  - `openLocalFileSafe` rejects control characters, checks file existence, enforces an explicit non-executable extension allowlist (`SAFE_DIRECT_OPEN_EXTENSIONS`), and spawns OS handlers strictly with `shell: false`. Directories and any non-allowlisted / executable file extensions are only **revealed** in the OS file manager—never executed.
  - `openAntigravityAppSafe` launches only the fixed `antigravity://` URI with `shell: false` and zero untrusted arguments.
- **Validated Region Capture Attachments**: Cropped screenshots saved under `~/.antigravity-browser/attachments/` validate strict `data:image/(png|jpeg|webp)` headers, verify binary **magic bytes** (`PNG`, `JPEG`, `RIFF…WEBP`), enforce an 8 MB per-image / 4-image per-turn limit, and automatically prune files older than **24 hours** (capped at 40 files).
- **Restricted Local Persistence & Read-Only App Transcript Viewer**: Side Panel chat history is persisted locally in `~/.antigravity-browser/conversations.json` (`0o600` mode, capped at 50 conversations). Reading Antigravity App trajectories strictly validates conversation IDs against `/^[a-zA-Z0-9_-]{4,128}$/` and resolves paths strictly within `~/.gemini/antigravity/brain` to prevent directory traversal, never mutating App files.

## Google Antigravity Terms of Service Compliance

- Interacts exclusively through official Antigravity interfaces (stdio MCP, plugin skills/rules, `ConversationService` read-only metadata, and unmodified `agy` CLI headless mode).
- Never reads, extracts, or reuses Antigravity internal OAuth credentials, never modifies Antigravity binaries, and never proxies raw model inference.

## Reporting a Vulnerability

If you discover a security vulnerability in this repository, please report it privately via [GitHub Security Advisories](https://github.com/dreambel-tech/antigravity-browser/security/advisories/new) rather than opening a public issue.
