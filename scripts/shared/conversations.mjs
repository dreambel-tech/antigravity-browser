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

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const filePath = getConversationsFilePath(stateDir);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(nextList, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
  return normalized;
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
 * Lists recent Antigravity App conversations as read-only entries without
 * modifying any files under `.gemini/antigravity/brain`.
 *
 * @param {{ appBrainDir?: string, limit?: number }} [options]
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
    const maxItems = Math.max(0, limit);
    const results = [];

    for (const candidate of candidates) {
      if (results.length >= maxItems) {
        break;
      }
      let title = '';

      try {
        const fd = fs.openSync(candidate.transcriptPath, 'r');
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
                title = summarizeText(cleaned, 60);
                break;
              }
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        continue;
      }

      if (!title) {
        // Skip internal subagent trajectories without explicit USER_INPUT.
        continue;
      }

      results.push({
        id: candidate.id,
        title,
        source: 'app',
        readOnly: true,
        updatedAt: new Date(candidate.mtimeMs).toISOString(),
        preview: '',
      });
    }

    return results;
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

  if (!fs.existsSync(transcriptPath)) {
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
  const appEntries = listAppConversations({ appBrainDir, limit });

  return [...cliEntries, ...appEntries]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, Math.max(1, limit));
}
