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
import { saveAppTitlesCache } from './shared/conversations.mjs';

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

function drainStdin(timeoutMs = 200) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve();
      return;
    }
    let settled = false;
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
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on('data', () => {});
    process.stdin.once('end', finish);
    process.stdin.once('error', finish);
    process.stdin.resume();
  });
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
  if (hookName) {
    await drainStdin();
  }
  try {
    await syncAppTitles({
      minIntervalMs: hookName === 'stop' ? 10_000 : 0,
    });
  } catch {
    // Hook must never fail or disrupt the agent loop.
  }

  if (hookName === 'stop') {
    process.stdout.write('{"decision":"allow"}\n');
  } else if (hookName === 'session-start') {
    process.stdout.write('{}\n');
  }
  process.exit(0);
}
