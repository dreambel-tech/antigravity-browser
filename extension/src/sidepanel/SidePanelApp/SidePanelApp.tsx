import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../../i18n';
import type {
  ExtensionActionResponse,
  ExtensionRuntimeMessage,
  ExtensionStatus,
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
    const handlePointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setIsMenuOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleEscape);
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

  const handleShareActiveTab = async () => {
    setIsBusy(true);
    try {
      const response = await sendExtensionMessage({ type: 'SHARE_ACTIVE_TAB' });
      if (response.ok && response.status) {
        setStatus(response.status);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleReconnect = async () => {
    setIsBusy(true);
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
    <main className="side-panel-app">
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
              <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  d="M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5m4-2v6l4 2"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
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
              <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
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
                <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="5" cy="12" r="1.6" fill="currentColor" />
                  <circle cx="12" cy="12" r="1.6" fill="currentColor" />
                  <circle cx="19" cy="12" r="1.6" fill="currentColor" />
                </svg>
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
                      void handleShareActiveTab();
                    }}
                  >
                    <span>
                      {status.activeTabShared
                        ? t('actions.activeTabShared')
                        : t('actions.shareActiveTab')}
                    </span>
                    {status.activeTabShared ? <span aria-hidden="true">✓</span> : null}
                  </button>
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
                    <span>{t('actions.refreshStatus')}</span>
                  </button>
                  <div className="side-panel-app__menu-divider" />
                  <button
                    type="button"
                    className="side-panel-app__menu-item side-panel-app__menu-item--danger"
                    role="menuitem"
                    disabled={isBusy}
                    onClick={() => void handleUnpair()}
                  >
                    <span>{t('pairing.unpair')}</span>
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
              onNewChat={() => {
                chat.startNewConversation();
                setIsHistoryOpen(false);
              }}
              onClose={() => setIsHistoryOpen(false)}
            />
          ) : null}

          <MessageStream
            messages={chat.messages}
            isStreaming={chat.isStreaming}
            isReadOnly={chat.isReadOnly}
            isConnected={isConnected}
            onReconnect={() => void handleReconnect()}
          />

          {activeCapsuleLabel ? (
            <div className="side-panel-app__live-capsule">
              <div className="en-lit en-lit--blue">
                <span className="en-lit__glow" aria-hidden="true">
                  <i />
                </span>
                <span className="en-capsule en-rim" role="status">
                  {activeCapsuleLabel}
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
            sharedTabCount={status.sharedTabCount}
            models={chat.models}
            selectedModel={chat.selectedModel}
            onSelectModel={chat.setSelectedModel}
            onShareActiveTab={() => void handleShareActiveTab()}
            onSelectQuickPrompt={(prompt) => void handleSendPrompt(prompt)}
            onSubmit={(prompt) => void handleSendPrompt(prompt)}
            onStop={() => void handleEmergencyStop()}
          />
        </section>
      )}
    </main>
  );
}
