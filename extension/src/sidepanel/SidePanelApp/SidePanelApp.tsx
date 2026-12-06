import {
  type CSSProperties,
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import {
  type ConversationFilterSource,
  type ExtensionActionResponse,
  type ExtensionRuntimeMessage,
  type ExtensionStatus,
  type RegionCaptureAttachment,
  STORAGE_CHAT_FONT_SIZE_KEY,
  type SidePanelPortMessage,
  type TextSelectionContext,
} from '../../shared/messages';
import { ConversationDrawer } from '../ConversationDrawer';
import { MessageStream } from '../MessageStream';
import { PromptComposer } from '../PromptComposer';
import { HISTORY_PAGE_SIZE, useSidePanelBridge } from '../useSidePanelBridge';
import { HistorySearchBar } from './HistorySearchBar';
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
  const [confirmDeleteActive, setConfirmDeleteActive] = useState(false);
  const [isForkUnlocked, setIsForkUnlocked] = useState(false);
  const [composerFocusSignal, setComposerFocusSignal] = useState(0);
  const [chatFontSize, setChatFontSize] = useState<number>(DEFAULT_CHAT_FONT_SIZE);
  const [liveSelection, setLiveSelection] = useState<TextSelectionContext | null>(null);
  const [regionCaptures, setRegionCaptures] = useState<RegionCaptureAttachment[]>([]);
  const [isCapturingRegion, setIsCapturingRegion] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [bridgeNotice, setBridgeNotice] = useState<{
    kind: 'pending' | 'success';
    text: string;
  } | null>(null);

  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const prevHistoryOpenRef = useRef(false);
  const prevHistorySearchRef = useRef('');
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissedSelectionKeyRef = useRef<string | null>(null);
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
      .get(STORAGE_CHAT_FONT_SIZE_KEY)
      .then((stored) => {
        if (stored && STORAGE_CHAT_FONT_SIZE_KEY in stored) {
          setChatFontSize(clampChatFontSize(stored[STORAGE_CHAT_FONT_SIZE_KEY]));
        }
      })
      .catch(() => {
        // Keep default font size when storage is unavailable.
      });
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
            }));
          } else if (msg.type === 'ACTIVE_ACTION_UPDATED') {
            setStatus((prev) => ({
              ...prev,
              activeAction: msg.activeAction,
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
    if (typeof chrome === 'undefined' || !chrome.tabs?.onActivated) {
      return;
    }
    const handleTabActivated = () => {
      void refreshStatus();
    };
    chrome.tabs.onActivated.addListener(handleTabActivated);
    return () => {
      chrome.tabs.onActivated.removeListener(handleTabActivated);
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

  const handleEmergencyStop = async () => {
    chat.abortTurn();
    setIsBusy(true);
    try {
      const response = await sendExtensionMessage({ type: 'EMERGENCY_STOP' });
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

  const activeCapsuleLabel =
    status.activeAction ||
    (chat.activeTool
      ? t('sidePanel.toolRunning', { tool: chat.activeTool.name })
      : null);

  const isConnected = status.bridgeConnected && chat.wsConnected;
  const canDeleteActiveChat =
    Boolean(chat.activeConversationId) && !chat.isReadOnly && !isHistoryOpen;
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
      {status.paired ? (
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
                  <div className="side-panel-app__menu-setting" role="group" aria-label={t('settings.textSize')}>
                    <span className="side-panel-app__menu-item-left">
                      <Icon name="format_size" size={17} />
                      <span>{t('settings.textSize')}</span>
                    </span>
                    <div className="side-panel-app__size-stepper">
                      <button
                        type="button"
                        className="side-panel-app__size-btn"
                        aria-label={t('settings.decreaseTextSize')}
                        disabled={chatFontSize <= MIN_CHAT_FONT_SIZE}
                        onClick={() => updateChatFontSize(chatFontSize - 1)}
                      >
                        <Icon name="remove" size={15} />
                      </button>
                      <button
                        type="button"
                        className="side-panel-app__size-value"
                        title={t('settings.resetTextSize')}
                        disabled={chatFontSize === DEFAULT_CHAT_FONT_SIZE}
                        onClick={() => updateChatFontSize(DEFAULT_CHAT_FONT_SIZE)}
                      >
                        {chatFontSize}px
                      </button>
                      <button
                        type="button"
                        className="side-panel-app__size-btn"
                        aria-label={t('settings.increaseTextSize')}
                        disabled={chatFontSize >= MAX_CHAT_FONT_SIZE}
                        onClick={() => updateChatFontSize(chatFontSize + 1)}
                      >
                        <Icon name="add" size={15} />
                      </button>
                    </div>
                  </div>
                  <div className="side-panel-app__menu-divider" />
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
                  <div className="side-panel-app__menu-divider" />
                  {canDeleteActiveChat ? (
                    confirmDeleteActive ? (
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
                    )
                  ) : null}
                  <button
                    type="button"
                    className="side-panel-app__menu-item side-panel-app__menu-item--danger"
                    role="menuitem"
                    disabled={isBusy}
                    onClick={() => void handleUnpair()}
                  >
                    <span className="side-panel-app__menu-item-left">
                      <Icon name="link_off" size={17} />
                      <span>{t('pairing.unpair')}</span>
                    </span>
                  </button>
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
      ) : (
        <section className="side-panel-app__workspace">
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
              onDismissHandoff={() => {
                chat.dismissExternalHandoff();
              }}
              onRemoveHandoffAction={(actionId, index) => {
                chat.removeExternalHandoffAction(actionId, index);
              }}
              onFocusTab={(tabId) => void handleFocusTab(tabId)}
            />
          )}

          {status.pendingAccessRequest ? (
            <section
              className="side-panel-app__access-banner"
              role="alertdialog"
              aria-label={t('accessRequest.title')}
            >
              <div className="side-panel-app__access-copy">
                <strong className="side-panel-app__access-title">
                  {t('accessRequest.title')}
                </strong>
                <span className="side-panel-app__access-meta">
                  {status.pendingAccessRequest.tabTitle} ·{' '}
                  {status.pendingAccessRequest.tabOrigin}
                </span>
                {status.pendingAccessRequest.reason ? (
                  <p className="side-panel-app__access-reason">
                    {status.pendingAccessRequest.reason}
                  </p>
                ) : null}
              </div>
              <div className="side-panel-app__access-actions">
                <button
                  type="button"
                  className="side-panel-app__access-btn side-panel-app__access-btn--deny"
                  aria-label={t('accessRequest.denyAria')}
                  disabled={isBusy}
                  onClick={() =>
                    void handleResolveAccessRequest(
                      status.pendingAccessRequest!.requestId,
                      false
                    )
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
                    void handleResolveAccessRequest(
                      status.pendingAccessRequest!.requestId,
                      true
                    )
                  }
                >
                  {t('accessRequest.allow')}
                </button>
              </div>
            </section>
          ) : null}

          {status.activeAction && !chat.isStreaming ? (
            <div className="side-panel-app__live-capsule">
              <div className="en-lit en-lit--blue">
                <span className="en-lit__glow" aria-hidden="true">
                  <i />
                </span>
                <span className="en-capsule en-rim" role="status">
                  {status.activeAction}
                </span>
              </div>
            </div>
          ) : null}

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
            isAgentActive={Boolean(activeCapsuleLabel)}
            isReadOnly={chat.isReadOnly}
            isForkUnlocked={isForkUnlocked}
            isBusy={isBusy}
            activeTabShared={status.activeTabShared}
            sharedTabs={status.sharedTabs}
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
            onUnshareAllTabs={() => void handleUnshareAllTabs()}
            onDismissSelection={handleDismissSelection}
            onDismissHandoffContext={() => chat.dismissExternalHandoff()}
            onRemoveCapture={handleRemoveCapture}
            onStartRegionCapture={() => void handleStartRegionCapture()}
            onSelectQuickPrompt={(prompt) => void handleSendPrompt(prompt)}
            onSubmit={(prompt) => void handleSendPrompt(prompt)}
            onStop={() => void handleEmergencyStop()}
          />
        </section>
      )}
    </main>
  );
}
