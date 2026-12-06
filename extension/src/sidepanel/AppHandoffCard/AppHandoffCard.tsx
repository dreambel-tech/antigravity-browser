import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import type {
  ExternalAppHandoff,
  ExternalAppHandoffAction,
  SharedTabSummary,
} from '../../shared/messages';
import './AppHandoffCard.scss';

export interface AppHandoffCardProps {
  handoff: ExternalAppHandoff;
  variant: 'hero' | 'compact';
  sharedTabs?: SharedTabSummary[];
  showAgentBadge?: boolean;
  onOpenInExtension: (conversationId: string) => void;
  onOpenInApp: (conversationId: string | null) => void;
  onStartNewChat?: () => void;
  onDismiss?: (sessionKey?: string) => void;
  onRemoveAction?: (actionId: string, index: number, sessionKey?: string) => void;
  onFocusTab?: (tabId: number) => void;
}

function resolveTabIdForAction(
  target: { tabId?: number | null; tabUrl?: string | null },
  sharedTabs: SharedTabSummary[]
): number | null {
  if (sharedTabs.length === 0) {
    return null;
  }
  if (
    typeof target.tabId === 'number' &&
    sharedTabs.some((tab) => tab.id === target.tabId)
  ) {
    return target.tabId;
  }
  if (target.tabUrl) {
    const exact = sharedTabs.find((tab) => tab.url === target.tabUrl);
    if (exact) {
      return exact.id;
    }
    try {
      const targetOrigin = new URL(target.tabUrl).origin;
      const byOrigin = sharedTabs.find((tab) => {
        try {
          return new URL(tab.url).origin === targetOrigin;
        } catch {
          return false;
        }
      });
      if (byOrigin) {
        return byOrigin.id;
      }
    } catch {
      // Ignore malformed URLs.
    }
  }
  return null;
}

