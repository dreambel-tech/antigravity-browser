#!/usr/bin/env node
/**
 * Syncs Antigravity App conversation display titles from local
 * `ConversationService/ListConversations` into `<stateDir>/app-titles.json`
 * (display metadata only — never writes secrets or tokens).
 *
 * Intended to run via `hooks.json` (`SessionStart` / `Stop`) or manually.
 * Zero third-party dependencies (Node.js built-ins only).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHubStatePath } from './shared/constants.mjs';
import { loadAppTitlesCache, saveAppTitlesCache } from './shared/conversations.mjs';

const VALID_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

/**
 * Queries local `ConversationService/ListConversations` and writes sanitized
 * display titles to `<stateDir>/app-titles.json`.
 *
 * @param {{
 *   stateDir?: string,
 *   lsAddress?: string | null,
 *   csrfToken?: string | null,
 *   fetchImpl?: typeof fetch,
 *   minIntervalMs?: number,
 * }} [options]
 * @returns {Promise<{ synced: boolean, skipped?: boolean, count?: number }>}
 */
export async function syncAppTitles({
  stateDir = path.dirname(getHubStatePath()),
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || null,
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || null,
  fetchImpl = globalThis.fetch,
  minIntervalMs = 0,
} = {}) {
  const cachePath = path.join(stateDir, 'app-titles.json');
  if (minIntervalMs > 0 && fs.existsSync(cachePath)) {
    try {
      const stat = fs.statSync(cachePath);
      if (Date.now() - stat.mtimeMs < minIntervalMs) {
        return { synced: false, skipped: true };
      }
    } catch {
      // Proceed with sync if stat fails.
    }
  }

  if (
    typeof lsAddress !== 'string' ||
    !lsAddress.trim() ||
    typeof csrfToken !== 'string' ||
    !csrfToken.trim() ||
    typeof fetchImpl !== 'function'
  ) {
    return { synced: false };
  }

  /** @type {Record<string, { title?: string, summary?: string, archived?: boolean, updateTime?: string }>} */
  const conversationsMap = {};
  let pageToken = '';
  const maxPages = 10;

  for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
    const body = pageToken
      ? { pageSize: 100, includeArchived: true, pageToken }
      : { pageSize: 100, includeArchived: true };
    const response = await fetchImpl(
      `http://${lsAddress.trim()}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken.trim(),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(4500),
      }
    );

    if (!response?.ok) {
      if (pageIdx === 0) {
        return { synced: false };
      }
      break;
    }

    const data = await response.json();
    if (!data || !Array.isArray(data.conversations)) {
      if (pageIdx === 0) {
        return { synced: false };
      }
      break;
    }

    for (const conv of data.conversations) {
      const id = typeof conv?.id === 'string' ? conv.id.trim() : '';
      if (!id || !VALID_ID_RE.test(id)) {
        continue;
      }
      const title = String(conv?.annotations?.title ?? '').trim();
      const summary = String(conv?.state?.summary ?? '').trim();
      const archived = conv?.annotations?.archived === true;
      const updateTime =
        typeof conv?.state?.updateTime === 'string' && conv.state.updateTime.trim()
          ? conv.state.updateTime.trim()
          : undefined;

      conversationsMap[id] = {
        ...(title ? { title } : {}),
        ...(summary ? { summary } : {}),
        ...(archived ? { archived: true } : {}),
        ...(updateTime ? { updateTime } : {}),
      };
    }

    const nextToken =
      typeof data.nextPageToken === 'string' ? data.nextPageToken.trim() : '';
    if (!nextToken) {
      break;
    }
    pageToken = nextToken;
  }

  saveAppTitlesCache(stateDir, conversationsMap);
  return { synced: true, count: Object.keys(conversationsMap).length };
}

function readHookStdinJson(timeoutMs = 200) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve(null);
      return;
    }
    let settled = false;
    let raw = '';
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      process.stdin.removeAllListeners('error');
      process.stdin.pause();
      if (typeof process.stdin.unref === 'function') {
        process.stdin.unref();
      }
      const trimmed = raw.trim();
      if (!trimmed) {
        resolve(null);
        return;
      }
      try {
        const parsed = JSON.parse(trimmed);
        resolve(parsed && typeof parsed === 'object' ? parsed : null);
      } catch {
        resolve(null);
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      if (raw.length < 65_536) {
        raw += chunk;
      }
    });
    process.stdin.once('end', finish);
    process.stdin.once('error', finish);
    process.stdin.resume();
  });
}

function unwrapJsonString(raw) {
  if (typeof raw !== 'string') {
    return '';
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        return parsed.trim();
      }
    } catch {
      // Keep trimmed raw string.
    }
  }
  return trimmed;
}

export function extractBrowserHookCall(payload) {
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const conversationId =
    typeof payload.conversationId === 'string' && VALID_ID_RE.test(payload.conversationId.trim())
      ? payload.conversationId.trim()
      : null;
  const toolCall =
    payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : null;
  const toolName = typeof toolCall?.name === 'string' ? toolCall.name.trim() : '';
  const args =
    toolCall?.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
      ? toolCall.args
      : {};

  let browserTool = null;
  let browserArgs = args;
  if (toolName === 'call_mcp_tool') {
    if (unwrapJsonString(args.ServerName) !== 'browser-community_mcp') {
      return null;
    }
    browserTool = unwrapJsonString(args.ToolName) || null;
    if (args.Arguments && typeof args.Arguments === 'object' && !Array.isArray(args.Arguments)) {
      browserArgs = args.Arguments;
    } else if (typeof args.Arguments === 'string' && args.Arguments.trim()) {
      try {
        const parsed = JSON.parse(args.Arguments);
        browserArgs =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        browserArgs = {};
      }
    } else {
      browserArgs = {};
    }
  } else if (toolName.startsWith('browser_')) {
    browserTool = toolName;
  } else {
    return null;
  }

  if (!browserTool) {
    return null;
  }
  return {
    conversationId,
    tool: browserTool,
    url: typeof browserArgs.url === 'string' ? browserArgs.url.trim() : null,
    tabId:
      typeof browserArgs.tabId === 'number' &&
      Number.isInteger(browserArgs.tabId) &&
      browserArgs.tabId > 0
        ? browserArgs.tabId
        : null,
  };
}

export async function notifyBridgeHubSessionStop({
  hubFilePath = getHubStatePath(),
  conversationId,
  terminationReason = '',
  continuationActive = false,
  fullyIdle = true,
  fetchImpl = globalThis.fetch,
}) {
  const cleanConvId =
    typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!cleanConvId || !VALID_ID_RE.test(cleanConvId) || typeof fetchImpl !== 'function') {
    return null;
  }
  try {
    if (!fs.existsSync(hubFilePath)) {
      return null;
    }
    const hub = JSON.parse(fs.readFileSync(hubFilePath, 'utf8'));
    if (
      !hub ||
      typeof hub.host !== 'string' ||
      typeof hub.port !== 'number' ||
      typeof hub.hubSecret !== 'string'
    ) {
      return null;
    }
    const response = await fetchImpl(`http://${hub.host}:${hub.port}/ipc/session-stop`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Antigravity-Hub-Secret': hub.hubSecret,
      },
      body: JSON.stringify({
        conversationId: cleanConvId,
        terminationReason:
          typeof terminationReason === 'string' ? terminationReason.trim() : '',
        continuationActive: continuationActive === true,
        fullyIdle: fullyIdle !== false,
      }),
      signal: AbortSignal.timeout(1000),
    });
    if (!response?.ok) {
      return null;
    }
    const data = await response.json();
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

