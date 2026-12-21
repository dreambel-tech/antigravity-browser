import {
  type CSSProperties,
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import {
  type AgentTabGroupColor,
  type AgentTabGroupPrefixPolicy,
  type ConversationFilterSource,
  type ExtensionActionResponse,
  type ExtensionRuntimeMessage,
  type ExtensionStatus,
  type RegionCaptureAttachment,
  STORAGE_AGENT_PREFIX_POLICY_KEY,
  STORAGE_CHAT_FONT_SIZE_KEY,
  STORAGE_COLLAPSE_NEW_GROUPS_KEY,
  STORAGE_MUTE_GROUP_TABS_KEY,
  STORAGE_TAB_GROUP_FORMAT_KEY,
  STORAGE_TAB_GROUP_PREFIX_KEY,
  type SidePanelPortMessage,
  type TabGroupNameFormat,
  type TextSelectionContext,
} from '../../shared/messages';
import { ConversationDrawer } from '../ConversationDrawer';
import { MessageStream } from '../MessageStream';
import { type AgentGroupOption, PromptComposer } from '../PromptComposer';
import { HISTORY_PAGE_SIZE, useSidePanelBridge } from '../useSidePanelBridge';
import { HistorySearchBar } from './HistorySearchBar';
import { SettingsView } from '../SettingsView';
import {
  type HeldSessionEntry,
  type LiveSessionSample,
  computeNextHoldWakeupMs,
  reconcileHeldSessions,
  resolveGroupLiveCapsule,
} from './liveCapsuleHold';
import './SidePanelApp.scss';

export interface SidePanelAppProps {
  initialStatus?: ExtensionStatus;
}

const DEFAULT_STATUS: ExtensionStatus = {
  bridgeConnected: false,
  paired: false,
  sharedTabCount: 0,
  activeTabShared: false,
  sharedTabs: [],
  groupId: null,
  activeAction: null,
  pendingAccessRequest: null,
};

const SIDE_PANEL_PORT_NAME = 'antigravity-sidepanel';
const DEFAULT_CHAT_FONT_SIZE = 16;
const MIN_CHAT_FONT_SIZE = 13;
const MAX_CHAT_FONT_SIZE = 20;

function clampChatFontSize(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_CHAT_FONT_SIZE;
  }
  return Math.min(MAX_CHAT_FONT_SIZE, Math.max(MIN_CHAT_FONT_SIZE, Math.round(raw)));
}

function areHeldMapsEqual(
  a: ReadonlyMap<string, HeldSessionEntry>,
  b: ReadonlyMap<string, HeldSessionEntry>
): boolean {
  if (a.size !== b.size) return false;
  for (const [key, entryA] of a.entries()) {
    const entryB = b.get(key);
    if (
      !entryB ||
      entryA.label !== entryB.label ||
      entryA.color !== entryB.color ||
      entryA.actionLabel !== entryB.actionLabel ||
      entryA.phase !== entryB.phase ||
      entryA.endedAt !== entryB.endedAt ||
      entryA.seenWithLiveTab !== entryB.seenWithLiveTab
    ) {
      return false;
    }
  }
  return true;
}

function sendExtensionMessage(
  message: ExtensionRuntimeMessage
): Promise<ExtensionActionResponse> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return Promise.resolve({ ok: false, error: 'Extension runtime unavailable' });
  }
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response?: ExtensionActionResponse) => {
      if (chrome.runtime.lastError || !response) {
        resolve({
          ok: false,
          error: chrome.runtime.lastError?.message ?? 'No extension response',
        });
        return;
      }
      resolve(response);
    });
  });
}

