import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../i18n';
import {
  type ChatContextAttachments,
  type ChatMessage,
  type ChatMessageAttachmentSummary,
  type ChatToolStep,
  type ConversationSummary,
  type ModelOption,
  STORAGE_MODEL_KEY,
  STORAGE_TOKEN_KEY,
  type SharedTabSummary,
} from '../shared/messages';

const SIDEPANEL_WS_URL = 'ws://127.0.0.1:18792/ws/sidepanel';
const RECONNECT_DELAY_MS = 3000;

export interface ActiveToolIndicator {
  name: string;
  label?: string;
  info?: string;
}

const DEFAULT_MODELS: ModelOption[] = [{ id: 'auto', label: 'Auto' }];

export interface UseSidePanelBridgeResult {
  wsConnected: boolean;
  conversations: ConversationSummary[];
  activeConversationId: string | null;
  isReadOnly: boolean;
  messages: ChatMessage[];
  isStreaming: boolean;
  activeTool: ActiveToolIndicator | null;
  chatError: string | null;
  hubExtensionConnected: boolean | null;
  models: ModelOption[];
  selectedModel: string;
  setSelectedModel: (modelId: string) => void;
  sendMessage: (
    content: string,
    sharedTabs: SharedTabSummary[],
    attachments?: ChatContextAttachments
  ) => boolean;
  abortTurn: () => void;
  refreshConversations: () => void;
  selectConversation: (conversationId: string, source: 'cli' | 'app') => void;
  startNewConversation: () => void;
  openLocalFile: (filePath: string, reveal?: boolean) => boolean;
  reconnect: () => void;
  clearChatError: () => void;
}

