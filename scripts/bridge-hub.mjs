#!/usr/bin/env node
/**
 * Loopback Bridge Hub (single-instance leader on 127.0.0.1).
 *
 * Manages:
 * - One-time 6-character pairing with strict `chrome-extension://<id>` origin pinning
 * - 256-bit token authentication verified via `crypto.timingSafeEqual`
 * - RFC 6455 WebSocket channels (`/ws/extension`, `/ws/sidepanel`) + 20s keepalive
 * - Authenticated Local IPC endpoints (`/ipc/status`, `/ipc/pairing-code`, `/ipc/tool`)
 *
 * Zero third-party dependencies (Node.js built-ins only).
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgySessionRunner,
  listAvailableModels,
  normalizeModelId,
} from './agy-runner.mjs';
import {
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  SERVER_INFO,
  getHubStatePath,
  wrapUntrustedPageContent,
} from './shared/constants.mjs';
import {
  buildAppContinuationPreamble,
  buildExternalHandoffPreamble,
  deleteSidePanelConversations,
  detectActiveAppConversation,
  filterAndPaginateConversations,
  getSidePanelConversation,
  isValidConversationId,
  listAllConversationsPoolAsync,
  loadSidePanelConversations,
  readAppTranscript,
  saveSidePanelConversation,
} from './shared/conversations.mjs';
import { upgradeToWebSocket } from './shared/ws-server.mjs';

const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const MAX_PAIR_BODY_BYTES = 4096;
const MAX_IMAGE_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_CAPTURES_PER_TURN = 4;
const MAX_SELECTION_CHARS = 8000;
const MAX_ATTACHMENT_FILES = 40;
const ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/([a-p]{32})$/;
const DATA_URL_IMAGE_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/;
const CAPTURE_FILE_RE = /^capture-.*\.(png|jpe?g|webp)$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f]/;

export const SAFE_DIRECT_OPEN_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.mp3',
  '.wav',
  '.flac',
  '.m4a',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.pdf',
  '.md',
  '.markdown',
  '.txt',
  '.rtf',
  '.csv',
  '.tsv',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.xml',
  '.fcpxml',
  '.toml',
  '.ini',
  '.log',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.sql',
  '.graphql',
]);

/**
 * Safely opens a local non-executable file or reveals executables/folders in the OS file manager.
 * @param {unknown} rawPath
 * @param {{
 *   reveal?: boolean,
 *   platform?: string,
 *   spawnFn?: typeof spawn,
 *   statSyncFn?: typeof fs.statSync,
 * }} [options]
 * @returns {{ ok: boolean, path?: string, action?: 'opened' | 'revealed', error?: string, message?: string }}
 */
