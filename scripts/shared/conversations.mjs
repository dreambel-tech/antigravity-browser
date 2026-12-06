/**
 * Local conversation persistence for Side Panel CLI sessions and safe read-only
 * inspection of Antigravity App trajectories.
 *
 * Zero third-party dependencies (Node.js built-ins only).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_SAVED_CONVERSATIONS = 50;
const MAX_MESSAGES_PER_CONVERSATION = 200;
const MAX_PREVIEW_CHARS = 80;
const MAX_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const VALID_CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

/**
 * Validates that a conversation ID contains only safe identifier characters.
 * @param {unknown} conversationId
 * @returns {boolean}
 */
export function isValidConversationId(conversationId) {
  return (
    typeof conversationId === 'string' &&
    VALID_CONVERSATION_ID_RE.test(conversationId)
  );
}

/**
 * Normalizes whitespace and truncates a label or preview string safely.
 * @param {unknown} text
 * @param {number} [maxLen]
 * @returns {string}
 */
function summarizeText(text, maxLen = MAX_PREVIEW_CHARS) {
  const clean = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) {
    return clean;
  }
  return `${clean.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * Strips `<USER_REQUEST>...</USER_REQUEST>` and trailing `<ADDITIONAL_METADATA>` blocks
 * from App transcript user entries.
 * @param {unknown} rawContent
 * @returns {string}
 */
export function cleanAppUserContent(rawContent) {
  const text = String(rawContent ?? '').trim();
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  const extracted = match ? match[1] : text;
  return extracted
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .trim();
}

function getConversationsFilePath(stateDir) {
  return path.join(stateDir, 'conversations.json');
}

function getAppTitlesCachePath(stateDir) {
  return path.join(stateDir, 'app-titles.json');
}

/**
 * Loads cached Antigravity App conversation titles (`<stateDir>/app-titles.json`).
 * Returns `{}` when missing or malformed.
 *
 * @param {string | null | undefined} stateDir
 * @returns {Record<string, { title?: string, summary?: string, archived?: boolean, updateTime?: string }>}
 */
export function loadAppTitlesCache(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    return {};
  }
  const filePath = getAppTitlesCachePath(stateDir);
  try {
    if (!fs.existsSync(filePath)) {
      return {};
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const map = parsed?.conversations;
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      return {};
    }
    return map;
  } catch {
    return {};
  }
}

/**
 * Persists cached Antigravity App conversation titles atomically (`0o600`, zero secrets).
 *
 * @param {string} stateDir
 * @param {Record<string, { title?: string, summary?: string, archived?: boolean, updateTime?: string }>} conversationsMap
 */
export function saveAppTitlesCache(stateDir, conversationsMap) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new Error('stateDir is required.');
  }
  const safeMap =
    conversationsMap && typeof conversationsMap === 'object' && !Array.isArray(conversationsMap)
      ? conversationsMap
      : {};
  const payload = {
    updatedAt: new Date().toISOString(),
    conversations: safeMap,
  };
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const filePath = getAppTitlesCachePath(stateDir);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
  return payload;
}

function getDefaultAppBrainDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

/**
 * Validates that a saved or requested conversation entry is well-formed.
 * @param {unknown} raw
 * @returns {boolean}
 */
function isValidSavedConversation(raw) {
  return Boolean(
    raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      typeof raw.id === 'string' &&
      raw.id.trim().length > 0 &&
      Array.isArray(raw.messages)
  );
}

/**
 * Loads saved Side Panel CLI conversations from `<stateDir>/conversations.json`.
 * @param {string} stateDir
 * @returns {Array<{
 *   id: string,
 *   title: string,
 *   source: 'cli',
 *   readOnly: false,
 *   updatedAt: string,
 *   preview: string,
 *   messages: Array<Record<string, unknown>>
 * }>}
 */
export function loadSidePanelConversations(stateDir) {
  const filePath = getConversationsFilePath(stateDir);
  try {
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter(isValidSavedConversation)
      .map((item) => ({
        id: item.id,
        title: typeof item.title === 'string' && item.title.trim() ? item.title : 'Untitled chat',
        source: 'cli',
        readOnly: false,
        updatedAt:
          typeof item.updatedAt === 'string'
            ? item.updatedAt
            : new Date(0).toISOString(),
        preview: typeof item.preview === 'string' ? item.preview : '',
        messages: item.messages.slice(-MAX_MESSAGES_PER_CONVERSATION),
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch {
    return [];
  }
}

function writeSidePanelConversationsFile(stateDir, conversations) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const filePath = getConversationsFilePath(stateDir);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(conversations, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Upserts a Side Panel CLI conversation in `<stateDir>/conversations.json` (mode 0600).
 * @param {string} stateDir
 * @param {{
 *   id: string,
 *   title?: string,
 *   updatedAt?: string,
 *   preview?: string,
 *   messages: Array<Record<string, unknown>>,
 * }} conversation
 */
export function saveSidePanelConversation(stateDir, conversation) {
  if (!conversation || typeof conversation.id !== 'string' || !conversation.id.trim()) {
    throw new Error('Conversation id is required.');
  }
  const existing = loadSidePanelConversations(stateDir);
  const filtered = existing.filter((entry) => entry.id !== conversation.id);
  const messages = Array.isArray(conversation.messages)
    ? conversation.messages.slice(-MAX_MESSAGES_PER_CONVERSATION)
    : [];
  const firstUser = messages.find((m) => m?.role === 'user');
  const lastMsg = messages.at(-1);

  const normalized = {
    id: conversation.id.trim(),
    title:
      typeof conversation.title === 'string' && conversation.title.trim()
        ? summarizeText(conversation.title, 60)
        : summarizeText(firstUser?.content || 'New browser chat', 60) || 'New browser chat',
    source: 'cli',
    readOnly: false,
    updatedAt:
      typeof conversation.updatedAt === 'string' && conversation.updatedAt.trim()
        ? conversation.updatedAt
        : new Date().toISOString(),
    preview:
      typeof conversation.preview === 'string' && conversation.preview.trim()
        ? summarizeText(conversation.preview)
        : summarizeText(lastMsg?.content || firstUser?.content || ''),
    messages,
  };

  const nextList = [normalized, ...filtered]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, MAX_SAVED_CONVERSATIONS);

  writeSidePanelConversationsFile(stateDir, nextList);
  return normalized;
}

/**
 * Deletes one or more Side Panel CLI conversations from `<stateDir>/conversations.json` atomically.
 * Ignores invalid or non-existent IDs and never modifies Antigravity App transcripts.
 * Returns the list of IDs that were deleted.
 *
 * @param {string} stateDir
 * @param {string[]} ids
 * @returns {string[]}
 */
export function deleteSidePanelConversations(stateDir, ids) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new Error('stateDir is required.');
  }
  if (!Array.isArray(ids) || ids.length === 0) {
    return [];
  }

  const requestedIds = new Set();
  for (const rawId of ids) {
    if (isValidConversationId(rawId)) {
      requestedIds.add(rawId);
    }
  }
  if (requestedIds.size === 0) {
    return [];
  }

  const existing = loadSidePanelConversations(stateDir);
  if (existing.length === 0) {
    return [];
  }

  const deletedIds = [];
  const remaining = [];
  for (const entry of existing) {
    if (requestedIds.has(entry.id)) {
      deletedIds.push(entry.id);
    } else {
      remaining.push(entry);
    }
  }

  if (deletedIds.length === 0) {
    return [];
  }

  writeSidePanelConversationsFile(stateDir, remaining);
  return deletedIds;
}

/**
 * Returns a single saved Side Panel conversation by ID, or null if not found.
 * @param {string} stateDir
 * @param {string} conversationId
 */
export function getSidePanelConversation(stateDir, conversationId) {
  if (typeof conversationId !== 'string' || !conversationId.trim()) {
    return null;
  }
  const conversations = loadSidePanelConversations(stateDir);
  return conversations.find((entry) => entry.id === conversationId.trim()) ?? null;
}

/**
 * Reads up to `maxBytes` from the end of a file as UTF-8, dropping any partial
 * leading line when reading a slice from mid-file.
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {string}
 */
function readTailUtf8(filePath, maxBytes) {
  const stats = fs.statSync(filePath);
  if (stats.size <= maxBytes) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const start = stats.size - maxBytes;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, start);
    const slice = buffer.subarray(0, bytesRead).toString('utf8');
    const firstNewline = slice.indexOf('\n');
    return firstNewline >= 0 ? slice.slice(firstNewline + 1) : slice;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Resolves and verifies a readable App `transcript.jsonl` path without traversal.
 * @param {string} conversationId
 * @param {string} appBrainDir
 * @returns {string | null}
 */
function resolveAppTranscriptPath(conversationId, appBrainDir) {
  if (
    typeof conversationId !== 'string' ||
    !VALID_CONVERSATION_ID_RE.test(conversationId)
  ) {
    return null;
  }

  const resolvedBase = path.resolve(appBrainDir);
  const transcriptPath = path.resolve(
    resolvedBase,
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  if (!transcriptPath.startsWith(`${resolvedBase}${path.sep}`)) {
    return null;
  }

  return fs.existsSync(transcriptPath) ? transcriptPath : null;
}

/**
 * Checks whether a conversation ID has a readable App transcript file.
 * @param {string} conversationId
 * @param {string} appBrainDir
 * @returns {boolean}
 */
function hasAppTranscript(conversationId, appBrainDir) {
  return resolveAppTranscriptPath(conversationId, appBrainDir) !== null;
}

function extractCleanFallbackTitle(cleanedContent) {
  const lines = String(cleanedContent ?? '').split(/\r?\n/);
  for (const rawLine of lines) {
    let line = rawLine
      .replace(/^\s*>+\s*/g, '')
      .replace(/^\s*#+\s*/g, '')
      .replace(/^\s*(?:[-*•]\s+|\d+[.)]\s+)/g, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    if (!line) {
      continue;
    }
    if (
      /^(?:objectifs?|contexte?|goals?|summary|r[ée]sum[ée]|[ée]tat|status|t[âa]ches?|tasks?|brief|prompt|notes?|introduction|intro)$/i.test(
        line
      )
    ) {
      continue;
    }
    line = line
      .replace(
        /^(?:reprise\s+de\s+session|session\s+relay|relay\s+brief|brief\s+de\s+relais|handoff)(?:\s*\([^)]*\))?\s*[:\-—–]?\s*/i,
        ''
      )
      .trim();
    if (line) {
      return summarizeText(line, 60);
    }
  }
  return summarizeText(cleanedContent, 60);
}

/**
 * Extracts a fallback display title from the first USER_INPUT entry in a transcript.
 * @param {string} transcriptPath
 * @returns {string | null}
 */
function readFirstUserTitle(transcriptPath) {
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(65_536);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      const headText = buf.subarray(0, bytesRead).toString('utf8');
      for (const line of headText.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (parsed?.type === 'USER_INPUT' && typeof parsed.content === 'string') {
          const cleaned = cleanAppUserContent(parsed.content);
          if (cleaned) {
            return extractCleanFallbackTitle(cleaned);
          }
        }
      }
      return '';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Lists recent Antigravity App conversations as read-only entries without
 * modifying any files under `.gemini/antigravity/brain`.
 *
 * @param {{ appBrainDir?: string, stateDir?: string | null, limit?: number }} [options]
 * @returns {Array<{
 *   id: string,
 *   title: string,
 *   source: 'app',
 *   readOnly: true,
 *   updatedAt: string,
 *   preview: string,
 * }>}
 */
export function listAppConversations({
  appBrainDir = getDefaultAppBrainDir(),
  stateDir = null,
  limit = 15,
} = {}) {
  try {
    if (!fs.existsSync(appBrainDir)) {
      return [];
    }
    const entries = fs.readdirSync(appBrainDir, { withFileTypes: true });
    const candidates = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || !VALID_CONVERSATION_ID_RE.test(entry.name)) {
        continue;
      }
      const transcriptPath = path.join(
        appBrainDir,
        entry.name,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      );
      if (!fs.existsSync(transcriptPath)) {
        continue;
      }
      try {
        const stat = fs.statSync(transcriptPath);
        candidates.push({
          id: entry.name,
          transcriptPath,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // Skip unreadable entries cleanly.
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const titleCache = stateDir ? loadAppTitlesCache(stateDir) : {};
    const maxItems = Math.max(0, limit);
    const scanCap = Math.max(maxItems * 2, 500);
    const results = [];

    for (const candidate of candidates.slice(0, scanCap)) {
      const cached = titleCache[candidate.id];
      if (cached?.archived === true) {
        continue;
      }

      const rawTitle = String(cached?.title ?? '').trim();
      const rawSummary = String(cached?.summary ?? '').trim();
      const fallbackTitle =
        rawTitle || rawSummary ? '' : readFirstUserTitle(candidate.transcriptPath);
      if (fallbackTitle === null) {
        continue;
      }

      const title = summarizeText(rawTitle || rawSummary || fallbackTitle || '', 60);
      if (!title) {
        // Skip internal subagent trajectories without explicit USER_INPUT or cached title.
        continue;
      }

      const preview = rawTitle && rawSummary ? summarizeText(rawSummary, 80) : '';
      const updatedAt =
        typeof cached?.updateTime === 'string' && cached.updateTime.trim()
          ? cached.updateTime.trim()
          : new Date(candidate.mtimeMs).toISOString();

      results.push({
        id: candidate.id,
        title,
        source: 'app',
        readOnly: true,
        updatedAt,
        preview,
      });
    }

    return results
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, maxItems);
  } catch {
    return [];
  }
}

/**
 * Reads an Antigravity App transcript (`transcript.jsonl`) safely and read-only.
 * Rejects invalid/traversal conversation IDs and omits internal system noise.
 *
 * @param {string} conversationId
 * @param {{ appBrainDir?: string, limit?: number }} [options]
 * @returns {Array<{
 *   id: string,
 *   role: 'user' | 'assistant',
 *   content: string,
 *   timestamp: string,
 *   tools?: Array<{ name: string, info?: string, status: 'done' }>,
 * }> | null}
 */
export function readAppTranscript(
  conversationId,
  { appBrainDir = getDefaultAppBrainDir(), limit = 100 } = {}
) {
  const transcriptPath = resolveAppTranscriptPath(conversationId, appBrainDir);
  if (!transcriptPath) {
    return null;
  }

  let rawText;
  try {
    rawText = readTailUtf8(transcriptPath, MAX_TRANSCRIPT_TAIL_BYTES);
  } catch {
    return null;
  }

  const messages = [];
  let lineCounter = 0;

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    lineCounter += 1;
    const stepId =
      typeof parsed.step_index === 'number'
        ? `app-${parsed.step_index}`
        : `app-line-${lineCounter}`;
    const timestamp =
      typeof parsed.created_at === 'string'
        ? parsed.created_at
        : new Date(0).toISOString();

    if (parsed.type === 'USER_INPUT' && typeof parsed.content === 'string') {
      const cleaned = cleanAppUserContent(parsed.content);
      if (!cleaned) continue;
      messages.push({
        id: stepId,
        role: 'user',
        content: cleaned,
        timestamp,
      });
      continue;
    }

    if (parsed.type === 'PLANNER_RESPONSE') {
      const text = typeof parsed.content === 'string' ? parsed.content.trim() : '';
      const rawTools = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
      const tools = rawTools
        .map((call) => {
          const name =
            typeof call?.name === 'string'
              ? call.name
              : typeof call?.tool_name === 'string'
                ? call.tool_name
                : '';
          if (!name) return null;
          return { name, status: 'done' };
        })
        .filter(Boolean);

      if (!text && tools.length === 0) {
        continue;
      }

      messages.push({
        id: stepId,
        role: 'assistant',
        content: text || `[Executed ${tools.map((t) => t.name).join(', ')}]`,
        timestamp,
        ...(tools.length > 0 ? { tools } : {}),
      });
    }
  }

  return messages.slice(-Math.max(1, limit));
}

/**
 * Merges interactive Side Panel conversations with read-only App trajectories.
 * @param {{ stateDir: string, appBrainDir?: string, limit?: number }} options
 */
export function listAllConversations({
  stateDir,
  appBrainDir = getDefaultAppBrainDir(),
  limit = 25,
}) {
  const cliEntries = loadSidePanelConversations(stateDir).map((conv) => ({
    id: conv.id,
    title: conv.title,
    source: conv.source,
    readOnly: false,
    updatedAt: conv.updatedAt,
    preview: conv.preview,
  }));
  const appEntries = listAppConversations({ appBrainDir, stateDir, limit });

  return [...cliEntries, ...appEntries]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, Math.max(1, limit));
}

/**
 * Fetches Antigravity App conversation titles (`annotations.title` / `state.summary`)
 * from the local Antigravity Language Server `ConversationService/ListConversations`.
 * Returns `null` when unavailable or on error so callers can fall back cleanly.
 *
 * @param {{
 *   lsAddress?: string | null,
 *   csrfToken?: string | null,
 *   appBrainDir?: string,
 *   limit?: number,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 * @returns {Promise<Array<{
 *   id: string,
 *   title: string,
 *   source: 'app',
 *   readOnly: true,
 *   updatedAt: string,
 *   preview: string,
 * }> | null>}
 */
export async function fetchAppConversationsFromLs({
  lsAddress,
  csrfToken,
  appBrainDir = getDefaultAppBrainDir(),
  limit = 15,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (
    typeof lsAddress !== 'string' ||
    !lsAddress.trim() ||
    typeof csrfToken !== 'string' ||
    !csrfToken.trim() ||
    typeof fetchImpl !== 'function'
  ) {
    return null;
  }

  try {
    const targetLimit = Math.max(1, limit);
    const pageSize = Math.min(targetLimit, 100);
    const results = [];
    const seenIds = new Set();
    let pageToken = '';
    const maxPages = 10;

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
      const requestBody = pageToken
        ? { pageSize, includeArchived: false, pageToken }
        : { pageSize, includeArchived: false };
      const response = await fetchImpl(
        `http://${lsAddress.trim()}/product.v1.ConversationService/ListConversations`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrfToken.trim(),
          },
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(4500),
        }
      );
      if (!response?.ok) {
        return pageIdx === 0 ? null : results;
      }

      const data = await response.json();
      if (!data || !Array.isArray(data.conversations)) {
        return pageIdx === 0 ? null : results;
      }

      for (const conv of data.conversations) {
        const id = typeof conv?.id === 'string' ? conv.id.trim() : '';
        if (!id || !VALID_CONVERSATION_ID_RE.test(id) || seenIds.has(id)) {
          continue;
        }
        seenIds.add(id);
        if (conv?.annotations?.archived === true) {
          continue;
        }
        if (!hasAppTranscript(id, appBrainDir)) {
          continue;
        }
        const transcriptPath = resolveAppTranscriptPath(id, appBrainDir);
        if (!transcriptPath) {
          continue;
        }

        const rawTitle = String(conv?.annotations?.title ?? '').trim();
        const rawSummary = String(conv?.state?.summary ?? '').trim();
        const titleSource = rawTitle || rawSummary || readFirstUserTitle(transcriptPath) || '';
        const title = summarizeText(titleSource, 60);
        if (!title) {
          continue;
        }

        const preview = rawTitle && rawSummary ? summarizeText(rawSummary, 80) : '';
        let updatedAt =
          typeof conv?.state?.updateTime === 'string' && conv.state.updateTime.trim()
            ? conv.state.updateTime.trim()
            : '';
        if (!updatedAt) {
          try {
            updatedAt = new Date(fs.statSync(transcriptPath).mtimeMs).toISOString();
          } catch {
            updatedAt = new Date(0).toISOString();
          }
        }

        results.push({
          id,
          title,
          source: 'app',
          readOnly: true,
          updatedAt,
          preview,
        });

        if (results.length >= targetLimit) {
          return results;
        }
      }

      const nextToken =
        typeof data.nextPageToken === 'string' ? data.nextPageToken.trim() : '';
      if (!nextToken) {
        break;
      }
      pageToken = nextToken;
    }

    return results;
  } catch {
    return null;
  }
}

