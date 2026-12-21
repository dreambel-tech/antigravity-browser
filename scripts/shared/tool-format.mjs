/**
 * Pure human-readable formatters for Chrome Use tool steps and handoff confirmations.
 * Zero third-party dependencies (Node.js built-ins only).
 */

import path from 'node:path';

/**
 * Formats a concise past-tense confirmation string for a completed Chrome Use tool.
 *
 * @param {string} tool
 * @param {Record<string, unknown>} [argsObj]
 * @param {unknown} [resultData]
 * @returns {string}
 */
export function formatCompletedBrowserAction(tool, argsObj = {}, resultData = null) {
  const args = argsObj && typeof argsObj === 'object' ? argsObj : {};
  const data =
    resultData && typeof resultData === 'object' && !Array.isArray(resultData)
      ? /** @type {Record<string, unknown>} */ (resultData)
      : {};
  const tryHost = (rawUrl) => {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
    try {
      return new URL(rawUrl.trim()).hostname.replace(/^www\./i, '');
    } catch {
      return '';
    }
  };
  const clip = (raw, maxLen = 48) => {
    const clean = String(raw ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return '';
    return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1).trimEnd()}…`;
  };

  const resolvedUrl =
    typeof data.url === 'string' && data.url.trim()
      ? data.url.trim()
      : typeof args.url === 'string' && args.url.trim()
        ? args.url.trim()
        : '';
  const host = tryHost(resolvedUrl);
  const title = clip(data.title ?? '', 44);

  switch (tool) {
    case 'browser_open_tab':
      return host ? `Opened ${host}` : title ? `Opened ${title}` : 'Opened tab';
    case 'browser_navigate':
      return host ? `Navigated to ${host}` : 'Navigated to page';
    case 'browser_request_access':
      return title
        ? `Shared "${title}"`
        : host
          ? `Shared tab on ${host}`
          : 'Shared browser tab';
    case 'browser_close_tab':
      return 'Closed tab';
    case 'browser_release_tab':
      return host ? `Left tab open on ${host}` : 'Released tab for user';
    case 'browser_configure_tab_group':
      return data.action === 'read'
        ? 'Checked tab group settings'
        : data.action === 'reset'
          ? 'Reset tab group prefix'
          : 'Updated tab group prefix';
    case 'browser_snapshot':
      return host ? `Read ${host}` : 'Read page structure';
    case 'browser_screenshot':
      return host ? `Captured ${host}` : 'Captured screenshot';
    case 'browser_click':
      return 'Clicked element';
    case 'browser_hover':
      return 'Hovered element';
    case 'browser_type':
      return 'Entered text';
    case 'browser_press_key': {
      const key = clip(args.key ?? '', 20);
      return key ? `Pressed ${key}` : 'Pressed key';
    }
    case 'browser_select':
      return 'Selected option';
    case 'browser_scroll':
      return 'Scrolled page';
    case 'browser_wait':
      return 'Finished waiting for page';
    case 'browser_console_logs':
      return 'Read console logs';
    case 'browser_network_requests':
      return 'Inspected network requests';
    case 'browser_evaluate':
      return 'Ran page check';
    default:
      return 'Completed browser action';
  }
}

/**
 * Formats an in-progress label for a `browser_*` MCP tool call.
 * @param {string} name
 * @param {unknown} argsObj
 * @returns {string | null}
 */
export function formatBrowserToolLabel(name, argsObj) {
  const args = argsObj && typeof argsObj === 'object' ? argsObj : {};
  const tryHost = (rawUrl) => {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
    try {
      return new URL(rawUrl.trim()).hostname;
    } catch {
      return '';
    }
  };

  switch (name) {
    case 'browser_status':
      return 'Checking bridge connection';
    case 'browser_list_tabs':
      return 'Listing shared tabs';
    case 'browser_request_access':
      return 'Requesting tab access';
    case 'browser_open_tab': {
      const host = tryHost(args.url);
      return host ? `Opening ${host}` : 'Opening tab';
    }
    case 'browser_close_tab':
      return 'Closing tab';
    case 'browser_release_tab':
      return 'Releasing tab';
    case 'browser_configure_tab_group':
      return 'Configuring tab group prefix';
    case 'browser_navigate': {
      const host = tryHost(args.url);
      return host ? `Navigating to ${host}` : 'Navigating';
    }
    case 'browser_snapshot':
      return 'Reading page structure';
    case 'browser_screenshot':
      return 'Capturing screenshot';
    case 'browser_click':
      return 'Clicking element';
    case 'browser_hover':
      return 'Hovering element';
    case 'browser_type':
      return 'Typing in field';
    case 'browser_press_key':
      return typeof args.key === 'string' && args.key.trim()
        ? `Pressing ${args.key.trim().slice(0, 24)}`
        : 'Pressing key';
    case 'browser_select':
      return 'Selecting option';
    case 'browser_scroll':
      return 'Scrolling page';
    case 'browser_wait':
      return 'Waiting for page';
    case 'browser_console_logs':
      return 'Reading console logs';
    case 'browser_network_requests':
      return 'Inspecting network requests';
    case 'browser_evaluate':
      return 'Inspecting page script';
    default:
      return null;
  }
}

/**
 * Formats an `agy` step_update tool invocation into a display step for the Side Panel.
 * @param {string} toolName
 * @param {unknown} rawToolInfo
 * @returns {{ ignore: true } | { ignore: false, name: string, label: string, info?: string }}
 */
export function formatToolStep(toolName, rawToolInfo) {
  const infoObj =
    rawToolInfo && typeof rawToolInfo === 'object' && !Array.isArray(rawToolInfo)
      ? rawToolInfo
      : null;
  const params =
    infoObj?.parameters && typeof infoObj.parameters === 'object'
      ? infoObj.parameters
      : infoObj ?? {};
  const rawStringInfo =
    typeof rawToolInfo === 'string' && rawToolInfo.trim()
      ? rawToolInfo.trim().slice(0, 120)
      : undefined;

  if (toolName === 'read_file' || toolName === 'view_file') {
    const targetPath = typeof params.Path === 'string'
      ? params.Path
      : typeof params.path === 'string'
        ? params.path
        : '';
    if (/[\\/]\.gemini[\\/]antigravity-cli[\\/]mcp[\\/].+\.json$/i.test(targetPath)) {
      return { ignore: true };
    }
    if (
      /[\\/]\.antigravity-browser[\\/]attachments[\\/]capture-/i.test(targetPath) ||
      /[\\/]attachments[\\/]capture-[^\\/]+\.(png|jpe?g|webp)$/i.test(targetPath)
    ) {
      return {
        ignore: false,
        name: toolName,
        label: 'Viewing captured region',
        info: path.basename(targetPath),
      };
    }
    const base = targetPath ? path.basename(targetPath) : '';
    return {
      ignore: false,
      name: toolName,
      label: base ? `Reading ${base}` : 'Reading file',
      info: base || rawStringInfo,
    };
  }

  if (toolName === 'call_mcp_tool') {
    const mcpTool =
      typeof params.ToolName === 'string' && params.ToolName.trim()
        ? params.ToolName.trim()
        : '';
    const mcpArgs =
      params.Arguments && typeof params.Arguments === 'object'
        ? params.Arguments
        : {};
    const browserLabel = mcpTool ? formatBrowserToolLabel(mcpTool, mcpArgs) : null;
    return {
      ignore: false,
      name: mcpTool || toolName,
      label: browserLabel ?? (mcpTool ? `Running ${mcpTool}` : 'Running tool'),
      info: rawStringInfo,
    };
  }

  if (toolName === 'run_command') {
    const summary =
      typeof params.toolSummary === 'string' && params.toolSummary.trim()
        ? params.toolSummary.trim().slice(0, 80)
        : '';
    return {
      ignore: false,
      name: toolName,
      label: summary || 'Running command',
      info: summary || rawStringInfo,
    };
  }

  if (toolName === 'search_web') {
    return {
      ignore: false,
      name: toolName,
      label: 'Searching web',
      info: rawStringInfo,
    };
  }

  const directBrowserLabel = formatBrowserToolLabel(toolName, params);
  if (directBrowserLabel) {
    return {
      ignore: false,
      name: toolName,
      label: directBrowserLabel,
      info: rawStringInfo,
    };
  }

  const sentence = String(toolName || 'tool')
    .replace(/_/g, ' ')
    .trim();
  const humanized = sentence
    ? `${sentence[0].toUpperCase()}${sentence.slice(1)}`
    : 'Running tool';
  return {
    ignore: false,
    name: toolName,
    label: humanized,
    info: rawStringInfo,
  };
}

/**
 * Updates the latest matching running tool step or appends a new step entry.
 * @param {Array<{ name: string, label?: string, info?: string, status: 'running' | 'done' | 'error' }>} tools
 * @param {{ name: string, label: string, info?: string }} formatted
 * @param {string} state
 */
export function upsertTurnTool(tools, formatted, state) {
  const infoStr = formatted.info;
  const status =
    state === 'ERROR'
      ? 'error'
      : state === 'DONE'
        ? 'done'
        : 'running';

  const existingIndex = tools.findLastIndex(
    (t) => t.name === formatted.name && t.status === 'running'
  );
  if (existingIndex >= 0) {
    tools[existingIndex] = {
      name: formatted.name,
      label: formatted.label,
      ...(infoStr ?? tools[existingIndex].info
        ? { info: infoStr ?? tools[existingIndex].info }
        : {}),
      status,
    };
    return;
  }

  tools.push({
    name: formatted.name,
    label: formatted.label,
    ...(infoStr ? { info: infoStr } : {}),
    status,
  });
}
