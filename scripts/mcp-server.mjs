#!/usr/bin/env node
/**
 * Antigravity Browser MCP Server (stdio JSON-RPC 2.0, zero dependencies).
 *
 * Thin stdio shim that automatically elects/connects to the single-instance
 * Bridge Hub on 127.0.0.1, forwards tool invocations over authenticated Local IPC,
 * enforces URL allowlists, and wraps returned page data in untrusted delimiters.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  PROTOCOL_VERSION,
  SERVER_INFO,
  getHubStatePath,
  isUrlAllowed,
  releasePluginDirCwd,
  resolveSafeProcessCwd,
  wrapUntrustedPageContent,
} from './shared/constants.mjs';
import { extractCallerSessionHints } from './shared/sessions.mjs';
import { MCP_TOOLS, TOOL_NAMES } from './shared/tools.mjs';

const DEFAULT_SHIM_INSTANCE_ID = crypto.randomUUID();
const HUB_HEALTH_CACHE_TTL_MS = 10_000;

/** @type {Map<string, { hubUrl: string, hubSecret: string, checkedAt: number }>} */
const healthyHubCache = new Map();
/** @type {Map<string, Promise<void>>} */
const rpcTabQueues = new Map();

const UNTRUSTED_CONTENT_TOOLS = new Set([
  'browser_snapshot',
  'browser_console_logs',
  'browser_network_requests',
  'browser_evaluate',
]);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(SCRIPT_DIR, '..');

/**
 * Reads `hub.json` from `stateDir` if present and valid.
 * @param {string} stateDir
 */
function readHubState(stateDir) {
  const hubFilePath = path.join(stateDir, 'hub.json');
  try {
    if (!fs.existsSync(hubFilePath)) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(hubFilePath, 'utf8'));
    if (
      parsed &&
      typeof parsed.port === 'number' &&
      typeof parsed.hubSecret === 'string' &&
      parsed.hubSecret.length > 0
    ) {
      return parsed;
    }
  } catch {
    // Ignore transient reads during leader startup.
  }
  return null;
}

/**
 * Probes the Bridge Hub health endpoint with a short timeout.
 * @param {string} hubHost
 * @param {number} hubPort
 */
async function probeBridgeHealth(hubHost, hubPort) {
  const hubUrl = `http://${hubHost}:${hubPort}`;
  try {
    const response = await fetch(`${hubUrl}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) {
      return { ok: false, hubUrl, error: `HTTP ${response.status}` };
    }
    const data = await response.json();
    return { ok: Boolean(data?.ok), hubUrl, health: data };
  } catch (err) {
    return {
      ok: false,
      hubUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Ensures the singleton Bridge Hub is running and returns its URL and IPC secret.
 * If unreachable and `autoSpawn` is true, launches `bridge-hub.mjs` detached.
 *
 * @param {{ hubHost?: string, hubPort?: number, stateDir?: string, autoSpawn?: boolean }} [options]
 * @returns {Promise<{ reachable: boolean, hubUrl: string, hubSecret: string | null, health?: unknown, error?: string }>}
 */
export async function ensureBridgeHub({
  hubHost = DEFAULT_HUB_HOST,
  hubPort = DEFAULT_HUB_PORT,
  stateDir = path.dirname(getHubStatePath()),
  autoSpawn = true,
} = {}) {
  const hubUrl = `http://${hubHost}:${hubPort}`;

  const existingState = readHubState(stateDir);
  const initialProbe = await probeBridgeHealth(hubHost, hubPort);
  if (initialProbe.ok) {
    return {
      reachable: true,
      hubUrl,
      hubSecret:
        existingState && existingState.port === hubPort ? existingState.hubSecret : null,
      health: initialProbe.health,
    };
  }

  if (!autoSpawn) {
    return {
      reachable: false,
      hubUrl,
      hubSecret: null,
      error: initialProbe.error ?? 'Bridge Hub unreachable',
    };
  }

  const hubScriptPath = path.join(SCRIPT_DIR, 'bridge-hub.mjs');
  const child = spawn(process.execPath, [hubScriptPath], {
    cwd: resolveSafeProcessCwd(process.cwd(), PLUGIN_ROOT),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      ANTIGRAVITY_BROWSER_PORT: String(hubPort),
      ANTIGRAVITY_BROWSER_STATE_DIR: stateDir,
    },
  });
  child.unref();

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    await delay(100);
    const probe = await probeBridgeHealth(hubHost, hubPort);
    const state = readHubState(stateDir);
    if (probe.ok && state && state.port === hubPort) {
      return {
        reachable: true,
        hubUrl,
        hubSecret: state.hubSecret,
        health: probe.health,
      };
    }
  }

  return {
    reachable: false,
    hubUrl,
    hubSecret: null,
    error: 'Timed out waiting for Bridge Hub startup.',
  };
}

