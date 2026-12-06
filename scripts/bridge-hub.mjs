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
} from './shared/constants.mjs';
import {
  MAX_IMAGE_CAPTURES_PER_TURN,
  formatPromptWithContext,
  saveImageCaptureAttachment,
} from './shared/attachments.mjs';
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
import {
  SAFE_DIRECT_OPEN_EXTENSIONS,
  openAntigravityAppSafe,
  openLocalFileSafe,
} from './shared/local-files.mjs';
import {
  formatCompletedBrowserAction,
  formatToolStep,
  upsertTurnTool,
} from './shared/tool-format.mjs';
import { upgradeToWebSocket } from './shared/ws-server.mjs';

export {
  SAFE_DIRECT_OPEN_EXTENSIONS,
  formatCompletedBrowserAction,
  formatPromptWithContext,
  openAntigravityAppSafe,
  openLocalFileSafe,
  saveImageCaptureAttachment,
};

const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const MAX_PAIR_BODY_BYTES = 4096;
const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/([a-p]{32})$/;
const HANDOFF_IGNORED_TOOLS = new Set(['browser_status', 'browser_list_tabs']);
const EXTERNAL_HANDOFF_GROUP_WINDOW_MS = 60_000;
const EXTERNAL_HANDOFF_TTL_MS = 15 * 60 * 1000;
const MAX_HANDOFF_ACTIONS = 6;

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
 *   handoffGroupWindowMs?: number,
 *   handoffTtlMs?: number,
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
  handoffGroupWindowMs = EXTERNAL_HANDOFF_GROUP_WINDOW_MS,
  handoffTtlMs = EXTERNAL_HANDOFF_TTL_MS,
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
   *   actionItems: Array<{ id: string, summary: string, tabId: number | null, tabUrl: string | null, at: string }>,
   *   tabId: number | null,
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
    if (!Number.isFinite(updatedMs) || Date.now() - updatedMs > handoffTtlMs) {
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
    const rawTabId =
      typeof dataObj.tabId === 'number' &&
      Number.isInteger(dataObj.tabId) &&
      dataObj.tabId > 0
        ? dataObj.tabId
        : typeof args?.tabId === 'number' &&
            Number.isInteger(args.tabId) &&
            args.tabId > 0
          ? args.tabId
          : null;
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
    const withinBurstWindow =
      Number.isFinite(existingUpdatedMs) &&
      nowMs - existingUpdatedMs <= handoffGroupWindowMs;
    const sameKnownAppConversation =
      existing !== null &&
      Boolean(existing.appConversationId) &&
      Boolean(detectedApp?.id) &&
      existing.appConversationId === detectedApp.id;
    const sameAppOrUpgrade =
      existing !== null &&
      (sameKnownAppConversation ||
        (withinBurstWindow &&
          (existing.appConversationId === (detectedApp?.id ?? null) ||
            existing.appConversationId === null ||
            detectedApp?.id === null ||
            detectedApp === null)));

    const actionItem = {
      id: crypto.randomUUID(),
      summary: actionSummary,
      tabId: rawTabId,
      tabUrl: rawUrl,
      at: nowIso,
    };

    if (sameAppOrUpgrade && existing) {
      const existingItems = Array.isArray(existing.actionItems)
        ? existing.actionItems
        : existing.actions.map((summary, idx) => ({
            id: `${existing.id}-item-${idx}`,
            summary,
            tabId: idx === existing.actions.length - 1 ? (existing.tabId ?? null) : null,
            tabUrl: idx === existing.actions.length - 1 ? (existing.tabUrl ?? null) : null,
            at: existing.updatedAt,
          }));
      const lastItem = existingItems[existingItems.length - 1];
      const nextItems =
        lastItem &&
        lastItem.summary === actionSummary &&
        (lastItem.tabId ?? null) === (rawTabId ?? null)
          ? existingItems
          : [...existingItems, actionItem].slice(-MAX_HANDOFF_ACTIONS);
      const nextActions = nextItems.map((entry) => entry.summary);
      latestExternalHandoff = {
        ...existing,
        appConversationId: detectedApp?.id ?? existing.appConversationId,
        appConversationTitle: detectedApp?.title ?? existing.appConversationTitle,
        appRequestPreview:
          detectedApp?.latestUserPrompt ?? existing.appRequestPreview,
        actionSummary,
        actions: nextActions,
        actionItems: nextItems,
        tabId: rawTabId ?? existing.tabId ?? null,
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
        actionItems: [actionItem],
        tabId: rawTabId,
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
          broadcastToSidepanels({ type: 'external_handoff_dismissed' });
          return;
        }

        if (msg?.type === 'remove_external_handoff_action') {
          const current = getFreshExternalHandoff();
          if (!current) {
            broadcastToSidepanels({ type: 'external_handoff_dismissed' });
            return;
          }
          const currentItems = Array.isArray(current.actionItems)
            ? current.actionItems
            : current.actions.map((summary, idx) => ({
                id: `${current.id}-item-${idx}`,
                summary,
                tabId:
                  idx === current.actions.length - 1 ? (current.tabId ?? null) : null,
                tabUrl:
                  idx === current.actions.length - 1 ? (current.tabUrl ?? null) : null,
                at: current.updatedAt,
              }));
          const targetActionId =
            typeof msg.actionId === 'string' && msg.actionId.trim()
              ? msg.actionId.trim()
              : null;
          const targetIndex =
            typeof msg.index === 'number' && Number.isInteger(msg.index)
              ? msg.index
              : -1;

          let nextItems = currentItems;
          if (targetActionId) {
            nextItems = currentItems.filter((item) => item.id !== targetActionId);
          }
          if (
            nextItems.length === currentItems.length &&
            targetIndex >= 0 &&
            targetIndex < currentItems.length
          ) {
            nextItems = currentItems.filter((_, idx) => idx !== targetIndex);
          }

          if (nextItems.length === 0) {
            latestExternalHandoff = null;
            broadcastToSidepanels({ type: 'external_handoff_dismissed' });
            return;
          }

          const latestRemaining = nextItems[nextItems.length - 1];
          latestExternalHandoff = {
            ...current,
            actionSummary: latestRemaining.summary,
            actions: nextItems.map((item) => item.summary),
            actionItems: nextItems,
            tabId: latestRemaining.tabId ?? current.tabId ?? null,
            tabUrl: latestRemaining.tabUrl ?? current.tabUrl,
            updatedAt: new Date().toISOString(),
          };
          broadcastToSidepanels({
            type: 'external_handoff',
            handoff: latestExternalHandoff,
          });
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
