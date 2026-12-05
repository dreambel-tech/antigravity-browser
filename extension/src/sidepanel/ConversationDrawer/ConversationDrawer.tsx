import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import type { ConversationSummary } from '../../shared/messages';
import './ConversationDrawer.scss';

export interface ConversationDrawerProps {
  conversations: ConversationSummary[];
  activeConversationId: string | null;
  onSelect: (conversationId: string, source: 'cli' | 'app') => void;
  onClose: () => void;
}

function stripMarkdownPreview(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/^#{1,4}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function ConversationDrawer({
  conversations,
  activeConversationId,
  onSelect,
  onClose,
}: ConversationDrawerProps) {
  const cliChats = conversations.filter((item) => item.source === 'cli');
  const appChats = conversations.filter((item) => item.source === 'app');

  const renderEntry = (item: ConversationSummary, source: 'cli' | 'app') => {
    const isActive = item.id === activeConversationId;
    const cleanPreview = stripMarkdownPreview(item.preview);
    const titlePrefix = item.title.replace(/…$/, '');
    const showPreview =
      Boolean(cleanPreview) && !cleanPreview.startsWith(titlePrefix);

    return (
      <li key={`${source}-${item.id}`} className="conversation-drawer__item">
        <button
          type="button"
          className={`conversation-drawer__entry${
            isActive ? ' conversation-drawer__entry--active' : ''
          }`}
          onClick={() => onSelect(item.id, source)}
        >
          {source === 'app' ? (
            <span className="conversation-drawer__entry-row">
              <span className="conversation-drawer__entry-title">
                {item.title}
              </span>
              <span className="conversation-drawer__badge">
                {t('sidePanel.readOnlyBadge')}
              </span>
            </span>
          ) : (
            <span className="conversation-drawer__entry-title">
              {item.title}
            </span>
          )}
          {showPreview ? (
            <span className="conversation-drawer__entry-preview">
              {cleanPreview}
            </span>
          ) : null}
        </button>
      </li>
    );
  };

  return (
    <aside
      className="conversation-drawer"
      aria-label={t('sidePanel.historySectionAria')}
    >
      <div className="conversation-drawer__header">
        <h1 className="conversation-drawer__title">{t('actions.history')}</h1>
        <button
          type="button"
          className="conversation-drawer__close-button"
          onClick={onClose}
          aria-label={t('actions.closeHistory')}
          title={t('actions.closeHistory')}
        >
          <Icon name="close" size={17} />
        </button>
      </div>

      {conversations.length === 0 ? (
        <p className="conversation-drawer__empty">
          {t('sidePanel.conversationsEmpty')}
        </p>
      ) : (
        <div className="conversation-drawer__groups">
          {cliChats.length > 0 ? (
            <div className="conversation-drawer__group">
              <h2 className="conversation-drawer__group-title">
                {t('sidePanel.cliSectionLabel')}
              </h2>
              <ul className="conversation-drawer__list">
                {cliChats.map((item) => renderEntry(item, 'cli'))}
              </ul>
            </div>
          ) : null}

          {appChats.length > 0 ? (
            <div className="conversation-drawer__group">
              <h2 className="conversation-drawer__group-title">
                {t('sidePanel.appSectionLabel')}
              </h2>
              <ul className="conversation-drawer__list">
                {appChats.map((item) => renderEntry(item, 'app'))}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </aside>
  );
}