async function notifyBridgeHubCaller({
  hubFilePath = getHubStatePath(),
  conversationId,
  tool,
  url = null,
  tabId = null,
  title = null,
  fetchImpl = globalThis.fetch,
}) {
  if (!conversationId || !tool || typeof fetchImpl !== 'function') {
    return;
  }
  try {
    if (!fs.existsSync(hubFilePath)) {
      return;
    }
    const hub = JSON.parse(fs.readFileSync(hubFilePath, 'utf8'));
    if (
      !hub ||
      typeof hub.host !== 'string' ||
      typeof hub.port !== 'number' ||
      typeof hub.hubSecret !== 'string'
    ) {
      return;
    }
    await fetchImpl(`http://${hub.host}:${hub.port}/ipc/hook-caller`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Antigravity-Hub-Secret': hub.hubSecret,
      },
      body: JSON.stringify({
        conversationId,
        tool,
        ...(url ? { url } : {}),
        ...(tabId !== null ? { tabId } : {}),
        ...(title ? { title } : {}),
      }),
      signal: AbortSignal.timeout(300),
    });
  } catch {
    // Best-effort hint only — never block or fail the hook.
  }
}

function parseHookFlag(argv) {
  const idx = argv.indexOf('--hook');
  if (idx >= 0 && typeof argv[idx + 1] === 'string') {
    return argv[idx + 1].trim().toLowerCase();
  }
  return '';
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isMain) {
  const hookName = parseHookFlag(process.argv.slice(2));
  const stdinPayload = hookName ? await readHookStdinJson() : null;
  try {
    if (hookName === 'pre-tool-use') {
      const browserCall = extractBrowserHookCall(stdinPayload);
      if (browserCall) {
        const stateDir = path.dirname(getHubStatePath());
        let cache = loadAppTitlesCache(stateDir);
        const hasTitle = Boolean(
          browserCall.conversationId &&
            typeof cache[browserCall.conversationId]?.title === 'string' &&
            cache[browserCall.conversationId].title.trim()
        );
        if (!hasTitle) {
          await syncAppTitles({ stateDir, minIntervalMs: 5_000 });
          cache = loadAppTitlesCache(stateDir);
        }
        const cachedTitle = browserCall.conversationId
          ? String(cache[browserCall.conversationId]?.title ?? '').trim() || null
          : null;
        await notifyBridgeHubCaller({
          conversationId: browserCall.conversationId,
          tool: browserCall.tool,
          url: browserCall.url,
          tabId: browserCall.tabId,
          title: cachedTitle,
        });
      }
    } else if (hookName === 'stop') {
      await syncAppTitles({
        minIntervalMs: 10_000,
      });
      const stopConvId =
        typeof stdinPayload?.conversationId === 'string' &&
        VALID_ID_RE.test(stdinPayload.conversationId.trim())
          ? stdinPayload.conversationId.trim()
          : null;
      if (stopConvId) {
        const stopRes = await notifyBridgeHubSessionStop({
          conversationId: stopConvId,
          terminationReason:
            typeof stdinPayload?.terminationReason === 'string'
              ? stdinPayload.terminationReason.trim()
              : '',
          continuationActive: stdinPayload?.continuationActive === true,
          fullyIdle: stdinPayload?.fullyIdle !== false,
        });
        if (
          stopRes?.shouldPromptCleanup === true &&
          Array.isArray(stopRes.remainingTempTabs) &&
          stopRes.remainingTempTabs.length > 0
        ) {
          const tabLines = stopRes.remainingTempTabs
            .map((tab) => {
              const desc = tab.url || tab.title || 'untitled tab';
              return `- tabId ${tab.tabId}: ${desc}`;
            })
            .join('\n');
          const reason = [
            'You still have temporary background browser tab(s) open in your Antigravity Tab Group:',
            tabLines,
            'Close finished tabs with browser_close_tab now. If a tab genuinely requires user action (CAPTCHA, login/2FA, pre-filled draft, or a page the user asked to keep open), leave it open and call browser_release_tab on it instead, then finish.',
          ].join('\n');
          process.stdout.write(`${JSON.stringify({ decision: 'continue', reason })}\n`);
          process.exit(0);
        }
      }
    } else {
      await syncAppTitles({
        minIntervalMs: 0,
      });
    }
  } catch {
    // Hook must never fail or disrupt the agent loop.
  }

  if (hookName === 'stop' || hookName === 'pre-tool-use') {
    process.stdout.write('{"decision":"allow"}\n');
  } else if (hookName === 'session-start') {
    process.stdout.write('{}\n');
  }
  process.exit(0);
}
