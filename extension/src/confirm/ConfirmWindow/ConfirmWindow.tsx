import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import type {
  ExtensionActionResponse,
  ExtensionRuntimeMessage,
  WindowConfirmationPayload,
} from '../../shared/messages';
import './ConfirmWindow.scss';

export interface ConfirmWindowProps {
  initialConfirmation?: WindowConfirmationPayload | null;
}

function sendConfirmMessage(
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

function parseQueryParams(): { requestId: string | null; windowId: number | null } {
  const params = new URLSearchParams(window.location.search);
  const requestId = params.get('requestId');
  const rawWindowId = params.get('windowId');
  const parsedWindowId =
    rawWindowId !== null ? Number.parseInt(rawWindowId, 10) : Number.NaN;
  return {
    requestId: requestId && requestId.trim().length > 0 ? requestId.trim() : null,
    windowId:
      Number.isInteger(parsedWindowId) && parsedWindowId > 0
        ? parsedWindowId
        : null,
  };
}

function formatDisplayUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname === '/' && !parsed.search ? '' : `${parsed.pathname}${parsed.search}`;
    return `${parsed.host}${path}`;
  } catch {
    return rawUrl;
  }
}

export function ConfirmWindow({ initialConfirmation }: ConfirmWindowProps) {
  const [confirmation, setConfirmation] =
    useState<WindowConfirmationPayload | null>(initialConfirmation ?? null);
  const [isLoading, setIsLoading] = useState(initialConfirmation === undefined);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    document.title = t('confirmWindow.pageTitle');
  }, []);

  useEffect(() => {
    if (initialConfirmation !== undefined) {
      return;
    }
    const { requestId, windowId } = parseQueryParams();
    if (!requestId || windowId === null) {
      setConfirmation(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    void sendConfirmMessage({
      type: 'GET_WINDOW_CONFIRMATION',
      requestId,
      windowId,
    }).then((response) => {
      if (cancelled) return;
      if (response.ok && response.confirmation) {
        setConfirmation(response.confirmation);
      } else {
        setConfirmation(null);
      }
      setIsLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [initialConfirmation]);

  const handleDecision = useCallback(
    async (approved: boolean) => {
      if (!confirmation || isSubmitting) {
        return;
      }
      setIsSubmitting(true);
      if (approved) {
        // chrome.sidePanel.open MUST run synchronously inside the click/key user gesture.
        chrome.sidePanel
          ?.open?.({ windowId: confirmation.windowId })
          .catch(() => {});
      }
      try {
        await sendConfirmMessage({
          type: 'RESOLVE_WINDOW_CONFIRMATION',
          requestId: confirmation.requestId,
          windowId: confirmation.windowId,
          approved,
        });
      } finally {
        window.close();
      }
    },
    [confirmation, isSubmitting]
  );

  const canConfirm = Boolean(
    confirmation &&
      (confirmation.mode === 'open_tab' || confirmation.targetTabShareable)
  );

  useEffect(() => {
    if (!confirmation) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        void handleDecision(false);
      } else if (event.key === 'Enter' && canConfirm && !isSubmitting) {
        event.preventDefault();
        void handleDecision(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [canConfirm, confirmation, handleDecision, isSubmitting]);

  if (isLoading) {
    return (
      <main className="confirm-window">
        <section className="confirm-window__card" role="status">
          <p className="confirm-window__loading">{t('confirmWindow.loading')}</p>
        </section>
      </main>
    );
  }

  if (!confirmation) {
    return (
      <main className="confirm-window">
        <section
          className="confirm-window__card"
          role="dialog"
          aria-labelledby="confirm-window-expired-title"
        >
          <span className="confirm-window__brand">{t('confirmWindow.brand')}</span>
          <h1
            id="confirm-window-expired-title"
            className="confirm-window__title"
          >
            {t('confirmWindow.expiredTitle')}
          </h1>
          <p className="confirm-window__subtitle">
            {t('confirmWindow.expiredSubtitle')}
          </p>
          <div className="confirm-window__actions">
            <button
              type="button"
              className="confirm-window__button confirm-window__button--secondary"
              onClick={() => window.close()}
            >
              {t('confirmWindow.closeTab')}
            </button>
          </div>
        </section>
      </main>
    );
  }

  const isOpenTab = confirmation.mode === 'open_tab';
  const agentLabel = confirmation.agentLabel?.trim() || null;
  const headingText = isOpenTab
    ? t('confirmWindow.openTabTitle')
    : t('confirmWindow.accessTitle');
  const subtitleText = isOpenTab
    ? agentLabel
      ? t('confirmWindow.openTabAgentSubtitle', { agent: agentLabel })
      : t('confirmWindow.openTabSubtitle')
    : agentLabel
      ? t('confirmWindow.accessAgentSubtitle', { agent: agentLabel })
      : t('confirmWindow.accessSubtitle');
  const confirmLabel = isOpenTab
    ? t('confirmWindow.openTabAction')
    : t('confirmWindow.accessAction');
  const confirmAria = isOpenTab
    ? t('confirmWindow.openTabActionAria')
    : t('confirmWindow.accessActionAria');

  const openTargetDisplay = confirmation.targetUrl
    ? formatDisplayUrl(confirmation.targetUrl)
    : confirmation.targetOrigin;
  const tabTitleDisplay =
    confirmation.targetTabTitle || t('confirmWindow.untitledTab');
  const tabOriginDisplay = confirmation.targetOrigin
    ? formatDisplayUrl(confirmation.targetOrigin)
    : null;

  return (
    <main className="confirm-window">
      <section
        className="confirm-window__card"
        role="dialog"
        aria-labelledby="confirm-window-title"
      >
        <div className="confirm-window__header">
          <span className="confirm-window__brand">{t('confirmWindow.brand')}</span>
          {agentLabel ? (
            <span className="confirm-window__agent-pill">
              <span
                className={`confirm-window__agent-swatch confirm-window__agent-swatch--${
                  confirmation.agentColor ?? 'blue'
                }`}
                aria-hidden="true"
              />
              <span>{agentLabel}</span>
            </span>
          ) : null}
        </div>

        <div className="confirm-window__body">
          <h1 id="confirm-window-title" className="confirm-window__title">
            {headingText}
          </h1>
          <p className="confirm-window__subtitle">{subtitleText}</p>

          {isOpenTab && openTargetDisplay ? (
            <p className="confirm-window__target">
              <Icon name="open_in_new" size={16} />
              <span className="confirm-window__target-value">
                {openTargetDisplay}
              </span>
            </p>
          ) : null}

          {!isOpenTab ? (
            <div className="confirm-window__target">
              <Icon name="tab" size={16} />
              <div className="confirm-window__target-stack">
                <span className="confirm-window__target-value">
                  {tabTitleDisplay}
                </span>
                {tabOriginDisplay && tabOriginDisplay !== tabTitleDisplay ? (
                  <span className="confirm-window__target-meta">
                    {tabOriginDisplay}
                  </span>
                ) : null}
              </div>
              {confirmation.targetTabAlreadyShared ? (
                <span className="confirm-window__tag">
                  {t('confirmWindow.accessAlreadyShared')}
                </span>
              ) : null}
            </div>
          ) : null}

          {!isOpenTab && !confirmation.targetTabShareable ? (
            <p className="confirm-window__warning" role="alert">
              <Icon name="warning" size={16} />
              <span>{t('confirmWindow.accessNotShareable')}</span>
            </p>
          ) : null}

          {confirmation.reason ? (
            <p className="confirm-window__reason">{confirmation.reason}</p>
          ) : null}
        </div>

        <div className="confirm-window__actions">
          <button
            type="button"
            className="confirm-window__button confirm-window__button--secondary"
            aria-label={t('confirmWindow.cancelAria')}
            disabled={isSubmitting}
            onClick={() => void handleDecision(false)}
          >
            {t('confirmWindow.cancel')}
          </button>
          <button
            type="button"
            className="confirm-window__button confirm-window__button--primary"
            aria-label={confirmAria}
            disabled={isSubmitting || !canConfirm}
            onClick={() => void handleDecision(true)}
          >
            {confirmLabel}
          </button>
        </div>
      </section>
    </main>
  );
}
