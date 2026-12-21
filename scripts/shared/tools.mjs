/**
 * MCP tool schemas for browser-community_mcp (20 tools).
 * Zero third-party dependencies.
 */

const SESSION_PARAM_SCHEMA = {
  type: 'string',
  maxLength: 48,
  description:
    'Optional short session or agent label (e.g., "research", "checkout-qa") to isolate tabs, colored Tab Groups, and Side Panel handoffs when multiple agents or /swarm workers run in parallel.',
};

const OPTIONAL_SNAPSHOT_PARAMS = {
  includeSnapshot: {
    type: 'boolean',
    description:
      'When true, immediately capture and return an accessibility snapshot with fresh [eN] refs in the same response to avoid an extra browser_snapshot round-trip.',
  },
  interactiveOnly: {
    type: 'boolean',
    description:
      'Used with includeSnapshot: true to return only interactive, editable, focusable, and landmark nodes.',
  },
  maxNodes: {
    type: 'integer',
    minimum: 1,
    maximum: 2000,
    description:
      'Used with includeSnapshot: true to cap returned accessibility nodes (default 400).',
  },
};

export const MCP_TOOLS = [
  {
    name: 'browser_status',
    description:
      'Check whether the local Antigravity Browser Bridge Hub and paired Chromium extension are reachable and connected.',
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_PARAM_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_list_tabs',
    description:
      'List tabs accessible to this session inside managed Antigravity Chrome Tab Groups across all open windows (tabs owned by this session plus unowned manually shared tabs, with group color and owner metadata).',
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_PARAM_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_request_access',
    description:
      'Ask the user in Chromium for explicit permission to share their active HTTP(S) tab into this session’s Antigravity Tab Group. When multiple Chromium windows are open, prompts in candidate windows so the user can confirm which window to share. Never exposes unshared tab details unless the user approves.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          maxLength: 200,
          description:
            'Optional short explanation shown in the Allow/Deny prompt inside Chromium.',
        },
        windowId: {
          type: 'integer',
          minimum: 1,
          description:
            'Optional Chromium window ID when targeting a specific already-known window.',
        },
        session: SESSION_PARAM_SCHEMA,
        timeoutMs: {
          type: 'integer',
          minimum: 5000,
          maximum: 120000,
          description:
            'Maximum time in milliseconds to wait for the user decision (default 120000).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_open_tab',
    description:
      'Open a new http/https URL in a background tab automatically placed inside this session’s isolated Antigravity Tab Group without ever stealing browser focus, and wait for initial load. When multiple Chromium windows are open without an unambiguous target group, asks the user in Chromium to confirm the target window first. Close temporary background tabs with browser_close_tab once finished unless intentionally kept open.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: {
          type: 'string',
          description: 'Target http:// or https:// URL to open.',
        },
        keepOpen: {
          type: 'boolean',
          description:
            'Keep this tab open in the background for the user after the task finishes (e.g., user asked to open or prepare the page, or a draft/login needs user action). Defaults to false for temporary background tabs.',
        },
        windowId: {
          type: 'integer',
          minimum: 1,
          description:
            'Optional Chromium window ID in which to open the tab (e.g. from browser_list_tabs).',
        },
        session: SESSION_PARAM_SCHEMA,
        waitForLoad: {
          type: 'boolean',
          description: 'Wait for the page to finish loading before returning (default true).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 500,
          maximum: 30000,
          description: 'Maximum load wait timeout in milliseconds (default 12000).',
        },
        ...OPTIONAL_SNAPSHOT_PARAMS,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_close_tab',
    description: 'Close a shared tab inside the Antigravity Tab Group by tabId.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_release_tab',
    description:
      'Release agent control over a shared tab quietly without closing it or stealing browser focus: detaches the debugger, hides the in-page overlay, restores audio, optionally ungroups it from the Antigravity Tab Group into a normal tab (default true), and marks it intentionally kept open for the user (e.g., CAPTCHA, login/2FA, pre-filled draft, prepared page, or user-shared tab from browser_request_access).',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        ungroup: {
          type: 'boolean',
          description:
            'Remove the tab from the Antigravity Tab Group without closing it or focusing it (default true). Set false to keep it grouped while marking it kept open for the user.',
        },
        reason: {
          type: 'string',
          maxLength: 200,
          description:
            'Optional short explanation of why the tab is being left open for the user.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_configure_tab_group',
    description:
      'Inspect or configure the Chrome Tab Group prefix and label style. Use scope: "temporary" (default) to override the prefix for this agent session only without changing the user’s saved default. Use scope: "permanent" to update the user’s saved default prefix/format (requires the user to enable "Temp & perm" under Settings → Tab Groups and explicit user confirmation unless already requested). Omit prefix, format, and reset to inspect current settings and policy.',
    inputSchema: {
      type: 'object',
      properties: {
        prefix: {
          type: 'string',
          maxLength: 16,
          description:
            'Custom Chrome Tab Group prefix (e.g., "Antigravity", "AGY", "QA", "AI"), or "" (empty string) for no prefix.',
        },
        format: {
          type: 'string',
          enum: ['prefix_dot', 'label_prefix'],
          description:
            'Optional placement style for labeled tab groups: "prefix_dot" ("Prefix • Label") or "label_prefix" ("Label (Prefix)").',
        },
        scope: {
          type: 'string',
          enum: ['temporary', 'permanent'],
          description:
            'Apply only to this agent session ("temporary", default) or update the saved extension default ("permanent").',
        },
        reset: {
          type: 'boolean',
          description:
            'When true with scope "temporary", clears this session’s temporary override back to the saved default. When true with scope "permanent", resets the saved prefix and format to defaults ("Antigravity", "prefix_dot").',
        },
        session: SESSION_PARAM_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_navigate',
    description:
      'Navigate an existing shared tab inside the Antigravity Tab Group to an allowed http/https URL and wait for page load by default.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'url'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        url: {
          type: 'string',
          description: 'Target http:// or https:// URL.',
        },
        waitForLoad: {
          type: 'boolean',
          description: 'Wait for the page to finish loading before returning (default true).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 500,
          maximum: 30000,
          description: 'Maximum load wait timeout in milliseconds (default 15000).',
        },
        ...OPTIONAL_SNAPSHOT_PARAMS,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_snapshot',
    description:
      'Capture a structured accessibility tree snapshot of a shared tab with stable [eN] element references, ARIA states, and viewport metadata.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        maxNodes: {
          type: 'integer',
          minimum: 1,
          maximum: 2000,
          description: 'Optional maximum number of accessibility nodes to return (default 400).',
        },
        interactiveOnly: {
          type: 'boolean',
          description:
            'When true, prioritize interactive, editable, focusable, and landmark nodes.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_screenshot',
    description:
      'Capture a PNG screenshot of the visible viewport (normalized to 1x CSS pixel coordinates matching browser_click/browser_hover) or full scrollable page of a shared tab.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        fullPage: {
          type: 'boolean',
          description: 'Capture full scrollable document height when true.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_click',
    description:
      'Click an element identified by its [eN] snapshot reference or by CSS viewport coordinates (x, y) inside a shared tab.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        ref: {
          type: 'string',
          description: 'Element reference from browser_snapshot (e.g., "e12").',
        },
        x: {
          type: 'number',
          minimum: 0,
          description:
            'CSS viewport X coordinate in pixels (used when ref is omitted, matches viewport browser_screenshot coordinates).',
        },
        y: {
          type: 'number',
          minimum: 0,
          description:
            'CSS viewport Y coordinate in pixels (used when ref is omitted, matches viewport browser_screenshot coordinates).',
        },
        button: {
          type: 'string',
          enum: ['left', 'right', 'middle'],
          description: 'Mouse button to click (default "left").',
        },
        clickCount: {
          type: 'integer',
          minimum: 1,
          maximum: 3,
          description: 'Number of consecutive clicks (e.g., 2 for double-click, default 1).',
        },
        modifiers: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['Alt', 'Control', 'Meta', 'Shift'],
          },
          description: 'Optional modifier keys held during the click.',
        },
        ...OPTIONAL_SNAPSHOT_PARAMS,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_hover',
    description:
      'Move the mouse cursor over an element identified by its [eN] snapshot reference or by CSS viewport coordinates (x, y) to trigger hover menus, tooltips, or action controls.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        ref: {
          type: 'string',
          description: 'Element reference from browser_snapshot (e.g., "e12").',
        },
        x: {
          type: 'number',
          minimum: 0,
          description: 'CSS viewport X coordinate in pixels (used when ref is omitted).',
        },
        y: {
          type: 'number',
          minimum: 0,
          description: 'CSS viewport Y coordinate in pixels (used when ref is omitted).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_type',
    description:
      'Type text into an input, textarea, or rich-text contenteditable editor (Lexical, Draft.js, ProseMirror, Slate) identified by [eN] ref, viewport coordinates (x, y), or the currently focused element.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'text'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        ref: {
          type: 'string',
          description: 'Optional element reference from browser_snapshot (e.g., "e4").',
        },
        x: {
          type: 'number',
          minimum: 0,
          description: 'Optional CSS viewport X coordinate to click before typing.',
        },
        y: {
          type: 'number',
          minimum: 0,
          description: 'Optional CSS viewport Y coordinate to click before typing.',
        },
        text: {
          type: 'string',
          description:
            'Text to enter into the element. Embedded newlines are typed safely with Shift+Enter to avoid premature chat submission.',
        },
        clear: {
          type: 'boolean',
          description:
            'Clear existing field content safely using real selection + Backspace before typing.',
        },
        submit: {
          type: 'boolean',
          description: 'Press Enter after typing when true.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_press_key',
    description:
      'Dispatch a keyboard key press (optionally with modifiers) to a shared tab.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'key'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        key: {
          type: 'string',
          description: 'DOM key name (e.g., "Enter", "Escape", "Tab", "Backspace", "ArrowDown", "a").',
        },
        modifiers: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['Alt', 'Control', 'Meta', 'Shift'],
          },
          description: 'Optional modifier keys held during the key press.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_select',
    description:
      'Select an option value on a <select> element identified by its [eN] snapshot reference.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'ref', 'value'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        ref: {
          type: 'string',
          description: 'Select element reference from browser_snapshot.',
        },
        value: {
          type: 'string',
          description: 'Option value or visible label to select.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_scroll',
    description:
      'Scroll the viewport or an internal scrollable container (modal, side panel, drawer, feed, or table) targeted by [eN] ref (or viewport coordinates) inside a shared tab.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'direction'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        direction: {
          type: 'string',
          enum: ['up', 'down', 'left', 'right'],
          description: 'Scroll direction.',
        },
        amount: {
          type: 'integer',
          minimum: 1,
          maximum: 10000,
          description: 'Optional scroll distance in pixels (default 480).',
        },
        ref: {
          type: 'string',
          description:
            'Optional [eN] element reference (from browser_snapshot) to target an internal scrollable container—such as a modal, side panel, feed, or table—or an element inside it without guessing (x, y) coordinates.',
        },
        x: {
          type: 'number',
          minimum: 0,
          description: 'Optional CSS viewport X coordinate for wheel scroll target.',
        },
        y: {
          type: 'number',
          minimum: 0,
          description: 'Optional CSS viewport Y coordinate for wheel scroll target.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_wait',
    description:
      'Wait until matching text, missing text, a CSS selector, or a URL substring condition is satisfied on a shared tab, up to timeoutMs.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        text: {
          type: 'string',
          description: 'Visible text substring to wait for.',
        },
        textGone: {
          type: 'string',
          description: 'Visible text substring that must disappear.',
        },
        selector: {
          type: 'string',
          description: 'CSS selector to wait for.',
        },
        urlIncludes: {
          type: 'string',
          description: 'URL substring to wait for.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 100,
          maximum: 30000,
          description: 'Maximum wait duration in milliseconds (default 5000).',
        },
        ...OPTIONAL_SNAPSHOT_PARAMS,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_console_logs',
    description:
      'Read recent console messages recorded on a shared tab inside the Antigravity Tab Group.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        level: {
          type: 'string',
          enum: ['all', 'log', 'info', 'warn', 'error'],
          description: 'Optional console severity filter.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum number of log entries to return.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_network_requests',
    description:
      'Inspect recent HTTP network requests and status codes captured on a shared tab.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        failedOnly: {
          type: 'boolean',
          description: 'Return only failed requests or 4xx/5xx responses when true.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum number of network entries to return.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_evaluate',
    description:
      'Evaluate a read-only JavaScript expression in a shared tab and return serialized JSON output wrapped as untrusted content.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'expression'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        expression: {
          type: 'string',
          description: 'JavaScript expression to evaluate in the page context.',
        },
      },
      additionalProperties: false,
    },
  },
];

export const TOOL_NAMES = new Set(MCP_TOOLS.map((tool) => tool.name));
