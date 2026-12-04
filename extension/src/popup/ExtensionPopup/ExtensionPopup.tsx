import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { StatusBadge } from '../../components/StatusBadge';
import { t } from '../../i18n';
import type {
  ExtensionActionResponse,
  ExtensionRuntimeMessage,
  ExtensionStatus,
} from '../../shared/messages';
import './ExtensionPopup.scss';

export interface ExtensionPopupProps {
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

function sendPopupMessage(
  message: ExtensionRuntimeMessage
): Promise<ExtensionActionResponse> {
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

export function ExtensionPopup({ initialStatus }: ExtensionPopupProps) {
  const [status, setStatus] = useState<ExtensionStatus>(
    initialStatus ?? DEFAULT_STATUS
  );
  const [currentWindowId, setCurrentWindowId] = useState<number | null>(null);
  const [pairingCode, setPairingCode] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  const refreshStatus = useCallback(async () => {
    const response = await sendPopupMessage({ type: 'GET_STATUS' });
    if (response.ok && response.status) {
      setStatus(response.status);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    chrome.windows.getCurrent((win) => {
      if (win?.id !== undefined) {
        setCurrentWindowId(win.id);
      }
    });
  }, [refreshStatus]);

  const handleOpenSidePanel = () => {
    setActionError(null);
    if (currentWindowId === null) {
      return;
    }
    // chrome.sidePanel.open MUST run synchronously inside the click user gesture.
    chrome.sidePanel
      .open({ windowId: currentWindowId })
      .then(() => {
        window.close();
      })
      .catch((err: unknown) => {
        setActionError(err instanceof Error ? err.message : String(err));
      });
  };

  const handleAction = async (type: 'SHARE_ACTIVE_TAB' | 'EMERGENCY_STOP') => {
    setActionError(null);
    setIsBusy(true);
    try {
      const response = await sendPopupMessage({ type });
      if (response.ok && response.status) {
        setStatus(response.status);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handlePairSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setActionError(null);
    setIsBusy(true);
    try {
      const response = await sendPopupMessage({
        type: 'PAIR_WITH_CODE',
        code: pairingCode,
      });
      if (response.ok && response.status) {
        setStatus(response.status);
        setPairingCode('');
      } else {
        setActionError(response.error ?? t('pairing.invalidCode'));
      }
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <main className="extension-popup">
      <header className="extension-popup__header">
        <div className="extension-popup__title-block">
          <h1 className="extension-popup__title">{t('app.title')}</h1>
          <span className="extension-popup__tabs-meta">
            {t('status.sharedTabsCount', { count: status.sharedTabCount })}
          </span>
        </div>
        <StatusBadge
          status={status.bridgeConnected ? 'connected' : 'disconnected'}
          label={
            status.bridgeConnected
              ? t('status.bridgeConnected')
              : t('status.bridgeDisconnected')
          }
        />
      </header>

      {!status.paired ? (
        <section className="extension-popup__pairing">
          <h2 className="extension-popup__pairing-title">
            {t('pairing.title')}
          </h2>
          <form
            className="extension-popup__pairing-form"
            onSubmit={(event) => void handlePairSubmit(event)}
          >
            <input
              type="text"
              className="extension-popup__code-input"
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
              className="extension-popup__pair-button"
              disabled={isBusy || pairingCode.trim().length < 6}
            >
              {t('pairing.submit')}
            </button>
          </form>
        </section>
      ) : null}

      {actionError ? (
        <p className="extension-popup__error" role="alert">
          {actionError}
        </p>
      ) : null}

      <section
        className="extension-popup__actions"
        aria-label={t('popup.quickActions')}
      >
        <button
          type="button"
          className="extension-popup__button extension-popup__button--filled"
          onClick={handleOpenSidePanel}
          disabled={isBusy || currentWindowId === null}
        >
          {t('actions.openSidePanel')}
        </button>

        <div className="extension-popup__secondary-row">
          <button
            type="button"
            className="extension-popup__button extension-popup__button--tonal"
            onClick={() => void handleAction('SHARE_ACTIVE_TAB')}
            disabled={isBusy}
          >
            {t('actions.shareActiveTab')}
          </button>

          <button
            type="button"
            className="en-stop-iconbtn"
            aria-label={t('actions.stopAriaLabel')}
            title={t('actions.stopTakeOver')}
            onClick={() => void handleAction('EMERGENCY_STOP')}
            disabled={isBusy}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="4" y="4" width="16" height="16" rx="3" fill="currentColor" />
            </svg>
          </button>
        </div>
      </section>
    </main>
  );
}