/**
 * Normalizes a conversation filter source value into `'all' | 'cli' | 'app'`.
 * @param {unknown} rawSource
 * @returns {'all' | 'cli' | 'app'}
 */
export function normalizeConversationFilter(rawSource) {
  if (rawSource === 'cli' || rawSource === 'panel') {
    return 'cli';
  }
  if (rawSource === 'app') {
    return 'app';
  }
  return 'all';
}

/**
 * Normalizes text for case-insensitive, accent-insensitive substring search.
 * @param {unknown} text
 * @returns {string}
 */
function normalizeSearchText(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Filters a merged conversation pool by source and multi-token search query,
 * then returns a paginated slice with metadata.
 *
 * @param {Array<{
 *   id: string,
 *   title: string,
 *   source: 'cli' | 'app',
 *   readOnly: boolean,
 *   updatedAt: string,
 *   preview: string,
 * }>} entries
 * @param {{
 *   source?: unknown,
 *   query?: unknown,
 *   offset?: unknown,
 *   limit?: unknown,
 * }} [options]
 */
export function filterAndPaginateConversations(
  entries,
  { source = 'all', query = '', offset = 0, limit = 25 } = {}
) {
  const normalizedSource = normalizeConversationFilter(source);
  const rawQuery = typeof query === 'string' ? query.trim().slice(0, 200) : '';
  const tokens = rawQuery
    ? normalizeSearchText(rawQuery)
        .split(/\s+/)
        .filter((token) => token.length > 0)
    : [];

  const safeOffset =
    typeof offset === 'number' && Number.isFinite(offset) && offset > 0
      ? Math.floor(offset)
      : 0;
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit > 0
      ? Math.min(100, Math.floor(limit))
      : 25;

  const list = Array.isArray(entries) ? entries : [];
  const filtered = list.filter((entry) => {
    if (!entry || typeof entry !== 'object') {
      return false;
    }
    if (normalizedSource !== 'all' && entry.source !== normalizedSource) {
      return false;
    }
    if (tokens.length === 0) {
      return true;
    }
    const haystack = normalizeSearchText(`${entry.title ?? ''} ${entry.preview ?? ''}`);
    return tokens.every((token) => haystack.includes(token));
  });

  const page = filtered.slice(safeOffset, safeOffset + safeLimit);
  return {
    conversations: page,
    total: filtered.length,
    hasMore: safeOffset + page.length < filtered.length,
    offset: safeOffset,
    limit: safeLimit,
    source: normalizedSource,
    query: rawQuery,
  };
}

/**
 * Loads the full merged pool of Side Panel CLI conversations and Antigravity App
 * conversations sorted chronologically (newest first) for search and pagination.
 *
 * @param {{
 *   stateDir: string,
 *   appBrainDir?: string,
 *   maxAppLimit?: number,
 *   lsAddress?: string | null,
 *   csrfToken?: string | null,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export async function listAllConversationsPoolAsync({
  stateDir,
  appBrainDir = getDefaultAppBrainDir(),
  maxAppLimit = 500,
  lsAddress = null,
  csrfToken = null,
  fetchImpl = globalThis.fetch,
}) {
  const cliEntries = loadSidePanelConversations(stateDir).map((conv) => ({
    id: conv.id,
    title: conv.title,
    source: conv.source,
    readOnly: false,
    updatedAt: conv.updatedAt,
    preview: conv.preview,
  }));

  const cappedAppLimit = Math.min(500, Math.max(1, maxAppLimit));
  const lsEntries = await fetchAppConversationsFromLs({
    lsAddress,
    csrfToken,
    appBrainDir,
    limit: cappedAppLimit,
    fetchImpl,
  });
  const appEntries =
    lsEntries !== null
      ? lsEntries
      : listAppConversations({ appBrainDir, stateDir, limit: cappedAppLimit });

  return [...cliEntries, ...appEntries].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt)
  );
}

/**
 * Queries Side Panel CLI and Antigravity App conversations with source filtering,
 * case/accent-insensitive search, and offset/limit pagination.
 *
 * @param {{
 *   stateDir: string,
 *   appBrainDir?: string,
 *   source?: unknown,
 *   query?: unknown,
 *   offset?: unknown,
 *   limit?: unknown,
 *   maxAppLimit?: number,
 *   lsAddress?: string | null,
 *   csrfToken?: string | null,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export async function queryConversationsAsync({
  stateDir,
  appBrainDir = getDefaultAppBrainDir(),
  source = 'all',
  query = '',
  offset = 0,
  limit = 25,
  maxAppLimit = 100,
  lsAddress = null,
  csrfToken = null,
  fetchImpl = globalThis.fetch,
}) {
  const normalizedSource = normalizeConversationFilter(source);
  if (normalizedSource === 'cli') {
    const cliEntries = loadSidePanelConversations(stateDir).map((conv) => ({
      id: conv.id,
      title: conv.title,
      source: conv.source,
      readOnly: false,
      updatedAt: conv.updatedAt,
      preview: conv.preview,
    }));
    return filterAndPaginateConversations(cliEntries, {
      source: 'cli',
      query,
      offset,
      limit,
    });
  }

  const pool = await listAllConversationsPoolAsync({
    stateDir,
    appBrainDir,
    maxAppLimit,
    lsAddress,
    csrfToken,
    fetchImpl,
  });
  return filterAndPaginateConversations(pool, {
    source: normalizedSource,
    query,
    offset,
    limit,
  });
}

/**
 * Lists Side Panel CLI conversations merged with App conversations resolved via
 * `ConversationService` when available, falling back cleanly to local disk transcripts.
 *
 * @param {{
 *   stateDir: string,
 *   appBrainDir?: string,
 *   limit?: number,
 *   lsAddress?: string | null,
 *   csrfToken?: string | null,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export async function listAllConversationsAsync({
  stateDir,
  appBrainDir = getDefaultAppBrainDir(),
  limit = 25,
  lsAddress = null,
  csrfToken = null,
  fetchImpl = globalThis.fetch,
}) {
  const cliEntries = loadSidePanelConversations(stateDir).map((conv) => ({
    id: conv.id,
    title: conv.title,
    source: conv.source,
    readOnly: false,
    updatedAt: conv.updatedAt,
    preview: conv.preview,
  }));

  const lsEntries = await fetchAppConversationsFromLs({
    lsAddress,
    csrfToken,
    appBrainDir,
    limit,
    fetchImpl,
  });
  const appEntries =
    lsEntries !== null ? lsEntries : listAppConversations({ appBrainDir, stateDir, limit });

  return [...cliEntries, ...appEntries]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, Math.max(1, limit));
}

/**
 * Builds a bounded chronological excerpt of an Antigravity App conversation so a
 * new Side Panel CLI session can continue smoothly with prior context.
 *
 * @param {Array<{ role?: string, content?: unknown }>} messages
 * @param {{ maxMessages?: number, maxChars?: number }} [options]
 * @returns {string}
 */
export function buildAppContinuationPreamble(
  messages,
  { maxMessages = 16, maxChars = 6000 } = {}
) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return '';
  }

  const normalized = [];
  for (const entry of messages) {
    const role = entry?.role === 'assistant' ? 'Assistant' : entry?.role === 'user' ? 'User' : null;
    if (!role) continue;
    const rawText = String(entry?.content ?? '').trim();
    if (!rawText) continue;
    const clipped =
      rawText.length <= 800
        ? rawText
        : `${rawText.slice(0, 799).trimEnd()}…`;
    normalized.push(`${role}: ${clipped}`);
  }

  if (normalized.length === 0) {
    return '';
  }

  const recent = normalized.slice(-Math.max(1, maxMessages));
  const selected = [];
  let totalLen = 0;

  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const line = recent[i];
    const sep = selected.length > 0 ? 1 : 0;
    if (totalLen + sep + line.length <= maxChars) {
      selected.unshift(line);
      totalLen += sep + line.length;
    } else {
      if (selected.length === 0) {
        const budget = Math.max(1, maxChars);
        const clipped =
          line.length <= budget
            ? line
            : `${line.slice(0, Math.max(1, budget - 1)).trimEnd()}…`;
        selected.unshift(clipped);
      }
      break;
    }
  }

  if (selected.length === 0) {
    return '';
  }

  return [
    '[Context from a previous Antigravity App conversation (read-only excerpt — continue seamlessly from here):]',
    selected.join('\n'),
    '[End of previous context]',
  ].join('\n');
}

