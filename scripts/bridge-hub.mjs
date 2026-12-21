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
  releasePluginDirCwd,
  resolveSafeProcessCwd,
} from './shared/constants.mjs';
import {
  AGENT_TAB_GROUP_COLORS,
  DEFAULT_SOLO_SESSION_KEY,
  allocateAgentColor,
  deriveLabelFromUrl,
  deriveShortLabelFromTitle,
  normalizeAgentLabel,
  slugifySessionLabel,
} from './shared/sessions.mjs';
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
const HANDOFF_IGNORED_TOOLS = new Set([
  'browser_status',
  'browser_list_tabs',
  'browser_configure_tab_group',
]);
const EXTERNAL_HANDOFF_GROUP_WINDOW_MS = 60_000;
const EXTERNAL_HANDOFF_TTL_MS = 15 * 60 * 1000;
const MAX_HANDOFF_ACTIONS = 6;
const VALID_AGENT_COLORS = new Set(AGENT_TAB_GROUP_COLORS);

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
    case 'TAB_OWNED_BY_OTHER_SESSION':
    case 'URL_BLOCKED':
    case 'AGENT_PREFIX_DISABLED':
    case 'AGENT_PREFIX_PERMANENT_DISABLED':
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
  workspaceCwd = resolveSafeProcessCwd(
    process.cwd(),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  ),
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
  let pendingRunnerStop = Promise.resolve();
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
   *   touchedTabIds: Set<number>,
   *   sessionKeys: Set<string>,
   * } | null}
   */
  let activeTurn = null;

  /** @type {Map<string, string>} */
  const appTitleCache = new Map();
  const CONVERSATION_POOL_CACHE_TTL_MS = 10_000;
  /** @type {{ items: Array<Record<string, unknown>> | null, fetchedAt: number }} */
  let conversationPoolCache = { items: null, fetchedAt: 0 };

  /**
   * @typedef {{
   *   sessionKey: string,
   *   label: string | null,
   *   hasExplicitLabel: boolean,
   *   color: 'blue' | 'purple' | 'cyan' | 'green' | 'orange' | 'pink' | 'yellow' | 'red',
   *   callerConversationId: string | null,
   *   metaSessionId: string | null,
   *   shimInstanceId: string | null,
   *   appConversationId: string | null,
   *   appConversationTitle: string | null,
   *   appRequestPreview: string | null,
   *   tabIds: Set<number>,
   *   activeRequests: Map<string, string>,
   *   createdAt: string,
   *   updatedAt: string,
   * }} AgentSessionState
   */

  /** @type {Map<string, AgentSessionState>} */
  const agentSessions = new Map();
  /** @type {Array<{ groupId: number, sessionKey: string, color: string }>} */
  let chromeManagedGroups = [];
  /**
   * Deterministic Level-2 tab ownership map: `tabId -> owner metadata`.
   * @type {Map<number, {
   *   sessionKey: string,
   *   callerConversationId: string | null,
   *   metaSessionId: string | null,
   *   shimInstanceId: string | null,
   *   openedByAgent: boolean,
   *   keepOpen: boolean,
   *   url: string | null,
   *   title: string | null,
   * }>}
   */
  const tabOwners = new Map();
  let nextAgentFallbackNumber = 1;

  /**
   * @typedef {{
   *   id: string,
   *   sessionKey: string,
   *   agentLabel: string | null,
   *   agentColor: string,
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
   * }} ExternalHandoffEntry
   */

  /** @type {Map<string, ExternalHandoffEntry>} */
  const externalHandoffsBySession = new Map();

  function pruneExpiredHandoffs() {
    const now = Date.now();
    for (const [key, handoff] of externalHandoffsBySession.entries()) {
      const updatedMs = Date.parse(handoff.updatedAt);
      if (!Number.isFinite(updatedMs) || now - updatedMs > handoffTtlMs) {
        externalHandoffsBySession.delete(key);
      }
    }
  }

  function getFreshExternalHandoffs() {
    pruneExpiredHandoffs();
    return [...externalHandoffsBySession.values()].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
  }

  function getFreshExternalHandoff() {
    return getFreshExternalHandoffs()[0] ?? null;
  }

  function isMultiAgentModeActive() {
    const liveSessionKeys = new Set();
    for (const session of agentSessions.values()) {
      const hasLiveState =
        session.tabIds.size > 0 ||
        session.activeRequests.size > 0 ||
        externalHandoffsBySession.has(session.sessionKey);
      if (hasLiveState) {
        liveSessionKeys.add(session.sessionKey);
        if (session.hasExplicitLabel) {
          return true;
        }
      }
    }
    for (const grp of chromeManagedGroups) {
      liveSessionKeys.add(grp.sessionKey);
    }
    return liveSessionKeys.size >= 2;
  }

  function getEffectiveSessionLabel(session) {
    if (session.label) {
      return session.label;
    }
    if (session.appConversationTitle) {
      return deriveShortLabelFromTitle(session.appConversationTitle);
    }
    return null;
  }

  function buildSessionDescriptors() {
    const multiAgent = isMultiAgentModeActive();
    const descriptors = [];
    for (const session of agentSessions.values()) {
      const hasHandoff = externalHandoffsBySession.has(session.sessionKey);
      if (
        session.tabIds.size === 0 &&
        session.activeRequests.size === 0 &&
        !hasHandoff
      ) {
        continue;
      }
      const derivedLabel = getEffectiveSessionLabel(session);
      const isNamedOrMulti = multiAgent || session.hasExplicitLabel;
      const effectiveLabel = isNamedOrMulti
        ? derivedLabel ||
          (session.sessionKey === DEFAULT_SOLO_SESSION_KEY
            ? 'Agent 1'
            : `Agent ${Math.max(1, descriptors.length + 1)}`)
        : null;
      descriptors.push({
        sessionKey: session.sessionKey,
        label: effectiveLabel,
        color: isNamedOrMulti ? session.color : 'blue',
        isMultiAgent: isNamedOrMulti,
        isRunning: session.activeRequests.size > 0,
        activeTools: [...session.activeRequests.values()],
        tabIds: [...session.tabIds],
        appConversationId: session.appConversationId,
        appConversationTitle: session.appConversationTitle,
        updatedAt: session.updatedAt,
      });
    }
    return descriptors.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  function toExtensionSessionPayload(session) {
    const multiAgent = isMultiAgentModeActive();
    const isNamedOrMulti = multiAgent || session.hasExplicitLabel;
    const derivedLabel = getEffectiveSessionLabel(session);
    return {
      sessionKey: session.sessionKey,
      label: isNamedOrMulti ? derivedLabel || 'Agent' : null,
      color: isNamedOrMulti ? session.color : 'blue',
      isSoloDefault: !isNamedOrMulti,
    };
  }

  let lastSyncedMultiAgentSignature = '';
  const HOOK_CALLER_TTL_MS = 10_000;
  /** @type {Array<{ conversationId: string, tool: string, url: string | null, tabId: number | null, title: string | null, at: number }>} */
  const recentHookCallers = [];

  function pruneHookCallers(now = Date.now()) {
    for (let i = recentHookCallers.length - 1; i >= 0; i -= 1) {
      if (now - recentHookCallers[i].at > HOOK_CALLER_TTL_MS) {
        recentHookCallers.splice(i, 1);
      }
    }
  }

  function recordHookCallerHint({ conversationId, tool, url = null, tabId = null, title = null }) {
    if (!isValidConversationId(conversationId) || typeof tool !== 'string' || !tool.trim()) {
      return;
    }
    const now = Date.now();
    pruneHookCallers(now);
    recentHookCallers.push({
      conversationId: conversationId.trim(),
      tool: tool.trim(),
      url: typeof url === 'string' && url.trim() ? url.trim() : null,
      tabId: typeof tabId === 'number' && Number.isInteger(tabId) && tabId > 0 ? tabId : null,
      title: typeof title === 'string' && title.trim() ? title.trim() : null,
      at: now,
    });
    if (recentHookCallers.length > 32) {
      recentHookCallers.splice(0, recentHookCallers.length - 32);
    }
  }

  function consumeHookCallerHint({ tool, args }) {
    pruneHookCallers();
    const argUrl = typeof args?.url === 'string' && args.url.trim() ? args.url.trim() : null;
    const argTabId =
      typeof args?.tabId === 'number' && Number.isInteger(args.tabId) && args.tabId > 0
        ? args.tabId
        : null;

    let matchIdx = -1;
    for (let i = recentHookCallers.length - 1; i >= 0; i -= 1) {
      const entry = recentHookCallers[i];
      if (entry.tool !== tool) {
        continue;
      }
      if (argUrl && entry.url && entry.url === argUrl) {
        matchIdx = i;
        break;
      }
      if (argTabId !== null && entry.tabId !== null && entry.tabId === argTabId) {
        matchIdx = i;
        break;
      }
      if (matchIdx === -1 && (!argUrl || !entry.url) && (argTabId === null || entry.tabId === null)) {
        matchIdx = i;
      }
    }
    if (matchIdx < 0) {
      return null;
    }
    const [matched] = recentHookCallers.splice(matchIdx, 1);
    return matched;
  }

  function syncExtensionSessions({ force = false } = {}) {
    if (!extensionSocket) {
      return;
    }
    const multiAgent = isMultiAgentModeActive();
    const sessions = [];
    for (const session of agentSessions.values()) {
      if (session.tabIds.size === 0) {
        continue;
      }
      const isNamedOrMulti = multiAgent || session.hasExplicitLabel;
      const derivedLabel = getEffectiveSessionLabel(session);
      sessions.push({
        sessionKey: session.sessionKey,
        ...(session.migratedFromSessionKey
          ? { previousSessionKey: session.migratedFromSessionKey }
          : {}),
        label: isNamedOrMulti ? derivedLabel || 'Agent' : null,
        color: isNamedOrMulti ? session.color : 'blue',
        isSoloDefault: !isNamedOrMulti,
        tabIds: [...session.tabIds],
      });
      if (session.migratedFromSessionKey) {
        session.migratedFromSessionKey = null;
      }
    }
    if (!force && !multiAgent && sessions.length === 0) {
      return;
    }
    const signature = JSON.stringify({ multiAgent, sessions });
    if (!force && !multiAgent && !lastSyncedMultiAgentSignature) {
      return;
    }
    if (!force && signature === lastSyncedMultiAgentSignature) {
      return;
    }
    lastSyncedMultiAgentSignature = multiAgent ? signature : '';
    extensionSocket.sendJson({
      type: 'sync_sessions',
      multiAgent,
      sessions,
    });
  }

  function broadcastSessionsUpdated() {
    broadcastToSidepanels({
      type: 'sessions_updated',
      sessions: buildSessionDescriptors(),
    });
  }

  function cleanupUnusedSession(sessionKey) {
    const session = agentSessions.get(sessionKey);
    if (!session) {
      return;
    }
    if (
      session.tabIds.size === 0 &&
      session.activeRequests.size === 0 &&
      !externalHandoffsBySession.has(sessionKey)
    ) {
      agentSessions.delete(sessionKey);
    }
  }

  function releaseTabOwnership(tabId) {
    const owner = tabOwners.get(tabId);
    if (!owner) {
      return;
    }
    tabOwners.delete(tabId);
    const session = agentSessions.get(owner.sessionKey);
    if (session) {
      session.tabIds.delete(tabId);
      if (
        session.tabIds.size === 0 &&
        session.activeRequests.size === 0 &&
        externalHandoffsBySession.has(owner.sessionKey)
      ) {
        externalHandoffsBySession.delete(owner.sessionKey);
        const remaining = getFreshExternalHandoffs();
        broadcastToSidepanels({
          type: 'external_handoff_dismissed',
          sessionKey: owner.sessionKey,
          handoffs: remaining,
          handoff: remaining[0] ?? null,
        });
      }
      cleanupUnusedSession(owner.sessionKey);
    }
  }

  function ensureAgentSession({
    sessionKey,
    sessionLabel = null,
    hasExplicitLabel = false,
    callerConversationId = null,
    metaSessionId = null,
    shimInstanceId = null,
    detectedApp = null,
  }) {
    const nowIso = new Date().toISOString();
    const existing = agentSessions.get(sessionKey);
    if (existing) {
      if (sessionLabel && !existing.label) {
        existing.label = sessionLabel;
      }
      if (hasExplicitLabel) {
        existing.hasExplicitLabel = true;
        if (sessionLabel) {
          existing.label = sessionLabel;
        }
      }
      if (callerConversationId && !existing.callerConversationId) {
        existing.callerConversationId = callerConversationId;
      }
      if (metaSessionId && !existing.metaSessionId) {
        existing.metaSessionId = metaSessionId;
      }
      if (shimInstanceId && !existing.shimInstanceId) {
        existing.shimInstanceId = shimInstanceId;
      }
      if (detectedApp?.id) {
        existing.appConversationId = existing.appConversationId ?? detectedApp.id;
        existing.appConversationTitle =
          detectedApp.title ?? existing.appConversationTitle;
        existing.appRequestPreview =
          detectedApp.latestUserPrompt ?? existing.appRequestPreview;
      }
      if (!existing.hasExplicitLabel && existing.appConversationTitle) {
        const refreshedLabel = deriveShortLabelFromTitle(existing.appConversationTitle);
        if (refreshedLabel) {
          existing.label = refreshedLabel;
        }
      }
      existing.updatedAt = nowIso;
      return existing;
    }

    const usedColors = [
      ...[...agentSessions.values()]
        .filter(
          (s) =>
            s.sessionKey !== sessionKey &&
            (s.tabIds.size > 0 ||
              s.activeRequests.size > 0 ||
              externalHandoffsBySession.has(s.sessionKey))
        )
        .map((s) => s.color),
      ...chromeManagedGroups
        .filter((grp) => grp.sessionKey !== sessionKey)
        .map((grp) => grp.color),
    ];
    const color = allocateAgentColor(usedColors);

    const derivedFromApp = detectedApp?.title
      ? deriveShortLabelFromTitle(detectedApp.title)
      : null;
    const isFallbackAgent =
      !sessionLabel &&
      !derivedFromApp &&
      sessionKey !== DEFAULT_SOLO_SESSION_KEY &&
      agentSessions.size > 0;
    const initialLabel =
      sessionLabel ??
      derivedFromApp ??
      (isFallbackAgent ? `Agent ${++nextAgentFallbackNumber}` : null);

    /** @type {AgentSessionState} */
    const created = {
      sessionKey,
      label: initialLabel,
      hasExplicitLabel: Boolean(hasExplicitLabel && sessionLabel),
      color,
      callerConversationId: callerConversationId ?? null,
      metaSessionId: metaSessionId ?? null,
      shimInstanceId: shimInstanceId ?? null,
      appConversationId: detectedApp?.id ?? null,
      appConversationTitle: detectedApp?.title ?? null,
      appRequestPreview: detectedApp?.latestUserPrompt ?? null,
      tabIds: new Set(),
      activeRequests: new Map(),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    agentSessions.set(sessionKey, created);
    return created;
  }

  function resolveSessionIdentity({
    tool,
    args,
    callerConversationId,
    metaSessionId,
    sessionLabel,
    shimInstanceId,
    detectedApp,
  }) {
    const cleanLabel = normalizeAgentLabel(sessionLabel);
    const explicitKey = cleanLabel
      ? `session:${slugifySessionLabel(cleanLabel) || cleanLabel}`
      : metaSessionId
        ? `meta:${metaSessionId}`
        : callerConversationId
          ? `conv:${callerConversationId}`
          : null;

    const requestedTabId =
      typeof args?.tabId === 'number' &&
      Number.isInteger(args.tabId) &&
      args.tabId > 0
        ? args.tabId
        : null;

    if (requestedTabId !== null) {
      const owner = tabOwners.get(requestedTabId);
      if (owner) {
        const hasConflictingExplicitLabel =
          Boolean(cleanLabel) &&
          `session:${slugifySessionLabel(cleanLabel) || cleanLabel}` !==
            owner.sessionKey;
        const hasConflictingConv =
          Boolean(callerConversationId) &&
          Boolean(owner.callerConversationId) &&
          callerConversationId !== owner.callerConversationId;
        const hasConflictingMeta =
          Boolean(metaSessionId) &&
          Boolean(owner.metaSessionId) &&
          metaSessionId !== owner.metaSessionId;
        const hasConflictingShim =
          Boolean(shimInstanceId) &&
          Boolean(owner.shimInstanceId) &&
          shimInstanceId !== owner.shimInstanceId &&
          !owner.sessionKey.startsWith('session:') &&
          (!callerConversationId || callerConversationId !== owner.callerConversationId);

        if (
          hasConflictingExplicitLabel ||
          hasConflictingConv ||
          hasConflictingMeta ||
          hasConflictingShim
        ) {
          return { conflict: true, ownerSessionKey: owner.sessionKey };
        }

        const session = ensureAgentSession({
          sessionKey: owner.sessionKey,
          sessionLabel: cleanLabel,
          hasExplicitLabel: Boolean(cleanLabel),
          callerConversationId,
          metaSessionId,
          shimInstanceId,
          detectedApp,
        });
        return { conflict: false, session };
      }
    }

    // Check if an existing un-scoped session already owns tabs from the same shim/conversation.
    let resolvedKey = explicitKey;
    if (!resolvedKey && detectedApp?.id) {
      resolvedKey = `conv:${detectedApp.id}`;
    }
    if (!resolvedKey && shimInstanceId) {
      const otherActiveShims = new Set(
        [...agentSessions.values()]
          .filter((s) => s.shimInstanceId && s.shimInstanceId !== shimInstanceId)
          .map((s) => s.shimInstanceId)
      );
      if (otherActiveShims.size > 0) {
        resolvedKey = `shim:${shimInstanceId}`;
      }
    }
    if (!resolvedKey) {
      resolvedKey = DEFAULT_SOLO_SESSION_KEY;
    }

    // If a 2nd session arrives with a different key and the 'default' solo session
    // already holds tabs/handoffs, migrate nothing forcibly but label cleanly.
    const session = ensureAgentSession({
      sessionKey: resolvedKey,
      sessionLabel: cleanLabel,
      hasExplicitLabel: Boolean(cleanLabel),
      callerConversationId,
      metaSessionId,
      shimInstanceId,
      detectedApp,
    });

    // If callerConversationId matches a previously named session that only had a
    // tab tool without `session`, inherit cleanly on open_tab/list_tabs too? No,
    // each explicit `session` label keeps its own session; tabId tools inherit above.
    void tool;
    return { conflict: false, session };
  }

  function recordExternalHandoff({ tool, args, resultData, detectedApp, session }) {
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

    pruneExpiredHandoffs();
    const targetSessionKey = session?.sessionKey ?? DEFAULT_SOLO_SESSION_KEY;
    const existing = externalHandoffsBySession.get(targetSessionKey) ?? null;

    // Preserve backward-compatible burst grouping when an early untagged call
    // upgrades into a detected App conversation in single-agent mode.
    let resolvedExisting = existing;
    if (
      !resolvedExisting &&
      targetSessionKey !== DEFAULT_SOLO_SESSION_KEY &&
      externalHandoffsBySession.size === 1 &&
      externalHandoffsBySession.has(DEFAULT_SOLO_SESSION_KEY)
    ) {
      const soloHandoff = externalHandoffsBySession.get(DEFAULT_SOLO_SESSION_KEY);
      const soloUpdatedMs = soloHandoff ? Date.parse(soloHandoff.updatedAt) : NaN;
      const withinBurst =
        Number.isFinite(soloUpdatedMs) &&
        nowMs - soloUpdatedMs <= handoffGroupWindowMs;
      if (withinBurst && soloHandoff && soloHandoff.appConversationId === null) {
        externalHandoffsBySession.delete(DEFAULT_SOLO_SESSION_KEY);
        resolvedExisting = { ...soloHandoff, sessionKey: targetSessionKey };
      }
    }

    const existingUpdatedMs = resolvedExisting
      ? Date.parse(resolvedExisting.updatedAt)
      : NaN;
    const withinBurstWindow =
      Number.isFinite(existingUpdatedMs) &&
      nowMs - existingUpdatedMs <= handoffGroupWindowMs;
    const sameKnownAppConversation =
      resolvedExisting !== null &&
      Boolean(resolvedExisting.appConversationId) &&
      Boolean(detectedApp?.id) &&
      resolvedExisting.appConversationId === detectedApp.id;
    const sameSessionKey =
      resolvedExisting !== null && resolvedExisting.sessionKey === targetSessionKey;
    const sameAppOrUpgrade =
      resolvedExisting !== null &&
      (sameKnownAppConversation ||
        sameSessionKey ||
        (withinBurstWindow &&
          (resolvedExisting.appConversationId === (detectedApp?.id ?? null) ||
            resolvedExisting.appConversationId === null ||
            detectedApp?.id === null ||
            detectedApp === null)));

    const actionItem = {
      id: crypto.randomUUID(),
      summary: actionSummary,
      tabId: rawTabId,
      tabUrl: rawUrl,
      at: nowIso,
    };

    const agentLabel = session
      ? session.label ||
        (session.appConversationTitle
          ? deriveShortLabelFromTitle(session.appConversationTitle)
          : null)
      : null;
    const agentColor = session?.color ?? 'blue';

    /** @type {ExternalHandoffEntry} */
    let updatedEntry;
    if (sameAppOrUpgrade && resolvedExisting) {
      const existingItems = Array.isArray(resolvedExisting.actionItems)
        ? resolvedExisting.actionItems
        : resolvedExisting.actions.map((summary, idx) => ({
            id: `${resolvedExisting.id}-item-${idx}`,
            summary,
            tabId:
              idx === resolvedExisting.actions.length - 1
                ? (resolvedExisting.tabId ?? null)
                : null,
            tabUrl:
              idx === resolvedExisting.actions.length - 1
                ? (resolvedExisting.tabUrl ?? null)
                : null,
            at: resolvedExisting.updatedAt,
          }));
      const lastItem = existingItems[existingItems.length - 1];
      const nextItems =
        lastItem &&
        lastItem.summary === actionSummary &&
        (lastItem.tabId ?? null) === (rawTabId ?? null)
          ? existingItems
          : [...existingItems, actionItem].slice(-MAX_HANDOFF_ACTIONS);
      const nextActions = nextItems.map((entry) => entry.summary);
      updatedEntry = {
        ...resolvedExisting,
        sessionKey: targetSessionKey,
        agentLabel: agentLabel ?? resolvedExisting.agentLabel ?? null,
        agentColor,
        appConversationId: detectedApp?.id ?? resolvedExisting.appConversationId,
        appConversationTitle:
          detectedApp?.title ?? resolvedExisting.appConversationTitle,
        appRequestPreview:
          detectedApp?.latestUserPrompt ?? resolvedExisting.appRequestPreview,
        actionSummary,
        actions: nextActions,
        actionItems: nextItems,
        tabId: rawTabId ?? resolvedExisting.tabId ?? null,
        tabUrl: rawUrl ?? resolvedExisting.tabUrl,
        tabTitle: rawTitle ?? resolvedExisting.tabTitle,
        updatedAt: nowIso,
      };
    } else {
      updatedEntry = {
        id: crypto.randomUUID(),
        sessionKey: targetSessionKey,
        agentLabel,
        agentColor,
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

    externalHandoffsBySession.set(targetSessionKey, updatedEntry);
    const allHandoffs = getFreshExternalHandoffs();

    broadcastToSidepanels({
      type: 'external_handoff',
      handoff: updatedEntry,
      handoffs: allHandoffs,
      sessions: buildSessionDescriptors(),
    });
  }

  function invalidateConversationPoolCache() {
    conversationPoolCache = { items: null, fetchedAt: 0 };
  }

  /** @type {Map<string, { resolve: (val: unknown) => void, reject: (err: unknown) => void, timer: ReturnType<typeof setTimeout>, tool: string, sessionKey: string, tabId: number | null }>} */
  const pendingRequests = new Map();
  let pingTimer = null;


  function collectSidePanelTurnCleanupScope(
    turn = null,
    conversationId = activeConversationId
  ) {
    const sessionKeySet = new Set();
    if (turn?.sessionKeys) {
      for (const sk of turn.sessionKeys) {
        if (typeof sk === 'string' && sk.trim()) {
          sessionKeySet.add(sk.trim());
        }
      }
    }
    if (typeof conversationId === 'string' && conversationId.trim()) {
      const cleanConvId = conversationId.trim();
      const convKey = `conv:${cleanConvId}`;
      if (agentSessions.has(convKey)) {
        sessionKeySet.add(convKey);
      }
      for (const session of agentSessions.values()) {
        if (session.callerConversationId === cleanConvId) {
          sessionKeySet.add(session.sessionKey);
        }
      }
    }

    const busyOtherTabIds = new Set();
    for (const pending of pendingRequests.values()) {
      if (
        pending.tabId !== null &&
        (!pending.sessionKey || !sessionKeySet.has(pending.sessionKey))
      ) {
        busyOtherTabIds.add(pending.tabId);
      }
    }

    const tabIdSet = new Set();
    if (turn?.touchedTabIds) {
      for (const tid of turn.touchedTabIds) {
        if (!Number.isInteger(tid) || tid <= 0 || busyOtherTabIds.has(tid)) {
          continue;
        }
        const owner = tabOwners.get(tid);
        if (!owner || sessionKeySet.has(owner.sessionKey)) {
          tabIdSet.add(tid);
        }
      }
    }
    for (const sk of sessionKeySet) {
      const session = agentSessions.get(sk);
      if (!session) continue;
      for (const tid of session.tabIds) {
        if (Number.isInteger(tid) && tid > 0 && !busyOtherTabIds.has(tid)) {
          tabIdSet.add(tid);
        }
      }
    }

    return {
      sessionKeys: [...sessionKeySet],
      tabIds: [...tabIdSet],
    };
  }

  function notifyExtensionTurnFinished(
    turn = null,
    conversationId = activeConversationId
  ) {
    if (!extensionSocket) {
      return;
    }
    const { sessionKeys, tabIds } = collectSidePanelTurnCleanupScope(
      turn,
      conversationId
    );
    extensionSocket.sendJson({
      type: 'turn_finished',
      sessionKeys,
      tabIds,
    });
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

      notifyExtensionTurnFinished(turn, finalId);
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
      notifyExtensionTurnFinished(turn, activeConversationId);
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
      notifyExtensionTurnFinished(turn, activeConversationId);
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
      notifyExtensionTurnFinished(turn, activeConversationId);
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
    const abortedTurn = activeTurn;
    if (activeTurn) {
      activeTurn.aborted = true;
    }
    activeTurn = null;
    try {
      await activeRunner?.abortTurn();
    } catch {
      // Best-effort abort.
    }
    notifyExtensionTurnFinished(abortedTurn, activeConversationId);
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
      const session = agentSessions.get(pending.sessionKey);
      session?.activeRequests.delete(requestId);
      pending.reject({ error: errorCode, message });
    }
    broadcastSessionsUpdated();
  }

  function rejectScopedPending({ sessionKey = null, tabId = null, errorCode, message }) {
    let rejectedCount = 0;
    for (const [requestId, pending] of pendingRequests.entries()) {
      const matchSession = sessionKey && pending.sessionKey === sessionKey;
      const matchTab = tabId !== null && pending.tabId === tabId;
      if (!matchSession && !matchTab) {
        continue;
      }
      clearTimeout(pending.timer);
      pendingRequests.delete(requestId);
      const session = agentSessions.get(pending.sessionKey);
      session?.activeRequests.delete(requestId);
      pending.reject({ error: errorCode, message });
      rejectedCount += 1;
    }
    broadcastSessionsUpdated();
    return rejectedCount;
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

      if (req.method === 'POST' && requestUrl.pathname === '/ipc/hook-caller') {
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
        const hookConvId =
          typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
        const hookTool = typeof body.tool === 'string' ? body.tool.trim() : '';
        if (!isValidConversationId(hookConvId) || !hookTool) {
          sendJson(res, 400, {
            ok: false,
            error: 'INVALID_REQUEST',
            message: 'Valid conversationId and tool are required.',
          });
          return;
        }
        recordHookCallerHint({
          conversationId: hookConvId,
          tool: hookTool,
          url: typeof body.url === 'string' ? body.url : null,
          tabId: typeof body.tabId === 'number' ? body.tabId : null,
          title: typeof body.title === 'string' ? body.title : null,
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && requestUrl.pathname === '/ipc/session-stop') {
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

        const conversationId =
          typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
        if (!isValidConversationId(conversationId)) {
          sendJson(res, 400, {
            ok: false,
            error: 'INVALID_REQUEST',
            message: 'Valid conversationId is required.',
          });
          return;
        }

        const matchedSessionsMap = new Map();
        const directSession = agentSessions.get(`conv:${conversationId}`);
        if (directSession) {
          matchedSessionsMap.set(directSession.sessionKey, directSession);
        }
        for (const session of agentSessions.values()) {
          if (
            session.callerConversationId === conversationId ||
            session.appConversationId === conversationId
          ) {
            matchedSessionsMap.set(session.sessionKey, session);
          }
        }
        const matchedSessions = [...matchedSessionsMap.values()];
        const matchedKeys = new Set(matchedSessions.map((s) => s.sessionKey));

        const remainingTempTabs = [];
        const userSharedTabIds = [];
        const allSessionTabIds = [];

        for (const [ownedTabId, owner] of tabOwners.entries()) {
          const matchesSession =
            matchedKeys.has(owner.sessionKey) ||
            owner.callerConversationId === conversationId;
          if (!matchesSession) {
            continue;
          }
          allSessionTabIds.push(ownedTabId);
          if (owner.openedByAgent === true) {
            if (!owner.keepOpen) {
              remainingTempTabs.push({
                tabId: ownedTabId,
                url: owner.url ?? null,
                title: owner.title ?? null,
              });
            }
          } else {
            userSharedTabIds.push(ownedTabId);
          }
        }

        const isSidePanelConversation =
          activeConversationId !== null && conversationId === activeConversationId;
        const terminationReason =
          typeof body.terminationReason === 'string'
            ? body.terminationReason.trim()
            : '';
        const continuationActive = body.continuationActive === true;
        const shouldPromptCleanup =
          terminationReason === 'NO_TOOL_CALL' &&
          !continuationActive &&
          remainingTempTabs.length > 0;

        let ungroupedCount = 0;
        if (!shouldPromptCleanup) {
          const ungroupTabIds = isSidePanelConversation ? [] : userSharedTabIds;
          const primarySessionKey = matchedSessions[0]?.sessionKey ?? null;
          if (
            extensionSocket &&
            (allSessionTabIds.length > 0 || ungroupTabIds.length > 0)
          ) {
            extensionSocket.sendJson({
              type: 'session_stop',
              ...(primarySessionKey ? { sessionKey: primarySessionKey } : {}),
              detachTabIds: allSessionTabIds,
              ungroupTabIds,
            });
          }
          for (const tid of ungroupTabIds) {
            releaseTabOwnership(tid);
          }
          ungroupedCount = ungroupTabIds.length;
          for (const session of matchedSessions) {
            if (session.tabIds.size === 0 && session.activeRequests.size === 0) {
              cleanupUnusedSession(session.sessionKey);
            }
          }
          syncExtensionSessions();
          broadcastSessionsUpdated();
        }

        sendJson(res, 200, {
          ok: true,
          found: matchedSessions.length > 0 || allSessionTabIds.length > 0,
          shouldPromptCleanup,
          remainingTempTabs,
          ungroupedCount,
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
        const explicitCallerConversationId =
          typeof body.callerConversationId === 'string' &&
          body.callerConversationId.trim().length > 0
            ? body.callerConversationId.trim()
            : null;
        const hookHint =
          !explicitCallerConversationId && body.callerSource !== 'sidepanel'
            ? consumeHookCallerHint({ tool, args })
            : null;
        const callerConversationId =
          explicitCallerConversationId ?? hookHint?.conversationId ?? null;
        const hookDetectedApp = hookHint
          ? {
              id: hookHint.conversationId,
              title: hookHint.title ?? null,
              latestUserPrompt: null,
            }
          : null;
        const metaSessionId =
          typeof body.metaSessionId === 'string' && body.metaSessionId.trim().length > 0
            ? body.metaSessionId.trim()
            : null;
        const sessionLabel =
          typeof body.sessionLabel === 'string' && body.sessionLabel.trim().length > 0
            ? body.sessionLabel.trim()
            : typeof args.session === 'string' && args.session.trim().length > 0
              ? args.session.trim()
              : null;
        const shimInstanceId =
          typeof body.shimInstanceId === 'string' && body.shimInstanceId.trim().length > 0
            ? body.shimInstanceId.trim()
            : null;
        const callerSource = body.callerSource === 'sidepanel' ? 'sidepanel' : 'mcp';

        const isFromActiveSidePanelTurn =
          callerSource === 'sidepanel' ||
          (callerConversationId !== null &&
            activeConversationId !== null &&
            callerConversationId === activeConversationId) ||
          (activeTurn !== null &&
            !callerConversationId &&
            !sessionLabel &&
            !metaSessionId);

        const isExternalHandoffCandidate =
          !isFromActiveSidePanelTurn && !HANDOFF_IGNORED_TOOLS.has(tool);

        const initialResolution = resolveSessionIdentity({
          tool,
          args,
          callerConversationId,
          metaSessionId,
          sessionLabel,
          shimInstanceId,
          detectedApp: hookDetectedApp,
        });

        if (initialResolution.conflict) {
          sendJson(res, 403, {
            ok: false,
            error: 'TAB_OWNED_BY_OTHER_SESSION',
            message: `Tab ${String(args.tabId)} belongs to another active agent session (${initialResolution.ownerSessionKey}). Open your own tab with browser_open_tab or list your tabs with browser_list_tabs.`,
          });
          return;
        }

        let activeSession = initialResolution.session;
        const wasMultiAgent = isMultiAgentModeActive();
        activeSession.activeRequests.set(requestId, tool);
        const nowMultiAgent = isMultiAgentModeActive();
        if (!wasMultiAgent && nowMultiAgent) {
          syncExtensionSessions();
        }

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

        const requestedTabId =
          typeof args?.tabId === 'number' &&
          Number.isInteger(args.tabId) &&
          args.tabId > 0
            ? args.tabId
            : null;
        if (isFromActiveSidePanelTurn && activeTurn) {
          activeTurn.sessionKeys.add(activeSession.sessionKey);
          if (requestedTabId !== null) {
            activeTurn.touchedTabIds.add(requestedTabId);
          }
        }
        const sessionPayload = toExtensionSessionPayload(activeSession);

        broadcastToSidepanels({
          type: 'tool_activity',
          active: true,
          tool,
          sessionKey: activeSession.sessionKey,
        });
        broadcastSessionsUpdated();

        try {
          const result = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              pendingRequests.delete(requestId);
              activeSession.activeRequests.delete(requestId);
              broadcastSessionsUpdated();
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

            pendingRequests.set(requestId, {
              resolve,
              reject,
              timer,
              tool,
              sessionKey: activeSession.sessionKey,
              tabId: requestedTabId,
            });
            extensionSocket.sendJson({
              type: 'tool_request',
              requestId,
              tool,
              args,
              session: sessionPayload,
            });
          });

          activeSession.activeRequests.delete(requestId);
          const detectedApp = detectAppPromise ? await detectAppPromise : null;

          let sessionKeyUpgraded = false;
          // Upgrade solo default session into detected App conversation when unambiguous.
          if (
            detectedApp?.id &&
            activeSession.sessionKey === DEFAULT_SOLO_SESSION_KEY &&
            !agentSessions.has(`conv:${detectedApp.id}`)
          ) {
            const upgradedKey = `conv:${detectedApp.id}`;
            agentSessions.delete(DEFAULT_SOLO_SESSION_KEY);
            activeSession.migratedFromSessionKey = DEFAULT_SOLO_SESSION_KEY;
            activeSession.sessionKey = upgradedKey;
            activeSession.appConversationId = detectedApp.id;
            activeSession.appConversationTitle =
              detectedApp.title ?? activeSession.appConversationTitle;
            activeSession.appRequestPreview =
              detectedApp.latestUserPrompt ?? activeSession.appRequestPreview;
            agentSessions.set(upgradedKey, activeSession);
            for (const [ownedTabId, ownerMeta] of tabOwners.entries()) {
              if (ownerMeta.sessionKey === DEFAULT_SOLO_SESSION_KEY) {
                tabOwners.set(ownedTabId, { ...ownerMeta, sessionKey: upgradedKey });
              }
            }
            if (!agentSessions.has(DEFAULT_SOLO_SESSION_KEY)) {
              for (const grp of chromeManagedGroups) {
                if (grp.sessionKey === DEFAULT_SOLO_SESSION_KEY) {
                  grp.sessionKey = upgradedKey;
                }
              }
            }
            sessionKeyUpgraded = true;
          } else if (detectedApp?.id) {
            activeSession.appConversationId =
              activeSession.appConversationId ?? detectedApp.id;
            activeSession.appConversationTitle =
              detectedApp.title ?? activeSession.appConversationTitle;
            activeSession.appRequestPreview =
              detectedApp.latestUserPrompt ?? activeSession.appRequestPreview;
          }

          if (!activeSession.hasExplicitLabel) {
            const derivedFromTitle = activeSession.appConversationTitle
              ? deriveShortLabelFromTitle(activeSession.appConversationTitle)
              : null;
            if (derivedFromTitle) {
              activeSession.label = derivedFromTitle;
            }
          }

          const resultObj =
            result?.data && typeof result.data === 'object' && !Array.isArray(result.data)
              ? result.data
              : {};
          const returnedTabId =
            typeof resultObj.tabId === 'number' &&
            Number.isInteger(resultObj.tabId) &&
            resultObj.tabId > 0
              ? resultObj.tabId
              : null;
          const resultUrl =
            typeof resultObj.url === 'string' && resultObj.url.trim()
              ? resultObj.url.trim().slice(0, 512)
              : typeof args?.url === 'string' && args.url.trim()
                ? args.url.trim().slice(0, 512)
                : null;
          const resultTitle =
            typeof resultObj.title === 'string' && resultObj.title.trim()
              ? resultObj.title.replace(/\s+/g, ' ').trim().slice(0, 120)
              : null;

          if (
            (tool === 'browser_open_tab' || tool === 'browser_request_access') &&
            returnedTabId !== null
          ) {
            const openedByAgent = tool === 'browser_open_tab';
            const keepOpen = openedByAgent ? Boolean(args?.keepOpen) : true;
            tabOwners.set(returnedTabId, {
              sessionKey: activeSession.sessionKey,
              callerConversationId,
              metaSessionId,
              shimInstanceId,
              openedByAgent,
              keepOpen,
              url: resultUrl,
              title: resultTitle,
            });
            activeSession.tabIds.add(returnedTabId);
            if (!activeSession.hasExplicitLabel && !activeSession.label) {
              const siteFallback = deriveLabelFromUrl(resultUrl);
              if (siteFallback) {
                activeSession.label = siteFallback;
              }
            }
          } else if (tool === 'browser_close_tab' && requestedTabId !== null) {
            releaseTabOwnership(requestedTabId);
          } else if (tool === 'browser_release_tab' && requestedTabId !== null) {
            if (args?.ungroup !== false) {
              releaseTabOwnership(requestedTabId);
            } else {
              const existingOwner = tabOwners.get(requestedTabId);
              if (existingOwner) {
                tabOwners.set(requestedTabId, {
                  ...existingOwner,
                  keepOpen: true,
                  ...(resultUrl ? { url: resultUrl } : {}),
                  ...(resultTitle ? { title: resultTitle } : {}),
                });
              }
            }
          } else if (requestedTabId !== null && (resultUrl || resultTitle)) {
            const existingOwner = tabOwners.get(requestedTabId);
            if (existingOwner) {
              tabOwners.set(requestedTabId, {
                ...existingOwner,
                ...(resultUrl ? { url: resultUrl } : {}),
                ...(resultTitle ? { title: resultTitle } : {}),
              });
            }
          }

          if (isFromActiveSidePanelTurn && activeTurn) {
            activeTurn.sessionKeys.add(activeSession.sessionKey);
            if (returnedTabId !== null) {
              activeTurn.touchedTabIds.add(returnedTabId);
            }
          }

          syncExtensionSessions({ force: sessionKeyUpgraded });

          broadcastToSidepanels({
            type: 'tool_activity',
            active: false,
            tool,
            sessionKey: activeSession.sessionKey,
          });
          const skipClosedLastTabHandoff =
            (tool === 'browser_close_tab' ||
              (tool === 'browser_release_tab' && args?.ungroup !== false)) &&
            activeSession.tabIds.size === 0;
          if (
            isExternalHandoffCandidate &&
            !isFromActiveSidePanelTurn &&
            !skipClosedLastTabHandoff
          ) {
            recordExternalHandoff({
              tool,
              args,
              resultData: result?.data ?? result,
              detectedApp,
              session: activeSession,
            });
          } else {
            broadcastSessionsUpdated();
          }
          sendJson(res, 200, {
            ok: true,
            data: result?.data ?? result,
            origin: result?.origin ?? null,
          });
        } catch (err) {
          activeSession.activeRequests.delete(requestId);
          cleanupUnusedSession(activeSession.sessionKey);
          broadcastToSidepanels({
            type: 'tool_activity',
            active: false,
            tool,
            sessionKey: activeSession.sessionKey,
          });
          broadcastSessionsUpdated();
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
            chromeManagedGroups = [];
            rejectAllPending(
              'EXTENSION_DISCONNECTED',
              'Chromium extension connection was replaced by a newer instance.'
            );
            previousSocket.close(4009, 'Replaced by newer extension connection');
          } else {
            extensionSocket = ws;
            chromeManagedGroups = [];
          }
          lastSyncedMultiAgentSignature = '';
          process.stderr.write(`[antigravity-browser-hub] /ws/extension auth_ok (${pairing.extensionId})\n`);
          ws.sendJson({ type: 'auth_ok', extensionId: pairing.extensionId });
          if ([...agentSessions.values()].some((s) => s.tabIds.size > 0)) {
            syncExtensionSessions({ force: true });
          }
          broadcastToSidepanels({ type: 'extension_status', connected: true });
        } else {
          clearIdleRunnerTimer();
          sidepanelSockets.add(ws);
          const freshHandoffs = getFreshExternalHandoffs();
          const freshHandoff = freshHandoffs[0] ?? null;
          ws.sendJson({
            type: 'auth_ok',
            extensionConnected: Boolean(extensionSocket),
            activeConversationId,
            activeModel: activeModel ?? 'auto',
            chatBusy: Boolean(activeTurn),
            activeSessions: buildSessionDescriptors(),
            ...(freshHandoff ? { externalHandoff: freshHandoff } : {}),
            ...(freshHandoffs.length > 0 ? { externalHandoffs: freshHandoffs } : {}),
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

        if (msg?.type === 'tab_closed' && typeof msg.tabId === 'number') {
          releaseTabOwnership(msg.tabId);
          syncExtensionSessions();
          broadcastSessionsUpdated();
          return;
        }

        if (msg?.type === 'tabs_unshared' && Array.isArray(msg.tabIds)) {
          for (const rawTabId of msg.tabIds) {
            if (typeof rawTabId === 'number') {
              releaseTabOwnership(rawTabId);
            }
          }
          syncExtensionSessions();
          broadcastSessionsUpdated();
          return;
        }

        if (msg?.type === 'managed_groups_sync' && Array.isArray(msg.groups)) {
          const nextGroups = [];
          let sessionColorUpdated = false;
          for (const rawGroup of msg.groups) {
            if (!rawGroup || typeof rawGroup !== 'object') {
              continue;
            }
            const groupId = rawGroup.groupId;
            const sessionKey =
              typeof rawGroup.sessionKey === 'string' && rawGroup.sessionKey.trim()
                ? rawGroup.sessionKey.trim()
                : '';
            const color =
              typeof rawGroup.color === 'string' && VALID_AGENT_COLORS.has(rawGroup.color)
                ? rawGroup.color
                : '';
            if (!Number.isInteger(groupId) || groupId <= 0 || !sessionKey || !color) {
              continue;
            }
            nextGroups.push({ groupId, sessionKey, color });
            const matchedSession = agentSessions.get(sessionKey);
            if (matchedSession && matchedSession.color !== color) {
              matchedSession.color = color;
              sessionColorUpdated = true;
              const handoff = externalHandoffsBySession.get(sessionKey);
              if (handoff && handoff.agentColor !== color) {
                handoff.agentColor = color;
              }
            }
          }
          chromeManagedGroups = nextGroups;
          if (sessionColorUpdated) {
            broadcastSessionsUpdated();
          }
          return;
        }

        if (msg?.type === 'user_takeover') {
          const takeoverSessionKey =
            typeof msg.sessionKey === 'string' && msg.sessionKey.trim()
              ? msg.sessionKey.trim()
              : null;
          const takeoverTabId =
            typeof msg.tabId === 'number' && Number.isInteger(msg.tabId)
              ? msg.tabId
              : null;

          if (takeoverSessionKey || takeoverTabId !== null) {
            rejectScopedPending({
              sessionKey: takeoverSessionKey,
              tabId: takeoverTabId,
              errorCode: 'USER_TAKEOVER',
              message: 'User stopped automation and took over browser control.',
            });
            broadcastToSidepanels({
              type: 'user_takeover',
              ...(takeoverSessionKey ? { sessionKey: takeoverSessionKey } : {}),
              ...(takeoverTabId !== null ? { tabId: takeoverTabId } : {}),
            });
            return;
          }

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
            externalHandoffsBySession.clear();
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
          const targetSessionKey =
            typeof msg.sessionKey === 'string' && msg.sessionKey.trim()
              ? msg.sessionKey.trim()
              : null;
          if (targetSessionKey) {
            externalHandoffsBySession.delete(targetSessionKey);
            cleanupUnusedSession(targetSessionKey);
            const remaining = getFreshExternalHandoffs();
            broadcastToSidepanels({
              type: 'external_handoff_dismissed',
              sessionKey: targetSessionKey,
              handoffs: remaining,
              handoff: remaining[0] ?? null,
            });
          } else {
            externalHandoffsBySession.clear();
            for (const key of [...agentSessions.keys()]) {
              cleanupUnusedSession(key);
            }
            broadcastToSidepanels({
              type: 'external_handoff_dismissed',
              handoffs: [],
            });
          }
          broadcastSessionsUpdated();
          return;
        }

        if (msg?.type === 'remove_external_handoff_action') {
          const requestedSessionKey =
            typeof msg.sessionKey === 'string' && msg.sessionKey.trim()
              ? msg.sessionKey.trim()
              : null;
          const requestedHandoffId =
            typeof msg.handoffId === 'string' && msg.handoffId.trim()
              ? msg.handoffId.trim()
              : null;
          pruneExpiredHandoffs();
          const current = requestedSessionKey
            ? externalHandoffsBySession.get(requestedSessionKey) ?? null
            : requestedHandoffId
              ? [...externalHandoffsBySession.values()].find(
                  (entry) => entry.id === requestedHandoffId
                ) ?? null
              : getFreshExternalHandoff();
          if (!current) {
            const remaining = getFreshExternalHandoffs();
            broadcastToSidepanels({
              type: 'external_handoff_dismissed',
              ...(requestedSessionKey ? { sessionKey: requestedSessionKey } : {}),
              handoffs: remaining,
              handoff: remaining[0] ?? null,
            });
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
            externalHandoffsBySession.delete(current.sessionKey);
            cleanupUnusedSession(current.sessionKey);
            const remaining = getFreshExternalHandoffs();
            broadcastToSidepanels({
              type: 'external_handoff_dismissed',
              sessionKey: current.sessionKey,
              handoffs: remaining,
              handoff: remaining[0] ?? null,
            });
            broadcastSessionsUpdated();
            return;
          }

          const latestRemaining = nextItems[nextItems.length - 1];
          const updatedHandoff = {
            ...current,
            actionSummary: latestRemaining.summary,
            actions: nextItems.map((item) => item.summary),
            actionItems: nextItems,
            tabId: latestRemaining.tabId ?? current.tabId ?? null,
            tabUrl: latestRemaining.tabUrl ?? current.tabUrl,
            updatedAt: new Date().toISOString(),
          };
          externalHandoffsBySession.set(current.sessionKey, updatedHandoff);
          const allHandoffs = getFreshExternalHandoffs();
          broadcastToSidepanels({
            type: 'external_handoff',
            handoff: updatedHandoff,
            handoffs: allHandoffs,
            sessions: buildSessionDescriptors(),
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
            const deletedTurn = activeTurn;
            const deletedConvId = activeConversationId;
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
              notifyExtensionTurnFinished(deletedTurn, deletedConvId);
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
          const handoffSessionKey =
            typeof msg.handoffSessionKey === 'string' && msg.handoffSessionKey.trim()
              ? msg.handoffSessionKey.trim()
              : typeof handoffContext?.sessionKey === 'string' &&
                  handoffContext.sessionKey.trim()
                ? handoffContext.sessionKey.trim()
                : null;
          if (handoffSessionKey) {
            externalHandoffsBySession.delete(handoffSessionKey);
            cleanupUnusedSession(handoffSessionKey);
            const remaining = getFreshExternalHandoffs();
            broadcastToSidepanels({
              type: 'external_handoff_dismissed',
              sessionKey: handoffSessionKey,
              handoffs: remaining,
              handoff: remaining[0] ?? null,
            });
            broadcastSessionsUpdated();
          } else {
            externalHandoffsBySession.clear();
          }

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
            touchedTabIds: new Set(),
            sessionKeys: new Set(),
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
          const targetSessionKey =
            typeof msg.sessionKey === 'string' && msg.sessionKey.trim()
              ? msg.sessionKey.trim()
              : null;
          if (targetSessionKey) {
            if (extensionSocket) {
              extensionSocket.sendJson({
                type: 'emergency_stop',
                sessionKey: targetSessionKey,
              });
            }
            rejectScopedPending({
              sessionKey: targetSessionKey,
              errorCode: 'USER_TAKEOVER',
              message: 'User triggered Stop / Take over from Side Panel.',
            });
            broadcastToSidepanels({
              type: 'user_takeover',
              sessionKey: targetSessionKey,
            });
            return;
          }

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
          if (extensionSocket) {
            extensionSocket.sendJson({ type: 'bridge_restarting' });
          }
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
        chromeManagedGroups = [];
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
    async stop({ waitForRunner = true } = {}) {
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
        pendingRunnerStop = Promise.resolve(runnerToStop.stop()).catch(() => {});
      }

      await new Promise((resolve, reject) => {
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

      if (waitForRunner) {
        await pendingRunnerStop;
      }
    },
    waitForRunnerStop() {
      return pendingRunnerStop;
    },
  };
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(SCRIPT_DIR, '..');

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() ===
    fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  releasePluginDirCwd(PLUGIN_ROOT);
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
        await hub.stop({ waitForRunner: false });
      } catch {
        // Proceed with respawn even if shutdown returned a transient error.
      }
      const scriptPath = fileURLToPath(import.meta.url);
      const child = spawn(process.execPath, [scriptPath], {
        cwd: resolveSafeProcessCwd(process.cwd(), PLUGIN_ROOT),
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
      await hub.waitForRunnerStop();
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
