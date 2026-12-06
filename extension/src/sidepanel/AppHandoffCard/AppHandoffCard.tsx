import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import type { ExternalAppHandoff } from '../../shared/messages';
import './AppHandoffCard.scss';

export interface AppHandoffCardProps {
  handoff: ExternalAppHandoff;
  variant: 'hero' | 'compact';
  onOpenInExtension: (conversationId: string) => void;
  onOpenInApp: (conversationId: string | null) => void;
}

export function AppHandoffCard({
  handoff,
  variant,
  onOpenInExtension,
  onOpenInApp,
}: AppHandoffCardProps) {
  const hasAppConversation = Boolean(handoff.appConversationId);
  const extraActionsCount = Math.max(0, handoff.actions.length - 1);

  const displaySource =
    handoff.appConversationTitle || handoff.appRequestPreview;

  if (variant === 'compact') {
    const label = displaySource
      ? t('handoff.contextBarLabel', { title: displaySource })
      : t('handoff.contextBarFallback');

    return (
      <aside className="app-handoff-card app-handoff-card--compact" role="status">
        <span className="app-handoff-card__compact-label" title={label}>
          {label}
        </span>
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
        </div>
      </aside>
    );
  }

  const sourceLine = displaySource
    ? t('handoff.fromConversation', { title: displaySource })
    : t('handoff.fromAppFallback');

  return (
    <section
      className="app-handoff-card app-handoff-card--hero"
      aria-label={t('handoff.title')}
    >
      <div className="app-handoff-card__badge" aria-hidden="true">
        <Icon name="check_circle" size={20} filled />
      </div>

      <h2 className="app-handoff-card__title">{t('handoff.title')}</h2>

      <p className="app-handoff-card__action">
        <span>{handoff.actionSummary}</span>
        {extraActionsCount > 0 ? (
          <span className="app-handoff-card__extra">
            {t('handoff.moreActions', { count: extraActionsCount })}
          </span>
        ) : null}
      </p>

      <p className="app-handoff-card__source" title={sourceLine}>
        {sourceLine}
      </p>

      <div className="app-handoff-card__actions">
        {hasAppConversation && handoff.appConversationId ? (
          <button
            type="button"
            className="app-handoff-card__btn app-handoff-card__btn--primary"
            aria-label={t('handoff.openInExtensionAria')}
            onClick={() => onOpenInExtension(handoff.appConversationId!)}
          >
            <Icon name="forum" size={16} />
            <span>{t('handoff.openInExtension')}</span>
          </button>
        ) : null}

        <button
          type="button"
          className={`app-handoff-card__btn${
            hasAppConversation
              ? ' app-handoff-card__btn--secondary'
              : ' app-handoff-card__btn--primary'
          }`}
          aria-label={t('handoff.openInAppAria')}
          onClick={() => onOpenInApp(handoff.appConversationId)}
        >
          <Icon name="open_in_new" size={16} />
          <span>{t('handoff.openInApp')}</span>
        </button>
      </div>

      <p className="app-handoff-card__hint">{t('handoff.continueHint')}</p>
    </section>
  );
}