/**
 * Extracts a concise single-line snippet of the most recent user prompt from a
 * normalized transcript message list.
 *
 * @param {Array<{ role?: string, content?: unknown }>} messages
 * @param {number} [maxLen]
 * @returns {string}
 */
export function extractLatestUserPrompt(messages, maxLen = 140) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return '';
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i];
    if (entry?.role !== 'user') continue;
    const text = summarizeText(entry.content, maxLen);
    if (text) {
      return text;
    }
  }
  return '';
}

/**
 * Builds a bounded preamble describing a Chrome Use action that was just
 * completed from the Antigravity desktop App so a follow-up Side Panel turn
 * starts with immediate situational awareness.
 *
 * @param {{
 *   actionSummary?: unknown,
 *   tabUrl?: unknown,
 *   tabTitle?: unknown,
 *   appConversationTitle?: unknown,
 * } | null | undefined} handoffContext
 * @returns {string}
 */
export function buildExternalHandoffPreamble(handoffContext) {
  if (!handoffContext || typeof handoffContext !== 'object') {
    return '';
  }
  const lines = [];
  const title = summarizeText(handoffContext.appConversationTitle ?? '', 100);
  const action = summarizeText(handoffContext.actionSummary ?? '', 140);
  const tabTitle = summarizeText(handoffContext.tabTitle ?? '', 100);
  const tabUrl = summarizeText(handoffContext.tabUrl ?? '', 300);

  if (title) {
    lines.push(`Originating App conversation: ${title}`);
  }
  if (action) {
    lines.push(`Completed browser action: ${action}`);
  }
  if (tabTitle || tabUrl) {
    const tabDesc =
      tabTitle && tabUrl ? `${tabTitle} (${tabUrl})` : tabTitle || tabUrl;
    lines.push(`Target tab: ${tabDesc}`);
  }
  if (lines.length === 0) {
    return '';
  }
  return [
    '[Recent Chrome Use action triggered from the Antigravity desktop App:]',
    ...lines,
    '[End of recent Chrome Use action]',
  ].join('\n');
}