/**
 * Formats an MCP text tool result.
 * @param {unknown} payload
 * @param {boolean} [isError]
 */
function buildToolResult(payload, isError = false) {
  const text =
    typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return isError
    ? { isError: true, content: [{ type: 'text', text }] }
    : { content: [{ type: 'text', text }] };
}

/**
 * Calls a Local IPC endpoint on the running Bridge Hub.
 * @param {string} hubUrl
 * @param {string} hubSecret
 * @param {string} endpoint
 * @param {{ method?: string, body?: unknown, timeoutMs?: number }} [options]
 */
async function callHubIpc(
  hubUrl,
  hubSecret,
  endpoint,
  { method = 'GET', body, timeoutMs = 35_000 } = {}
) {
  const headers = {
    'X-Antigravity-Hub-Secret': hubSecret,
  };
  let serializedBody;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(body);
  }

  const response = await fetch(`${hubUrl}${endpoint}`, {
    method,
    headers,
    body: serializedBody,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const parsed = await response.json();
  return { status: response.status, body: parsed };
}

function getHubCacheKey(hubHost, hubPort, stateDir) {
  return `${hubHost}:${hubPort}:${stateDir}`;
}

async function resolveHubForToolCall({
  hubHost,
  hubPort,
  stateDir,
  autoSpawn,
  bypassCache = false,
}) {
  const key = getHubCacheKey(hubHost, hubPort, stateDir);
  if (!bypassCache) {
    const cached = healthyHubCache.get(key);
    if (cached && Date.now() - cached.checkedAt < HUB_HEALTH_CACHE_TTL_MS) {
      return {
        reachable: true,
        hubUrl: cached.hubUrl,
        hubSecret: cached.hubSecret,
      };
    }
  }
  const hub = await ensureBridgeHub({ hubHost, hubPort, stateDir, autoSpawn });
  if (hub.reachable && hub.hubSecret) {
    healthyHubCache.set(key, {
      hubUrl: hub.hubUrl,
      hubSecret: hub.hubSecret,
      checkedAt: Date.now(),
    });
  } else {
    healthyHubCache.delete(key);
  }
  return hub;
}

async function runWithTabRpcOrder(queueKey, fn) {
  if (!queueKey) {
    return fn();
  }
  const prev = rpcTabQueues.get(queueKey) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  rpcTabQueues.set(queueKey, tail);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (rpcTabQueues.get(queueKey) === tail) {
      rpcTabQueues.delete(queueKey);
    }
  }
}

/**
 * Handles a single JSON-RPC 2.0 request/notification message.
 * @param {Record<string, unknown>} message
 * @param {{
 *   send: (payload: unknown) => void,
 *   hubHost?: string,
 *   hubPort?: number,
 *   stateDir?: string,
 *   autoSpawn?: boolean,
 * }} context
 */
