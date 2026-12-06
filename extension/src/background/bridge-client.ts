import {
  type ActiveSessionAction,
  type AgentTabGroupColor,
  STORAGE_TOKEN_KEY,
  type ToolSessionContext,
} from '../shared/messages';
import {
  BrowserControlError,
  cancelBrowserToolRequest,
  detachAllDebuggers,
  emergencyStopAll,
  executeBrowserTool,
  stopSessionControl,
} from './cdp-controller';
import { type SyncSessionSpec, syncManagedGroupsWithSessions } from './tab-group';

const HUB_HTTP_URL = 'http://127.0.0.1:18792';
const HUB_WS_URL = 'ws://127.0.0.1:18792/ws/extension';
const RECONNECT_DELAY_MS = 3000;
export const WS_CLOSE_UNAUTHORIZED = 4001;
export const WS_CLOSE_REPLACED = 4009;

let socket: WebSocket | null = null;
let bridgeConnected = false;
let paired = false;
let connectionSuperseded = false;
const activeActionsByRequest = new Map<string, ActiveSessionAction>();
let activeActionListener:
  | ((activeAction: string | null, sessionActions: ActiveSessionAction[]) => void)
  | null = null;
let connectInFlight: Promise<void> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function computeActiveSessionActions(): ActiveSessionAction[] {
  const bySession = new Map<string, ActiveSessionAction>();
  for (const entry of activeActionsByRequest.values()) {
    bySession.set(entry.sessionKey, entry);
  }
  return [...bySession.values()];
}

function computePrimaryActiveAction(sessionActions: ActiveSessionAction[]): string | null {
  if (sessionActions.length === 0) {
    return null;
  }
  if (sessionActions.length === 1) {
    return sessionActions[0].actionLabel;
  }
  return `${sessionActions.length} agents active`;
}

function emitActiveActions(): void {
  const sessionActions = computeActiveSessionActions();
  const primary = computePrimaryActiveAction(sessionActions);
  activeActionListener?.(primary, sessionActions);
}

function setRequestActiveAction(
  requestId: string,
  action: ActiveSessionAction | null
): void {
  if (action) {
    activeActionsByRequest.set(requestId, action);
  } else {
    activeActionsByRequest.delete(requestId);
  }
  emitActiveActions();
}

export function clearActiveActionsForSession(sessionKey?: string | null): void {
  if (!sessionKey) {
    activeActionsByRequest.clear();
  } else {
    for (const [reqId, entry] of activeActionsByRequest.entries()) {
      if (entry.sessionKey === sessionKey) {
        activeActionsByRequest.delete(reqId);
      }
    }
  }
  emitActiveActions();
}

export function setActiveActionListener(
  listener:
    | ((activeAction: string | null, sessionActions: ActiveSessionAction[]) => void)
    | null
): void {
  activeActionListener = listener;
}

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(): void {
  if (!paired || connectionSuperseded || reconnectTimer !== null) {
    return;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectToBridge();
  }, RECONNECT_DELAY_MS);
}

async function loadStoredToken(): Promise<string | null> {
  const result = await chrome.storage.local.get(STORAGE_TOKEN_KEY);
  const raw = result[STORAGE_TOKEN_KEY];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

async function saveStoredToken(token: string): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_TOKEN_KEY]: token });
  paired = true;
}

async function clearStoredToken(): Promise<void> {
  await chrome.storage.local.remove(STORAGE_TOKEN_KEY);
  paired = false;
}

export function getBridgeConnectionState(): {
  bridgeConnected: boolean;
  paired: boolean;
  connectionSuperseded: boolean;
  activeAction: string | null;
  activeSessionActions: ActiveSessionAction[];
} {
  const activeSessionActions = computeActiveSessionActions();
  return {
    bridgeConnected,
    paired,
    connectionSuperseded,
    activeAction: computePrimaryActiveAction(activeSessionActions),
    activeSessionActions,
  };
}

export async function refreshPairingState(): Promise<void> {
  const token = await loadStoredToken();
  paired = Boolean(token);
}

