import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n';
import {
  type AgentSessionSummary,
  type AgentTabGroupColor,
  type ChatContextAttachments,
  type ChatMessage,
  type ChatMessageAttachmentSummary,
  type ChatToolStep,
  type ConversationFilterSource,
  type ConversationSummary,
  type ExternalAppHandoff,
  type ExternalAppHandoffAction,
  type ModelOption,
  STORAGE_MODEL_KEY,
  STORAGE_TOKEN_KEY,
  type SharedTabSummary,
} from '../shared/messages';

const HUB_HEALTH_URL = 'http://127.0.0.1:18792/health';
const SIDEPANEL_WS_URL = 'ws://127.0.0.1:18792/ws/sidepanel';
const RECONNECT_DELAY_MS = 3000;
const HEALTH_PROBE_TIMEOUT_MS = 1500;
const CLIENT_HANDOFF_TTL_MS = 15 * 60 * 1000;
export const HISTORY_PAGE_SIZE = 15;

async function isBridgeHubReachable(
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS
): Promise<boolean> {
  const controller =
    typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => {
        controller.abort();
      }, timeoutMs)
    : null;
  try {
    const response = await fetch(HUB_HEALTH_URL, {
      method: 'GET',
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export interface FetchConversationsOptions {
  source?: ConversationFilterSource;
  query?: string;
  offset?: number;
  limit?: number;
  append?: boolean;
  refresh?: boolean;
}

export interface ActiveToolIndicator {
  name: string;
  label?: string;
  info?: string;
}

const DEFAULT_MODELS: ModelOption[] = [{ id: 'auto', label: 'Auto' }];

export interface UseSidePanelBridgeResult {
  wsConnected: boolean;
  conversations: ConversationSummary[];
  conversationsFilter: ConversationFilterSource;
  conversationsTotal: number;
  conversationsHasMore: boolean;
  isLoadingConversations: boolean;
  isLoadingMoreConversations: boolean;
  hasLoadedConversations: boolean;
  lastAppendedIndex: number | null;
  activeConversationId: string | null;
  isReadOnly: boolean;
  externalHandoff: ExternalAppHandoff | null;
  externalHandoffs: ExternalAppHandoff[];
  activeSessions: AgentSessionSummary[];
  selectedSessionKey: string | null;
  selectSession: (sessionKey: string) => void;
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
  abortTurn: (sessionKey?: string) => void;
  fetchConversations: (options?: FetchConversationsOptions) => boolean;
  refreshConversations: () => void;
  selectConversation: (conversationId: string, source: 'cli' | 'app') => void;
  startNewConversation: (options?: { preserveHandoff?: boolean }) => void;
  dismissExternalHandoff: (sessionKey?: string) => void;
  removeExternalHandoffAction: (
    actionId: string,
    index: number,
    sessionKey?: string
  ) => void;
  openAppConversation: (conversationId?: string | null) => boolean;
  deleteConversations: (conversationIds: string[]) => boolean;
  openLocalFile: (filePath: string, reveal?: boolean) => boolean;
  restartBridge: () => Promise<boolean>;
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

const VALID_AGENT_COLORS = new Set<AgentTabGroupColor>([
  'blue',
  'purple',
  'cyan',
  'green',
  'orange',
  'pink',
  'yellow',
  'red',
]);

function normalizeAgentColor(raw: unknown): AgentTabGroupColor {
  return VALID_AGENT_COLORS.has(raw as AgentTabGroupColor)
    ? (raw as AgentTabGroupColor)
    : 'blue';
}

function normalizeExternalHandoff(raw: unknown): ExternalAppHandoff | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : null;
  const actionSummary =
    typeof rec.actionSummary === 'string' && rec.actionSummary.trim()
      ? rec.actionSummary.trim()
      : null;
  if (!id || !actionSummary) {
    return null;
  }
  const actions = Array.isArray(rec.actions)
    ? rec.actions.filter(
        (entry): entry is string =>
          typeof entry === 'string' && entry.trim().length > 0
      )
    : [actionSummary];
  const nowIso = new Date().toISOString();
  const normalizedActions = actions.length > 0 ? actions : [actionSummary];
  const rawTabId =
    typeof rec.tabId === 'number' &&
    Number.isInteger(rec.tabId) &&
    rec.tabId > 0
      ? rec.tabId
      : null;
  const rawTabUrl =
    typeof rec.tabUrl === 'string' && rec.tabUrl.trim()
      ? rec.tabUrl.trim()
      : null;
  const rawActionItems: ExternalAppHandoffAction[] = Array.isArray(rec.actionItems)
    ? rec.actionItems
        .map((entry, idx): ExternalAppHandoffAction | null => {
          const item = asRecord(entry);
          const summary =
            typeof item.summary === 'string' && item.summary.trim()
              ? item.summary.trim()
              : null;
          if (!summary) return null;
          const itemId =
            typeof item.id === 'string' && item.id.trim()
              ? item.id.trim()
              : `${id}-item-${idx}`;
          const itemTabId =
            typeof item.tabId === 'number' &&
            Number.isInteger(item.tabId) &&
            item.tabId > 0
              ? item.tabId
              : null;
          const itemTabUrl =
            typeof item.tabUrl === 'string' && item.tabUrl.trim()
              ? item.tabUrl.trim()
              : null;
          return {
            id: itemId,
            summary,
            tabId: itemTabId,
            tabUrl: itemTabUrl,
            ...(typeof item.at === 'string' && item.at.trim()
              ? { at: item.at.trim() }
              : {}),
          };
        })
        .filter((entry): entry is ExternalAppHandoffAction => entry !== null)
    : [];
  const actionItems: ExternalAppHandoffAction[] =
    rawActionItems.length > 0
      ? rawActionItems
      : normalizedActions.map((summary, idx) => ({
          id: `${id}-item-${idx}`,
          summary,
          tabId: idx === normalizedActions.length - 1 ? rawTabId : null,
          tabUrl: idx === normalizedActions.length - 1 ? rawTabUrl : null,
        }));
  return {
    id,
    sessionKey:
      typeof rec.sessionKey === 'string' && rec.sessionKey.trim()
        ? rec.sessionKey.trim()
        : 'default',
    agentLabel:
      typeof rec.agentLabel === 'string' && rec.agentLabel.trim()
        ? rec.agentLabel.trim()
        : null,
    agentColor: normalizeAgentColor(rec.agentColor),
    appConversationId:
      typeof rec.appConversationId === 'string' && rec.appConversationId.trim()
        ? rec.appConversationId.trim()
        : null,
    appConversationTitle:
      typeof rec.appConversationTitle === 'string' && rec.appConversationTitle.trim()
        ? rec.appConversationTitle.trim()
        : null,
    appRequestPreview:
      typeof rec.appRequestPreview === 'string' && rec.appRequestPreview.trim()
        ? rec.appRequestPreview.trim()
        : null,
    actionSummary,
    actions: normalizedActions,
    actionItems,
    tabId: rawTabId,
    tabUrl: rawTabUrl,
    tabTitle:
      typeof rec.tabTitle === 'string' && rec.tabTitle.trim()
        ? rec.tabTitle.trim()
        : null,
    completedAt:
      typeof rec.completedAt === 'string' && rec.completedAt.trim()
        ? rec.completedAt.trim()
        : nowIso,
    updatedAt:
      typeof rec.updatedAt === 'string' && rec.updatedAt.trim()
        ? rec.updatedAt.trim()
        : nowIso,
  };
}

function normalizeExternalHandoffList(raw: unknown): ExternalAppHandoff[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .map((entry) => normalizeExternalHandoff(entry))
    .filter((entry): entry is ExternalAppHandoff => entry !== null);
}

function normalizeAgentSessions(raw: unknown): AgentSessionSummary[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: AgentSessionSummary[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    const sessionKey =
      typeof rec.sessionKey === 'string' && rec.sessionKey.trim()
        ? rec.sessionKey.trim()
        : null;
    if (!sessionKey) continue;
    result.push({
      sessionKey,
      label:
        typeof rec.label === 'string' && rec.label.trim()
          ? rec.label.trim()
          : null,
      color: normalizeAgentColor(rec.color),
      isMultiAgent: Boolean(rec.isMultiAgent),
      isRunning: Boolean(rec.isRunning),
      activeTools: Array.isArray(rec.activeTools)
        ? rec.activeTools.filter((t): t is string => typeof t === 'string')
        : [],
      tabIds: Array.isArray(rec.tabIds)
        ? rec.tabIds.filter(
            (id): id is number => typeof id === 'number' && Number.isInteger(id)
          )
        : [],
      appConversationId:
        typeof rec.appConversationId === 'string' && rec.appConversationId.trim()
          ? rec.appConversationId.trim()
          : null,
      appConversationTitle:
        typeof rec.appConversationTitle === 'string' && rec.appConversationTitle.trim()
          ? rec.appConversationTitle.trim()
          : null,
      updatedAt:
        typeof rec.updatedAt === 'string' && rec.updatedAt.trim()
          ? rec.updatedAt.trim()
          : new Date().toISOString(),
    });
  }
  return result;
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

function normalizeSearchFallback(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function filterFallbackConversations(
  items: ConversationSummary[],
  source: ConversationFilterSource,
  query: string
): ConversationSummary[] {
  const tokens = query
    .trim()
    ? normalizeSearchFallback(query.trim())
        .split(/\s+/)
        .filter((token) => token.length > 0)
    : [];
  return items.filter((item) => {
    if (source !== 'all' && item.source !== source) {
      return false;
    }
    if (tokens.length === 0) {
      return true;
    }
    const haystack = normalizeSearchFallback(`${item.title} ${item.preview}`);
    return tokens.every((token) => haystack.includes(token));
  });
}

export function useSidePanelBridge(paired: boolean): UseSidePanelBridgeResult {
  const [wsConnected, setWsConnected] = useState(false);
  const [conversationList, setConversationList] = useState<{
    items: ConversationSummary[];
    filter: ConversationFilterSource;
    total: number;
    hasMore: boolean;
    lastAppendedIndex: number | null;
  }>({
    items: [],
    filter: 'all',
    total: 0,
    hasMore: false,
    lastAppendedIndex: null,
  });
  const [isLoadingConversations, setIsLoadingConversations] = useState(false);
  const [isLoadingMoreConversations, setIsLoadingMoreConversations] =
    useState(false);
  const [hasLoadedConversations, setHasLoadedConversations] = useState(false);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(
    null
  );
  const [activeSource, setActiveSource] = useState<'cli' | 'app'>('cli');
  const [isReadOnly, setIsReadOnly] = useState(false);
  const [externalHandoffs, setExternalHandoffs] = useState<ExternalAppHandoff[]>([]);
  const [activeSessions, setActiveSessions] = useState<AgentSessionSummary[]>([]);
  const [selectedSessionKey, setSelectedSessionKey] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [activeTool, setActiveTool] = useState<ActiveToolIndicator | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [hubExtensionConnected, setHubExtensionConnected] = useState<boolean | null>(
    null
  );
  const [models, setModels] = useState<ModelOption[]>(DEFAULT_MODELS);
  const [selectedModel, setSelectedModelState] = useState<string>('auto');
  const [modelLoaded, setModelLoaded] = useState<boolean>(false);

  const socketRef = useRef<WebSocket | null>(null);
  const streamingMsgIdRef = useRef<string | null>(null);
  const activeConversationIdRef = useRef<string | null>(null);
  const activeSourceRef = useRef<'cli' | 'app'>('cli');
  const messagesCountRef = useRef<number>(0);
  const isStreamingRef = useRef<boolean>(false);
  const selectedModelRef = useRef<string>('auto');
  const externalHandoffsRef = useRef<ExternalAppHandoff[]>([]);
  const externalHandoffRef = useRef<ExternalAppHandoff | null>(null);
  const selectedSessionKeyRef = useRef<string | null>(null);
  const adoptedHandoffIdRef = useRef<string | null>(null);
  const reconnectNowRef = useRef<(() => void) | null>(null);
  const restartAckResolveRef = useRef<((acked: boolean) => void) | null>(null);
  const convRequestSeqRef = useRef<number>(0);
  const latestConvRequestIdRef = useRef<string | null>(null);
  const activeHistoryQueryRef = useRef<{
    source: ConversationFilterSource;
    query: string;
    limit: number;
  }>({
    source: 'all',
    query: '',
    limit: HISTORY_PAGE_SIZE,
  });

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) {
      setModelLoaded(true);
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
      .catch(() => {})
      .finally(() => {
        setModelLoaded(true);
      });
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
    if (!wsConnected || !modelLoaded || isStreaming) {
      return;
    }
    const timer = setTimeout(() => {
      sendPayload({
        type: 'warm_session',
        model: selectedModel,
        conversationId: activeSource === 'cli' ? activeConversationId : null,
      });
    }, 280);
    return () => {
      clearTimeout(timer);
    };
  }, [
    wsConnected,
    modelLoaded,
    isStreaming,
    selectedModel,
    activeConversationId,
    activeSource,
    sendPayload,
  ]);

  useEffect(() => {
    messagesCountRef.current = messages.length;
  }, [messages.length]);

  useEffect(() => {
    isStreamingRef.current = isStreaming;
  }, [isStreaming]);

  useEffect(() => {
    selectedModelRef.current = selectedModel;
  }, [selectedModel]);

  const externalHandoff = useMemo(() => {
    if (externalHandoffs.length === 0) {
      return null;
    }
    if (selectedSessionKey) {
      return (
        externalHandoffs.find(
          (entry) => (entry.sessionKey ?? 'default') === selectedSessionKey
        ) ?? null
      );
    }
    return externalHandoffs[0] ?? null;
  }, [externalHandoffs, selectedSessionKey]);

  useEffect(() => {
    externalHandoffsRef.current = externalHandoffs;
  }, [externalHandoffs]);

  useEffect(() => {
    selectedSessionKeyRef.current = selectedSessionKey;
  }, [selectedSessionKey]);

  useEffect(() => {
    externalHandoffRef.current = externalHandoff;
  }, [externalHandoff]);

  useEffect(() => {
    if (externalHandoffs.length === 0) {
      return;
    }
    const now = Date.now();
    let earliestRemaining = Infinity;
    for (const item of externalHandoffs) {
      const updatedMs = Date.parse(item.updatedAt);
      const elapsedMs = Number.isFinite(updatedMs) ? now - updatedMs : 0;
      const remaining = CLIENT_HANDOFF_TTL_MS - elapsedMs;
      if (remaining < earliestRemaining) {
        earliestRemaining = remaining;
      }
    }
    const pruneExpired = () => {
      const checkNow = Date.now();
      setExternalHandoffs((prev) =>
        prev.filter((item) => {
          const updatedMs = Date.parse(item.updatedAt);
          return (
            Number.isFinite(updatedMs) &&
            checkNow - updatedMs < CLIENT_HANDOFF_TTL_MS
          );
        })
      );
    };
    if (earliestRemaining <= 0) {
      pruneExpired();
      return;
    }
    const timer = setTimeout(pruneExpired, earliestRemaining);
    return () => clearTimeout(timer);
  }, [externalHandoffs]);

  useEffect(() => {
    if (!paired) {
      socketRef.current?.close(1000, 'Extension unpaired');
      socketRef.current = null;
      setWsConnected(false);
      setConversationList({
        items: [],
        filter: 'all',
        total: 0,
        hasMore: false,
        lastAppendedIndex: null,
      });
      setIsLoadingConversations(false);
      setIsLoadingMoreConversations(false);
      setHasLoadedConversations(false);
      latestConvRequestIdRef.current = null;
      setActiveConversationId(null);
      setActiveSource('cli');
      activeConversationIdRef.current = null;
      activeSourceRef.current = 'cli';
      setIsReadOnly(false);
      externalHandoffsRef.current = [];
      externalHandoffRef.current = null;
      adoptedHandoffIdRef.current = null;
      messagesCountRef.current = 0;
      setExternalHandoffs([]);
      setActiveSessions([]);
      setSelectedSessionKey(null);
      setMessages([]);
      setIsStreaming(false);
      setActiveTool(null);
      setChatError(null);
      setHubExtensionConnected(null);
      return;
    }

    let disposed = false;
    let fastReconnect = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleReconnect = (delayMs: number) => {
      if (disposed) return;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
      }
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connect();
      }, delayMs);
    };

    const connect = async () => {
      const token = await readExtensionToken();
      if (disposed || !token) {
        return;
      }

      const reachable = await isBridgeHubReachable();
      if (disposed) {
        return;
      }
      if (!reachable) {
        setWsConnected(false);
        scheduleReconnect(fastReconnect ? 500 : RECONNECT_DELAY_MS);
        return;
      }

      const existing = socketRef.current;
      if (
        existing &&
        (existing.readyState === WebSocket.OPEN ||
          existing.readyState === WebSocket.CONNECTING)
      ) {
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

        const adoptExternalHandoffs = (
          incomingList: ExternalAppHandoff[],
          primaryHandoff: ExternalAppHandoff | null,
          { notifyNewConversation }: { notifyNewConversation: boolean }
        ) => {
          if (isStreamingRef.current) {
            return;
          }
          if (incomingList.length === 0) {
            return;
          }
          const focusTarget = primaryHandoff ?? incomingList[0];
          const sameIdAsCurrent =
            externalHandoffRef.current?.id === focusTarget.id &&
            externalHandoffsRef.current.length === incomingList.length;
          externalHandoffsRef.current = incomingList;
          setExternalHandoffs(incomingList);

          const pinned = selectedSessionKeyRef.current;
          if (!pinned) {
            const nextKey = focusTarget.sessionKey ?? 'default';
            selectedSessionKeyRef.current = nextKey;
            setSelectedSessionKey(nextKey);
          }

          if (sameIdAsCurrent || adoptedHandoffIdRef.current === focusTarget.id) {
            return;
          }
          adoptedHandoffIdRef.current = focusTarget.id;

          // Keep any active conversation intact; MessageStream surfaces the compact handoff bar.
          if (messagesCountRef.current > 0) {
            return;
          }

          activeConversationIdRef.current = null;
          activeSourceRef.current = 'cli';
          setActiveConversationId(null);
          setActiveSource('cli');
          setIsReadOnly(false);
          messagesCountRef.current = 0;
          setMessages([]);
          setIsStreaming(false);
          setActiveTool(null);
          setChatError(null);
          streamingMsgIdRef.current = null;

          if (notifyNewConversation && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'new_conversation',
                model: selectedModelRef.current,
                preserveHandoff: true,
              })
            );
          }
        };

        switch (msg.type) {
          case 'auth_ok': {
            fastReconnect = false;
            setWsConnected(true);
            setHubExtensionConnected(Boolean(msg.extensionConnected));
            if (Array.isArray(msg.activeSessions)) {
              setActiveSessions(normalizeAgentSessions(msg.activeSessions));
            }
            const initialList = normalizeExternalHandoffList(msg.externalHandoffs);
            const initialHandoff = normalizeExternalHandoff(msg.externalHandoff);
            const mergedList =
              initialList.length > 0
                ? initialList
                : initialHandoff
                  ? [initialHandoff]
                  : [];
            if (mergedList.length > 0 && !msg.chatBusy) {
              adoptExternalHandoffs(mergedList, initialHandoff ?? mergedList[0], {
                notifyNewConversation: typeof msg.activeConversationId === 'string',
              });
            } else if (typeof msg.activeConversationId === 'string') {
              activeConversationIdRef.current = msg.activeConversationId;
              setActiveConversationId(msg.activeConversationId);
            }
            setIsStreaming(Boolean(msg.chatBusy));
            const initialReqId = `conv-${++convRequestSeqRef.current}`;
            latestConvRequestIdRef.current = initialReqId;
            setIsLoadingConversations(true);
            setIsLoadingMoreConversations(false);
            ws.send(
              JSON.stringify({
                type: 'list_conversations',
                source: activeHistoryQueryRef.current.source,
                query: activeHistoryQueryRef.current.query,
                offset: 0,
                limit: activeHistoryQueryRef.current.limit,
                append: false,
                refresh: true,
                requestId: initialReqId,
              })
            );
            ws.send(JSON.stringify({ type: 'list_models' }));
            break;
          }

          case 'external_handoff': {
            if (Array.isArray(msg.sessions)) {
              setActiveSessions(normalizeAgentSessions(msg.sessions));
            }
            const incoming = normalizeExternalHandoff(msg.handoff);
            const incomingList = normalizeExternalHandoffList(msg.handoffs);
            let nextList: ExternalAppHandoff[] = incomingList;
            if (nextList.length === 0 && incoming) {
              const targetKey = incoming.sessionKey ?? 'default';
              const filtered = externalHandoffsRef.current.filter(
                (entry) => (entry.sessionKey ?? 'default') !== targetKey
              );
              nextList = [incoming, ...filtered];
            }
            if (nextList.length > 0) {
              adoptExternalHandoffs(nextList, incoming ?? nextList[0], {
                notifyNewConversation: true,
              });
            }
            break;
          }

          case 'external_handoff_dismissed': {
            if (Array.isArray(msg.handoffs)) {
              const remaining = normalizeExternalHandoffList(msg.handoffs);
              externalHandoffsRef.current = remaining;
              setExternalHandoffs(remaining);
            } else if (typeof msg.sessionKey === 'string' && msg.sessionKey.trim()) {
              const targetKey = msg.sessionKey.trim();
              const remaining = externalHandoffsRef.current.filter(
                (entry) => (entry.sessionKey ?? 'default') !== targetKey
              );
              externalHandoffsRef.current = remaining;
              setExternalHandoffs(remaining);
            } else {
              externalHandoffsRef.current = [];
              externalHandoffRef.current = null;
              setExternalHandoffs([]);
            }
            break;
          }

          case 'sessions_updated': {
            setActiveSessions(normalizeAgentSessions(msg.sessions));
            break;
          }

          case 'open_app_conversation_result': {
            if (msg.ok === false) {
              setChatError(
                typeof msg.message === 'string' && msg.message.trim()
                  ? msg.message.trim()
                  : t('handoff.openAppFailed')
              );
            }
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
            if (!Array.isArray(msg.conversations)) {
              setIsLoadingConversations(false);
              setIsLoadingMoreConversations(false);
              break;
            }
            const responseReqId =
              typeof msg.requestId === 'string' && msg.requestId
                ? msg.requestId
                : null;
            const isBroadcast = msg.broadcast === true;
            const currentQuery = activeHistoryQueryRef.current;

            if (responseReqId) {
              if (
                latestConvRequestIdRef.current &&
                responseReqId !== latestConvRequestIdRef.current
              ) {
                break;
              }
            } else if (isBroadcast) {
              if (currentQuery.source !== 'all' || currentQuery.query !== '') {
                const syncReqId = `conv-${++convRequestSeqRef.current}`;
                latestConvRequestIdRef.current = syncReqId;
                setIsLoadingConversations(true);
                ws.send(
                  JSON.stringify({
                    type: 'list_conversations',
                    source: currentQuery.source,
                    query: currentQuery.query,
                    offset: 0,
                    limit: currentQuery.limit,
                    append: false,
                    refresh: true,
                    requestId: syncReqId,
                  })
                );
                break;
              }
            }

            const rawItems: ConversationSummary[] = msg.conversations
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

            const isLegacyResponse =
              responseReqId === null &&
              !isBroadcast &&
              typeof msg.hasMore !== 'boolean';
            const items = isLegacyResponse
              ? filterFallbackConversations(
                  rawItems,
                  currentQuery.source,
                  currentQuery.query
                )
              : rawItems;

            const isAppend = msg.append === true && !isLegacyResponse;
            const nextHasMore =
              typeof msg.hasMore === 'boolean' ? msg.hasMore : false;
            const resolvedFilter: ConversationFilterSource =
              msg.source === 'cli' || msg.source === 'app' || msg.source === 'all'
                ? msg.source
                : currentQuery.source;

            if (isAppend) {
              const serverTotal =
                typeof msg.total === 'number' && Number.isFinite(msg.total)
                  ? msg.total
                  : null;
              setConversationList((prev) => {
                const seen = new Set(
                  prev.items.map((entry) => `${entry.source}:${entry.id}`)
                );
                const fresh = items.filter(
                  (entry) => !seen.has(`${entry.source}:${entry.id}`)
                );
                const merged = [...prev.items, ...fresh];
                return {
                  items: merged,
                  filter: resolvedFilter,
                  total: serverTotal ?? merged.length,
                  hasMore: nextHasMore,
                  lastAppendedIndex: prev.items.length,
                };
              });
              setIsLoadingMoreConversations(false);
            } else {
              setConversationList({
                items,
                filter: resolvedFilter,
                total:
                  typeof msg.total === 'number' && Number.isFinite(msg.total)
                    ? msg.total
                    : items.length,
                hasMore: nextHasMore,
                lastAppendedIndex: 0,
              });
              setHasLoadedConversations(true);
              setIsLoadingConversations(false);
              setIsLoadingMoreConversations(false);
            }
            break;
          }

          case 'conversation_history': {
            const convId =
              typeof msg.conversationId === 'string' ? msg.conversationId : null;
            const convSource = msg.source === 'app' ? 'app' : 'cli';
            activeConversationIdRef.current = convId;
            activeSourceRef.current = convSource;
            setActiveConversationId(convId);
            setActiveSource(convSource);
            setIsReadOnly(Boolean(msg.readOnly));
            externalHandoffsRef.current = [];
            externalHandoffRef.current = null;
            setExternalHandoffs([]);
            const loadedMessages = normalizeMessages(msg.messages);
            messagesCountRef.current = loadedMessages.length;
            setMessages(loadedMessages);
            setIsStreaming(false);
            setActiveTool(null);
            setChatError(null);
            streamingMsgIdRef.current = null;
            break;
          }

          case 'conversation_started': {
            const deletedIds = Array.isArray(msg.deletedIds)
              ? msg.deletedIds.filter(
                  (entry): entry is string => typeof entry === 'string'
                )
              : null;
            if (deletedIds) {
              const currentId = activeConversationIdRef.current;
              if (
                activeSourceRef.current !== 'cli' ||
                !currentId ||
                !deletedIds.includes(currentId)
              ) {
                break;
              }
            }
            activeConversationIdRef.current = null;
            activeSourceRef.current = 'cli';
            setActiveConversationId(null);
            setActiveSource('cli');
            setIsReadOnly(false);
            if (msg.preserveHandoff !== true) {
              externalHandoffsRef.current = [];
              externalHandoffRef.current = null;
              selectedSessionKeyRef.current = null;
              setExternalHandoffs([]);
              setSelectedSessionKey(null);
            }
            messagesCountRef.current = 0;
            setMessages([]);
            setIsStreaming(false);
            setActiveTool(null);
            setChatError(null);
            streamingMsgIdRef.current = null;
            break;
          }

          case 'chat_init': {
            if (typeof msg.conversationId === 'string' && msg.conversationId) {
              activeConversationIdRef.current = msg.conversationId;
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
              activeConversationIdRef.current = convId;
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
                const localElapsed = Math.max(
                  0,
                  (Date.now() - Date.parse(m.timestamp || '')) / 1000 || 0
                );
                const trustedDuration =
                  rawDuration !== undefined &&
                  (localElapsed <= 0 || rawDuration <= localElapsed + 5)
                    ? rawDuration
                    : localElapsed;
                return {
                  ...m,
                  content: finalText || m.content,
                  durationSeconds: trustedDuration,
                  ...(finalTools ? { tools: finalTools } : {}),
                };
              })
            );
            streamingMsgIdRef.current = null;
            setIsStreaming(false);
            setActiveTool(null);
            const postTurnReqId = `conv-${++convRequestSeqRef.current}`;
            latestConvRequestIdRef.current = postTurnReqId;
            ws.send(
              JSON.stringify({
                type: 'list_conversations',
                source: activeHistoryQueryRef.current.source,
                query: activeHistoryQueryRef.current.query,
                offset: 0,
                limit: activeHistoryQueryRef.current.limit,
                append: false,
                refresh: true,
                requestId: postTurnReqId,
              })
            );
            break;
          }

          case 'chat_aborted':
          case 'user_takeover': {
            const scopedTakeover =
              msg.type === 'user_takeover' &&
              typeof msg.sessionKey === 'string' &&
              msg.sessionKey.trim().length > 0;
            if (!scopedTakeover || isStreamingRef.current) {
              streamingMsgIdRef.current = null;
              setIsStreaming(false);
            }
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

          case 'bridge_restarting': {
            fastReconnect = true;
            setIsStreaming(false);
            setActiveTool(null);
            if (restartAckResolveRef.current) {
              restartAckResolveRef.current(true);
              restartAckResolveRef.current = null;
            }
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
        setIsLoadingConversations(false);
        setIsLoadingMoreConversations(false);
        setActiveTool(null);
        if (!disposed && event.code !== 4001) {
          const delayMs = fastReconnect ? 700 : RECONNECT_DELAY_MS;
          scheduleReconnect(delayMs);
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
      const activeHandoff =
        !continuingApp && !activeConversationId ? externalHandoffRef.current : null;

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
          : activeHandoff
            ? {
                ...(activeHandoff.appConversationId
                  ? { continueFromAppId: activeHandoff.appConversationId }
                  : {}),
                seedHistory: false,
                ...(activeHandoff.sessionKey
                  ? { handoffSessionKey: activeHandoff.sessionKey }
                  : {}),
                handoffContext: {
                  ...(activeHandoff.sessionKey
                    ? { sessionKey: activeHandoff.sessionKey }
                    : {}),
                  actionSummary: activeHandoff.actionSummary,
                  tabUrl: activeHandoff.tabUrl,
                  tabTitle: activeHandoff.tabTitle,
                  appConversationTitle: activeHandoff.appConversationTitle,
                },
              }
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
        activeSourceRef.current = 'cli';
        activeConversationIdRef.current = null;
        setActiveSource('cli');
        setIsReadOnly(false);
        setActiveConversationId(null);
      }

      streamingMsgIdRef.current = assistantId;
      setChatError(null);
      setIsStreaming(true);
      messagesCountRef.current += 2;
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

  const abortTurn = useCallback(
    (sessionKey?: string) => {
      sendPayload({
        type: 'emergency_stop',
        ...(sessionKey ? { sessionKey } : {}),
      });
    },
    [sendPayload]
  );

  const selectSession = useCallback((sessionKey: string) => {
    selectedSessionKeyRef.current = sessionKey;
    setSelectedSessionKey(sessionKey);
  }, []);

  const fetchConversations = useCallback(
    (options: FetchConversationsOptions = {}): boolean => {
      const source = options.source ?? activeHistoryQueryRef.current.source;
      const query =
        options.query !== undefined
          ? options.query.trim()
          : activeHistoryQueryRef.current.query;
      const limit = options.limit ?? activeHistoryQueryRef.current.limit;
      const offset = options.offset ?? 0;
      const append = Boolean(options.append);
      const refresh = Boolean(options.refresh);

      activeHistoryQueryRef.current = { source, query, limit };
      const requestId = `conv-${++convRequestSeqRef.current}`;
      latestConvRequestIdRef.current = requestId;

      if (append) {
        setIsLoadingMoreConversations(true);
      } else {
        setIsLoadingConversations(true);
        setIsLoadingMoreConversations(false);
      }

      const sent = sendPayload({
        type: 'list_conversations',
        source,
        query,
        offset,
        limit,
        append,
        refresh,
        requestId,
      });

      if (!sent) {
        setIsLoadingConversations(false);
        setIsLoadingMoreConversations(false);
      }
      return sent;
    },
    [sendPayload]
  );

  const refreshConversations = useCallback(() => {
    fetchConversations({
      source: activeHistoryQueryRef.current.source,
      query: activeHistoryQueryRef.current.query,
      offset: 0,
      limit: activeHistoryQueryRef.current.limit,
      append: false,
      refresh: true,
    });
  }, [fetchConversations]);

  const selectConversation = useCallback(
    (conversationId: string, source: 'cli' | 'app') => {
      sendPayload({ type: 'load_conversation', conversationId, source });
    },
    [sendPayload]
  );

  const startNewConversation = useCallback(
    (options?: { preserveHandoff?: boolean }) => {
      const preserveHandoff = options?.preserveHandoff === true;
      if (!preserveHandoff) {
        externalHandoffsRef.current = [];
        externalHandoffRef.current = null;
        selectedSessionKeyRef.current = null;
        setExternalHandoffs([]);
        setSelectedSessionKey(null);
      }
      sendPayload({
        type: 'new_conversation',
        model: selectedModel,
        preserveHandoff,
      });
    },
    [selectedModel, sendPayload]
  );

  const dismissExternalHandoff = useCallback(
    (sessionKey?: string) => {
      const targetKey = sessionKey ?? externalHandoffRef.current?.sessionKey;
      if (targetKey) {
        const remaining = externalHandoffsRef.current.filter(
          (entry) => (entry.sessionKey ?? 'default') !== targetKey
        );
        externalHandoffsRef.current = remaining;
        setExternalHandoffs(remaining);
        sendPayload({ type: 'dismiss_external_handoff', sessionKey: targetKey });
      } else {
        externalHandoffsRef.current = [];
        externalHandoffRef.current = null;
        setExternalHandoffs([]);
        sendPayload({ type: 'dismiss_external_handoff' });
      }
    },
    [sendPayload]
  );

  const removeExternalHandoffAction = useCallback(
    (actionId: string, index: number, sessionKey?: string) => {
      const targetKey = sessionKey ?? externalHandoffRef.current?.sessionKey;
      const current = targetKey
        ? externalHandoffsRef.current.find(
            (entry) => (entry.sessionKey ?? 'default') === targetKey
          ) ?? null
        : externalHandoffRef.current;
      if (current) {
        const currentItems =
          current.actionItems && current.actionItems.length > 0
            ? current.actionItems
            : current.actions.map((summary, idx) => ({
                id: `${current.id}-item-${idx}`,
                summary,
                tabId: idx === current.actions.length - 1 ? (current.tabId ?? null) : null,
                tabUrl: idx === current.actions.length - 1 ? current.tabUrl : null,
              }));
        let nextItems = currentItems.filter((item) => item.id !== actionId);
        if (
          nextItems.length === currentItems.length &&
          index >= 0 &&
          index < currentItems.length
        ) {
          nextItems = currentItems.filter((_, idx) => idx !== index);
        }
        if (nextItems.length === 0) {
          const curKey = current.sessionKey ?? 'default';
          const remaining = externalHandoffsRef.current.filter(
            (entry) => (entry.sessionKey ?? 'default') !== curKey
          );
          externalHandoffsRef.current = remaining;
          setExternalHandoffs(remaining);
        } else {
          const latest = nextItems[nextItems.length - 1];
          const nextHandoff: ExternalAppHandoff = {
            ...current,
            actionSummary: latest.summary,
            actions: nextItems.map((item) => item.summary),
            actionItems: nextItems,
            tabId: latest.tabId ?? current.tabId ?? null,
            tabUrl: latest.tabUrl ?? current.tabUrl,
          };
          const nextList = externalHandoffsRef.current.map((entry) =>
            entry.id === current.id ? nextHandoff : entry
          );
          externalHandoffsRef.current = nextList;
          setExternalHandoffs(nextList);
        }
      }
      sendPayload({
        type: 'remove_external_handoff_action',
        actionId,
        index,
        ...(targetKey ? { sessionKey: targetKey } : {}),
      });
    },
    [sendPayload]
  );

  const openAppConversation = useCallback(
    (conversationId?: string | null): boolean =>
      sendPayload({
        type: 'open_app_conversation',
        ...(conversationId ? { conversationId } : {}),
      }),
    [sendPayload]
  );

  const deleteConversations = useCallback(
    (conversationIds: string[]): boolean => {
      const uniqueIds = Array.from(
        new Set(
          conversationIds
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter((id) => id.length > 0)
        )
      );
      if (uniqueIds.length === 0) {
        return false;
      }

      const sent = sendPayload({
        type: 'delete_conversations',
        conversationIds: uniqueIds,
        model: selectedModel,
      });
      if (!sent) {
        setChatError(t('sidePanel.wsOffline'));
        return false;
      }

      const deletedSet = new Set(uniqueIds);
      setConversationList((prev) => {
        const nextItems = prev.items.filter(
          (item) => !(item.source === 'cli' && deletedSet.has(item.id))
        );
        const removedCount = prev.items.length - nextItems.length;
        return {
          ...prev,
          items: nextItems,
          total: Math.max(0, prev.total - removedCount),
        };
      });

      const currentId = activeConversationIdRef.current;
      if (
        activeSourceRef.current === 'cli' &&
        currentId &&
        deletedSet.has(currentId)
      ) {
        activeConversationIdRef.current = null;
        activeSourceRef.current = 'cli';
        setActiveConversationId(null);
        setActiveSource('cli');
        setIsReadOnly(false);
        messagesCountRef.current = 0;
        setMessages([]);
        setIsStreaming(false);
        setActiveTool(null);
        setChatError(null);
        streamingMsgIdRef.current = null;
      }
      return true;
    },
    [selectedModel, sendPayload]
  );

  const openLocalFile = useCallback(
    (filePath: string, reveal = false): boolean =>
      sendPayload({ type: 'open_local_file', path: filePath, reveal: Boolean(reveal) }),
    [sendPayload]
  );

  const restartBridge = useCallback((): Promise<boolean> => {
    const sent = sendPayload({ type: 'restart_bridge' });
    if (!sent) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      if (restartAckResolveRef.current) {
        restartAckResolveRef.current(false);
      }
      const timer = setTimeout(() => {
        if (restartAckResolveRef.current === finish) {
          restartAckResolveRef.current = null;
        }
        resolve(false);
      }, 800);
      const finish = (acked: boolean) => {
        clearTimeout(timer);
        resolve(acked);
      };
      restartAckResolveRef.current = finish;
    });
  }, [sendPayload]);

  const reconnect = useCallback(() => {
    reconnectNowRef.current?.();
  }, []);

  const clearChatError = useCallback(() => {
    setChatError(null);
  }, []);

  return {
    wsConnected,
    conversations: conversationList.items,
    conversationsFilter: conversationList.filter,
    conversationsTotal: conversationList.total,
    conversationsHasMore: conversationList.hasMore,
    isLoadingConversations,
    isLoadingMoreConversations,
    hasLoadedConversations,
    lastAppendedIndex: conversationList.lastAppendedIndex,
    activeConversationId,
    isReadOnly,
    externalHandoff,
    externalHandoffs,
    activeSessions,
    selectedSessionKey,
    selectSession,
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
    fetchConversations,
    refreshConversations,
    selectConversation,
    startNewConversation,
    dismissExternalHandoff,
    removeExternalHandoffAction,
    openAppConversation,
    deleteConversations,
    openLocalFile,
    restartBridge,
    reconnect,
    clearChatError,
  };
}