export function AppHandoffCard({
  handoff,
  variant,
  sharedTabs = [],
  showAgentBadge = false,
  onOpenInExtension,
  onOpenInApp,
  onStartNewChat,
  onDismiss,
  onRemoveAction,
  onFocusTab,
}: AppHandoffCardProps) {
  const [isActionsOpen, setIsActionsOpen] = useState(false);
  const actionsAnchorRef = useRef<HTMLDivElement | null>(null);
  const sessionKey = handoff.sessionKey;
  const agentColor = handoff.agentColor ?? 'blue';
  const showSwatch =
    showAgentBadge || (Boolean(handoff.agentLabel) && agentColor !== 'blue');

  const actionItems = useMemo<ExternalAppHandoffAction[]>(() => {
    if (handoff.actionItems && handoff.actionItems.length > 0) {
      return handoff.actionItems;
    }
    return handoff.actions.map((summary, idx) => ({
      id: `${handoff.id}-item-${idx}`,
      summary,
      tabId: idx === handoff.actions.length - 1 ? (handoff.tabId ?? null) : null,
      tabUrl: idx === handoff.actions.length - 1 ? handoff.tabUrl : null,
    }));
  }, [handoff]);

  const hasAppConversation = Boolean(handoff.appConversationId);
  const extraActionsCount = Math.max(0, actionItems.length - 1);
  const displaySource =
    handoff.appConversationTitle || handoff.appRequestPreview;

  const latestItem = actionItems[actionItems.length - 1];
  const primaryTabId = useMemo(
    () =>
      resolveTabIdForAction(
        {
          tabId: latestItem?.tabId ?? handoff.tabId,
          tabUrl: latestItem?.tabUrl ?? handoff.tabUrl,
        },
        sharedTabs
      ),
    [handoff.tabId, handoff.tabUrl, latestItem?.tabId, latestItem?.tabUrl, sharedTabs]
  );

  useEffect(() => {
    if (extraActionsCount === 0 && isActionsOpen) {
      setIsActionsOpen(false);
    }
  }, [extraActionsCount, isActionsOpen]);

  useEffect(() => {
    if (!isActionsOpen) {
      return;
    }
    const handlePointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node | null;
      if (
        !actionsAnchorRef.current ||
        !target ||
        !actionsAnchorRef.current.contains(target)
      ) {
        setIsActionsOpen(false);
      }
    };
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsActionsOpen(false);
      }
    };
    const handleWindowBlur = () => {
      setIsActionsOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown, {
      capture: true,
    });
    document.addEventListener('keydown', handleEscape);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, {
        capture: true,
      });
      document.removeEventListener('keydown', handleEscape);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [isActionsOpen]);

  const orderedActionEntries = useMemo(
    () =>
      actionItems
        .map((item, originalIndex) => ({ item, originalIndex }))
        .reverse(),
    [actionItems]
  );

  const renderActionsPopover = (placement: 'hero' | 'compact') => {
    if (!isActionsOpen || extraActionsCount === 0) {
      return null;
    }

    return (
      <div
        className={`app-handoff-card__actions-popover app-handoff-card__actions-popover--${placement}`}
        role="dialog"
        aria-label={t('handoff.recentActionsTitle')}
      >
        <div className="app-handoff-card__actions-header">
          <span className="app-handoff-card__actions-label">
            {t('handoff.recentActionsTitle')}
          </span>
          {onDismiss ? (
            <button
              type="button"
              className="app-handoff-card__clear-all"
              aria-label={t('handoff.clearActionsAria')}
              onClick={() => {
                setIsActionsOpen(false);
                onDismiss(sessionKey);
              }}
            >
              {t('handoff.clearActions')}
            </button>
          ) : null}
        </div>

        <ul className="app-handoff-card__actions-list">
          {orderedActionEntries.map(({ item, originalIndex }) => {
            const itemTabId = onFocusTab
              ? resolveTabIdForAction(item, sharedTabs)
              : null;
            return (
              <li key={item.id} className="app-handoff-card__action-row">
                {itemTabId !== null && onFocusTab ? (
                  <button
                    type="button"
                    className="app-handoff-card__action-row-trigger"
                    aria-label={`${t('handoff.focusTabTitle')} — ${item.summary}`}
                    title={`${t('handoff.focusTabTitle')} — ${item.summary}`}
                    onClick={() => {
                      setIsActionsOpen(false);
                      onFocusTab(itemTabId);
                    }}
                  >
                    <Icon
                      name="check"
                      size={13}
                      className="app-handoff-card__status-icon"
                    />
                    <span className="app-handoff-card__action-row-text">
                      {item.summary}
                    </span>
                    <Icon
                      name="chevron_right"
                      size={14}
                      className="app-handoff-card__status-chevron"
                    />
                  </button>
                ) : (
                  <span
                    className="app-handoff-card__action-row-static"
                    title={item.summary}
                  >
                    <Icon
                      name="check"
                      size={13}
                      className="app-handoff-card__status-icon"
                    />
                    <span className="app-handoff-card__action-row-text">
                      {item.summary}
                    </span>
                  </span>
                )}

                {onRemoveAction ? (
                  <button
                    type="button"
                    className="app-handoff-card__action-row-remove"
                    aria-label={t('handoff.removeActionAria', {
                      action: item.summary,
                    })}
                    title={t('handoff.removeActionAria', {
                      action: item.summary,
                    })}
                    onClick={() => onRemoveAction(item.id, originalIndex, sessionKey)}
                  >
                    <Icon name="close" size={14} />
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    );
  };

  if (variant === 'compact') {
    const baseSourceLabel = displaySource
      ? t('handoff.contextBarLabel', { title: displaySource })
      : t('handoff.contextBarFallback');
    const sourceLabel =
      showSwatch && handoff.agentLabel
        ? `${handoff.agentLabel} · ${baseSourceLabel}`
        : baseSourceLabel;
    const summaryTitle = `${handoff.actionSummary} · ${sourceLabel}`;

    return (
      <aside
        ref={actionsAnchorRef}
        className="app-handoff-card app-handoff-card--compact"
        role="status"
      >
        <div className="app-handoff-card__compact-main">
          {showSwatch ? (
            <span
              className={`app-handoff-card__swatch app-handoff-card__swatch--${agentColor}`}
              aria-hidden="true"
            />
          ) : null}
          {primaryTabId !== null && onFocusTab ? (
            <button
              type="button"
              className="app-handoff-card__compact-copy app-handoff-card__compact-copy--clickable"
              aria-label={t('handoff.focusTabAria')}
              title={`${t('handoff.focusTabTitle')} — ${summaryTitle}`}
              onClick={() => onFocusTab(primaryTabId)}
            >
              <div className="app-handoff-card__compact-action">
                <Icon
                  name="check"
                  size={13}
                  className="app-handoff-card__compact-check"
                />
                <span className="app-handoff-card__compact-action-text">
                  {handoff.actionSummary}
                </span>
              </div>
              <span className="app-handoff-card__compact-source">
                {sourceLabel}
              </span>
            </button>
          ) : (
            <div className="app-handoff-card__compact-copy" title={summaryTitle}>
              <div className="app-handoff-card__compact-action">
                <Icon
                  name="check"
                  size={13}
                  className="app-handoff-card__compact-check"
                />
                <span className="app-handoff-card__compact-action-text">
                  {handoff.actionSummary}
                </span>
              </div>
              <span className="app-handoff-card__compact-source">
                {sourceLabel}
              </span>
            </div>
          )}

          {extraActionsCount > 0 ? (
            <button
              type="button"
              className={`app-handoff-card__compact-extra-btn${
                isActionsOpen
                  ? ' app-handoff-card__compact-extra-btn--open'
                  : ''
              }`}
              aria-expanded={isActionsOpen}
              aria-label={t('handoff.toggleActionsAria')}
              title={t('handoff.recentActionsTitle')}
              onClick={() => setIsActionsOpen((prev) => !prev)}
            >
              <span>+{extraActionsCount}</span>
            </button>
          ) : null}
        </div>

        <div className="app-handoff-card__compact-links">
          {hasAppConversation && handoff.appConversationId ? (
            <button
              type="button"
              className="app-handoff-card__compact-btn"
              aria-label={t('handoff.openInExtensionAria')}
              title={t('handoff.openInExtension')}
              onClick={() => onOpenInExtension(handoff.appConversationId!)}
            >
              <Icon name="forum" size={14} />
              <span>{t('handoff.extensionShort')}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="app-handoff-card__compact-btn"
            aria-label={t('handoff.openInAppAria')}
            title={t('handoff.openInApp')}
            onClick={() => onOpenInApp(handoff.appConversationId)}
          >
            <Icon name="open_in_new" size={14} />
            <span>{t('handoff.appShort')}</span>
          </button>
          {onDismiss ? (
            <button
              type="button"
              className="app-handoff-card__compact-dismiss"
              aria-label={t('handoff.dismissAria')}
              title={t('handoff.dismissAria')}
              onClick={() => onDismiss(sessionKey)}
            >
              <Icon name="close" size={14} />
            </button>
          ) : null}
        </div>

        {renderActionsPopover('compact')}
      </aside>
    );
  }

  return (
    <section
      className="app-handoff-card app-handoff-card--hero"
      aria-label={t('handoff.title')}
    >
      <div className="app-handoff-card__status-anchor" ref={actionsAnchorRef}>
        <div className="app-handoff-card__status">
          {showSwatch && handoff.agentLabel ? (
            <span className="app-handoff-card__agent-chip">
              <span
                className={`app-handoff-card__swatch app-handoff-card__swatch--${agentColor}`}
                aria-hidden="true"
              />
              <span>{handoff.agentLabel}</span>
            </span>
          ) : null}
          {primaryTabId !== null && onFocusTab ? (
            <button
              type="button"
              className="app-handoff-card__status-main app-handoff-card__status-main--clickable"
              aria-label={t('handoff.focusTabAria')}
              title={`${t('handoff.focusTabTitle')} — ${handoff.actionSummary}`}
              onClick={() => onFocusTab(primaryTabId)}
            >
              <Icon
                name="check"
                size={14}
                className="app-handoff-card__status-icon"
              />
              <span className="app-handoff-card__status-text">
                {handoff.actionSummary}
              </span>
              <Icon
                name="chevron_right"
                size={14}
                className="app-handoff-card__status-chevron"
              />
            </button>
          ) : (
            <span
              className="app-handoff-card__status-main"
              title={handoff.actionSummary}
            >
              <Icon
                name="check"
                size={14}
                className="app-handoff-card__status-icon"
              />
              <span className="app-handoff-card__status-text">
                {handoff.actionSummary}
              </span>
            </span>
          )}

          {extraActionsCount > 0 ? (
            <button
              type="button"
              className={`app-handoff-card__extra-btn${
                isActionsOpen ? ' app-handoff-card__extra-btn--open' : ''
              }`}
              aria-expanded={isActionsOpen}
              aria-label={t('handoff.toggleActionsAria')}
              title={t('handoff.recentActionsTitle')}
              onClick={() => setIsActionsOpen((prev) => !prev)}
            >
              <span>{t('handoff.moreActions', { count: extraActionsCount })}</span>
              <Icon
                name="keyboard_arrow_down"
                size={14}
                className={`app-handoff-card__extra-caret${
                  isActionsOpen ? ' app-handoff-card__extra-caret--open' : ''
                }`}
              />
            </button>
          ) : null}

          {onDismiss ? (
            <button
              type="button"
              className="app-handoff-card__status-dismiss"
              aria-label={t('handoff.dismissAria')}
              title={t('handoff.dismissAria')}
              onClick={() => {
                setIsActionsOpen(false);
                onDismiss(sessionKey);
              }}
            >
              <Icon name="close" size={14} />
            </button>
          ) : null}
        </div>

        {renderActionsPopover('hero')}
      </div>

      <h2 className="app-handoff-card__title">{t('handoff.title')}</h2>

      <p className="app-handoff-card__subtitle">{t('handoff.subtitle')}</p>

      <div className="app-handoff-card__actions">
        {onStartNewChat ? (
          <button
            type="button"
            className="app-handoff-card__btn app-handoff-card__btn--secondary"
            aria-label={t('handoff.newChatAria')}
            onClick={onStartNewChat}
          >
            <Icon name="edit_square" size={15} />
            <span>{t('handoff.newChat')}</span>
          </button>
        ) : null}

        {hasAppConversation && handoff.appConversationId ? (
          <button
            type="button"
            className="app-handoff-card__btn app-handoff-card__btn--secondary"
            aria-label={t('handoff.openInExtensionAria')}
            onClick={() => onOpenInExtension(handoff.appConversationId!)}
          >
            <Icon name="forum" size={15} />
            <span>{t('handoff.openInExtension')}</span>
          </button>
        ) : null}

        <button
          type="button"
          className="app-handoff-card__btn app-handoff-card__btn--secondary"
          aria-label={t('handoff.openInAppAria')}
          onClick={() => onOpenInApp(handoff.appConversationId)}
        >
          <Icon name="open_in_new" size={15} />
          <span>{t('handoff.openInApp')}</span>
        </button>
      </div>
    </section>
  );
}
