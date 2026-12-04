/**
 * MCP tool schemas for browser-community_mcp (16 v1 tools).
 * Zero third-party dependencies.
 */

export const MCP_TOOLS = [
  {
    name: 'browser_status',
    description:
      'Check whether the local Antigravity Browser Bridge Hub and paired Chromium extension are reachable and connected.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'browser_list_tabs',
    description:
      'List all tabs currently shared inside the Antigravity Chrome Tab Group (id, title, url, active state).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'browser_open_tab',
    description:
      'Open a new http/https URL in a tab automatically placed inside the isolated Antigravity Tab Group.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: {
          type: 'string',
          description: 'Target http:// or https:// URL to open.',
        },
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
    name: 'browser_navigate',
    description:
      'Navigate an existing shared tab inside the Antigravity Tab Group to an allowed http/https URL.',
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
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_snapshot',
    description:
      'Capture a structured accessibility tree snapshot of a shared tab with stable [eN] element references.',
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
          description: 'Optional maximum number of accessibility nodes to return.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_screenshot',
    description:
      'Capture a PNG screenshot of the visible viewport or full page of a shared tab.',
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
      'Click an element identified by its [eN] snapshot reference inside a shared tab.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'ref'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        ref: {
          type: 'string',
          description: 'Element reference from browser_snapshot (e.g., "e12").',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_type',
    description:
      'Type text into an input or editable element identified by its [eN] snapshot reference.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'ref', 'text'],
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chromium tab ID belonging to the Antigravity group.',
        },
        ref: {
          type: 'string',
          description: 'Element reference from browser_snapshot (e.g., "e4").',
        },
        text: {
          type: 'string',
          description: 'Text to enter into the element.',
        },
        clear: {
          type: 'boolean',
          description: 'Clear existing field value before typing.',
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
          description: 'DOM key name (e.g., "Enter", "Escape", "Tab", "ArrowDown").',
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
      'Scroll the viewport or a referenced container element inside a shared tab.',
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
          description: 'Optional scroll distance in pixels.',
        },
        ref: {
          type: 'string',
          description: 'Optional [eN] element reference to scroll into view or within.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_wait',
    description:
      'Wait until matching text or a CSS selector appears on a shared tab, up to timeoutMs.',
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
        selector: {
          type: 'string',
          description: 'CSS selector to wait for.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 100,
          maximum: 30000,
          description: 'Maximum wait duration in milliseconds (default 5000).',
        },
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
