# Browser Plugin for Antigravity

> **Unofficial, community-maintained plugin** by [GuenoleK](https://github.com/GuenoleK) ([Dreambel Tech](https://github.com/dreambel-tech)). Not affiliated with, endorsed by, or sponsored by Google LLC.

Connect [Google Antigravity](https://antigravity.google) safely to your everyday Chromium browser (Chrome, Brave, Edge, Arc, Vivaldi) with dedicated **Antigravity Tab Group** isolation, multi-window confirmation, a closed Shadow DOM visual overlay with instant **Stop / Take over** control, and a live streaming **Side Panel** chat powered by warm headless `agy`.

> Uses the `browser-community` plugin ID so it will never collide with any built-in or future official Antigravity Browser plugin.

## Key Capabilities

- **Multi-Agent Chrome Use & Isolated Colored Tab Groups**: Run multiple Antigravity conversations, subagents, or `/swarm` workers concurrently in Chromium. Solo sessions use the classic blue Tab Group; parallel or named sessions (`session` parameter or automatic `PreToolUse` caller attribution) each receive their own color-coded Chrome Tab Group (8-color palette) with matching in-page overlay accents and strict per-session ownership (`TAB_OWNED_BY_OTHER_SESSION`). Customize the Tab Group prefix (`Antigravity`, `AGY`, `None`, or custom text) and label style (`Prefix • Label` / `Label (Prefix)`) in Side Panel **Settings → Tab Groups**, and choose whether agents can configure prefixes via `browser_configure_tab_group` (**Off**, **Temporary** per-session only, or **Temp & perm**). Unshared tabs fail closed with `TAB_NOT_IN_GROUP`, and `browser_request_access` prompts you in Chromium with an explicit **Allow / Deny** flow before sharing an active tab.
- **Multi-Window Confirmation (`confirm.html`)**: When multiple Chrome windows are open without an unambiguous `Antigravity` group, `browser_open_tab` and `browser_request_access` open lightweight confirmation tabs so you choose the exact target window—automatically opening the Side Panel there and closing remaining confirmation tabs.
- **In-Page Visual Indicator, Smooth Scroll & Targeted Takeover**: Controlled tabs render a closed Shadow DOM overlay with a session-colored viewport border, live cursor/action feedback, smooth progressive `browser_scroll` with ease-in-out inertia and `[eN]` `ref` container targeting (for modals, side panels, feeds, and tables without guessing `(x, y)`), and instant targeted **Stop `<agent>`** / **Stop all** takeover controls (in-page, Extension Popup, live Side Panel capsule, and per-group **Tab groups** popover rows) that detach `chrome.debugger`, cancel in-flight MCP calls (`USER_TAKEOVER`), and abort any active Side Panel `agy` turn.
- **Live Streaming Side Panel Chat (`agy` stream-json)**:
  - **Warm `agy` Pre-Warming**: Pre-warms `agy --input-format stream-json --output-format stream-json` for fast multi-turn responses and supports one-click **Restart bridge** with clean `bridge_restarting` reconnect handoff.
  - **Contextual Tabs & Group Color Switcher**: The composer `tabs` pill adapts to the active Chrome tab's group (or shows total shared tabs when browsing outside any group), paired with a compact **Group Color Pill** popover displaying background-active group indicators, individual **Stop** buttons, and direct **Switch to tab** focus controls without cross-group handoff bleed.
  - **Model & Effort Selector**: Pick available models (queried via bounded `agy models` with safe fallback to `Auto`) and reasoning effort directly from the composer.
  - **Live Text Selection & Visual Region Capture**: Highlight text on a page to attach live quote context, or drag-select any screen region to attach cropped visual context to your prompt.
  - **Unified Conversation History & Contextual App Handoff**: Search and filter Side Panel chats and read-only Antigravity App trajectories (with explicit fork-in-panel confirmation), continue seamlessly when Antigravity App triggers Chrome Use via an inline per-session handoff card (**New chat** / **View thread** / **Open in App**) with a detachable composer context chip, and click safe local file links directly from responses.

## Preview

**Multi-agent colored Tab Groups, session-tinted live overlay, floating active capsule, and contextual App Handoff**

![Multi-agent colored Chrome Tab Groups, purple AGY cursor overlay, floating active capsule, and contextual App Handoff](docs/media/tab-group-overlay.png)

**Streaming Side Panel chat with live text selection, model/effort selector, and multi-agent Tab Groups switcher**

![Side Panel streaming chat with live selection context and open multi-agent Tab Groups switcher popover](docs/media/side-panel.png)

**Multi-window target confirmation (`confirm.html`)**

![Multi-window confirmation prompt](docs/media/confirm-window.png)

## Architecture

```text
Antigravity App ──(stdio)──▶ scripts/mcp-server.mjs (Shim #1) ─┐
                                                                ├─(Local IPC + Hub Secret)─▶ scripts/bridge-hub.mjs (Single Leader)
agy CLI (Side Panel) ─(stdio)─▶ scripts/mcp-server.mjs (Shim #2)┘                             │  127.0.0.1:18792 (HTTP + WS)
                                                                                              ├─ /ws/extension ◀──▶ Chromium MV3 SW
                                                                                              └─ /ws/sidepanel ◀──▶ Chromium Side Panel
                                                                                                    └─ scripts/agy-runner.mjs (stream-json)
```

All runtime scripts in `scripts/` use **Node.js 22+ built-ins only** (zero third-party `npm` dependencies required at plugin install time).

## Install & Setup

### 1. Install the Antigravity Plugin

```bash
agy plugin install https://github.com/dreambel-tech/antigravity-browser
```

### 2. Load the Chromium MV3 Extension

Either download and unzip the pre-built `antigravity-browser-extension-v*.zip` from [GitHub Releases](https://github.com/dreambel-tech/antigravity-browser/releases), or build and package locally:

```bash
cd extension
npm ci
npm run build
# Optional: package extension/dist into release/antigravity-browser-extension-v*.zip
npm run package
```

Then in Chromium (`chrome://extensions`, `brave://extensions`, `edge://extensions`):

1. Enable **Developer mode**.
2. Click **Load unpacked** and select `extension/dist` (or the unzipped release folder).
3. Click the extension toolbar icon (or open the Side Panel), run `browser_status` in Antigravity to get your 6-character pairing code, and enter it to pair.

### 3. Scoped CLI Permissions (Recommended for Side Panel Chat)

Never pass `--dangerously-skip-permissions`. To allow headless `agy` Side Panel turns to call browser tools without interactive TTY prompts, configure a scoped allow-rule in `~/.gemini/antigravity-cli/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "mcp(browser-community_mcp/*)"
    ]
  }
}
```

## Extension Permissions Rationale (`manifest.json`)

| Permission | Purpose |
| --- | --- |
| `sidePanel` | Hosts the embedded streaming chat, handoff card, and unified conversation history UI |
| `tabGroups`, `tabs` | Creates and queries the isolated `Antigravity` Chrome Tab Group across open windows |
| `debugger` | Drives CDP `1.3` AXTree snapshots, input dispatch, screenshots, console, and network inspection strictly on grouped tabs |
| `scripting`, `activeTab` | Injects the closed Shadow DOM visual overlay, selection tracker, and region-capture selector into controlled/active tabs |
| `storage`, `alarms` | Persists the extension pairing token and preferences locally and runs a 1-minute bridge reconnect watchdog |
| `host_permissions` (`<all_urls>`, `http://127.0.0.1:18792/*`) | `<all_urls>` is required by Chromium MV3 for `chrome.tabs.captureVisibleTab` (Side Panel visual region capture) and attaching CDP/overlays on arbitrary user-selected HTTP(S) tabs; `127.0.0.1:18792` connects to the local Bridge Hub. Every MCP command still fails closed unless the tab is inside the `Antigravity` group (`TAB_NOT_IN_GROUP`) and passes `isUrlAllowed` (HTTP/HTTPS only, protected domains blocked). |

## Included MCP Tools (`browser-community_mcp`)

| Category | Tools (20) |
| --- | --- |
| **Connection & Tabs** | `browser_status`, `browser_list_tabs`, `browser_request_access`, `browser_open_tab`, `browser_close_tab`, `browser_release_tab`, `browser_configure_tab_group`, `browser_navigate` |
| **Inspection** | `browser_snapshot` (noise-filtered AXTree + `[eN]` refs + `(scrollable)` markers), `browser_screenshot`, `browser_console_logs`, `browser_network_requests`, `browser_evaluate` |
| **Interaction** | `browser_click` (`ref` or `x, y`), `browser_hover`, `browser_type`, `browser_press_key`, `browser_select`, `browser_scroll` (viewport or `ref` container), `browser_wait` |

## Development & Testing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for contributor & agent conventions and [DESIGN.md](./DESIGN.md) for the extension design system.

```bash
node scripts/check-versions.mjs
node --test tests/*.test.mjs
npm --prefix extension run typecheck
npm --prefix extension run package
agy plugin validate .
```

## Requirements

- [Google Antigravity](https://antigravity.google) (App, CLI, or IDE)
- [Node.js](https://nodejs.org) 22+ (zero runtime dependencies in `scripts/`)
- A Chromium-based browser supporting MV3 `sidePanel` and `tabGroups`

## Security

See [SECURITY.md](./SECURITY.md) for loopback binding, extension origin pinning, `<all_urls>` & Tab Group isolation, multi-window confirmation, local file & attachment handling, prompt-injection boundaries, and vulnerability reporting.

## License & Legal Disclaimer

Licensed under the [MIT License](./LICENSE).

- **Trademarks**: "Google", "Antigravity", "Chrome", and "Chromium" are trademarks of Google LLC. All trademarks, service marks, and product names are the property of their respective owners.
- **No Affiliation**: This repository is an independent open-source project and is not affiliated with, endorsed by, sponsored by, or officially supported by Google LLC.
- **Icon**: The bundled `assets/logo.svg` is an original geometric icon created for this plugin under the MIT License.
- **Terms Compliance**: Designed to interact strictly through supported Antigravity interfaces (MCP, skills, rules, and official CLI headless mode) in accordance with the Google Antigravity Terms of Service.
