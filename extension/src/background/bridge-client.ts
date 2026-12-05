import { STORAGE_TOKEN_KEY } from '../shared/messages';
import {
  BrowserControlError,
  detachAllDebuggers,
  emergencyStopAll,
  executeBrowserTool,
} from './cdp-controller';

const HUB_HTTP_URL = 'http://127.0.0.1:18792';
const HUB_WS_URL = 'ws://127.0.0.1:18792/ws/extension';
const RECONNECT_DELAY_MS = 3000;

let socket: WebSocket | null = null;
let bridgeConnected = false;
let paired = false;
let activeAction: string | null = null;
let connectInFlight: Promise<void> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(): void {
  if (!paired || reconnectTimer !== null) {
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
  activeAction: string | null;
} {
  return { bridgeConnected, paired, activeAction };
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
  await connectToBridge();
}

export async function unpairBridge(): Promise<void> {
  clearReconnectTimer();
  await clearStoredToken();
  bridgeConnected = false;
  activeAction = null;
  if (socket) {
    socket.close(1000, 'User unpaired');
    socket = null;
  }
}

export function notifyUserTakeover(): void {
  activeAction = null;
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'user_takeover' }));
  }
}

export async function connectToBridge(): Promise<void> {
  const token = await loadStoredToken();
  paired = Boolean(token);
  if (!token) {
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

        if (msg.type === 'emergency_stop') {
          activeAction = null;
          void emergencyStopAll();
          return;
        }

        if (msg.type === 'turn_finished') {
          activeAction = null;
          void detachAllDebuggers();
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

          void executeBrowserTool(tool, args, (label) => {
            activeAction = label;
          })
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
          activeAction = null;
        }
        if (event.code === 4001) {
          clearReconnectTimer();
          void clearStoredToken();
        } else {
          scheduleReconnect();
        }
        finish();
      });

      ws.addEventListener('error', () => {
        if (socket === ws) {
          bridgeConnected = false;
          activeAction = null;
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
