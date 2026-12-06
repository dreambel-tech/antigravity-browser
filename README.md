# Browser Plugin for Antigravity

> **Unofficial, community-maintained plugin** by [GuenoleK](https://github.com/GuenoleK) ([Dreambel Tech](https://github.com/dreambel-tech)). Not affiliated with, endorsed by, or sponsored by Google LLC.

Connect [Google Antigravity](https://antigravity.google) safely to your everyday Chromium browser (Chrome, Brave, Edge, Arc, Vivaldi) with dedicated **Antigravity Tab Group** isolation, a closed Shadow DOM visual overlay with instant **Stop / Take over** control, and a live streaming **Side Panel** chat powered by headless `agy`.

> Uses the `browser-community` plugin ID so it will never collide with any built-in or future official Antigravity Browser plugin.

## Key Capabilities

- **Antigravity Tab Group Isolation**: Every tab opened or shared by you lives inside a dedicated `Antigravity` Chrome Tab Group (`chrome.tabGroups`). Unshared tabs fail closed with `TAB_NOT_IN_GROUP`.
- **In-Page Visual Indicator & Instant Takeover**: Controlled tabs render a closed Shadow DOM overlay with a `1.5px` bottom-edge spectral/blue hairline glow, a compact status pill, and a tonal circular **Stop / Take over** button that detaches `chrome.debugger`, cancels in-flight MCP calls (`USER_TAKEOVER`), and aborts any active Side Panel `agy` turn simultaneously.
- **Side Panel Streaming Chat (`agy` stream-json)**: Open Chrome's Side Panel to chat across multiple warm turns using `agy --input-format stream-json --output-format stream-json`, share the active tab in one click, inspect color-coded tool badges, and resume saved Side Panel conversations.
- **Read-Only App Trajectory Viewer**: Browse recent Antigravity App trajectories directly in the Side Panel history drawer, clearly badged **Read-only** (CLI and App conversation stores are separate).

## Architecture

```text
Antigravity App ──(stdio)──▶ scripts/mcp-server.mjs (Shim #1) ─┐
                                                                ├─(Local IPC + Hub Secret)─▶ scripts/bridge-hub.mjs (Single Leader)
agy CLI (Side Panel) ─(stdio)─▶ scripts/mcp-server.mjs (Shim #2)┘                             │  127.0.0.1:18792 (HTTP + WS)
                                                                                              ├─ /ws/extension ◀──▶ Chromium MV3 SW
                                                                                              └─ /ws/sidepanel ◀──▶ Chromium Side Panel
                                                                                                    └─ scripts/agy-runner.mjs (stream-json)
```

All runtime scripts in `scripts/` use **Node.js v22 built-ins only** (zero third-party `npm` dependencies required at plugin install time).

## Install & Setup

### 1. Install the Antigravity Plugin

```bash
agy plugin install https://github.com/dreambel-tech/antigravity-browser
```

### 2. Build & Load the Chromium MV3 Extension

```bash
cd extension
npm install
npm run build
```

Then in Chromium (`chrome://extensions`, `brave://extensions`, `edge://extensions`):

1. Enable **Developer mode**.
2. Click **Load unpacked** and select `antigravity-browser/extension/dist`.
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
| `sidePanel` | Hosts the embedded streaming chat and conversation history UI |
| `tabGroups`, `tabs` | Creates/queries the isolated `Antigravity` Chrome Tab Group |
| `debugger` | Drives CDP `1.3` AXTree snapshots, input dispatch, screenshots, console, and network inspection strictly on grouped tabs |
| `scripting`, `activeTab` | Injects the closed Shadow DOM visual overlay into controlled tabs |
| `storage`, `alarms` | Persists the extension pairing token locally and runs a 1-minute bridge reconnect watchdog |
| `host_permissions` (`127.0.0.1:18792`, `http://*/*`, `https://*/*`) | Communicates with the local Bridge Hub and enables CDP/overlay attachment exclusively on HTTP(S) tabs shared into the `Antigravity` group (`TAB_NOT_IN_GROUP` + `isUrlAllowed` reject everything else) |

## Included MCP Tools (`browser-community_mcp`)

| Category | Tools |
| --- | --- |
| **Connection & Tabs** | `browser_status`, `browser_list_tabs`, `browser_request_access`, `browser_open_tab`, `browser_close_tab`, `browser_navigate` |
| **Inspection** | `browser_snapshot` (AXTree + `[eN]` refs), `browser_screenshot`, `browser_console_logs`, `browser_network_requests`, `browser_evaluate` |
| **Interaction** | `browser_click` (`ref` or `x, y`), `browser_hover`, `browser_type`, `browser_press_key`, `browser_select`, `browser_scroll`, `browser_wait` |

## Testing

```bash
node --test tests/*.test.mjs
cd extension && npm run typecheck && npm run build
agy plugin validate .
```

## Requirements

- [Google Antigravity](https://antigravity.google) (App, CLI, or IDE)
- [Node.js](https://nodejs.org) 22+ (zero runtime dependencies in `scripts/`)
- A Chromium-based browser supporting MV3 `sidePanel` and `tabGroups`

## Security

See [SECURITY.md](./SECURITY.md) for loopback binding, extension origin pinning, Tab Group isolation, Side Panel WebSocket security, blocked schemes/domains, prompt-injection boundaries, and vulnerability reporting.

## License & Legal Disclaimer

Licensed under the [MIT License](./LICENSE).

- **Trademarks**: "Google", "Antigravity", "Chrome", and "Chromium" are trademarks of Google LLC. All trademarks, service marks, and product names are the property of their respective owners.
- **No Affiliation**: This repository is an independent open-source project and is not affiliated with, endorsed by, sponsored by, or officially supported by Google LLC.
- **Icon**: The bundled `assets/logo.svg` is an original geometric icon created for this plugin under the MIT License.
- **Terms Compliance**: Designed to interact strictly through supported Antigravity interfaces (MCP, skills, rules, and official CLI headless mode) in accordance with the Google Antigravity Terms of Service.