export async function pairWithCode(code: string): Promise<void> {
  const normalized = code.trim().toUpperCase();
  const response = await fetch(`${HUB_HTTP_URL}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: normalized }),
  });
  const payload = (await response.json()) as {
    ok?: boolean;
    token?: string;
    message?: string;
  };
  if (!response.ok || !payload.ok || !payload.token) {
    throw new Error(payload.message ?? 'Pairing failed');
  }
  await saveStoredToken(payload.token);
  await connectToBridge({ force: true });
}

export async function unpairBridge(): Promise<void> {
  clearReconnectTimer();
  await clearStoredToken();
  bridgeConnected = false;
  connectionSuperseded = false;
  clearActiveActionsForSession(null);
  if (socket) {
    socket.close(1000, 'User unpaired');
    socket = null;
  }
}

export function notifyUserTakeover(options?: {
  tabId?: number;
  sessionKey?: string | null;
}): void {
  clearActiveActionsForSession(options?.sessionKey ?? null);
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(
      JSON.stringify({
        type: 'user_takeover',
        ...(options?.tabId !== undefined ? { tabId: options.tabId } : {}),
        ...(options?.sessionKey ? { sessionKey: options.sessionKey } : {}),
      })
    );
  }
}

export function notifyTabClosed(tabId: number): void {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'tab_closed', tabId }));
  }
}

export function notifyTabsUnshared(tabIds: number[]): void {
  if (tabIds.length > 0 && socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'tabs_unshared', tabIds }));
  }
}

export async function connectToBridge(
  options: { force?: boolean } = {}
): Promise<void> {
  const token = await loadStoredToken();
  paired = Boolean(token);
  if (!token) {
    bridgeConnected = false;
    connectionSuperseded = false;
    return;
  }

  if (options.force) {
    connectionSuperseded = false;
  } else if (connectionSuperseded) {
    bridgeConnected = false;
    return;
  }

  if (
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  if (connectInFlight) {
    return connectInFlight;
  }

  connectInFlight = new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        connectInFlight = null;
        resolve();
      }
    };

    try {
      const ws = new WebSocket(HUB_WS_URL);
      socket = ws;

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token }));
      });

      ws.addEventListener('message', (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === 'auth_ok') {
          clearReconnectTimer();
          connectionSuperseded = false;
          bridgeConnected = true;
          finish();
          return;
        }

        if (msg.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          }
          return;
        }

        if (msg.type === 'sync_sessions') {
          const sessions = Array.isArray(msg.sessions)
            ? (msg.sessions as SyncSessionSpec[])
            : [];
          void syncManagedGroupsWithSessions(sessions, Boolean(msg.multiAgent));
          return;
        }

        if (msg.type === 'emergency_stop') {
          const targetSessionKey =
            typeof msg.sessionKey === 'string' && msg.sessionKey.trim()
              ? msg.sessionKey.trim()
              : null;
          if (targetSessionKey) {
            clearActiveActionsForSession(targetSessionKey);
            void stopSessionControl(targetSessionKey);
          } else {
            clearActiveActionsForSession(null);
            void emergencyStopAll();
          }
          return;
        }

        if (msg.type === 'turn_finished') {
          clearActiveActionsForSession(null);
          void detachAllDebuggers();
          return;
        }

        if (msg.type === 'tool_cancel' && typeof msg.requestId === 'string') {
          const reason =
            typeof msg.reason === 'string' && msg.reason.length > 0
              ? msg.reason
              : 'TIMEOUT';
          cancelBrowserToolRequest(msg.requestId, reason);
          setRequestActiveAction(msg.requestId, null);
          return;
        }

        if (
          msg.type === 'tool_request' &&
          typeof msg.requestId === 'string' &&
          typeof msg.tool === 'string'
        ) {
          const requestId = msg.requestId;
          const tool = msg.tool;
          const args =
            typeof msg.args === 'object' && msg.args !== null
              ? (msg.args as Record<string, unknown>)
              : {};
          const rawSession =
            typeof msg.session === 'object' && msg.session !== null
              ? (msg.session as Partial<ToolSessionContext>)
              : null;
          const session: ToolSessionContext | null =
            rawSession && typeof rawSession.sessionKey === 'string'
              ? {
                  sessionKey: rawSession.sessionKey,
                  label:
                    typeof rawSession.label === 'string' ? rawSession.label : null,
                  color: (rawSession.color as AgentTabGroupColor) ?? 'blue',
                  isSoloDefault: Boolean(rawSession.isSoloDefault),
                }
              : null;

          void executeBrowserTool(
            tool,
            args,
            (label) => {
              setRequestActiveAction(
                requestId,
                label
                  ? {
                      sessionKey: session?.sessionKey ?? 'default',
                      label: session?.isSoloDefault ? null : (session?.label ?? null),
                      color: session?.isSoloDefault ? 'blue' : (session?.color ?? 'blue'),
                      actionLabel: label,
                    }
                  : null
              );
            },
            requestId,
            session
          )
            .then(({ data, origin }) => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'tool_response',
                    requestId,
                    ok: true,
                    data,
                    origin,
                  })
                );
              }
            })
            .catch((err: unknown) => {
              const code =
                err instanceof BrowserControlError ? err.code : 'TOOL_EXECUTION_FAILED';
              const message = err instanceof Error ? err.message : String(err);
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'tool_response',
                    requestId,
                    ok: false,
                    error: code,
                    message,
                  })
                );
              }
            });
        }
      });

      ws.addEventListener('close', (event) => {
        if (socket === ws) {
          socket = null;
          bridgeConnected = false;
          clearActiveActionsForSession(null);
        }
        if (event.code === WS_CLOSE_UNAUTHORIZED) {
          connectionSuperseded = false;
          clearReconnectTimer();
          void clearStoredToken();
        } else if (event.code === WS_CLOSE_REPLACED) {
          // Another Chrome profile/instance authenticated with this token.
          // Pause passive reconnects until the user explicitly reconnects to avoid a ping-pong loop.
          connectionSuperseded = true;
          clearReconnectTimer();
        } else {
          scheduleReconnect();
        }
        finish();
      });

      ws.addEventListener('error', () => {
        if (socket === ws) {
          bridgeConnected = false;
          clearActiveActionsForSession(null);
        }
        scheduleReconnect();
        finish();
      });
    } catch {
      bridgeConnected = false;
      finish();
    }
  });

  return connectInFlight;
}