async function readExtensionToken(): Promise<string | null> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return null;
  }
  try {
    const result = await chrome.storage.local.get(STORAGE_TOKEN_KEY);
    const raw = result[STORAGE_TOKEN_KEY];
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeTools(raw: unknown): ChatToolStep[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed: ChatToolStep[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (typeof rec.name !== 'string' || !rec.name) continue;
    const status =
      rec.status === 'error'
        ? 'error'
        : rec.status === 'running'
          ? 'running'
          : 'done';
    parsed.push({
      name: rec.name,
      ...(typeof rec.label === 'string' && rec.label ? { label: rec.label } : {}),
      ...(typeof rec.info === 'string' && rec.info ? { info: rec.info } : {}),
      status,
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function normalizeMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const list: ChatMessage[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (
      typeof rec.id !== 'string' ||
      (rec.role !== 'user' && rec.role !== 'assistant') ||
      typeof rec.content !== 'string'
    ) {
      continue;
    }
    const tools = normalizeTools(rec.tools);
    const durationSeconds =
      typeof rec.durationSeconds === 'number' && Number.isFinite(rec.durationSeconds)
        ? rec.durationSeconds
        : undefined;
    list.push({
      id: rec.id,
      role: rec.role,
      content: rec.content,
      timestamp:
        typeof rec.timestamp === 'string'
          ? rec.timestamp
          : new Date().toISOString(),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(tools ? { tools } : {}),
    });
  }
  return list;
}

function upsertStreamingTool(
  tools: ChatToolStep[] | undefined,
  name: string,
  label: string | undefined,
  info: string | undefined,
  state: unknown
): ChatToolStep[] {
  const next = [...(tools ?? [])];
  const status: ChatToolStep['status'] =
    state === 'ERROR' ? 'error' : state === 'DONE' ? 'done' : 'running';

  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (next[i].name === name && next[i].status === 'running') {
      next[i] = {
        name,
        ...(label ?? next[i].label ? { label: label ?? next[i].label } : {}),
        ...(info ?? next[i].info ? { info: info ?? next[i].info } : {}),
        status,
      };
      return next;
    }
  }

  next.push({
    name,
    ...(label ? { label } : {}),
    ...(info ? { info } : {}),
    status,
  });
  return next;
}

export function useSidePanelBridge(paired: boolean): UseSidePanelBridgeResult {
  const [wsConnected, setWsConnected] = useState(false);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(
    null
  );
  const [activeSource, setActiveSource] = useState<'cli' | 'app'>('cli');
  const [isReadOnly, setIsReadOnly] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [activeTool, setActiveTool] = useState<ActiveToolIndicator | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [hubExtensionConnected, setHubExtensionConnected] = useState<boolean | null>(
    null
  );
  const [models, setModels] = useState<ModelOption[]>(DEFAULT_MODELS);
  const [selectedModel, setSelectedModelState] = useState<string>('auto');

  const socketRef = useRef<WebSocket | null>(null);
  const streamingMsgIdRef = useRef<string | null>(null);
  const reconnectNowRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) {
      return;
    }
    void chrome.storage.local
      .get(STORAGE_MODEL_KEY)
      .then((res) => {
        const stored = res[STORAGE_MODEL_KEY];
        if (typeof stored === 'string' && stored.trim()) {
          setSelectedModelState(stored.trim());
        }
      })
      .catch(() => {});
  }, []);

  const setSelectedModel = useCallback((modelId: string) => {
    const next = modelId.trim() || 'auto';
    setSelectedModelState(next);
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      void chrome.storage.local.set({ [STORAGE_MODEL_KEY]: next }).catch(() => {});
    }
  }, []);

  const sendPayload = useCallback((payload: Record<string, unknown>): boolean => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    ws.send(JSON.stringify(payload));
    return true;
  }, []);

  useEffect(() => {
    if (!paired) {
      socketRef.current?.close(1000, 'Extension unpaired');
      socketRef.current = null;
      setWsConnected(false);
      setConversations([]);
      setActiveConversationId(null);
      setActiveSource('cli');
      setIsReadOnly(false);
      setMessages([]);
      setIsStreaming(false);
      setActiveTool(null);
      setChatError(null);
      setHubExtensionConnected(null);
      return;
    }

    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      const token = await readExtensionToken();
      if (disposed || !token) {
        return;
      }

      const ws = new WebSocket(SIDEPANEL_WS_URL);
      socketRef.current = ws;

      ws.addEventListener('open', () => {
        if (disposed) {
          ws.close();
          return;
        }
        ws.send(JSON.stringify({ type: 'auth', token }));
      });

      ws.addEventListener('message', (event) => {
        if (disposed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        switch (msg.type) {
          case 'auth_ok': {
            setWsConnected(true);
            setHubExtensionConnected(Boolean(msg.extensionConnected));
            if (typeof msg.activeConversationId === 'string') {
              setActiveConversationId(msg.activeConversationId);
            }
            setIsStreaming(Boolean(msg.chatBusy));
            ws.send(JSON.stringify({ type: 'list_conversations' }));
            ws.send(JSON.stringify({ type: 'list_models' }));
            break;
          }

          case 'models_list': {
            if (Array.isArray(msg.models)) {
              const parsed: ModelOption[] = msg.models
                .map((entry) => asRecord(entry))
                .filter(
                  (entry) =>
                    typeof entry.id === 'string' &&
                    entry.id.trim().length > 0 &&
                    typeof entry.label === 'string' &&
                    entry.label.trim().length > 0
                )
                .map((entry) => ({
                  id: String(entry.id).trim(),
                  label: String(entry.label).trim(),
                }));
              if (parsed.length > 0) {
                setModels(parsed);
              }
            }
            break;
          }

          case 'ping': {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
            }
            break;
          }

          case 'extension_status': {
            setHubExtensionConnected(Boolean(msg.connected));
            break;
          }

          case 'conversations_list': {
            if (Array.isArray(msg.conversations)) {
              const items: ConversationSummary[] = msg.conversations
                .map((entry) => asRecord(entry))
                .filter((entry) => typeof entry.id === 'string')
                .map((entry) => ({
                  id: String(entry.id),
                  title:
                    typeof entry.title === 'string'
                      ? entry.title
                      : String(entry.id),
                  source: entry.source === 'app' ? 'app' : 'cli',
                  readOnly: Boolean(entry.readOnly),
                  updatedAt:
                    typeof entry.updatedAt === 'string'
                      ? entry.updatedAt
                      : new Date(0).toISOString(),
                  preview:
                    typeof entry.preview === 'string' ? entry.preview : '',
                }));
              setConversations(items);
            }
            break;
          }

          case 'conversation_history': {
            const convId =
              typeof msg.conversationId === 'string' ? msg.conversationId : null;
            const convSource = msg.source === 'app' ? 'app' : 'cli';
            setActiveConversationId(convId);
            setActiveSource(convSource);
            setIsReadOnly(Boolean(msg.readOnly));
            setMessages(normalizeMessages(msg.messages));
            setIsStreaming(false);
            setActiveTool(null);
            setChatError(null);
            streamingMsgIdRef.current = null;
            break;
          }

          case 'conversation_started': {
            setActiveConversationId(null);
            setActiveSource('cli');
            setIsReadOnly(false);
            setMessages([]);
            setIsStreaming(false);
            setActiveTool(null);
            setChatError(null);
            streamingMsgIdRef.current = null;
            break;
          }

          case 'chat_init': {
            if (typeof msg.conversationId === 'string' && msg.conversationId) {
              setActiveConversationId(msg.conversationId);
            }
            break;
          }

          case 'chat_delta': {
            const delta = typeof msg.delta === 'string' ? msg.delta : '';
            if (!delta) break;
            const streamId = streamingMsgIdRef.current;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === streamId ? { ...m, content: `${m.content}${delta}` } : m
              )
            );
            break;
          }

          case 'chat_tool': {
            const toolName =
              typeof msg.toolName === 'string' ? msg.toolName : '';
            if (!toolName) break;
            const toolLabel =
              typeof msg.toolLabel === 'string' && msg.toolLabel
                ? msg.toolLabel
                : undefined;
            const toolInfo =
              typeof msg.toolInfo === 'string' && msg.toolInfo
                ? msg.toolInfo
                : undefined;

            if (msg.state === 'DONE' || msg.state === 'ERROR') {
              setActiveTool((prev) =>
                prev && prev.name === toolName ? null : prev
              );
            } else {
              setActiveTool({ name: toolName, label: toolLabel, info: toolInfo });
            }

            const streamId = streamingMsgIdRef.current;
            if (streamId) {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === streamId
                    ? {
                        ...m,
                        tools: upsertStreamingTool(
                          m.tools,
                          toolName,
                          toolLabel,
                          toolInfo,
                          msg.state
                        ),
                      }
                    : m
                )
              );
            }
            break;
          }

          case 'tool_activity': {
            const toolName = typeof msg.tool === 'string' ? msg.tool : '';
            if (msg.active && toolName) {
              setActiveTool({ name: toolName });
            } else {
              setActiveTool(null);
            }
            break;
          }

          case 'chat_result': {
            const convId =
              typeof msg.conversationId === 'string' ? msg.conversationId : null;
            if (convId) {
              setActiveConversationId(convId);
            }
            const finalText =
              typeof msg.response === 'string' ? msg.response : '';
            const finalTools = normalizeTools(msg.tools);
            const rawDuration =
              typeof msg.durationSeconds === 'number' &&
              Number.isFinite(msg.durationSeconds)
                ? msg.durationSeconds
                : undefined;
            const streamId = streamingMsgIdRef.current;

            setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== streamId) return m;
                const fallbackDuration =
                  rawDuration ??
                  Math.max(
                    0,
                    (Date.now() - Date.parse(m.timestamp || '')) / 1000 || 0
                  );
                return {
                  ...m,
                  content: finalText || m.content,
                  durationSeconds: fallbackDuration,
                  ...(finalTools ? { tools: finalTools } : {}),
                };
              })
            );
            streamingMsgIdRef.current = null;
            setIsStreaming(false);
            setActiveTool(null);
            ws.send(JSON.stringify({ type: 'list_conversations' }));
            break;
          }

          case 'chat_aborted':
          case 'user_takeover': {
            streamingMsgIdRef.current = null;
            setIsStreaming(false);
            setActiveTool(null);
            setChatError(t('sidePanel.userTookOver'));
            break;
          }

          case 'chat_error': {
            streamingMsgIdRef.current = null;
            setIsStreaming(false);
            setActiveTool(null);
            setChatError(
              typeof msg.message === 'string' ? msg.message : 'Agent error'
            );
            break;
          }

          default:
            break;
        }
      });

      ws.addEventListener('close', (event) => {
        if (socketRef.current === ws) {
          socketRef.current = null;
        }
        setWsConnected(false);
        setIsStreaming(false);
        setActiveTool(null);
        if (!disposed && event.code !== 4001) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            void connect();
          }, RECONNECT_DELAY_MS);
        }
      });

      ws.addEventListener('error', () => {
        setWsConnected(false);
      });
    };

    reconnectNowRef.current = () => {
      if (disposed) return;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const existing = socketRef.current;
      if (
        existing &&
        (existing.readyState === WebSocket.OPEN ||
          existing.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }
      void connect();
    };

    void connect();

    return () => {
      disposed = true;
      reconnectNowRef.current = null;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
      }
      socketRef.current?.close(1000, 'Side Panel closed');
      socketRef.current = null;
    };
  }, [paired]);

  const sendMessage = useCallback(
    (
      content: string,
      sharedTabs: SharedTabSummary[],
      attachments?: ChatContextAttachments
    ): boolean => {
      const trimmed = content.trim();
      if (!trimmed || isStreaming) {
        return false;
      }

      const nowIso = new Date().toISOString();
      const userId = `user-${Date.now()}`;
      const assistantId = `assistant-${Date.now() + 1}`;
      const continuingApp = activeSource === 'app' && Boolean(activeConversationId);

      const textSel =
        attachments?.textSelection && attachments.textSelection.text.trim().length > 0
          ? {
              text: attachments.textSelection.text.trim(),
              url: attachments.textSelection.url,
              title: attachments.textSelection.title,
            }
          : null;
      const imageCaptures = (attachments?.imageCaptures ?? []).slice(0, 4);

      const sent = sendPayload({
        type: 'chat_send',
        content: trimmed,
        model: selectedModel,
        ...(continuingApp
          ? { continueFromAppId: activeConversationId }
          : activeConversationId
            ? { conversationId: activeConversationId }
            : {}),
        sharedTabs,
        ...(textSel ? { textSelection: textSel } : {}),
        ...(imageCaptures.length > 0 ? { imageCaptures } : {}),
      });

      if (!sent) {
        setChatError(t('sidePanel.wsOffline'));
        return false;
      }

      const msgAttachments: ChatMessageAttachmentSummary[] = [];
      if (textSel) {
        const snippet = textSel.text.replace(/\s+/g, ' ').trim().slice(0, 120);
        msgAttachments.push({
          kind: 'text',
          label: t('sidePanel.textSelectionBadge'),
          preview: snippet,
        });
      }
      imageCaptures.forEach((cap, idx) => {
        msgAttachments.push({
          kind: 'image',
          label:
            imageCaptures.length > 1
              ? `${t('sidePanel.regionCaptureBadge')} ${idx + 1}`
              : t('sidePanel.regionCaptureBadge'),
          dataUrl: cap.dataUrl,
        });
      });

      if (continuingApp) {
        setActiveSource('cli');
        setIsReadOnly(false);
        setActiveConversationId(null);
      }

      streamingMsgIdRef.current = assistantId;
      setChatError(null);
      setIsStreaming(true);
      setMessages((prev) => [
        ...prev,
        {
          id: userId,
          role: 'user',
          content: trimmed,
          timestamp: nowIso,
          ...(msgAttachments.length > 0 ? { attachments: msgAttachments } : {}),
        },
        { id: assistantId, role: 'assistant', content: '', timestamp: nowIso },
      ]);
      return true;
    },
    [activeConversationId, activeSource, isStreaming, selectedModel, sendPayload]
  );

  const abortTurn = useCallback(() => {
    sendPayload({ type: 'emergency_stop' });
  }, [sendPayload]);

  const refreshConversations = useCallback(() => {
    sendPayload({ type: 'list_conversations' });
  }, [sendPayload]);

  const selectConversation = useCallback(
    (conversationId: string, source: 'cli' | 'app') => {
      sendPayload({ type: 'load_conversation', conversationId, source });
    },
    [sendPayload]
  );

  const startNewConversation = useCallback(() => {
    sendPayload({ type: 'new_conversation' });
  }, [sendPayload]);

  const openLocalFile = useCallback(
    (filePath: string, reveal = false): boolean =>
      sendPayload({ type: 'open_local_file', path: filePath, reveal: Boolean(reveal) }),
    [sendPayload]
  );

  const reconnect = useCallback(() => {
    reconnectNowRef.current?.();
  }, []);

  const clearChatError = useCallback(() => {
    setChatError(null);
  }, []);

  return {
    wsConnected,
    conversations,
    activeConversationId,
    isReadOnly,
    messages,
    isStreaming,
    activeTool,
    chatError,
    hubExtensionConnected,
    models,
    selectedModel,
    setSelectedModel,
    sendMessage,
    abortTurn,
    refreshConversations,
    selectConversation,
    startNewConversation,
    openLocalFile,
    reconnect,
    clearChatError,
  };
}