export async function handleRpcMessage(message, context) {
  const {
    send,
    hubHost = DEFAULT_HUB_HOST,
    hubPort = DEFAULT_HUB_PORT,
    stateDir = path.dirname(getHubStatePath()),
    autoSpawn = true,
  } = context;
  const id = message?.id;
  const method = message?.method;
  const params =
    message?.params && typeof paramsOrEmpty(message.params) === 'object'
      ? message.params
      : {};

  // JSON-RPC notifications have no id and must not receive a response.
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const clientVersion =
        typeof params.protocolVersion === 'string'
          ? params.protocolVersion
          : undefined;
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      send({
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs =
        params.arguments && typeof params.arguments === 'object'
          ? params.arguments
          : {};

      if (!TOOL_NAMES.has(toolName)) {
        send({
          jsonrpc: '2.0',
          id,
          result: buildToolResult(`Unknown tool: ${toolName}`, true),
        });
        return;
      }

      if (typeof toolArgs.url === 'string') {
        const check = isUrlAllowed(toolArgs.url);
        if (!check.allowed) {
          send({
            jsonrpc: '2.0',
            id,
            result: buildToolResult(
              { error: 'URL_BLOCKED', message: check.reason },
              true
            ),
          });
          return;
        }
      }

      const tabQueueKey =
        typeof toolArgs.tabId === 'number' &&
        Number.isInteger(toolArgs.tabId) &&
        toolArgs.tabId > 0
          ? `${hubHost}:${hubPort}:${toolArgs.tabId}`
          : null;

      await runWithTabRpcOrder(tabQueueKey, async () => {
        const hub = await resolveHubForToolCall({
          hubHost,
          hubPort,
          stateDir,
          autoSpawn,
          bypassCache: toolName === 'browser_status',
        });

        if (toolName === 'browser_status') {
          if (!hub.reachable) {
            send({
              jsonrpc: '2.0',
              id,
              result: buildToolResult(
                {
                  bridgeReachable: false,
                  extensionConnected: false,
                  paired: false,
                  hubUrl: hub.hubUrl,
                  error: hub.error,
                },
                false
              ),
            });
            return;
          }

          if (!hub.hubSecret) {
            send({
              jsonrpc: '2.0',
              id,
              result: buildToolResult(
                {
                  bridgeReachable: true,
                  extensionConnected: Boolean(hub.health?.extensionConnected),
                  paired: Boolean(hub.health?.paired),
                  hubUrl: hub.hubUrl,
                },
                false
              ),
            });
            return;
          }

          const ipc = await callHubIpc(hub.hubUrl, hub.hubSecret, '/ipc/status');
          const statusPayload = {
            bridgeReachable: true,
            extensionConnected: Boolean(ipc.body?.extensionConnected),
            paired: Boolean(ipc.body?.paired),
            extensionId: ipc.body?.extensionId ?? null,
            pairingCode: ipc.body?.pairingCode ?? null,
            hubUrl: hub.hubUrl,
            nextStep: !ipc.body?.paired
              ? 'Enter this 6-character pairingCode inside the Antigravity Browser Chromium extension Side Panel to pair.'
              : !ipc.body?.extensionConnected
                ? 'Open Chromium with the Antigravity Browser extension enabled so it connects to the local hub.'
                : 'Ready. Open a tab with browser_open_tab or ask to share the active tab with browser_request_access.',
          };

          send({
            jsonrpc: '2.0',
            id,
            result: buildToolResult(statusPayload, false),
          });
          return;
        }

        if (!hub.reachable || !hub.hubSecret) {
          send({
            jsonrpc: '2.0',
            id,
            result: buildToolResult(
              {
                error: 'BRIDGE_UNAVAILABLE',
                tool: toolName,
                message:
                  hub.error ??
                  'Bridge Hub is unavailable or missing hubSecret. Run browser_status first.',
              },
              true
            ),
          });
          return;
        }

        const bridgeTimeoutMs = computeToolBridgeTimeoutMs(toolName, toolArgs);
        const sessionHints = extractCallerSessionHints({
          params,
          toolArgs,
          context,
          env: process.env,
          defaultShimId: DEFAULT_SHIM_INSTANCE_ID,
        });
        const hubKey = getHubCacheKey(hubHost, hubPort, stateDir);
        const ipcBody = {
          tool: toolName,
          args: toolArgs,
          timeoutMs: bridgeTimeoutMs,
          ...(sessionHints.callerConversationId
            ? { callerConversationId: sessionHints.callerConversationId }
            : {}),
          ...(sessionHints.rootConversationId
            ? { rootConversationId: sessionHints.rootConversationId }
            : {}),
          ...(sessionHints.metaSessionId
            ? { metaSessionId: sessionHints.metaSessionId }
            : {}),
          ...(sessionHints.sessionLabel
            ? { sessionLabel: sessionHints.sessionLabel }
            : {}),
          ...(sessionHints.shimInstanceId
            ? { shimInstanceId: sessionHints.shimInstanceId }
            : {}),
          ...(sessionHints.callerSource
            ? { callerSource: sessionHints.callerSource }
            : {}),
        };
        let ipc;
        try {
          ipc = await callHubIpc(hub.hubUrl, hub.hubSecret, '/ipc/tool', {
            method: 'POST',
            body: ipcBody,
            timeoutMs: bridgeTimeoutMs + 5_000,
          });
        } catch (err) {
          healthyHubCache.delete(hubKey);
          const refreshed = await resolveHubForToolCall({
            hubHost,
            hubPort,
            stateDir,
            autoSpawn,
            bypassCache: true,
          });
          if (!refreshed.reachable || !refreshed.hubSecret) {
            throw err;
          }
          ipc = await callHubIpc(refreshed.hubUrl, refreshed.hubSecret, '/ipc/tool', {
            method: 'POST',
            body: ipcBody,
            timeoutMs: bridgeTimeoutMs + 5_000,
          });
        }

        if (!ipc.body?.ok) {
          if (ipc.status === 401 || ipc.status >= 500) {
            healthyHubCache.delete(hubKey);
          }
          send({
            jsonrpc: '2.0',
            id,
            result: buildToolResult(
              {
                error: ipc.body?.error ?? 'TOOL_EXECUTION_FAILED',
                tool: toolName,
                message:
                  ipc.body?.message ??
                  'Tool execution failed in the Chromium extension.',
              },
              true
            ),
          });
          return;
        }

        const data = ipc.body.data;
        const origin = ipc.body.origin ?? data?.origin ?? 'unknown';

        if (
          toolName === 'browser_screenshot' &&
          data &&
          typeof data.base64Png === 'string' &&
          data.base64Png.length > 0
        ) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'image',
                  data: data.base64Png,
                  mimeType: 'image/png',
                },
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      tabId: data.tabId,
                      origin,
                      fullPage: Boolean(data.fullPage),
                      ...(typeof data.viewportWidth === 'number'
                        ? { viewportWidth: data.viewportWidth }
                        : {}),
                      ...(typeof data.viewportHeight === 'number'
                        ? { viewportHeight: data.viewportHeight }
                        : {}),
                      ...(typeof data.devicePixelRatio === 'number'
                        ? { devicePixelRatio: data.devicePixelRatio }
                        : {}),
                      ...(typeof data.imageWidth === 'number'
                        ? { imageWidth: data.imageWidth }
                        : {}),
                      ...(typeof data.imageHeight === 'number'
                        ? { imageHeight: data.imageHeight }
                        : {}),
                    },
                    null,
                    2
                  ),
                },
              ],
            },
          });
          return;
        }

        const hasUntrustedSnapshot =
          Boolean(data) &&
          typeof data === 'object' &&
          typeof data.snapshot === 'string';

        if (UNTRUSTED_CONTENT_TOOLS.has(toolName) || hasUntrustedSnapshot) {
          const serialized =
            typeof data === 'string' ? data : JSON.stringify(data, null, 2);
          send({
            jsonrpc: '2.0',
            id,
            result: buildToolResult(
              wrapUntrustedPageContent(origin, serialized),
              false
            ),
          });
          return;
        }

        send({
          jsonrpc: '2.0',
          id,
          result: buildToolResult(data, false),
        });
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${String(method)}`,
      },
    });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

function paramsOrEmpty(value) {
  return value && typeof value === 'object' ? value : {};
}

/**
 * Computes an appropriate Bridge Hub wait timeout for interactive or long-wait tools.
 * @param {string} toolName
 * @param {Record<string, unknown>} toolArgs
 * @returns {number}
 */
export function computeToolBridgeTimeoutMs(toolName, toolArgs) {
  if (toolName === 'browser_request_access') {
    const requested =
      typeof toolArgs.timeoutMs === 'number' && Number.isFinite(toolArgs.timeoutMs)
        ? Math.min(120_000, Math.max(5_000, Math.round(toolArgs.timeoutMs)))
        : 120_000;
    return requested + 5_000;
  }

  if (toolName === 'browser_open_tab') {
    const requested =
      typeof toolArgs.timeoutMs === 'number' && Number.isFinite(toolArgs.timeoutMs)
        ? Math.min(30_000, Math.max(500, Math.round(toolArgs.timeoutMs)))
        : 12_000;
    return Math.min(175_000, 120_000 + requested + 5_000);
  }

  if (toolName === 'browser_wait' || toolName === 'browser_navigate') {
    const requested =
      typeof toolArgs.timeoutMs === 'number' && Number.isFinite(toolArgs.timeoutMs)
        ? Math.min(30_000, Math.max(500, Math.round(toolArgs.timeoutMs)))
        : 0;
    return Math.max(30_000, requested + 5_000);
  }

  return 30_000;
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() ===
    fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  releasePluginDirCwd(PLUGIN_ROOT);
  const envPort = Number.parseInt(process.env.ANTIGRAVITY_BROWSER_PORT ?? '', 10);
  const hubPort = Number.isInteger(envPort) && envPort > 0 ? envPort : DEFAULT_HUB_PORT;
  const stateDir =
    process.env.ANTIGRAVITY_BROWSER_STATE_DIR || path.dirname(getHubStatePath());

  ensureBridgeHub({
    hubHost: DEFAULT_HUB_HOST,
    hubPort,
    stateDir,
    autoSpawn: true,
  }).catch((err) => {
    process.stderr.write(
      `Background Bridge Hub warm-up failed: ${err instanceof Error ? err.message : String(err)}\n`
    );
  });

  const send = (payload) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      process.stderr.write(
        `Failed to parse JSON-RPC message: ${err instanceof Error ? err.message : String(err)}\n`
      );
      return;
    }
    handleRpcMessage(parsed, {
      send,
      hubHost: DEFAULT_HUB_HOST,
      hubPort,
      stateDir,
      autoSpawn: true,
    }).catch((err) => {
      process.stderr.write(
        `Unhandled MCP error: ${err instanceof Error ? err.message : String(err)}\n`
      );
    });
  });
}