export function SidePanelApp({ initialStatus }: SidePanelAppProps) {
  const [status, setStatus] = useState<ExtensionStatus>(
    initialStatus ?? DEFAULT_STATUS
  );
  const [pairingCode, setPairingCode] = useState('');
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [pendingNewConversation, setPendingNewConversation] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [historyFilter, setHistoryFilter] =
    useState<ConversationFilterSource>('all');
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [confirmDeleteActive, setConfirmDeleteActive] = useState(false);
  const [isForkUnlocked, setIsForkUnlocked] = useState(false);
  const [composerFocusSignal, setComposerFocusSignal] = useState(0);
  const [chatFontSize, setChatFontSize] = useState<number>(DEFAULT_CHAT_FONT_SIZE);
  const [tabGroupFormat, setTabGroupFormat] =
    useState<TabGroupNameFormat>('prefix_dot');
  const [tabGroupPrefix, setTabGroupPrefix] = useState<string>('Antigravity');
  const [agentTabGroupPrefixPolicy, setAgentTabGroupPrefixPolicy] =
    useState<AgentTabGroupPrefixPolicy>('temporary');
  const [muteGroupTabs, setMuteGroupTabs] = useState<boolean>(true);
  const [collapseNewGroups, setCollapseNewGroups] = useState<boolean>(true);
  const [liveSelection, setLiveSelection] = useState<TextSelectionContext | null>(null);
  const [regionCaptures, setRegionCaptures] = useState<RegionCaptureAttachment[]>([]);
  const [isCapturingRegion, setIsCapturingRegion] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [bridgeNotice, setBridgeNotice] = useState<{
    kind: 'pending' | 'success';
    text: string;
  } | null>(null);
  const [heldSessions, setHeldSessions] = useState<Map<string, HeldSessionEntry>>(
    () => new Map()
  );
  const [holdTick, setHoldTick] = useState(0);

  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const prevHistoryOpenRef = useRef(false);
  const prevHistorySearchRef = useRef('');
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissedSelectionKeyRef = useRef<string | null>(null);
  const lastCapsuleSnapshotRef = useRef<{
    label: string;
    color: AgentTabGroupColor;
    isHolding: boolean;
  } | null>(null);
  const chat = useSidePanelBridge(status.paired);
  const { fetchConversations, wsConnected } = chat;

  const closeHistory = useCallback(() => {
    setIsHistoryOpen(false);
    setHistorySearch('');
    setHistoryFilter('all');
    prevHistorySearchRef.current = '';
  }, []);

  useEffect(() => {
    if (!isHistoryOpen) {
      prevHistoryOpenRef.current = false;
      return;
    }
    if (!wsConnected) {
      return;
    }

    const justOpened = !prevHistoryOpenRef.current;
    prevHistoryOpenRef.current = true;

    const searchChanged = prevHistorySearchRef.current !== historySearch;
    prevHistorySearchRef.current = historySearch;

    const shouldDebounce =
      !justOpened && searchChanged && historySearch.trim().length > 0;
    const runFetch = () => {
      fetchConversations({
        source: historyFilter,
        query: historySearch,
        offset: 0,
        limit: HISTORY_PAGE_SIZE,
        append: false,
        refresh: justOpened,
      });
    };

    if (!shouldDebounce) {
      runFetch();
      return;
    }

    const timer = setTimeout(runFetch, 180);
    return () => clearTimeout(timer);
  }, [
    isHistoryOpen,
    historyFilter,
    historySearch,
    wsConnected,
    fetchConversations,
  ]);

  const refreshStatus = useCallback(async () => {
    const response = await sendExtensionMessage({ type: 'GET_STATUS' });
    if (response.ok && response.status) {
      setStatus(response.status);
      if (response.status.tabGroupFormat) {
        setTabGroupFormat(response.status.tabGroupFormat);
      }
      if (typeof response.status.tabGroupPrefix === 'string') {
        setTabGroupPrefix(response.status.tabGroupPrefix);
      }
      if (response.status.agentTabGroupPrefixPolicy) {
        setAgentTabGroupPrefixPolicy(response.status.agentTabGroupPrefixPolicy);
      }
      if (typeof response.status.muteGroupTabs === 'boolean') {
        setMuteGroupTabs(response.status.muteGroupTabs);
      }
      if (typeof response.status.collapseNewGroups === 'boolean') {
        setCollapseNewGroups(response.status.collapseNewGroups);
      }
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) {
      return;
    }
    void chrome.storage.local
      .get([
        STORAGE_CHAT_FONT_SIZE_KEY,
        STORAGE_TAB_GROUP_FORMAT_KEY,
        STORAGE_TAB_GROUP_PREFIX_KEY,
        STORAGE_AGENT_PREFIX_POLICY_KEY,
        STORAGE_MUTE_GROUP_TABS_KEY,
        STORAGE_COLLAPSE_NEW_GROUPS_KEY,
      ])
      .then((stored) => {
        if (stored && STORAGE_CHAT_FONT_SIZE_KEY in stored) {
          setChatFontSize(clampChatFontSize(stored[STORAGE_CHAT_FONT_SIZE_KEY]));
        }
        const rawFormat = stored?.[STORAGE_TAB_GROUP_FORMAT_KEY];
        if (
          rawFormat === 'prefix_dot' ||
          rawFormat === 'label_prefix' ||
          rawFormat === 'antigravity_dot' ||
          rawFormat === 'agy_dot' ||
          rawFormat === 'label_agy'
        ) {
          setTabGroupFormat(
            rawFormat === 'label_prefix' || rawFormat === 'label_agy'
              ? 'label_prefix'
              : 'prefix_dot'
          );
        }
        if (
          stored &&
          STORAGE_TAB_GROUP_PREFIX_KEY in stored &&
          typeof stored[STORAGE_TAB_GROUP_PREFIX_KEY] === 'string'
        ) {
          setTabGroupPrefix(stored[STORAGE_TAB_GROUP_PREFIX_KEY]);
        } else if (rawFormat === 'agy_dot' || rawFormat === 'label_agy') {
          setTabGroupPrefix('AGY');
        }
        const rawPolicy = stored?.[STORAGE_AGENT_PREFIX_POLICY_KEY];
        if (
          rawPolicy === 'off' ||
          rawPolicy === 'temporary' ||
          rawPolicy === 'permanent'
        ) {
          setAgentTabGroupPrefixPolicy(rawPolicy);
        }
        if (
          stored &&
          STORAGE_MUTE_GROUP_TABS_KEY in stored &&
          typeof stored[STORAGE_MUTE_GROUP_TABS_KEY] === 'boolean'
        ) {
          setMuteGroupTabs(stored[STORAGE_MUTE_GROUP_TABS_KEY]);
        }
        if (
          stored &&
          STORAGE_COLLAPSE_NEW_GROUPS_KEY in stored &&
          typeof stored[STORAGE_COLLAPSE_NEW_GROUPS_KEY] === 'boolean'
        ) {
          setCollapseNewGroups(stored[STORAGE_COLLAPSE_NEW_GROUPS_KEY]);
        }
      })
      .catch(() => {
        // Keep defaults when storage is unavailable.
      });

    if (!chrome.storage?.onChanged) {
      return;
    }
    const handleStorageChange = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string
    ) => {
      if (areaName !== 'local') {
        return;
      }
      if (STORAGE_TAB_GROUP_PREFIX_KEY in changes) {
        const nextVal = changes[STORAGE_TAB_GROUP_PREFIX_KEY]?.newValue;
        if (typeof nextVal === 'string') {
          setTabGroupPrefix(nextVal);
        }
      }
      if (STORAGE_TAB_GROUP_FORMAT_KEY in changes) {
        const nextVal = changes[STORAGE_TAB_GROUP_FORMAT_KEY]?.newValue;
        if (
          nextVal === 'prefix_dot' ||
          nextVal === 'label_prefix' ||
          nextVal === 'antigravity_dot' ||
          nextVal === 'agy_dot' ||
          nextVal === 'label_agy'
        ) {
          setTabGroupFormat(
            nextVal === 'label_prefix' || nextVal === 'label_agy'
              ? 'label_prefix'
              : 'prefix_dot'
          );
        }
      }
      if (STORAGE_AGENT_PREFIX_POLICY_KEY in changes) {
        const nextVal = changes[STORAGE_AGENT_PREFIX_POLICY_KEY]?.newValue;
        if (
          nextVal === 'off' ||
          nextVal === 'temporary' ||
          nextVal === 'permanent'
        ) {
          setAgentTabGroupPrefixPolicy(nextVal);
        }
      }
    };
    chrome.storage.onChanged.addListener(handleStorageChange);
    return () => {
      chrome.storage.onChanged.removeListener(handleStorageChange);
    };
  }, []);

  const updateChatFontSize = useCallback((next: number) => {
    const clamped = clampChatFontSize(next);
    setChatFontSize(clamped);
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      void chrome.storage.local
        .set({ [STORAGE_CHAT_FONT_SIZE_KEY]: clamped })
        .catch(() => {});
    }
  }, []);

  const updateTabGroupFormat = useCallback(async (nextFormat: TabGroupNameFormat) => {
    setTabGroupFormat(nextFormat);
    const response = await sendExtensionMessage({
      type: 'SET_TAB_GROUP_FORMAT',
      format: nextFormat,
    });
    if (response.ok && response.status) {
      setStatus(response.status);
    }
  }, []);

  const updateTabGroupPrefix = useCallback(async (nextPrefix: string) => {
    setTabGroupPrefix(nextPrefix);
    const response = await sendExtensionMessage({
      type: 'SET_TAB_GROUP_PREFIX',
      prefix: nextPrefix,
    });
    if (response.ok && response.status) {
      setStatus(response.status);
      if (typeof response.status.tabGroupPrefix === 'string') {
        setTabGroupPrefix(response.status.tabGroupPrefix);
      }
    }
  }, []);

  const updateAgentTabGroupPrefixPolicy = useCallback(
    async (nextPolicy: AgentTabGroupPrefixPolicy) => {
      setAgentTabGroupPrefixPolicy(nextPolicy);
      const response = await sendExtensionMessage({
        type: 'SET_AGENT_PREFIX_POLICY',
        policy: nextPolicy,
      });
      if (response.ok && response.status) {
        setStatus(response.status);
      }
    },
    []
  );

  const updateMuteGroupTabs = useCallback(async (nextEnabled: boolean) => {
    setMuteGroupTabs(nextEnabled);
    const response = await sendExtensionMessage({
      type: 'SET_MUTE_GROUP_TABS',
      enabled: nextEnabled,
    });
    if (response.ok && response.status) {
      setStatus(response.status);
    }
  }, []);

  const updateCollapseNewGroups = useCallback(async (nextEnabled: boolean) => {
    setCollapseNewGroups(nextEnabled);
    const response = await sendExtensionMessage({
      type: 'SET_COLLAPSE_NEW_GROUPS',
      enabled: nextEnabled,
    });
    if (response.ok && response.status) {
      setStatus(response.status);
    }
  }, []);

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.connect) {
      return;
    }
    let disposed = false;
    let port: chrome.runtime.Port | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (disposed) return;
      try {
        const nextPort = chrome.runtime.connect({ name: SIDE_PANEL_PORT_NAME });
        port = nextPort;
        nextPort.onMessage.addListener((rawMsg: unknown) => {
          if (disposed || typeof rawMsg !== 'object' || rawMsg === null) {
            return;
          }
          const msg = rawMsg as SidePanelPortMessage;
          if (msg.type === 'TEXT_SELECTION_UPDATED') {
            if (!msg.selection) {
              dismissedSelectionKeyRef.current = null;
              setLiveSelection(null);
              return;
            }
            const key = `${msg.selection.tabId}:${msg.selection.text}`;
            if (dismissedSelectionKeyRef.current === key) {
              return;
            }
            dismissedSelectionKeyRef.current = null;
            setLiveSelection(msg.selection);
          } else if (msg.type === 'REGION_CAPTURE_READY') {
            setRegionCaptures((prev) => [...prev, msg.capture].slice(-4));
            setCaptureError(null);
          } else if (msg.type === 'REGION_CAPTURE_STATE') {
            setIsCapturingRegion(msg.active);
            setCaptureError(msg.error ?? null);
          } else if (msg.type === 'ACCESS_REQUEST_UPDATED') {
            setStatus((prev) => ({
              ...prev,
              pendingAccessRequest: msg.request,
              pendingAccessRequests:
                msg.requests ?? (msg.request ? [msg.request] : []),
            }));
          } else if (msg.type === 'ACTIVE_ACTION_UPDATED') {
            setStatus((prev) => ({
              ...prev,
              activeAction: msg.activeAction,
              ...(msg.activeSessionActions !== undefined
                ? { activeSessionActions: msg.activeSessionActions }
                : {}),
            }));
            if (msg.activeAction === null) {
              void refreshStatus();
            }
          } else if (msg.type === 'START_NEW_CONVERSATION') {
            setPendingNewConversation(true);
            void refreshStatus();
          }
        });
        nextPort.onDisconnect.addListener(() => {
          if (port === nextPort) {
            port = null;
          }
          if (!disposed) {
            reconnectTimer = setTimeout(connect, 250);
          }
        });
      } catch {
        // Ignore transient runtime errors when panel or extension reloads.
      }
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (port) {
        try {
          port.disconnect();
        } catch {
          // Ignore already disconnected port.
        }
        port = null;
      }
    };
  }, []);

  useEffect(() => {
    if (typeof chrome === 'undefined') {
      return;
    }
    const handleBrowserChange = () => {
      void refreshStatus();
    };
    const handleTabUpdated = (
      _tabId: number,
      changeInfo: chrome.tabs.TabChangeInfo
    ) => {
      if (changeInfo.groupId !== undefined || changeInfo.title !== undefined) {
        void refreshStatus();
      }
    };
    chrome.tabs?.onActivated?.addListener(handleBrowserChange);
    chrome.tabs?.onRemoved?.addListener(handleBrowserChange);
    chrome.tabs?.onUpdated?.addListener(handleTabUpdated);
    chrome.tabGroups?.onRemoved?.addListener(handleBrowserChange);
    chrome.tabGroups?.onUpdated?.addListener(handleBrowserChange);
    return () => {
      chrome.tabs?.onActivated?.removeListener(handleBrowserChange);
      chrome.tabs?.onRemoved?.removeListener(handleBrowserChange);
      chrome.tabs?.onUpdated?.removeListener(handleTabUpdated);
      chrome.tabGroups?.onRemoved?.removeListener(handleBrowserChange);
      chrome.tabGroups?.onUpdated?.removeListener(handleBrowserChange);
    };
  }, [refreshStatus]);

  useEffect(() => {
    if (!isMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (menuRef.current && (!target || !menuRef.current.contains(target))) {
        setIsMenuOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsMenuOpen(false);
      }
    };
    const handleWindowBlur = () => {
      setIsMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown, { capture: true });
    document.addEventListener('keydown', handleEscape);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, {
        capture: true,
      });
      document.removeEventListener('keydown', handleEscape);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [isMenuOpen]);

  useEffect(() => {
    if (!isMenuOpen) {
      setConfirmDeleteActive(false);
    }
  }, [isMenuOpen]);

  useEffect(() => {
    setConfirmDeleteActive(false);
    setIsForkUnlocked(false);
  }, [chat.activeConversationId, chat.isReadOnly]);

  const lastSeenHandoffIdRef = useRef<string | null>(null);

  useEffect(() => {
    const nextId = chat.externalHandoff?.id ?? null;
    if (!nextId) {
      lastSeenHandoffIdRef.current = null;
      return;
    }
    if (lastSeenHandoffIdRef.current !== nextId) {
      lastSeenHandoffIdRef.current = nextId;
      if (chat.messages.length === 0) {
        setIsHistoryOpen(false);
        setConfirmDeleteActive(false);
        setIsForkUnlocked(false);
      }
      void refreshStatus();
    }
  }, [chat.externalHandoff?.id, chat.messages.length, refreshStatus]);

  useEffect(() => {
    if (!pendingNewConversation || !chat.wsConnected) {
      return;
    }
    setPendingNewConversation(false);
    if (chat.messages.length === 0) {
      setIsHistoryOpen(false);
      setConfirmDeleteActive(false);
      setIsForkUnlocked(false);
      chat.startNewConversation({ preserveHandoff: true });
    }
    void refreshStatus();
  }, [
    chat.messages.length,
    chat.startNewConversation,
    chat.wsConnected,
    pendingNewConversation,
    refreshStatus,
  ]);

  useEffect(() => {
    if (chat.hubExtensionConnected === null) return;
    setStatus((prev) => {
      if (prev.connectionSuperseded) {
        return prev;
      }
      return prev.bridgeConnected === chat.hubExtensionConnected
        ? prev
        : {
            ...prev,
            bridgeConnected: chat.hubExtensionConnected ?? prev.bridgeConnected,
          };
    });
  }, [chat.hubExtensionConnected]);

  const handleToggleActiveTabShare = async () => {
    setIsBusy(true);
    try {
      const msg: ExtensionRuntimeMessage = status.activeTabShared
        ? { type: 'UNSHARE_TAB' }
        : { type: 'SHARE_ACTIVE_TAB' };
      const response = await sendExtensionMessage(msg);
      if (response.ok && response.status) {
        setStatus(response.status);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleUnshareTab = async (tabId: number) => {
    setIsBusy(true);
    try {
      const response = await sendExtensionMessage({ type: 'UNSHARE_TAB', tabId });
      if (response.ok && response.status) {
        setStatus(response.status);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleFocusTab = async (tabId: number) => {
    setIsBusy(true);
    try {
      const response = await sendExtensionMessage({ type: 'FOCUS_TAB', tabId });
      if (response.ok && response.status) {
        setStatus(response.status);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleUnshareAllTabs = async () => {
    setIsBusy(true);
    try {
      const response = await sendExtensionMessage({ type: 'UNSHARE_ALL_TABS' });
      if (response.ok && response.status) {
        setStatus(response.status);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleReconnect = async () => {
    setIsBusy(true);
    chat.reconnect();
    try {
      const response = await sendExtensionMessage({ type: 'RECONNECT_BRIDGE' });
      if (response.ok && response.status) {
        setStatus(response.status);
      }
    } finally {
      setIsBusy(false);
    }
  };

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const handleRestartBridge = async () => {
    setIsMenuOpen(false);
    setIsBusy(true);
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setBridgeNotice({ kind: 'pending', text: t('actions.restartingBridge') });
    try {
      const acked = await chat.restartBridge();
      if (!acked) {
        setBridgeNotice(null);
        setCaptureError(t('actions.bridgeRestartUnsupported'));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 900));
      chat.reconnect();
      let response = await sendExtensionMessage({ type: 'RECONNECT_BRIDGE' });
      if (!response.ok || !response.status?.bridgeConnected) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        chat.reconnect();
        response = await sendExtensionMessage({ type: 'RECONNECT_BRIDGE' });
      }
      if (response.ok && response.status) {
        setStatus(response.status);
        if (response.status.bridgeConnected) {
          setBridgeNotice({ kind: 'success', text: t('actions.bridgeRestarted') });
          noticeTimerRef.current = setTimeout(() => {
            noticeTimerRef.current = null;
            setBridgeNotice(null);
          }, 2200);
        } else {
          setBridgeNotice(null);
        }
      } else {
        setBridgeNotice(null);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleEmergencyStop = async (sessionKey?: string) => {
    setHeldSessions((prev) => {
      if (prev.size === 0) return prev;
      if (!sessionKey) {
        return new Map();
      }
      if (!prev.has(sessionKey)) {
        return prev;
      }
      const next = new Map(prev);
      next.delete(sessionKey);
      return next;
    });
    chat.abortTurn(sessionKey);
    setIsBusy(true);
    try {
      const response = await sendExtensionMessage({
        type: 'EMERGENCY_STOP',
        ...(sessionKey ? { sessionKey } : {}),
      });
      if (response.ok && response.status) {
        setStatus(response.status);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handlePairSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPairingError(null);
    setIsBusy(true);
    try {
      const response = await sendExtensionMessage({
        type: 'PAIR_WITH_CODE',
        code: pairingCode,
      });
      if (response.ok && response.status) {
        setStatus(response.status);
        setPairingCode('');
      } else {
        setPairingError(response.error ?? t('pairing.invalidCode'));
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleUnpair = async () => {
    setIsBusy(true);
    try {
      const response = await sendExtensionMessage({ type: 'UNPAIR' });
      if (response.ok && response.status) {
        setStatus(response.status);
        closeHistory();
        setIsSettingsOpen(false);
        setIsMenuOpen(false);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleDeleteActiveChat = () => {
    if (!chat.activeConversationId || chat.isReadOnly) {
      return;
    }
    const deleted = chat.deleteConversations([chat.activeConversationId]);
    if (deleted) {
      setConfirmDeleteActive(false);
      setIsMenuOpen(false);
    }
  };

  const handleDismissSelection = () => {
    if (liveSelection) {
      dismissedSelectionKeyRef.current = `${liveSelection.tabId}:${liveSelection.text}`;
    }
    setLiveSelection(null);
  };

  const handleRemoveCapture = (captureId: string) => {
    setRegionCaptures((prev) => prev.filter((item) => item.id !== captureId));
  };

  const handleStartRegionCapture = async () => {
    setCaptureError(null);
    setIsCapturingRegion(true);
    const response = await sendExtensionMessage({ type: 'START_REGION_CAPTURE' });
    if (response.ok) {
      if (response.status) {
        setStatus(response.status);
      }
    } else {
      setIsCapturingRegion(false);
      setCaptureError(response.error ?? t('sidePanel.captureFailed'));
    }
  };

  const handleCancelRegionCapture = async () => {
    setIsCapturingRegion(false);
    await sendExtensionMessage({ type: 'CANCEL_REGION_CAPTURE' });
  };

  const handleResolveAccessRequest = async (requestId: string, approved: boolean) => {
    setIsBusy(true);
    try {
      const response = await sendExtensionMessage({
        type: 'RESOLVE_ACCESS_REQUEST',
        requestId,
        approved,
      });
      if (response.ok && response.status) {
        setStatus(response.status);
      } else {
        await refreshStatus();
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleSendPrompt = async (content: string) => {
    closeHistory();
    const latest = await sendExtensionMessage({ type: 'GET_STATUS' });
    const currentTabs =
      latest.ok && latest.status ? latest.status.sharedTabs : status.sharedTabs;
    if (latest.ok && latest.status) {
      setStatus(latest.status);
    }
    const selectionToSend = liveSelection;
    const capturesToSend = regionCaptures;
    const sent = chat.sendMessage(content, currentTabs, {
      textSelection: selectionToSend,
      imageCaptures: capturesToSend,
    });
    if (sent) {
      if (selectionToSend) {
        dismissedSelectionKeyRef.current = `${selectionToSend.tabId}:${selectionToSend.text}`;
      }
      setLiveSelection(null);
      setRegionCaptures([]);
      setCaptureError(null);
    }
  };

  const activeSessionActions = status.activeSessionActions ?? [];

  const pendingAccessRequests =
    status.pendingAccessRequests && status.pendingAccessRequests.length > 0
      ? status.pendingAccessRequests
      : status.pendingAccessRequest
        ? [status.pendingAccessRequest]
        : [];

  const extensionVersion =
    typeof chrome !== 'undefined' && chrome.runtime?.getManifest
      ? chrome.runtime.getManifest().version
      : '0.3.1';
  const isConnected = status.bridgeConnected && chat.wsConnected;
  const canDeleteActiveChat =
    Boolean(chat.activeConversationId) &&
    chat.messages.length > 0 &&
    !chat.isReadOnly &&
    !isHistoryOpen &&
    !isSettingsOpen;

  // Map live tabIds -> canonical Hub sessionKey so extension reloads or solo->conv upgrades
  // never split one Chrome Tab Group into two mismatched keys (`group:<id>` vs `conv:<id>`).
  const tabIdToSessionKey = useMemo(() => {
    const map = new Map<number, string>();
    for (const sess of chat.activeSessions) {
      for (const tid of sess.tabIds) {
        map.set(tid, sess.sessionKey);
      }
    }
    for (const h of chat.externalHandoffs) {
      const hKey = h.sessionKey ?? 'default';
      if (typeof h.tabId === 'number' && !map.has(h.tabId)) {
        map.set(h.tabId, hKey);
      }
      if (Array.isArray(h.actionItems)) {
        for (const item of h.actionItems) {
          if (typeof item.tabId === 'number' && !map.has(item.tabId)) {
            map.set(item.tabId, hKey);
          }
        }
      }
    }
    return map;
  }, [chat.activeSessions, chat.externalHandoffs]);

  const resolveTabSessionKey = useCallback(
    (tab: {
      id: number;
      sessionKey?: string | null;
      groupId?: number | null;
    }): string => {
      const hubKey = tabIdToSessionKey.get(tab.id);
      if (hubKey) {
        return hubKey;
      }
      if (tab.sessionKey) {
        return tab.sessionKey;
      }
      if (typeof tab.groupId === 'number' && tab.groupId >= 0) {
        return `group:${tab.groupId}`;
      }
      return 'default';
    },
    [tabIdToSessionKey]
  );

  const liveTabSessionKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const tab of status.sharedTabs) {
      keys.add(resolveTabSessionKey(tab));
    }
    return keys;
  }, [status.sharedTabs, resolveTabSessionKey]);

  const liveSessionSamples = useMemo((): LiveSessionSample[] => {
    const byKey = new Map<string, LiveSessionSample>();
    for (const act of activeSessionActions) {
      byKey.set(act.sessionKey, {
        sessionKey: act.sessionKey,
        label: act.label ?? null,
        color: act.color ?? 'blue',
        actionLabel: act.actionLabel,
      });
    }
    for (const sess of chat.activeSessions) {
      if (sess.isRunning && !byKey.has(sess.sessionKey)) {
        byKey.set(sess.sessionKey, {
          sessionKey: sess.sessionKey,
          label:
            sess.label ||
            sess.appConversationTitle ||
            null,
          color: sess.color ?? 'blue',
          actionLabel: status.activeAction || t('overlay.agentActiveInTab'),
        });
      }
    }
    return [...byKey.values()];
  }, [activeSessionActions, chat.activeSessions, status.activeAction]);

  useEffect(() => {
    const now = Date.now();
    setHeldSessions((prev) => {
      const next = reconcileHeldSessions(prev, liveSessionSamples, {
        now,
        isConnected,
        liveTabSessionKeys,
      });
      return areHeldMapsEqual(prev, next) ? prev : next;
    });
  }, [liveSessionSamples, isConnected, liveTabSessionKeys, holdTick]);

  useEffect(() => {
    const delayMs = computeNextHoldWakeupMs(heldSessions, Date.now());
    if (delayMs === null) {
      return;
    }
    const timer = setTimeout(() => {
      setHoldTick((n) => n + 1);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [heldSessions]);

  // Build live agent groups strictly from currently open shared tabs or actively running actions
  // so closed Chrome Tab Groups never linger as ghost groups.
  const activeTabGroupKey = status.activeTabShared
    ? (typeof status.activeTabId === 'number'
        ? tabIdToSessionKey.get(status.activeTabId) ?? null
        : null) ??
      status.activeTabSessionKey ??
      (status.activeTabGroupId !== null && status.activeTabGroupId !== undefined
        ? `group:${status.activeTabGroupId}`
        : null)
    : null;

  const groupMap = new Map<string, AgentGroupOption>();
  for (const tab of status.sharedTabs) {
    const key = resolveTabSessionKey(tab);
    const existing = groupMap.get(key);
    if (existing) {
      existing.tabCount += 1;
      if (existing.firstTabId === null) {
        existing.firstTabId = tab.id;
      }
      if (!existing.label || existing.label === 'Antigravity') {
        if (tab.agentLabel) {
          existing.label = tab.agentLabel;
        }
      }
    } else {
      groupMap.set(key, {
        sessionKey: key,
        label: tab.agentLabel || 'Antigravity',
        color: tab.groupColor ?? 'blue',
        tabCount: 1,
        firstTabId: tab.id,
        appConversationId: null,
        hasHandoff: false,
        isRunning: false,
      });
    }
  }

  for (const sess of chat.activeSessions) {
    const existing = groupMap.get(sess.sessionKey);
    if (existing) {
      const cleanLabel = sess.label || sess.appConversationTitle;
      if (cleanLabel) {
        existing.label = cleanLabel;
      }
      if (sess.color) {
        existing.color = sess.color;
      }
      if (sess.appConversationId) {
        existing.appConversationId = sess.appConversationId;
      }
      if (sess.isRunning) {
        existing.isRunning = true;
      }
    } else if (sess.isRunning) {
      groupMap.set(sess.sessionKey, {
        sessionKey: sess.sessionKey,
        label:
          sess.label ||
          sess.appConversationTitle ||
          t('multiAgent.agentFallback'),
        color: sess.color ?? 'blue',
        tabCount: 0,
        firstTabId: sess.tabIds[0] ?? null,
        appConversationId: sess.appConversationId ?? null,
        hasHandoff: false,
        isRunning: true,
      });
    }
  }

  for (const h of chat.externalHandoffs) {
    const key = h.sessionKey ?? 'default';
    const existing = groupMap.get(key);
    if (existing) {
      existing.hasHandoff = true;
      if (h.agentLabel) {
        existing.label = h.agentLabel;
      } else if (
        existing.label === 'Antigravity' &&
        h.appConversationTitle
      ) {
        existing.label = h.appConversationTitle;
      }
      if (h.agentColor) {
        existing.color = h.agentColor;
      }
      if (h.appConversationId) {
        existing.appConversationId = h.appConversationId;
      }
    }
  }

  for (const act of activeSessionActions) {
    const existing = groupMap.get(act.sessionKey);
    if (existing) {
      existing.isRunning = true;
      if (act.label) {
        existing.label = act.label;
      }
      if (act.color) {
        existing.color = act.color;
      }
    } else {
      groupMap.set(act.sessionKey, {
        sessionKey: act.sessionKey,
        label: act.label || t('multiAgent.agentFallback'),
        color: act.color ?? 'blue',
        tabCount: 0,
        firstTabId: null,
        appConversationId: null,
        hasHandoff: false,
        isRunning: true,
      });
    }
  }

  for (const [key, held] of heldSessions.entries()) {
    const existing = groupMap.get(key);
    if (existing) {
      existing.isRunning = true;
      if (held.label && existing.label === 'Antigravity') {
        existing.label = held.label;
      }
    }
  }

  const agentGroups = [...groupMap.values()];

  const activeGroupMatch = activeTabGroupKey
    ? groupMap.get(activeTabGroupKey) ?? null
    : null;
  const activeGroupMatchConvId = activeGroupMatch?.appConversationId ?? null;

  const lastActiveTabGroupKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      activeTabGroupKey &&
      activeGroupMatch &&
      activeTabGroupKey !== lastActiveTabGroupKeyRef.current
    ) {
      lastActiveTabGroupKeyRef.current = activeTabGroupKey;
      chat.selectSession(activeTabGroupKey);
      if (
        chat.isReadOnly &&
        chat.activeConversationId &&
        activeGroupMatchConvId &&
        activeGroupMatchConvId !== chat.activeConversationId
      ) {
        chat.selectConversation(activeGroupMatchConvId, 'app');
      }
    } else if (!activeTabGroupKey) {
      lastActiveTabGroupKeyRef.current = null;
    }
  }, [
    activeTabGroupKey,
    Boolean(activeGroupMatch),
    activeGroupMatchConvId,
    chat.isReadOnly,
    chat.activeConversationId,
    chat.selectConversation,
    chat.selectSession,
  ]);

  const effectiveSelectedGroupKey =
    chat.selectedSessionKey && groupMap.has(chat.selectedSessionKey)
      ? chat.selectedSessionKey
      : activeTabGroupKey && groupMap.has(activeTabGroupKey)
        ? activeTabGroupKey
        : agentGroups[0]?.sessionKey ?? null;

  const scopedLiveSessionKey =
    (status.activeTabShared && activeTabGroupKey) || chat.selectedSessionKey
      ? effectiveSelectedGroupKey
      : null;

  const liveCapsule = resolveGroupLiveCapsule(heldSessions, {
    scopedSessionKey: scopedLiveSessionKey,
    isStreaming: chat.isStreaming,
    fallbackToolLabel: chat.activeTool
      ? t('sidePanel.toolRunning', { tool: chat.activeTool.name })
      : null,
    holdingFallbackLabel: t('overlay.agentActiveInTab'),
    formatMultiAgentsLabel: (count) =>
      t('multiAgent.agentsRunningCount', { count }),
  });

  if (liveCapsule.visible && liveCapsule.label) {
    lastCapsuleSnapshotRef.current = {
      label: liveCapsule.label,
      color: liveCapsule.color,
      isHolding: liveCapsule.isHolding,
    };
  }
  const renderedCapsule =
    liveCapsule.visible && liveCapsule.label
      ? {
          label: liveCapsule.label,
          color: liveCapsule.color,
          isHolding: liveCapsule.isHolding,
        }
      : lastCapsuleSnapshotRef.current;

  // Contextual tabs pill:
  // - Inside a managed group -> count & list ONLY the tabs of the current Chrome tab's group.
  // - Outside any managed group -> count & list ALL shared tabs across all groups.
  const contextualTabs =
    status.activeTabShared && activeTabGroupKey
      ? status.sharedTabs.filter(
          (tab) =>
            resolveTabSessionKey(tab) === activeTabGroupKey ||
            (status.activeTabGroupId !== null &&
              status.activeTabGroupId !== undefined &&
              tab.groupId === status.activeTabGroupId)
        )
      : status.sharedTabs;

  const activeGroupForTabs = activeGroupMatch;
  const contextualTabsTitle =
    status.activeTabShared && activeGroupForTabs
      ? t('multiAgent.sharedTabsForGroup', { group: activeGroupForTabs.label })
      : null;

  const handleSelectGroup = useCallback(
    (group: AgentGroupOption) => {
      setIsMenuOpen(false);
      closeHistory();
      chat.selectSession(group.sessionKey);
      if (
        group.appConversationId &&
        (chat.activeConversationId !== null || !group.hasHandoff)
      ) {
        chat.selectConversation(group.appConversationId, 'app');
      }
    },
    [
      closeHistory,
      chat.activeConversationId,
      chat.selectConversation,
      chat.selectSession,
    ]
  );

  const activeComposerHandoff =
    !isHistoryOpen &&
    !chat.isReadOnly &&
    !chat.activeConversationId &&
    chat.messages.length === 0
      ? chat.externalHandoff
      : null;

  return (
    <main
      className="side-panel-app"
      style={{ '--chat-font-size': `${chatFontSize}px` } as CSSProperties}
    >
      {status.paired && !isSettingsOpen ? (
        <header
          className={`side-panel-app__topbar${
            isHistoryOpen ? ' side-panel-app__topbar--history' : ''
          }`}
        >
          {isHistoryOpen ? (
            <HistorySearchBar
              value={historySearch}
              inputRef={searchInputRef}
              onChange={setHistorySearch}
              onClear={() => setHistorySearch('')}
              onEscapeWhenEmpty={closeHistory}
            />
          ) : null}
          <div className="side-panel-app__topbar-actions">
            <button
              type="button"
              className={`side-panel-app__icon-btn${
                isHistoryOpen ? ' side-panel-app__icon-btn--active' : ''
              }`}
              aria-label={t('actions.history')}
              title={t('actions.history')}
              onClick={() => {
                setIsMenuOpen(false);
                if (isHistoryOpen) {
                  closeHistory();
                } else {
                  setIsHistoryOpen(true);
                }
              }}
            >
              <Icon name="history" size={20} />
            </button>

            <button
              type="button"
              className="side-panel-app__icon-btn"
              aria-label={t('actions.newChat')}
              title={t('actions.newChat')}
              onClick={() => {
                setIsMenuOpen(false);
                closeHistory();
                chat.startNewConversation();
                setComposerFocusSignal((n) => n + 1);
              }}
            >
              <Icon name="edit_square" size={20} />
            </button>

            <div className="side-panel-app__menu-anchor" ref={menuRef}>
              <button
                type="button"
                className={`side-panel-app__icon-btn${
                  isMenuOpen ? ' side-panel-app__icon-btn--active' : ''
                }`}
                aria-label={t('actions.moreOptions')}
                aria-expanded={isMenuOpen}
                title={t('actions.moreOptions')}
                onClick={() => setIsMenuOpen((prev) => !prev)}
              >
                <Icon name="more_horiz" size={20} />
              </button>

              {isMenuOpen ? (
                <div className="side-panel-app__menu-popover" role="menu">
                  <button
                    type="button"
                    className="side-panel-app__menu-item"
                    role="menuitem"
                    disabled={isBusy}
                    onClick={() => {
                      setIsMenuOpen(false);
                      void refreshStatus();
                    }}
                  >
                    <span className="side-panel-app__menu-item-left">
                      <Icon name="refresh" size={17} />
                      <span>{t('actions.refreshStatus')}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="side-panel-app__menu-item"
                    role="menuitem"
                    disabled={isBusy || !chat.wsConnected}
                    onClick={() => void handleRestartBridge()}
                  >
                    <span className="side-panel-app__menu-item-left">
                      <Icon name="restart_alt" size={17} />
                      <span>{t('actions.restartBridge')}</span>
                    </span>
                  </button>
                  {!canDeleteActiveChat ? (
                    <div className="side-panel-app__menu-divider" />
                  ) : null}
                  <button
                    type="button"
                    className="side-panel-app__menu-item"
                    role="menuitem"
                    onClick={() => {
                      setIsMenuOpen(false);
                      closeHistory();
                      setIsSettingsOpen(true);
                    }}
                  >
                    <span className="side-panel-app__menu-item-left">
                      <Icon name="settings" size={17} />
                      <span>{t('actions.settings')}</span>
                    </span>
                    <Icon name="chevron_right" size={16} />
                  </button>
                  {canDeleteActiveChat ? (
                    <>
                      <div className="side-panel-app__menu-divider" />
                      {confirmDeleteActive ? (
                        <div
                          className="side-panel-app__menu-confirm"
                          role="group"
                          aria-label={t('actions.confirmDeleteChat')}
                        >
                          <span className="side-panel-app__menu-confirm-label">
                            {t('actions.confirmDeletePrompt')}
                          </span>
                          <div className="side-panel-app__menu-confirm-actions">
                            <button
                              type="button"
                              className="side-panel-app__menu-confirm-btn"
                              onClick={() => setConfirmDeleteActive(false)}
                            >
                              {t('actions.cancel')}
                            </button>
                            <button
                              type="button"
                              className="side-panel-app__menu-confirm-btn side-panel-app__menu-confirm-btn--danger"
                              disabled={isBusy || !chat.wsConnected}
                              onClick={handleDeleteActiveChat}
                            >
                              {t('actions.delete')}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="side-panel-app__menu-item side-panel-app__menu-item--danger"
                          role="menuitem"
                          disabled={isBusy || !chat.wsConnected}
                          onClick={() => setConfirmDeleteActive(true)}
                        >
                          <span className="side-panel-app__menu-item-left">
                            <Icon name="delete" size={17} />
                            <span>{t('actions.deleteChat')}</span>
                          </span>
                        </button>
                      )}
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </header>
      ) : null}

      {!status.paired ? (
        <section className="side-panel-app__body">
          <article className="side-panel-app__card">
            <h2 className="side-panel-app__card-title">{t('pairing.title')}</h2>
            <p className="side-panel-app__card-copy">
              {t('pairing.description')}
            </p>
            <form
              className="side-panel-app__pairing-form"
              onSubmit={(event) => void handlePairSubmit(event)}
            >
              <input
                type="text"
                className="side-panel-app__code-input"
                maxLength={6}
                value={pairingCode}
                onChange={(event) =>
                  setPairingCode(event.target.value.toUpperCase())
                }
                placeholder={t('pairing.placeholder')}
                aria-label={t('pairing.inputAriaLabel')}
                disabled={isBusy}
              />
              <button
                type="submit"
                className="side-panel-app__filled-button"
                disabled={isBusy || pairingCode.trim().length < 6}
              >
                {t('pairing.submit')}
              </button>
            </form>
            {pairingError ? (
              <p className="side-panel-app__error" role="alert">
                {pairingError}
              </p>
            ) : null}
          </article>
        </section>
      ) : isSettingsOpen ? (
        <SettingsView
          version={extensionVersion}
          chatFontSize={chatFontSize}
          minFontSize={MIN_CHAT_FONT_SIZE}
          maxFontSize={MAX_CHAT_FONT_SIZE}
          defaultFontSize={DEFAULT_CHAT_FONT_SIZE}
          tabGroupFormat={tabGroupFormat}
          tabGroupPrefix={tabGroupPrefix}
          agentTabGroupPrefixPolicy={agentTabGroupPrefixPolicy}
          muteGroupTabs={muteGroupTabs}
          collapseNewGroups={collapseNewGroups}
          isConnected={isConnected}
          isWsConnected={chat.wsConnected}
          isBusy={isBusy}
          onChangeFontSize={updateChatFontSize}
          onChangeTabGroupFormat={(next) => void updateTabGroupFormat(next)}
          onChangeTabGroupPrefix={(next) => void updateTabGroupPrefix(next)}
          onChangeAgentTabGroupPrefixPolicy={(next) =>
            void updateAgentTabGroupPrefixPolicy(next)
          }
          onChangeMuteGroupTabs={(next) => void updateMuteGroupTabs(next)}
          onChangeCollapseNewGroups={(next) => void updateCollapseNewGroups(next)}
          onRestartBridge={() => void handleRestartBridge()}
          onUnpair={() => void handleUnpair()}
          onClose={() => setIsSettingsOpen(false)}
        />
      ) : (
        <section className="side-panel-app__workspace">
          <div className="side-panel-app__stage">
            {isHistoryOpen ? (
              <ConversationDrawer
                conversations={chat.conversations}
                loadedFilter={chat.conversationsFilter}
                totalCount={chat.conversationsTotal}
                hasMore={chat.conversationsHasMore}
                isLoading={chat.isLoadingConversations}
                isLoadingMore={chat.isLoadingMoreConversations}
                hasLoadedOnce={chat.hasLoadedConversations}
                lastAppendedIndex={chat.lastAppendedIndex}
                filter={historyFilter}
                searchQuery={historySearch}
                activeConversationId={chat.activeConversationId}
                canDelete={chat.wsConnected}
                onFilterChange={setHistoryFilter}
                onClearSearch={() => {
                  setHistorySearch('');
                  searchInputRef.current?.focus();
                }}
                onFocusSearch={() => searchInputRef.current?.focus()}
                onLoadMore={() => {
                  chat.fetchConversations({
                    source: historyFilter,
                    query: historySearch,
                    offset: chat.conversations.length,
                    limit: HISTORY_PAGE_SIZE,
                    append: true,
                    refresh: false,
                  });
                }}
                onSelect={(id, source) => {
                  chat.selectConversation(id, source);
                  closeHistory();
                }}
                onDelete={(ids) => {
                  chat.deleteConversations(ids);
                }}
                onClose={closeHistory}
              />
            ) : (
              <MessageStream
                conversationId={chat.activeConversationId}
                messages={chat.messages}
                externalHandoff={chat.externalHandoff}
                externalHandoffs={chat.externalHandoffs}
                activeSessions={chat.activeSessions}
                sharedTabs={status.sharedTabs}
                isStreaming={chat.isStreaming}
                isConnected={isConnected}
                onReconnect={() => void handleReconnect()}
                onOpenLocalFile={(filePath, reveal) => {
                  if (!chat.openLocalFile(filePath, reveal)) {
                    void navigator.clipboard?.writeText?.(filePath).catch(() => {});
                  }
                }}
                onOpenHandoffInExtension={(conversationId) => {
                  closeHistory();
                  chat.selectConversation(conversationId, 'app');
                }}
                onOpenHandoffInApp={(conversationId) => {
                  chat.openAppConversation(conversationId);
                }}
                onStartNewChatFromHandoff={() => {
                  setIsMenuOpen(false);
                  closeHistory();
                  chat.startNewConversation();
                  setComposerFocusSignal((n) => n + 1);
                }}
                onDismissHandoff={(sessionKey) => {
                  chat.dismissExternalHandoff(sessionKey);
                }}
                onRemoveHandoffAction={(actionId, index, sessionKey) => {
                  chat.removeExternalHandoffAction(actionId, index, sessionKey);
                }}
                onFocusTab={(tabId) => void handleFocusTab(tabId)}
              />
            )}

            {renderedCapsule ? (
              <div
                className={`side-panel-app__live-capsule${
                  liveCapsule.visible && !isHistoryOpen
                    ? ' side-panel-app__live-capsule--visible'
                    : ''
                }${
                  renderedCapsule.isHolding
                    ? ' side-panel-app__live-capsule--holding'
                    : ''
                }`}
                aria-hidden={!liveCapsule.visible || isHistoryOpen}
              >
                <div className={`en-lit en-lit--${renderedCapsule.color}`}>
                  <span className="en-lit__glow" aria-hidden="true">
                    <i />
                  </span>
                  <span className="en-capsule en-rim" role="status">
                    {renderedCapsule.label}
                  </span>
                </div>
              </div>
            ) : null}
          </div>

          {pendingAccessRequests.map((req) => {
            const accessTitle = req.agentLabel
              ? t('accessRequest.agentTitle', { agent: req.agentLabel })
              : t('accessRequest.title');
            return (
              <section
                key={req.requestId}
                className="side-panel-app__access-banner"
                role="alertdialog"
                aria-label={accessTitle}
              >
                <div className="side-panel-app__access-copy">
                  <strong className="side-panel-app__access-title">
                    {req.agentLabel ? (
                      <span
                        className={`side-panel-app__agent-swatch side-panel-app__agent-swatch--${
                          req.agentColor ?? 'blue'
                        }`}
                        aria-hidden="true"
                      />
                    ) : null}
                    <span>{accessTitle}</span>
                  </strong>
                  <span className="side-panel-app__access-meta">
                    {req.tabTitle} · {req.tabOrigin}
                  </span>
                  {req.reason ? (
                    <p className="side-panel-app__access-reason">{req.reason}</p>
                  ) : null}
                </div>
                <div className="side-panel-app__access-actions">
                  <button
                    type="button"
                    className="side-panel-app__access-btn side-panel-app__access-btn--deny"
                    aria-label={t('accessRequest.denyAria')}
                    disabled={isBusy}
                    onClick={() =>
                      void handleResolveAccessRequest(req.requestId, false)
                    }
                  >
                    {t('accessRequest.deny')}
                  </button>
                  <button
                    type="button"
                    className="side-panel-app__access-btn side-panel-app__access-btn--allow"
                    aria-label={t('accessRequest.allowAria')}
                    disabled={isBusy}
                    onClick={() =>
                      void handleResolveAccessRequest(req.requestId, true)
                    }
                  >
                    {t('accessRequest.allow')}
                  </button>
                </div>
              </section>
            );
          })}

          {bridgeNotice ? (
            <div
              className={`side-panel-app__notice-banner side-panel-app__notice-banner--${bridgeNotice.kind}`}
              role="status"
            >
              <Icon
                name={
                  bridgeNotice.kind === 'pending' ? 'progress_activity' : 'check'
                }
                size={16}
                className={
                  bridgeNotice.kind === 'pending'
                    ? 'side-panel-app__notice-spin'
                    : undefined
                }
              />
              <span>{bridgeNotice.text}</span>
            </div>
          ) : null}

          {isCapturingRegion ? (
            <div className="side-panel-app__capture-banner" role="status">
              <span className="side-panel-app__capture-banner-left">
                <Icon name="crop" size={16} />
                <span>{t('sidePanel.captureActiveHint')}</span>
              </span>
              <button
                type="button"
                className="side-panel-app__capture-cancel"
                onClick={() => void handleCancelRegionCapture()}
              >
                {t('actions.cancelCapture')}
              </button>
            </div>
          ) : null}

          {captureError || chat.chatError ? (
            <div className="side-panel-app__error" role="alert">
              <span className="side-panel-app__error-text">
                {captureError ?? chat.chatError}
              </span>
              <button
                type="button"
                className="side-panel-app__error-close"
                aria-label="Dismiss error"
                onClick={() => {
                  setCaptureError(null);
                  chat.clearChatError();
                }}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          ) : null}

          <PromptComposer
            disabled={!chat.wsConnected && !chat.isStreaming}
            isConnected={isConnected}
            isStreaming={chat.isStreaming}
            isAgentActive={liveCapsule.visible}
            isReadOnly={chat.isReadOnly}
            isForkUnlocked={isForkUnlocked}
            isBusy={isBusy}
            activeTabShared={status.activeTabShared}
            sharedTabs={contextualTabs}
            tabsTitle={contextualTabsTitle}
            agentGroups={agentGroups}
            selectedGroupKey={effectiveSelectedGroupKey}
            onSelectGroup={handleSelectGroup}
            onStopGroup={(sessionKey) => void handleEmergencyStop(sessionKey)}
            textSelection={liveSelection}
            regionCaptures={regionCaptures}
            handoffContext={activeComposerHandoff}
            focusSignal={composerFocusSignal}
            isCapturingRegion={isCapturingRegion}
            models={chat.models}
            selectedModel={chat.selectedModel}
            onUnlockFork={() => {
              closeHistory();
              setIsForkUnlocked(true);
            }}
            onCancelFork={() => setIsForkUnlocked(false)}
            onSelectModel={chat.setSelectedModel}
            onToggleActiveTabShare={() => void handleToggleActiveTabShare()}
            onFocusTab={(tabId) => void handleFocusTab(tabId)}
            onUnshareTab={(tabId) => void handleUnshareTab(tabId)}
            onUnshareAllTabs={() => {
              if (
                status.activeTabShared &&
                contextualTabs.length < status.sharedTabs.length
              ) {
                void Promise.all(
                  contextualTabs.map((tab) => handleUnshareTab(tab.id))
                );
                return;
              }
              void handleUnshareAllTabs();
            }}
            onDismissSelection={handleDismissSelection}
            onDismissHandoffContext={() =>
              chat.dismissExternalHandoff(activeComposerHandoff?.sessionKey)
            }
            onRemoveCapture={handleRemoveCapture}
            onStartRegionCapture={() => void handleStartRegionCapture()}
            onSelectQuickPrompt={(prompt) => void handleSendPrompt(prompt)}
            onSubmit={(prompt) => void handleSendPrompt(prompt)}
            onStop={() => {
              if (!chat.isStreaming && liveCapsule.targetSessionKey) {
                void handleEmergencyStop(liveCapsule.targetSessionKey);
                return;
              }
              void handleEmergencyStop();
            }}
          />
        </section>
      )}
    </main>
  );
}