export function openLocalFileSafe(
  rawPath,
  {
    reveal = false,
    platform = process.platform,
    spawnFn = spawn,
    statSyncFn = fs.statSync,
  } = {}
) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return {
      ok: false,
      error: 'INVALID_PATH',
      message: 'Local file path is required.',
    };
  }

  let candidate = rawPath.trim();
  if (CONTROL_CHAR_RE.test(candidate)) {
    return {
      ok: false,
      error: 'INVALID_PATH',
      message: 'Local file path contains control characters.',
    };
  }

  if (/^file:\/\//i.test(candidate)) {
    try {
      const parsedUrl = new URL(candidate);
      parsedUrl.hash = '';
      candidate = fileURLToPath(parsedUrl);
    } catch {
      return {
        ok: false,
        error: 'INVALID_PATH',
        message: 'Invalid local file URL.',
      };
    }
  }

  const resolvedPath = path.resolve(candidate);
  let stats;
  try {
    stats = statSyncFn(resolvedPath);
  } catch {
    return {
      ok: false,
      error: 'FILE_NOT_FOUND',
      message: 'Local file does not exist.',
    };
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const shouldReveal =
    Boolean(reveal) || stats.isDirectory() || !SAFE_DIRECT_OPEN_EXTENSIONS.has(ext);

  try {
    const spawnOpts = {
      shell: false,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    };
    let child;
    if (platform === 'win32') {
      if (shouldReveal) {
        child = spawnFn(
          'explorer.exe',
          stats.isDirectory() ? [resolvedPath] : [`/select,${resolvedPath}`],
          spawnOpts
        );
      } else {
        child = spawnFn(
          'rundll32.exe',
          ['url.dll,FileProtocolHandler', resolvedPath],
          spawnOpts
        );
      }
    } else if (platform === 'darwin') {
      child = spawnFn(
        'open',
        shouldReveal && !stats.isDirectory() ? ['-R', resolvedPath] : [resolvedPath],
        spawnOpts
      );
    } else {
      child = spawnFn(
        'xdg-open',
        [shouldReveal && !stats.isDirectory() ? path.dirname(resolvedPath) : resolvedPath],
        spawnOpts
      );
    }
    child?.on?.('error', () => {});
    child?.unref?.();
    return {
      ok: true,
      path: resolvedPath,
      action: shouldReveal ? 'revealed' : 'opened',
    };
  } catch (err) {
    return {
      ok: false,
      error: 'OPEN_FAILED',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

const HANDOFF_IGNORED_TOOLS = new Set(['browser_status', 'browser_list_tabs']);
const EXTERNAL_HANDOFF_GROUP_WINDOW_MS = 60_000;
const EXTERNAL_HANDOFF_TTL_MS = 5 * 60 * 1000;
const MAX_HANDOFF_ACTIONS = 6;

/**
 * Safely brings the Antigravity desktop App into focus using the OS-registered
 * `antigravity://` protocol handler (`shell: false`, zero untrusted args).
 *
 * @param {{
 *   conversationId?: unknown,
 *   platform?: string,
 *   spawnFn?: typeof spawn,
 * }} [options]
 * @returns {{ ok: boolean, target?: string, conversationId?: string, error?: string, message?: string }}
 */
export function openAntigravityAppSafe({
  conversationId = null,
  platform = process.platform,
  spawnFn = spawn,
} = {}) {
  let normalizedId = null;
  if (conversationId !== null && conversationId !== undefined && conversationId !== '') {
    if (!isValidConversationId(conversationId)) {
      return {
        ok: false,
        error: 'INVALID_CONVERSATION',
        message: 'Invalid Antigravity conversation ID.',
      };
    }
    normalizedId = conversationId;
  }

  const targetUri = 'antigravity://';
  try {
    const spawnOpts = {
      shell: false,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    };
    let child;
    if (platform === 'win32') {
      child = spawnFn(
        'rundll32.exe',
        ['url.dll,FileProtocolHandler', targetUri],
        spawnOpts
      );
    } else if (platform === 'darwin') {
      child = spawnFn('open', [targetUri], spawnOpts);
    } else {
      child = spawnFn('xdg-open', [targetUri], spawnOpts);
    }
    child?.on?.('error', () => {});
    child?.unref?.();
    return {
      ok: true,
      target: targetUri,
      ...(normalizedId ? { conversationId: normalizedId } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: 'OPEN_FAILED',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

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
    case 'browser_snapshot':
      return host ? `Read ${host}` : 'Read page structure';
    case 'browser_screenshot':
      return host ? `Captured ${host}` : 'Captured screenshot';
    case 'browser_click':
      return 'Clicked element';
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
 * Constant-time string comparison safe against empty or mismatched-length inputs.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function hasValidImageMagic(buffer, subtype) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return false;
  }
  if (subtype === 'png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (subtype === 'jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (subtype === 'webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

function pruneAttachmentsDir(
  attachmentsDir,
  { maxFiles = MAX_ATTACHMENT_FILES, maxAgeMs = ATTACHMENT_MAX_AGE_MS } = {}
) {
  let entries;
  try {
    entries = fs.readdirSync(attachmentsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const now = Date.now();
  const kept = [];
  for (const entry of entries) {
    if (!entry.isFile() || !CAPTURE_FILE_RE.test(entry.name)) {
      continue;
    }
    const fullPath = path.join(attachmentsDir, entry.name);
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (maxAgeMs > 0 && now - stat.mtimeMs > maxAgeMs) {
      try {
        fs.unlinkSync(fullPath);
      } catch {
        // Best-effort cleanup.
      }
      continue;
    }
    kept.push({ fullPath, mtimeMs: stat.mtimeMs, name: entry.name });
  }

  if (kept.length > maxFiles) {
    kept.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    for (const stale of kept.slice(maxFiles)) {
      try {
        fs.unlinkSync(stale.fullPath);
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

/**
 * Validates and persists a cropped browser region screenshot PNG/JPEG/WEBP into `<stateDir>/attachments`.
 * Returns `null` when validation fails.
 *
 * @param {string} stateDir
 * @param {{ dataUrl?: unknown, width?: unknown, height?: unknown, url?: unknown, title?: unknown }} capture
 * @param {{ maxFiles?: number, maxAgeMs?: number }} [options]
 * @returns {{ filePath: string, width: number | null, height: number | null, url: string, title: string } | null}
 */
export function saveImageCaptureAttachment(stateDir, capture, options = {}) {
  if (!stateDir || !capture || typeof capture.dataUrl !== 'string') {
    return null;
  }
  const match = DATA_URL_IMAGE_RE.exec(capture.dataUrl.trim());
  if (!match) {
    return null;
  }
  const subtype = match[1].toLowerCase();
  const base64Body = match[2];
  const buffer = Buffer.from(base64Body, 'base64');
  if (
    buffer.length === 0 ||
    buffer.length > MAX_IMAGE_CAPTURE_BYTES ||
    !hasValidImageMagic(buffer, subtype)
  ) {
    return null;
  }

  const attachmentsDir = path.join(stateDir, 'attachments');
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const ext = subtype === 'jpeg' ? 'jpg' : subtype;
  const filename = `capture-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const filePath = path.join(attachmentsDir, filename);
  fs.writeFileSync(filePath, buffer, { mode: 0o600 });
  pruneAttachmentsDir(attachmentsDir, options);

  const width =
    typeof capture.width === 'number' && Number.isFinite(capture.width) && capture.width > 0
      ? Math.round(capture.width)
      : null;
  const height =
    typeof capture.height === 'number' && Number.isFinite(capture.height) && capture.height > 0
      ? Math.round(capture.height)
      : null;
  const url =
    typeof capture.url === 'string'
      ? capture.url.replace(/[\r\n]/g, ' ').trim().slice(0, 512)
      : '';
  const title =
    typeof capture.title === 'string'
      ? capture.title.replace(/[\r\n]/g, ' ').trim().slice(0, 120)
      : '';

  return { filePath, width, height, url, title };
}

function tryOriginFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return 'unknown';
  }
  try {
    return new URL(rawUrl.trim()).origin;
  } catch {
    return 'unknown';
  }
}

/**
 * Formats a Side Panel prompt with shared tabs, selected page text (wrapped in
 * `<untrusted_page_content>`), and saved local paths of captured screen regions.
 *
 * @param {string} content
 * @param {{
 *   sharedTabs?: Array<{ id?: unknown, title?: unknown }>,
 *   textSelection?: { text?: unknown, url?: unknown, title?: unknown } | null,
 *   savedImages?: Array<{ filePath: string, width: number | null, height: number | null, url: string, title: string }>,
 * }} [context]
 * @returns {string}
 */
export function formatPromptWithContext(
  content,
  { sharedTabs, textSelection, savedImages } = {}
) {
  const blocks = [];

  if (Array.isArray(sharedTabs) && sharedTabs.length > 0) {
    const items = sharedTabs
      .filter((tab) => tab && typeof tab.id === 'number')
      .slice(0, 6)
      .map((tab) => {
        const title = String(tab.title || 'Untitled')
          .replace(/[\r\n]/g, ' ')
          .slice(0, 48);
        return `tabId=${tab.id} (${title})`;
      });
    if (items.length > 0) {
      blocks.push(`[Shared Antigravity tabs: ${items.join(', ')}]`);
    }
  }

  if (textSelection && typeof textSelection.text === 'string') {
    const selectedText = textSelection.text.trim().slice(0, MAX_SELECTION_CHARS);
    if (selectedText.length > 0) {
      const rawUrl =
        typeof textSelection.url === 'string'
          ? textSelection.url.replace(/[\r\n]/g, ' ').trim().slice(0, 512)
          : '';
      const rawTitle =
        typeof textSelection.title === 'string'
          ? textSelection.title.replace(/[\r\n]/g, ' ').trim().slice(0, 120)
          : '';
      const origin = tryOriginFromUrl(rawUrl);
      const sourceLabel = rawTitle || 'Untitled';
      const sourceUrl = rawUrl || origin;
      blocks.push(
        `[User-selected text from browser tab ("${sourceLabel}", ${sourceUrl})]:\n${wrapUntrustedPageContent(origin, selectedText)}`
      );
    }
  }

  if (Array.isArray(savedImages) && savedImages.length > 0) {
    const lines = savedImages
      .filter((img) => img && typeof img.filePath === 'string' && img.filePath.length > 0)
      .map((img) => {
        const dims =
          img.width && img.height ? `${img.width}x${img.height}, ` : '';
        const title = img.title || 'Untitled';
        const source = img.url ? `, ${img.url}` : '';
        return `- ${img.filePath} (${dims}from "${title}"${source})`;
      });
    if (lines.length > 0) {
      blocks.push(
        `[User-captured browser region screenshot(s) — inspect visually using read_file before answering]:\n${lines.join('\n')}`
      );
    }
  }

  if (blocks.length === 0) {
    return content;
  }
  return `${blocks.join('\n\n')}\n\n${content}`;
}

/**
 * Generates an unbiased 6-character pairing code avoiding ambiguous glyphs (0/O/1/I).
 * @returns {string}
 */
export function generatePairingCode() {
  let code = '';
  const alphabetLen = PAIRING_ALPHABET.length;
  const maxUnbiased = 256 - (256 % alphabetLen);

  while (code.length < 6) {
    const bytes = crypto.randomBytes(12);
    for (const byte of bytes) {
      if (byte >= maxUnbiased) continue;
      code += PAIRING_ALPHABET[byte % alphabetLen];
      if (code.length === 6) break;
    }
  }
  return code;
}

/**
 * Validates Chromium extension Origin headers (`chrome-extension://<32 lowercase a-p>`).
 * @param {string | undefined} origin
 * @returns {string | null} Extracted extension ID, or null if invalid.
 */
export function extractExtensionIdFromOrigin(origin) {
  if (typeof origin !== 'string') {
    return null;
  }
  const match = EXTENSION_ORIGIN_RE.exec(origin.trim());
  return match ? match[1] : null;
}

/**
 * Writes a JSON response with cache-disabling headers.
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 */
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Reads and parses a bounded JSON HTTP request body.
 * @param {http.IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Record<string, unknown>>}
 */
function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed);
          return;
        }
        reject(Object.assign(new Error('Expected JSON object body'), { statusCode: 400 }));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });

    req.on('error', reject);
  });
}

function writeSecretFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
}

function loadPairingFile(pairingFilePath) {
  try {
    if (!fs.existsSync(pairingFilePath)) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(pairingFilePath, 'utf8'));
    if (
      parsed &&
      typeof parsed.extensionId === 'string' &&
      typeof parsed.extensionToken === 'string' &&
      extractExtensionIdFromOrigin(`chrome-extension://${parsed.extensionId}`)
    ) {
      return parsed;
    }
  } catch {
    // Ignore malformed pairing files; user can re-pair.
  }
  return null;
}

function mapToolErrorStatus(errorCode) {
  switch (errorCode) {
    case 'EXTENSION_NOT_CONNECTED':
      return 503;
    case 'USER_TAKEOVER':
      return 409;
    case 'TAB_NOT_IN_GROUP':
    case 'URL_BLOCKED':
      return 403;
    case 'TIMEOUT':
      return 408;
    default:
      return 400;
  }
}

/**
 * Creates the loopback HTTP + WebSocket Bridge Hub server.
 *
 * @param {{
 *   host?: string,
 *   port?: number,
 *   stateDir?: string,
 *   pingIntervalMs?: number,
 *   authTimeoutMs?: number,
 *   runnerFactory?: (opts: { conversationId?: string | null, model?: string | null, cwd?: string }) => AgySessionRunner,
 *   listModelsFn?: () => Promise<Array<{ id: string, label: string }>>,
 *   appBrainDir?: string,
 *   workspaceCwd?: string,
 *   lsAddress?: string | null,
 *   csrfToken?: string | null,
 *   fetchImpl?: typeof fetch,
 *   openLocalFileFn?: typeof openLocalFileSafe,
 *   openAntigravityAppFn?: typeof openAntigravityAppSafe,
 *   onRestartRequested?: ((ctx: { port: number, stateDir: string }) => void | Promise<void>) | null,
 * }} [options]
 */
export function createBridgeHubServer({
  host = DEFAULT_HUB_HOST,
  port = DEFAULT_HUB_PORT,
  stateDir = path.dirname(getHubStatePath()),
  pingIntervalMs = 20_000,
  authTimeoutMs = 5_000,
  runnerFactory = ({ conversationId, model, cwd }) =>
    new AgySessionRunner({ conversationId, model, cwd }),
  listModelsFn = () => listAvailableModels(),
  appBrainDir,
  workspaceCwd = process.cwd(),
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || null,
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || null,
  fetchImpl = globalThis.fetch,
  openLocalFileFn = openLocalFileSafe,
  openAntigravityAppFn = openAntigravityAppSafe,
  onRestartRequested = null,
} = {}) {
  const hubFilePath = path.join(stateDir, 'hub.json');
  const pairingFilePath = path.join(stateDir, 'pairing.json');
  const hubSecret = crypto.randomBytes(32).toString('hex');

  let boundPort = port;
  let pairing = loadPairingFile(pairingFilePath);
  let pairingCode = null;
  let pairingCodeExpiresAt = 0;

  /** @type {import('./shared/ws-server.mjs').WsConnection | null} */
  let extensionSocket = null;
  /** @type {Set<import('./shared/ws-server.mjs').WsConnection>} */
  const sidepanelSockets = new Set();

  /** @type {AgySessionRunner | null} */
  let activeRunner = null;
  let activeRunnerFresh = false;
  let idleRunnerTimer = null;
  const IDLE_RUNNER_TIMEOUT_MS = 2 * 60 * 1000;
  /** @type {string | null} */
  let activeConversationId = null;
  /** @type {string | null} */
  let activeModel = null;
  /** @type {Array<{ id: string, label: string }> | null} */
  let cachedModels = null;
  let cachedModelsAt = 0;
  const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
  /**
   * @type {{
   *   userContent: string,
   *   assistantText: string,
   *   tools: Array<{ name: string, info?: string, status: 'running' | 'done' | 'error' }>,
   *   startedAt: string,
   *   aborted: boolean,
   *   seededMessages: Array<Record<string, unknown>> | null,
   *   seededTitle: string | null,
   * } | null}
   */
  let activeTurn = null;

  /** @type {Map<string, string>} */
  const appTitleCache = new Map();
  const CONVERSATION_POOL_CACHE_TTL_MS = 10_000;
  /** @type {{ items: Array<Record<string, unknown>> | null, fetchedAt: number }} */
  let conversationPoolCache = { items: null, fetchedAt: 0 };
  /**
   * @type {{
   *   id: string,
   *   appConversationId: string | null,
   *   appConversationTitle: string | null,
   *   appRequestPreview: string | null,
   *   actionSummary: string,
   *   actions: string[],
   *   tabUrl: string | null,
   *   tabTitle: string | null,
   *   completedAt: string,
   *   updatedAt: string,
   * } | null}
   */
  let latestExternalHandoff = null;

  function getFreshExternalHandoff() {
    if (!latestExternalHandoff) {
      return null;
    }
    const updatedMs = Date.parse(latestExternalHandoff.updatedAt);
    if (!Number.isFinite(updatedMs) || Date.now() - updatedMs > EXTERNAL_HANDOFF_TTL_MS) {
      latestExternalHandoff = null;
      return null;
    }
    return latestExternalHandoff;
  }

  function recordExternalHandoff({ tool, args, resultData, detectedApp }) {
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    const actionSummary = formatCompletedBrowserAction(tool, args, resultData);
    const dataObj =
      resultData && typeof resultData === 'object' && !Array.isArray(resultData)
        ? /** @type {Record<string, unknown>} */ (resultData)
        : {};
    const rawUrl =
      typeof dataObj.url === 'string' && dataObj.url.trim()
        ? dataObj.url.trim().slice(0, 512)
        : typeof args?.url === 'string' && args.url.trim()
          ? args.url.trim().slice(0, 512)
          : null;
    const rawTitle =
      typeof dataObj.title === 'string' && dataObj.title.trim()
        ? dataObj.title.replace(/\s+/g, ' ').trim().slice(0, 120)
        : null;

    if (detectedApp?.id && detectedApp?.title) {
      appTitleCache.set(detectedApp.id, detectedApp.title);
    }

    const existing = getFreshExternalHandoff();
    const existingUpdatedMs = existing ? Date.parse(existing.updatedAt) : NaN;
    const sameAppOrUpgrade =
      existing !== null &&
      Number.isFinite(existingUpdatedMs) &&
      nowMs - existingUpdatedMs <= EXTERNAL_HANDOFF_GROUP_WINDOW_MS &&
      (existing.appConversationId === (detectedApp?.id ?? null) ||
        existing.appConversationId === null ||
        detectedApp?.id === null ||
        detectedApp === null);

    if (sameAppOrUpgrade && existing) {
      const nextActions =
        existing.actions[existing.actions.length - 1] === actionSummary
          ? existing.actions
          : [...existing.actions, actionSummary].slice(-MAX_HANDOFF_ACTIONS);
      latestExternalHandoff = {
        ...existing,
        appConversationId: detectedApp?.id ?? existing.appConversationId,
        appConversationTitle: detectedApp?.title ?? existing.appConversationTitle,
        appRequestPreview:
          detectedApp?.latestUserPrompt ?? existing.appRequestPreview,
        actionSummary,
        actions: nextActions,
        tabUrl: rawUrl ?? existing.tabUrl,
        tabTitle: rawTitle ?? existing.tabTitle,
        updatedAt: nowIso,
      };
    } else {
      latestExternalHandoff = {
        id: crypto.randomUUID(),
        appConversationId: detectedApp?.id ?? null,
        appConversationTitle: detectedApp?.title ?? null,
        appRequestPreview: detectedApp?.latestUserPrompt ?? null,
        actionSummary,
        actions: [actionSummary],
        tabUrl: rawUrl,
        tabTitle: rawTitle,
        completedAt: nowIso,
        updatedAt: nowIso,
      };
    }

    broadcastToSidepanels({
      type: 'external_handoff',
      handoff: latestExternalHandoff,
    });
  }

  function invalidateConversationPoolCache() {
    conversationPoolCache = { items: null, fetchedAt: 0 };
  }

  /** @type {Map<string, { resolve: (val: unknown) => void, reject: (err: unknown) => void, timer: ReturnType<typeof setTimeout>, tool: string }>} */
  const pendingRequests = new Map();
  let pingTimer = null;

  function formatBrowserToolLabel(name, argsObj) {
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
      case 'browser_open_tab': {
        const host = tryHost(args.url);
        return host ? `Opening ${host}` : 'Opening tab';
      }
      case 'browser_close_tab':
        return 'Closing tab';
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

  function formatToolStep(toolName, rawToolInfo) {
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

  function upsertTurnTool(tools, formatted, state) {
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

  function notifyExtensionTurnFinished() {
    if (extensionSocket) {
      extensionSocket.sendJson({ type: 'turn_finished' });
    }
  }

  function clearIdleRunnerTimer() {
    if (idleRunnerTimer) {
      clearTimeout(idleRunnerTimer);
      idleRunnerTimer = null;
    }
  }

  function scheduleIdleRunnerCleanup() {
    clearIdleRunnerTimer();
    if (sidepanelSockets.size > 0 || activeTurn || !activeRunner) {
      return;
    }
    idleRunnerTimer = setTimeout(() => {
      idleRunnerTimer = null;
      if (sidepanelSockets.size > 0 || activeTurn || !activeRunner) {
        return;
      }
      const runnerToStop = activeRunner;
      activeRunner = null;
      activeRunnerFresh = false;
      void runnerToStop.stop();
    }, IDLE_RUNNER_TIMEOUT_MS);
    idleRunnerTimer.unref?.();
  }

  function prewarmRunner({ conversationId = null, model = activeModel } = {}) {
    clearIdleRunnerTimer();
    if (activeTurn) {
      return;
    }
    const targetConvId =
      typeof conversationId === 'string' && conversationId.trim()
        ? conversationId.trim()
        : null;
    const targetModel = normalizeModelId(model);
    activeModel = targetModel;

    const currentModel = normalizeModelId(activeRunner?.model);
    const matchesExisting =
      Boolean(activeRunner) &&
      activeRunner.running !== false &&
      currentModel === targetModel &&
      (targetConvId
        ? activeRunner.conversationId === targetConvId
        : activeRunnerFresh && activeRunner.conversationId === null);

    if (matchesExisting) {
      return;
    }

    const prevRunner = activeRunner;
    activeRunner = null;
    activeRunnerFresh = false;
    if (prevRunner) {
      void prevRunner.stop();
    }

    const runner = runnerFactory({
      conversationId: targetConvId,
      model: targetModel,
      cwd: workspaceCwd,
    });
    activeRunner = runner;
    activeRunnerFresh = targetConvId === null;
    attachRunnerListeners(runner);
    if (typeof runner.start === 'function') {
      void Promise.resolve(runner.start()).catch(() => {});
    }
  }

  function attachRunnerListeners(runner) {
    runner.on('init', (evt) => {
      if (activeRunner !== runner) return;
      if (evt.conversationId) {
        activeConversationId = evt.conversationId;
      }
      broadcastToSidepanels({
        type: 'chat_init',
        conversationId: activeConversationId,
      });
    });

    runner.on('step_update', (evt) => {
      if (activeRunner !== runner || !activeTurn || activeTurn.aborted) return;

      if (evt.textDelta) {
        activeTurn.assistantText += evt.textDelta;
        broadcastToSidepanels({
          type: 'chat_delta',
          conversationId: activeConversationId,
          delta: evt.textDelta,
        });
      }

      if (evt.toolName) {
        const formatted = formatToolStep(evt.toolName, evt.toolInfo);
        if (formatted.ignore) {
          return;
        }
        upsertTurnTool(activeTurn.tools, formatted, evt.state);
        broadcastToSidepanels({
          type: 'chat_tool',
          conversationId: activeConversationId,
          toolName: formatted.name,
          toolLabel: formatted.label,
          toolInfo: formatted.info,
          state: evt.state,
        });
      }
    });

    runner.on('result', (evt) => {
      if (activeRunner !== runner) return;
      const turn = activeTurn;
      activeTurn = null;
      if (!turn || turn.aborted) {
        return;
      }

      const finalId =
        evt.conversationId || activeConversationId || crypto.randomUUID();
      activeConversationId = finalId;
      const finalText = evt.response || turn.assistantText || '';
      const completedTools = turn.tools.map((t) =>
        t.status === 'running' ? { ...t, status: 'done' } : t
      );

      const previous = getSidePanelConversation(stateDir, finalId);
      const nowIso = new Date().toISOString();
      const startedMs = Date.parse(turn.startedAt);
      const durationSec = Number.isFinite(startedMs)
        ? Math.max(0, Number(((Date.now() - startedMs) / 1000).toFixed(2)))
        : typeof evt.durationSeconds === 'number' && Number.isFinite(evt.durationSeconds)
          ? Math.max(0, evt.durationSeconds)
          : 0;
      const updatedMessages = [
        ...(previous?.messages ?? turn.seededMessages ?? []),
        {
          id: `user-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
          role: 'user',
          content: turn.userContent,
          timestamp: turn.startedAt,
        },
        {
          id: `assistant-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
          role: 'assistant',
          content: finalText,
          timestamp: nowIso,
          durationSeconds: durationSec,
          ...(completedTools.length > 0 ? { tools: completedTools } : {}),
        },
      ];

      try {
        saveSidePanelConversation(stateDir, {
          id: finalId,
          title: previous?.title || turn.seededTitle || undefined,
          updatedAt: nowIso,
          preview: finalText || turn.userContent,
          messages: updatedMessages,
        });
        invalidateConversationPoolCache();
      } catch {
        // Non-fatal persistence error; still broadcast result.
      }

      notifyExtensionTurnFinished();
      broadcastToSidepanels({
        type: 'chat_result',
        conversationId: finalId,
        status: evt.status,
        response: finalText,
        tools: completedTools,
        durationSeconds: durationSec,
      });
    });

    runner.on('error_event', (evt) => {
      if (activeRunner !== runner) return;
      const turn = activeTurn;
      activeTurn = null;
      notifyExtensionTurnFinished();
      if (turn?.aborted) return;
      broadcastToSidepanels({
        type: 'chat_error',
        error: 'RUNNER_ERROR',
        message: evt.message,
      });
    });

    runner.on('process_error', (evt) => {
      if (activeRunner !== runner) return;
      const turn = activeTurn;
      activeTurn = null;
      notifyExtensionTurnFinished();
      if (turn?.aborted) return;
      broadcastToSidepanels({
        type: 'chat_error',
        error: evt.code ?? 'SPAWN_ERROR',
        message:
          evt.code === 'ENOENT'
            ? 'Could not launch `agy` CLI. Verify `agy` is installed and available on PATH.'
            : evt.message,
      });
    });

    runner.on('exit', (evt) => {
      if (activeRunner !== runner) return;
      const turn = activeTurn;
      activeTurn = null;
      notifyExtensionTurnFinished();
      if (turn && !turn.aborted) {
        broadcastToSidepanels({
          type: 'chat_error',
          error: 'RUNNER_EXITED',
          message: `agy process exited before completing the turn (code=${evt?.code ?? 'unknown'}).`,
        });
      }
    });
  }

  async function abortActiveChatTurn() {
    if (!activeTurn && !activeRunner?.busy) {
      return;
    }
    if (activeTurn) {
      activeTurn.aborted = true;
    }
    activeTurn = null;
    try {
      await activeRunner?.abortTurn();
    } catch {
      // Best-effort abort.
    }
    notifyExtensionTurnFinished();
    broadcastToSidepanels({
      type: 'chat_aborted',
      conversationId: activeConversationId,
    });
  }

  function getOrCreatePairingCode(forceNew = false) {
    const now = Date.now();
    if (!forceNew && pairingCode && now < pairingCodeExpiresAt) {
      return { pairingCode, expiresAt: pairingCodeExpiresAt };
    }
    pairingCode = generatePairingCode();
    pairingCodeExpiresAt = now + PAIRING_TTL_MS;
    return { pairingCode, expiresAt: pairingCodeExpiresAt };
  }

  function broadcastToSidepanels(payload) {
    for (const ws of sidepanelSockets) {
      ws.sendJson(payload);
    }
  }

  async function loadAndCacheConversationPool({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (
      !forceRefresh &&
      conversationPoolCache.items !== null &&
      now - conversationPoolCache.fetchedAt < CONVERSATION_POOL_CACHE_TTL_MS
    ) {
      return conversationPoolCache.items;
    }

    try {
      const pool = await listAllConversationsPoolAsync({
        stateDir,
        appBrainDir,
        maxAppLimit: 500,
        lsAddress,
        csrfToken,
        fetchImpl,
      });
      for (const conv of pool) {
        if (conv.source === 'app' && conv.title) {
          appTitleCache.set(conv.id, conv.title);
        }
      }
      conversationPoolCache = { items: pool, fetchedAt: Date.now() };
      return pool;
    } catch {
      return [];
    }
  }

  function rejectAllPending(errorCode, message) {
    for (const [requestId, pending] of pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pendingRequests.delete(requestId);
      pending.reject({ error: errorCode, message });
    }
  }

  function authenticateIpc(req) {
    const header = req.headers['x-antigravity-hub-secret'];
    return typeof header === 'string' && timingSafeEqualStrings(header, hubSecret);
  }

  const server = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url ?? '/', `http://${host}`);

    if (req.method === 'GET' && requestUrl.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'antigravity-browser-hub',
        version: SERVER_INFO.version,
        extensionConnected: Boolean(extensionSocket),
        paired: Boolean(pairing),
        conversationServiceAvailable: Boolean(lsAddress && csrfToken),
      });
      return;
    }

    if (req.method === 'POST' && requestUrl.pathname === '/pair') {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
      const extensionId = extractExtensionIdFromOrigin(origin);
      if (!extensionId) {
        process.stderr.write('[antigravity-browser-hub] /pair rejected: invalid origin\n');
        sendJson(res, 403, {
          ok: false,
          error: 'INVALID_ORIGIN',
          message: 'Pairing requests must include a valid chrome-extension:// Origin.',
        });
        return;
      }

      let body;
      try {
        body = await readJsonBody(req, MAX_PAIR_BODY_BYTES);
      } catch (err) {
        sendJson(res, err?.statusCode ?? 400, {
          ok: false,
          error: 'INVALID_REQUEST',
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      const candidateCode = String(body.code ?? '')
        .trim()
        .toUpperCase();
      const now = Date.now();
      if (
        !pairingCode ||
        now >= pairingCodeExpiresAt ||
        !timingSafeEqualStrings(candidateCode, pairingCode)
      ) {
        process.stderr.write('[antigravity-browser-hub] /pair rejected: invalid or expired code\n');
        sendJson(res, 401, {
          ok: false,
          error: 'INVALID_OR_EXPIRED_CODE',
          message: 'Pairing code is invalid or expired. Call browser_status to inspect a fresh code.',
        });
        return;
      }

      const extensionToken = crypto.randomBytes(32).toString('hex');
      pairing = {
        extensionId,
        extensionToken,
        pairedAt: new Date().toISOString(),
      };
      writeSecretFile(pairingFilePath, pairing);
      pairingCode = null;
      pairingCodeExpiresAt = 0;
      process.stderr.write(`[antigravity-browser-hub] paired extension ${extensionId}\n`);

      sendJson(res, 200, {
        ok: true,
        token: extensionToken,
        extensionId,
      });
      return;
    }

    if (requestUrl.pathname.startsWith('/ipc/')) {
      if (!authenticateIpc(req)) {
        sendJson(res, 401, {
          ok: false,
          error: 'UNAUTHORIZED',
          message: 'Missing or invalid X-Antigravity-Hub-Secret header.',
        });
        return;
      }

      if (req.method === 'GET' && requestUrl.pathname === '/ipc/status') {
        const codeInfo = pairing ? null : getOrCreatePairingCode(false);
        sendJson(res, 200, {
          ok: true,
          extensionConnected: Boolean(extensionSocket),
          paired: Boolean(pairing),
          extensionId: pairing?.extensionId ?? null,
          pairingCode: codeInfo?.pairingCode ?? null,
          pairingCodeExpiresAt: codeInfo?.expiresAt ?? null,
          conversationServiceAvailable: Boolean(lsAddress && csrfToken),
        });
        return;
      }

      if (req.method === 'POST' && requestUrl.pathname === '/ipc/pairing-code') {
        const codeInfo = getOrCreatePairingCode(true);
        sendJson(res, 200, {
          ok: true,
          pairingCode: codeInfo.pairingCode,
          expiresAt: codeInfo.expiresAt,
        });
        return;
      }

      if (req.method === 'POST' && requestUrl.pathname === '/ipc/tool') {
        if (!extensionSocket) {
          sendJson(res, 503, {
            ok: false,
            error: 'EXTENSION_NOT_CONNECTED',
            message: 'Chromium extension is not connected to the local Bridge Hub.',
          });
          return;
        }

        let body;
        try {
          body = await readJsonBody(req, MAX_HTTP_BODY_BYTES);
        } catch (err) {
          sendJson(res, err?.statusCode ?? 400, {
            ok: false,
            error: 'INVALID_REQUEST',
            message: err instanceof Error ? err.message : String(err),
          });
          return;
        }

        const tool = typeof body.tool === 'string' ? body.tool : '';
        const args =
          body.args && typeof body.args === 'object' && !Array.isArray(body.args)
            ? body.args
            : {};
        const timeoutMs =
          typeof body.timeoutMs === 'number' && body.timeoutMs > 0
            ? Math.min(body.timeoutMs, 180_000)
            : DEFAULT_TOOL_TIMEOUT_MS;

        if (!tool) {
          sendJson(res, 400, {
            ok: false,
            error: 'INVALID_REQUEST',
            message: 'Tool name is required.',
          });
          return;
        }

        const requestId = crypto.randomUUID();
        const isExternalHandoffCandidate =
          activeTurn === null && !HANDOFF_IGNORED_TOOLS.has(tool);
        const callerConversationId =
          typeof body.callerConversationId === 'string' &&
          body.callerConversationId.trim().length > 0
            ? body.callerConversationId.trim()
            : null;
        let detectAppPromise = null;
        if (isExternalHandoffCandidate) {
          const excludeIds = new Set(
            loadSidePanelConversations(stateDir).map((entry) => entry.id)
          );
          if (activeConversationId) {
            excludeIds.add(activeConversationId);
          }
          detectAppPromise = detectActiveAppConversation({
            lsAddress,
            csrfToken,
            appBrainDir,
            stateDir,
            callerConversationId,
            excludeIds,
            fetchImpl,
          }).catch(() => null);
        }

        broadcastToSidepanels({ type: 'tool_activity', active: true, tool });

        try {
          const result = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              pendingRequests.delete(requestId);
              if (extensionSocket) {
                extensionSocket.sendJson({
                  type: 'tool_cancel',
                  requestId,
                  reason: 'TIMEOUT',
                });
              }
              reject({
                error: 'TIMEOUT',
                message: `Extension did not respond to "${tool}" within ${timeoutMs}ms.`,
              });
            }, timeoutMs);

            pendingRequests.set(requestId, { resolve, reject, timer, tool });
            extensionSocket.sendJson({
              type: 'tool_request',
              requestId,
              tool,
              args,
            });
          });

          broadcastToSidepanels({ type: 'tool_activity', active: false, tool });
          if (isExternalHandoffCandidate && activeTurn === null) {
            const detectedApp = detectAppPromise ? await detectAppPromise : null;
            recordExternalHandoff({
              tool,
              args,
              resultData: result?.data ?? result,
              detectedApp,
            });
          }
          sendJson(res, 200, {
            ok: true,
            data: result?.data ?? result,
            origin: result?.origin ?? null,
          });
        } catch (err) {
          broadcastToSidepanels({ type: 'tool_activity', active: false, tool });
          const errorCode =
            err && typeof err === 'object' && typeof err.error === 'string'
              ? err.error
              : 'TOOL_EXECUTION_FAILED';
          const errorMessage =
            err && typeof err === 'object' && typeof err.message === 'string'
              ? err.message
              : err instanceof Error
                ? err.message
                : String(err);

          sendJson(res, mapToolErrorStatus(errorCode), {
            ok: false,
            error: errorCode,
            message: errorMessage,
          });
        }
        return;
      }
    }

    sendJson(res, 404, {
      ok: false,
      error: 'NOT_FOUND',
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const requestUrl = new URL(req.url ?? '/', `http://${host}`);
    const route = requestUrl.pathname;

    if (route !== '/ws/extension' && route !== '/ws/sidepanel') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!pairing) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const expectedOrigin = `chrome-extension://${pairing.extensionId}`;
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (origin !== expectedOrigin) {
      process.stderr.write(`[antigravity-browser-hub] ${route} rejected: mismatched origin\n`);
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const ws = upgradeToWebSocket(req, socket, head);
    if (!ws) {
      return;
    }

    let authenticated = false;
    const authTimer = setTimeout(() => {
      if (!authenticated) {
        ws.close(4001, 'Authentication timeout');
      }
    }, authTimeoutMs);

    ws.on('message', (rawText) => {
      let msg;
      try {
        msg = JSON.parse(rawText);
      } catch {
        if (!authenticated) {
          ws.close(4001, 'Invalid auth payload');
        }
        return;
      }

      if (!authenticated) {
        clearTimeout(authTimer);
        const token = typeof msg?.token === 'string' ? msg.token : '';
        if (
          msg?.type !== 'auth' ||
          !pairing ||
          !timingSafeEqualStrings(token, pairing.extensionToken)
        ) {
          process.stderr.write(`[antigravity-browser-hub] ${route} auth failed\n`);
          ws.close(4001, 'Invalid token');
          return;
        }

        authenticated = true;

        if (route === '/ws/extension') {
          if (extensionSocket && extensionSocket !== ws) {
            const previousSocket = extensionSocket;
            extensionSocket = ws;
            rejectAllPending(
              'EXTENSION_DISCONNECTED',
              'Chromium extension connection was replaced by a newer instance.'
            );
            previousSocket.close(4009, 'Replaced by newer extension connection');
          } else {
            extensionSocket = ws;
          }
          process.stderr.write(`[antigravity-browser-hub] /ws/extension auth_ok (${pairing.extensionId})\n`);
          ws.sendJson({ type: 'auth_ok', extensionId: pairing.extensionId });
          broadcastToSidepanels({ type: 'extension_status', connected: true });
        } else {
          clearIdleRunnerTimer();
          sidepanelSockets.add(ws);
          const freshHandoff = getFreshExternalHandoff();
          ws.sendJson({
            type: 'auth_ok',
            extensionConnected: Boolean(extensionSocket),
            activeConversationId,
            activeModel: activeModel ?? 'auto',
            chatBusy: Boolean(activeTurn),
            ...(freshHandoff ? { externalHandoff: freshHandoff } : {}),
          });
        }
        return;
      }

      if (route === '/ws/extension') {
        if (msg?.type === 'pong') {
          return;
        }

        if (msg?.type === 'tool_response' && typeof msg.requestId === 'string') {
          const pending = pendingRequests.get(msg.requestId);
          if (!pending) {
            return;
          }
          clearTimeout(pending.timer);
          pendingRequests.delete(msg.requestId);

          if (msg.ok) {
            pending.resolve({ data: msg.data, origin: msg.origin ?? null });
          } else {
            pending.reject({
              error: msg.error ?? 'TOOL_EXECUTION_FAILED',
              message: msg.message ?? 'Browser tool execution failed.',
            });
          }
          return;
        }

        if (msg?.type === 'user_takeover') {
          rejectAllPending(
            'USER_TAKEOVER',
            'User stopped automation and took over browser control.'
          );
          void abortActiveChatTurn();
          broadcastToSidepanels({ type: 'user_takeover' });
          return;
        }
        return;
      }

      if (route === '/ws/sidepanel') {
        if (msg?.type === 'pong') {
          return;
        }

        if (msg?.type === 'list_models') {
          void (async () => {
            try {
              const now = Date.now();
              if (!cachedModels || now - cachedModelsAt >= MODELS_CACHE_TTL_MS) {
                const fetched = await listModelsFn();
                const valid =
                  Array.isArray(fetched) && fetched.length > 0
                    ? fetched
                    : [{ id: 'auto', label: 'Auto' }];
                if (valid.length > 1) {
                  cachedModels = valid;
                  cachedModelsAt = Date.now();
                } else {
                  ws.sendJson({
                    type: 'models_list',
                    models: valid,
                    activeModel: activeModel ?? 'auto',
                  });
                  return;
                }
              }
              ws.sendJson({
                type: 'models_list',
                models: cachedModels,
                activeModel: activeModel ?? 'auto',
              });
            } catch {
              ws.sendJson({
                type: 'models_list',
                models: [{ id: 'auto', label: 'Auto' }],
                activeModel: activeModel ?? 'auto',
              });
            }
          })();
          return;
        }

        if (msg?.type === 'list_conversations') {
          void (async () => {
            const hasExplicitQuery =
              msg.source !== undefined ||
              msg.query !== undefined ||
              msg.offset !== undefined ||
              msg.limit !== undefined ||
              msg.append !== undefined;
            const forceRefresh =
              msg.refresh === true || (!hasExplicitQuery && msg.refresh !== false);
            const pool = await loadAndCacheConversationPool({ forceRefresh });
            const page = filterAndPaginateConversations(pool, {
              source: msg.source,
              query: msg.query,
              offset: msg.offset,
              limit: msg.limit ?? 25,
            });
            ws.sendJson({
              type: 'conversations_list',
              conversations: page.conversations,
              total: page.total,
              hasMore: page.hasMore,
              offset: page.offset,
              limit: page.limit,
              source: page.source,
              query: page.query,
              append: Boolean(msg.append),
              ...(typeof msg.requestId === 'string' && msg.requestId
                ? { requestId: msg.requestId }
                : {}),
            });
          })();
          return;
        }

        if (msg?.type === 'load_conversation') {
          const targetId =
            typeof msg.conversationId === 'string' ? msg.conversationId.trim() : '';
          const source = msg.source === 'app' ? 'app' : 'cli';
          if (!targetId) {
            ws.sendJson({
              type: 'chat_error',
              error: 'INVALID_CONVERSATION',
              message: 'Conversation id is required.',
            });
            return;
          }

          if (source === 'app') {
            const messages = readAppTranscript(targetId, { appBrainDir });
            if (messages === null) {
              ws.sendJson({
                type: 'chat_error',
                error: 'CONVERSATION_NOT_FOUND',
                message: 'Could not read Antigravity App transcript.',
              });
              return;
            }
            ws.sendJson({
              type: 'conversation_history',
              conversationId: targetId,
              source: 'app',
              readOnly: true,
              messages,
            });
            return;
          }

          if (activeRunner && activeRunner.conversationId !== targetId) {
            const prevRunner = activeRunner;
            activeRunner = null;
            void prevRunner.stop();
          }
          activeConversationId = targetId;
          const saved = getSidePanelConversation(stateDir, targetId);
          ws.sendJson({
            type: 'conversation_history',
            conversationId: targetId,
            source: 'cli',
            readOnly: false,
            messages: saved?.messages ?? [],
          });
          return;
        }

        if (msg?.type === 'warm_session') {
          prewarmRunner({
            conversationId: msg.conversationId ?? activeConversationId,
            model: msg.model !== undefined ? msg.model : activeModel,
          });
          return;
        }

        if (msg?.type === 'new_conversation') {
          const preserveHandoff = msg.preserveHandoff === true;
          if (!preserveHandoff) {
            latestExternalHandoff = null;
          }
          const requestedModel =
            msg.model !== undefined ? normalizeModelId(msg.model) : activeModel;
          const canKeepFresh =
            Boolean(activeRunner) &&
            activeRunnerFresh &&
            !activeTurn &&
            activeConversationId === null &&
            normalizeModelId(activeRunner.model) === requestedModel;

          if (!canKeepFresh) {
            const prevRunner = activeRunner;
            activeRunner = null;
            activeRunnerFresh = false;
            if (activeTurn) {
              activeTurn.aborted = true;
              activeTurn = null;
            }
            activeConversationId = null;
            if (prevRunner) {
              void prevRunner.stop();
            }
          }
          broadcastToSidepanels({
            type: 'conversation_started',
            conversationId: null,
            preserveHandoff,
          });
          if (!canKeepFresh && msg.model !== undefined) {
            prewarmRunner({ conversationId: null, model: requestedModel });
          }
          return;
        }

        if (msg?.type === 'dismiss_external_handoff') {
          latestExternalHandoff = null;
          return;
        }

        if (msg?.type === 'delete_conversations') {
          const rawIds = Array.isArray(msg.conversationIds)
            ? msg.conversationIds
            : Array.isArray(msg.ids)
              ? msg.ids
              : null;

          if (
            !rawIds ||
            rawIds.length === 0 ||
            rawIds.length > 100 ||
            rawIds.some((id) => !isValidConversationId(id))
          ) {
            ws.sendJson({
              type: 'chat_error',
              error: 'INVALID_CONVERSATION',
              message: 'Valid conversation id(s) are required.',
            });
            return;
          }

          const uniqueIds = Array.from(new Set(rawIds));
          const deletedIds = deleteSidePanelConversations(stateDir, uniqueIds);
          const deletedSet = new Set(deletedIds);
          const requestedSet = new Set(uniqueIds);

          const activeDeleted =
            (activeConversationId !== null &&
              (deletedSet.has(activeConversationId) ||
                requestedSet.has(activeConversationId))) ||
            (Boolean(activeRunner?.conversationId) &&
              (deletedSet.has(activeRunner.conversationId) ||
                requestedSet.has(activeRunner.conversationId)));

          if (activeDeleted) {
            const wasTurnRunning = Boolean(activeTurn);
            if (activeTurn) {
              activeTurn.aborted = true;
              activeTurn = null;
            }
            const prevRunner = activeRunner;
            activeRunner = null;
            activeRunnerFresh = false;
            activeConversationId = null;
            if (prevRunner) {
              void prevRunner.stop();
            }
            if (wasTurnRunning) {
              notifyExtensionTurnFinished();
            }
            broadcastToSidepanels({
              type: 'conversation_started',
              conversationId: null,
              deletedIds: deletedIds.length > 0 ? deletedIds : uniqueIds,
            });
            if (msg.model !== undefined) {
              prewarmRunner({
                conversationId: null,
                model: normalizeModelId(msg.model),
              });
            }
          }

          void (async () => {
            invalidateConversationPoolCache();
            const pool = await loadAndCacheConversationPool({ forceRefresh: true });
            const page = filterAndPaginateConversations(pool, {
              source: 'all',
              query: '',
              offset: 0,
              limit: 25,
            });
            broadcastToSidepanels({
              type: 'conversations_list',
              conversations: page.conversations,
              total: page.total,
              hasMore: page.hasMore,
              offset: page.offset,
              limit: page.limit,
              source: page.source,
              query: page.query,
              append: false,
              broadcast: true,
            });
          })();
          return;
        }

        if (msg?.type === 'chat_send') {
          const content =
            typeof msg.content === 'string' ? msg.content.trim() : '';
          if (!content) {
            ws.sendJson({
              type: 'chat_error',
              error: 'INVALID_PROMPT',
              message: 'Message content cannot be empty.',
            });
            return;
          }

          if (activeTurn) {
            ws.sendJson({
              type: 'chat_error',
              error: 'TURN_IN_PROGRESS',
              message: 'An agent response is already in progress.',
            });
            return;
          }

          const continueFromAppId =
            typeof msg.continueFromAppId === 'string' && msg.continueFromAppId.trim()
              ? msg.continueFromAppId.trim()
              : null;
          const seedHistory = msg.seedHistory !== false;
          const handoffContext =
            msg.handoffContext &&
            typeof msg.handoffContext === 'object' &&
            !Array.isArray(msg.handoffContext)
              ? msg.handoffContext
              : null;
          const requestedModel = normalizeModelId(msg.model);
          activeModel = requestedModel;
          latestExternalHandoff = null;

          let seededMessages = null;
          let seededTitle = null;
          const rawCaptures = Array.isArray(msg.imageCaptures)
            ? msg.imageCaptures.slice(0, MAX_IMAGE_CAPTURES_PER_TURN)
            : [];
          const savedImages = [];
          for (const capture of rawCaptures) {
            const saved = saveImageCaptureAttachment(stateDir, capture);
            if (saved) {
              savedImages.push(saved);
            }
          }
          let promptForAgy = formatPromptWithContext(content, {
            sharedTabs: msg.sharedTabs,
            textSelection: msg.textSelection,
            savedImages,
          });

          const handoffPreamble = buildExternalHandoffPreamble(handoffContext);

          if (continueFromAppId) {
            const appMessages = readAppTranscript(continueFromAppId, {
              appBrainDir,
              limit: 100,
            });
            if (appMessages === null && seedHistory) {
              ws.sendJson({
                type: 'chat_error',
                error: 'CONVERSATION_NOT_FOUND',
                message: 'Could not read Antigravity App transcript to continue.',
              });
              return;
            }

            const preambleParts = [];
            if (appMessages) {
              const continuationPreamble = buildAppContinuationPreamble(appMessages);
              if (continuationPreamble) {
                preambleParts.push(continuationPreamble);
              }
            }
            if (handoffPreamble) {
              preambleParts.push(handoffPreamble);
            }
            if (preambleParts.length > 0) {
              promptForAgy = `${preambleParts.join('\n\n')}\n\n${promptForAgy}`;
            }
            seededMessages = seedHistory ? appMessages : null;
            seededTitle =
              appTitleCache.get(continueFromAppId) ??
              (typeof handoffContext?.appConversationTitle === 'string' &&
              handoffContext.appConversationTitle.trim()
                ? handoffContext.appConversationTitle.trim()
                : null);

            const canReuseFreshForApp =
              Boolean(activeRunner) &&
              activeRunnerFresh &&
              activeRunner.running !== false &&
              normalizeModelId(activeRunner.model) === requestedModel;

            activeConversationId = null;
            if (!canReuseFreshForApp) {
              const prevRunner = activeRunner;
              activeRunner = null;
              activeRunnerFresh = false;
              if (prevRunner) {
                void prevRunner.stop();
              }
              activeRunner = runnerFactory({
                conversationId: null,
                model: requestedModel,
                cwd: workspaceCwd,
              });
              attachRunnerListeners(activeRunner);
            }
            activeRunnerFresh = false;
          } else {
            if (handoffPreamble) {
              promptForAgy = `${handoffPreamble}\n\n${promptForAgy}`;
            }
            const requestedId =
              typeof msg.conversationId === 'string' && msg.conversationId.trim()
                ? msg.conversationId.trim()
                : activeConversationId;

            const currentRunnerModel = normalizeModelId(activeRunner?.model);
            const needsNewRunner =
              !activeRunner ||
              (requestedId && activeRunner.conversationId !== requestedId) ||
              (!requestedId &&
                !activeRunnerFresh &&
                activeRunner.conversationId !== null) ||
              currentRunnerModel !== requestedModel;

            if (needsNewRunner) {
              const prevRunner = activeRunner;
              activeRunner = null;
              activeRunnerFresh = false;
              if (prevRunner) {
                void prevRunner.stop();
              }
              activeConversationId = requestedId ?? null;
              activeRunner = runnerFactory({
                conversationId: activeConversationId,
                model: requestedModel,
                cwd: workspaceCwd,
              });
              attachRunnerListeners(activeRunner);
            }
            activeRunnerFresh = false;
          }

          activeTurn = {
            userContent: content,
            assistantText: '',
            tools: [],
            startedAt: new Date().toISOString(),
            aborted: false,
            seededMessages,
            seededTitle,
          };

          activeRunner.sendTurn(promptForAgy).catch((err) => {
            if (!activeTurn || activeTurn.aborted) return;
            activeTurn = null;
            broadcastToSidepanels({
              type: 'chat_error',
              error: 'SEND_FAILED',
              message: err instanceof Error ? err.message : String(err),
            });
          });
          return;
        }

        if (msg?.type === 'emergency_stop') {
          if (extensionSocket) {
            extensionSocket.sendJson({ type: 'emergency_stop' });
          }
          rejectAllPending(
            'USER_TAKEOVER',
            'User triggered Stop / Take over from Side Panel.'
          );
          void abortActiveChatTurn();
          broadcastToSidepanels({ type: 'user_takeover' });
          return;
        }

        if (msg?.type === 'open_local_file') {
          void Promise.resolve(
            openLocalFileFn(msg.path, { reveal: Boolean(msg.reveal) })
          )
            .then((result) => {
              ws.sendJson({ type: 'open_local_file_result', ...result });
            })
            .catch((err) => {
              ws.sendJson({
                type: 'open_local_file_result',
                ok: false,
                error: 'OPEN_FAILED',
                message: err instanceof Error ? err.message : String(err),
              });
            });
          return;
        }

        if (msg?.type === 'open_app_conversation') {
          void Promise.resolve(
            openAntigravityAppFn({
              conversationId: msg.conversationId ?? null,
            })
          )
            .then((result) => {
              ws.sendJson({ type: 'open_app_conversation_result', ...result });
            })
            .catch((err) => {
              ws.sendJson({
                type: 'open_app_conversation_result',
                ok: false,
                error: 'OPEN_FAILED',
                message: err instanceof Error ? err.message : String(err),
              });
            });
          return;
        }

        if (msg?.type === 'restart_bridge') {
          broadcastToSidepanels({ type: 'bridge_restarting' });
          if (typeof onRestartRequested === 'function') {
            setTimeout(() => {
              void Promise.resolve(
                onRestartRequested({ port: boundPort, stateDir })
              ).catch(() => {});
            }, 40);
          }
          return;
        }
      }
    });

    ws.on('close', ({ code } = {}) => {
      clearTimeout(authTimer);
      if (extensionSocket === ws) {
        process.stderr.write(`[antigravity-browser-hub] /ws/extension closed (code=${code ?? 1006})\n`);
        extensionSocket = null;
        rejectAllPending(
          'EXTENSION_DISCONNECTED',
          'Chromium extension disconnected while a tool request was in flight.'
        );
        broadcastToSidepanels({ type: 'extension_status', connected: false });
      }
      sidepanelSockets.delete(ws);
      if (route === '/ws/sidepanel' && sidepanelSockets.size === 0) {
        scheduleIdleRunnerCleanup();
      }
    });

    ws.on('error', () => {
      clearTimeout(authTimer);
    });
  });

  return {
    server,
    getHubSecret() {
      return hubSecret;
    },
    getPairingCode() {
      return pairing ? null : getOrCreatePairingCode(false).pairingCode;
    },
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const address = server.address();
          boundPort =
            address && typeof address === 'object' ? address.port : port;

          writeSecretFile(hubFilePath, {
            pid: process.pid,
            host,
            port: boundPort,
            hubSecret,
            startedAt: new Date().toISOString(),
          });

          if (pingIntervalMs > 0) {
            pingTimer = setInterval(() => {
              if (extensionSocket) {
                extensionSocket.ping();
                extensionSocket.sendJson({ type: 'ping', ts: Date.now() });
              }
              for (const sp of sidepanelSockets) {
                sp.ping();
                sp.sendJson({ type: 'ping', ts: Date.now() });
              }
            }, pingIntervalMs);
            pingTimer.unref();
          }

          resolve({ host, port: boundPort });
        });
      });
    },
    async stop() {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      clearIdleRunnerTimer();
      activeRunnerFresh = false;

      if (activeTurn) {
        activeTurn.aborted = true;
        activeTurn = null;
      }
      const runnerToStop = activeRunner;
      activeRunner = null;
      if (runnerToStop) {
        try {
          await runnerToStop.stop();
        } catch {
          // Ignore runner shutdown errors.
        }
      }

      return new Promise((resolve, reject) => {
        rejectAllPending('HUB_STOPPED', 'Bridge Hub is shutting down.');
        extensionSocket?.close(1001, 'Hub shutting down');
        extensionSocket = null;
        for (const sp of sidepanelSockets) {
          sp.close(1001, 'Hub shutting down');
        }
        sidepanelSockets.clear();

        try {
          if (fs.existsSync(hubFilePath)) {
            const current = JSON.parse(fs.readFileSync(hubFilePath, 'utf8'));
            if (current?.hubSecret === hubSecret) {
              fs.unlinkSync(hubFilePath);
            }
          }
        } catch {
          // Ignore cleanup errors on shutdown.
        }

        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
  };
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() ===
    fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  const envPort = Number.parseInt(process.env.ANTIGRAVITY_BROWSER_PORT ?? '', 10);
  const port = Number.isInteger(envPort) && envPort >= 0 ? envPort : DEFAULT_HUB_PORT;
  const stateDir =
    process.env.ANTIGRAVITY_BROWSER_STATE_DIR || path.dirname(getHubStatePath());

  let restarting = false;
  const hub = createBridgeHubServer({
    host: DEFAULT_HUB_HOST,
    port,
    stateDir,
    onRestartRequested: async ({ port: targetPort, stateDir: targetStateDir }) => {
      if (restarting) return;
      restarting = true;
      process.stderr.write('[antigravity-browser-hub] restarting on Side Panel request\n');
      try {
        await hub.stop();
      } catch {
        // Proceed with respawn even if shutdown returned a transient error.
      }
      const scriptPath = fileURLToPath(import.meta.url);
      const child = spawn(process.execPath, [scriptPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          ANTIGRAVITY_BROWSER_PORT: String(targetPort),
          ANTIGRAVITY_BROWSER_STATE_DIR: targetStateDir,
        },
      });
      child.unref();
      process.exit(0);
    },
  });

  hub
    .start()
    .then(({ host: boundHost, port: boundPort }) => {
      process.stderr.write(
        `[antigravity-browser-hub] listening on http://${boundHost}:${boundPort}\n`
      );
    })
    .catch((err) => {
      process.stderr.write(
        `[antigravity-browser-hub] failed to start: ${err instanceof Error ? err.message : String(err)}\n`
      );
      process.exitCode = 1;
    });

  const shutdown = () => {
    void hub.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
