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
  type ExtensionActionResponse,
  type ExtensionRuntimeMessage,
  type ExtensionStatus,
  STORAGE_CHAT_FONT_SIZE_KEY,
} from '../../shared/messages';
import { ConversationDrawer } from '../ConversationDrawer';
import { MessageStream } from '../MessageStream';
import { PromptComposer } from '../PromptComposer';
import { useSidePanelBridge } from '../useSidePanelBridge';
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
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [chatFontSize, setChatFontSize] = useState<number>(DEFAULT_CHAT_FONT_SIZE);

  const menuRef = useRef<HTMLDivElement | null>(null);
  const chat = useSidePanelBridge(status.paired);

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
    if (chat.hubExtensionConnected === null) return;
    setStatus((prev) =>
      prev.bridgeConnected === chat.hubExtensionConnected
        ? prev
        : {
            ...prev,
            bridgeConnected: chat.hubExtensionConnected ?? prev.bridgeConnected,
          }
    );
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
        setIsHistoryOpen(false);
        setIsMenuOpen(false);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleSendPrompt = async (content: string) => {
    setIsHistoryOpen(false);
    const latest = await sendExtensionMessage({ type: 'GET_STATUS' });
    const currentTabs =
      latest.ok && latest.status ? latest.status.sharedTabs : status.sharedTabs;
    if (latest.ok && latest.status) {
      setStatus(latest.status);
    }
    chat.sendMessage(content, currentTabs);
  };

  const activeCapsuleLabel =
    status.activeAction ||
    (chat.activeTool
      ? t('sidePanel.toolRunning', { tool: chat.activeTool.name })
      : null);

  const isConnected = status.bridgeConnected && chat.wsConnected;

  return (
    <main
      className="side-panel-app"
      style={{ '--chat-font-size': `${chatFontSize}px` } as CSSProperties}
    >
      {status.paired ? (
        <header className="side-panel-app__topbar">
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
                if (!isHistoryOpen) {
                  chat.refreshConversations();
                }
                setIsHistoryOpen((prev) => !prev);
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
                setIsHistoryOpen(false);
                chat.startNewConversation();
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
                  <div className="side-panel-app__menu-divider" />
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
              activeConversationId={chat.activeConversationId}
              onSelect={(id, source) => {
                chat.selectConversation(id, source);
                setIsHistoryOpen(false);
              }}
              onClose={() => setIsHistoryOpen(false)}
            />
          ) : (
            <MessageStream
              messages={chat.messages}
              isStreaming={chat.isStreaming}
              isReadOnly={chat.isReadOnly}
              isConnected={isConnected}
              onReconnect={() => void handleReconnect()}
              onOpenLocalFile={(filePath, reveal) => {
                if (!chat.openLocalFile(filePath, reveal)) {
                  void navigator.clipboard?.writeText?.(filePath).catch(() => {});
                }
              }}
            />
          )}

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

          {chat.chatError ? (
            <p className="side-panel-app__error" role="alert">
              {chat.chatError}
            </p>
          ) : null}

          <PromptComposer
            disabled={!chat.wsConnected && !chat.isStreaming}
            isConnected={isConnected}
            isStreaming={chat.isStreaming}
            isAgentActive={Boolean(activeCapsuleLabel)}
            lit={chat.isStreaming && !activeCapsuleLabel}
            isReadOnly={chat.isReadOnly}
            isBusy={isBusy}
            activeTabShared={status.activeTabShared}
            sharedTabs={status.sharedTabs}
            models={chat.models}
            selectedModel={chat.selectedModel}
            onSelectModel={chat.setSelectedModel}
            onToggleActiveTabShare={() => void handleToggleActiveTabShare()}
            onUnshareTab={(tabId) => void handleUnshareTab(tabId)}
            onUnshareAllTabs={() => void handleUnshareAllTabs()}
            onSelectQuickPrompt={(prompt) => void handleSendPrompt(prompt)}
            onSubmit={(prompt) => void handleSendPrompt(prompt)}
            onStop={() => void handleEmergencyStop()}
          />
        </section>
      )}
    </main>
  );
}
