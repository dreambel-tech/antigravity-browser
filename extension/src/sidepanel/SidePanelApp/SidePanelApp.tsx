import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { StatusBadge } from '../../components/StatusBadge';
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
    if (chat.hubExtensionConnected === null) return;
    setStatus((prev) =>
      prev.bridgeConnected === chat.hubExtensionConnected
        ? prev
        : { ...prev, bridgeConnected: chat.hubExtensionConnected ?? prev.bridgeConnected }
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
    (chat.activeTool ? t('sidePanel.toolRunning', { tool: chat.activeTool.name }) : null);

  const badgeStatus =
    activeCapsuleLabel || chat.isStreaming
      ? 'active'
      : status.bridgeConnected
        ? 'connected'
        : 'disconnected';

  const badgeLabel =
    badgeStatus === 'active'
      ? t('status.controlling')
      : badgeStatus === 'connected'
        ? t('status.bridgeConnected')
        : t('status.bridgeDisconnected');

  return (
    <main className="side-panel-app">
      <header className="side-panel-app__header">
        <div className="side-panel-app__title-group">
          <h1 className="side-panel-app__title">{t('app.title')}</h1>
          <p className="side-panel-app__subtitle">{t('app.subtitle')}</p>
        </div>
        <div className="side-panel-app__header-right">
          {status.paired ? (
            <button
              type="button"
              className="side-panel-app__icon-pill"
              onClick={() => {
                if (!isHistoryOpen) {
                  chat.refreshConversations();
                }
                setIsHistoryOpen((prev) => !prev);
              }}
            >
              {t('actions.history')}
            </button>
          ) : null}
          <StatusBadge status={badgeStatus} label={badgeLabel} />
        </div>
      </header>

      <section
        className="side-panel-app__tab-bar"
        aria-label={t('sidePanel.sharedGroupLabel')}
      >
        <div className="side-panel-app__tab-summary">
          <span className="side-panel-app__tab-count">
            {t('status.sharedTabsCount', { count: status.sharedTabCount })}
          </span>
          <span className="side-panel-app__tab-state">
            {status.activeTabShared
              ? t('status.activeTabShared')
              : t('status.activeTabNotShared')}
          </span>
        </div>
        <div className="side-panel-app__tab-actions">
          <button
            type="button"
            className="side-panel-app__tonal-button"
            onClick={() => void handleShareActiveTab()}
            disabled={isBusy}
          >
            {t('actions.shareActiveTab')}
          </button>
        </div>
      </section>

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
            onSelectStarterPrompt={(prompt) => void handleSendPrompt(prompt)}
            onStartNewChat={chat.startNewConversation}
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
            isStreaming={chat.isStreaming}
            lit={chat.isStreaming && !activeCapsuleLabel}
            isReadOnly={chat.isReadOnly}
            onSubmit={(prompt) => void handleSendPrompt(prompt)}
            onStop={() => void handleEmergencyStop()}
            onStartNewChat={chat.startNewConversation}
          />
        </section>
      )}

      <footer className="side-panel-app__footer">
        <div className="side-panel-app__footer-left">
          <button
            type="button"
            className="side-panel-app__text-button"
            onClick={() => void refreshStatus()}
            disabled={isBusy}
          >
            {t('actions.refreshStatus')}
          </button>
          {status.paired ? (
            <>
              <button
                type="button"
                className="side-panel-app__text-button"
                onClick={chat.startNewConversation}
                disabled={isBusy}
              >
                {t('actions.newChat')}
              </button>
              <button
                type="button"
                className="side-panel-app__text-button"
                onClick={() => void handleUnpair()}
                disabled={isBusy}
              >
                {t('pairing.unpair')}
              </button>
            </>
          ) : null}
        </div>
        <button
          type="button"
          className="en-stop-iconbtn"
          aria-label={t('actions.stopAriaLabel')}
          title={t('actions.stopTakeOver')}
          onClick={() => void handleEmergencyStop()}
          disabled={isBusy}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
            <rect x="4" y="4" width="16" height="16" rx="3" fill="currentColor" />
          </svg>
        </button>
      </footer>
    </main>
  );
}