/**
 * Detects the originating Antigravity App conversation for an external Chrome Use
 * MCP tool invocation. Prefers an explicit `callerConversationId`, then a
 * `RUN_STATE_RUNNING` conversation from `ConversationService`, then the most
 * recently updated App conversation within `recentWindowMs`.
 *
 * @param {{
 *   lsAddress?: string | null,
 *   csrfToken?: string | null,
 *   appBrainDir?: string,
 *   stateDir?: string | null,
 *   callerConversationId?: string | null,
 *   excludeIds?: Iterable<string> | null,
 *   recentWindowMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 * @returns {Promise<{
 *   id: string,
 *   title: string | null,
 *   summary: string | null,
 *   latestUserPrompt: string | null,
 *   updatedAt: string,
 *   runState: string | null,
 * } | null>}
 */
export async function detectActiveAppConversation({
  lsAddress = null,
  csrfToken = null,
  appBrainDir = getDefaultAppBrainDir(),
  stateDir = null,
  callerConversationId = null,
  excludeIds = null,
  recentWindowMs = 120_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const excluded = new Set();
  if (excludeIds) {
    for (const id of excludeIds) {
      if (typeof id === 'string' && id.trim()) {
        excluded.add(id.trim());
      }
    }
  }

  const hasLs =
    typeof lsAddress === 'string' &&
    lsAddress.trim().length > 0 &&
    typeof csrfToken === 'string' &&
    csrfToken.trim().length > 0 &&
    typeof fetchImpl === 'function';

  const buildDetected = (
    id,
    { rawTitle = '', rawSummary = '', updatedAt = '', runState = null } = {}
  ) => {
    const transcriptPath = resolveAppTranscriptPath(id, appBrainDir);
    const messages = transcriptPath
      ? readAppTranscript(id, { appBrainDir, limit: 12 })
      : null;
    const latestUserPrompt = messages ? extractLatestUserPrompt(messages, 140) : '';
    const fallbackTitle =
      !rawTitle && !rawSummary && transcriptPath
        ? readFirstUserTitle(transcriptPath) || ''
        : '';
    const title = summarizeText(rawTitle || rawSummary || fallbackTitle || '', 60);
    const summary = rawSummary ? summarizeText(rawSummary, 140) : '';

    let resolvedUpdatedAt = typeof updatedAt === 'string' ? updatedAt.trim() : '';
    if (!resolvedUpdatedAt && transcriptPath) {
      try {
        resolvedUpdatedAt = new Date(fs.statSync(transcriptPath).mtimeMs).toISOString();
      } catch {
        resolvedUpdatedAt = '';
      }
    }

    return {
      id,
      title: title || null,
      summary: summary || null,
      latestUserPrompt: latestUserPrompt || null,
      updatedAt: resolvedUpdatedAt || new Date().toISOString(),
      runState: typeof runState === 'string' && runState ? runState : null,
    };
  };

  if (isValidConversationId(callerConversationId)) {
    const targetId = callerConversationId.trim();
    if (hasLs) {
      try {
        const response = await fetchImpl(
          `http://${lsAddress.trim()}/product.v1.ConversationService/GetConversation`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Connect-Protocol-Version': '1',
              'x-antigravity-csrf-token': csrfToken.trim(),
            },
            body: JSON.stringify({ conversationId: targetId }),
            signal: AbortSignal.timeout(2500),
          }
        );
        if (response?.ok) {
          const conv = await response.json();
          if (conv && typeof conv === 'object') {
            return buildDetected(targetId, {
              rawTitle: String(conv?.annotations?.title ?? '').trim(),
              rawSummary: String(conv?.state?.summary ?? '').trim(),
              updatedAt: String(conv?.state?.updateTime ?? '').trim(),
              runState: typeof conv?.state?.runState === 'string' ? conv.state.runState : null,
            });
          }
        }
      } catch {
        // Fall back to local cache/transcript below.
      }
    }
    const cached = stateDir ? loadAppTitlesCache(stateDir)[targetId] : null;
    return buildDetected(targetId, {
      rawTitle: String(cached?.title ?? '').trim(),
      rawSummary: String(cached?.summary ?? '').trim(),
      updatedAt: String(cached?.updateTime ?? '').trim(),
    });
  }

  const now = Date.now();
  const safeWindowMs = Math.max(1000, Number(recentWindowMs) || 120_000);

  if (hasLs) {
    try {
      const response = await fetchImpl(
        `http://${lsAddress.trim()}/product.v1.ConversationService/ListConversations`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrfToken.trim(),
          },
          body: JSON.stringify({ pageSize: 20, includeArchived: false }),
          signal: AbortSignal.timeout(2500),
        }
      );
      if (response?.ok) {
        const data = await response.json();
        if (data && Array.isArray(data.conversations)) {
          const candidates = [];
          for (const conv of data.conversations) {
            const id = typeof conv?.id === 'string' ? conv.id.trim() : '';
            if (
              !id ||
              !VALID_CONVERSATION_ID_RE.test(id) ||
              excluded.has(id) ||
              conv?.annotations?.archived === true
            ) {
              continue;
            }
            const transcriptPath = resolveAppTranscriptPath(id, appBrainDir);
            let transcriptMtimeMs = 0;
            if (transcriptPath) {
              try {
                transcriptMtimeMs = fs.statSync(transcriptPath).mtimeMs;
              } catch {
                transcriptMtimeMs = 0;
              }
            }
            const updateTimeStr =
              typeof conv?.state?.updateTime === 'string'
                ? conv.state.updateTime.trim()
                : '';
            const updateMs = updateTimeStr ? Date.parse(updateTimeStr) : NaN;
            const sortMs = Math.max(
              Number.isFinite(updateMs) ? updateMs : 0,
              transcriptMtimeMs
            );
            candidates.push({
              id,
              rawTitle: String(conv?.annotations?.title ?? '').trim(),
              rawSummary: String(conv?.state?.summary ?? '').trim(),
              updatedAt: updateTimeStr,
              runState:
                typeof conv?.state?.runState === 'string'
                  ? conv.state.runState
                  : null,
              sortMs,
            });
          }

          const running = candidates
            .filter((entry) => entry.runState === 'RUN_STATE_RUNNING')
            .sort((a, b) => b.sortMs - a.sortMs);
          if (running.length > 0) {
            return buildDetected(running[0].id, running[0]);
          }

          const recent = candidates
            .filter((entry) => entry.sortMs > 0 && now - entry.sortMs <= safeWindowMs)
            .sort((a, b) => b.sortMs - a.sortMs);
          if (recent.length > 0) {
            return buildDetected(recent[0].id, recent[0]);
          }
        }
      }
    } catch {
      // Fall back to local disk transcripts below.
    }
  }

  const localApps = listAppConversations({ appBrainDir, stateDir, limit: 8 });
  for (const entry of localApps) {
    if (excluded.has(entry.id)) {
      continue;
    }
    const updatedMs = Date.parse(entry.updatedAt);
    if (Number.isFinite(updatedMs) && now - updatedMs <= safeWindowMs) {
      return buildDetected(entry.id, {
        rawTitle: entry.title,
        rawSummary: entry.preview,
        updatedAt: entry.updatedAt,
      });
    }
  }

  return null;
}
