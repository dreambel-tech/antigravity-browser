import { t } from '../../i18n';
import type { ConversationSummary } from '../../shared/messages';
import './ConversationDrawer.scss';

export interface ConversationDrawerProps {
  conversations: ConversationSummary[];
  activeConversationId: string | null;
  onSelect: (conversationId: string, source: 'cli' | 'app') => void;
  onNewChat: () => void;
  onClose: () => void;
}

export function ConversationDrawer({
  conversations,
  activeConversationId,
  onSelect,
  onNewChat,
  onClose,
}: ConversationDrawerProps) {
  const cliChats = conversations.filter((item) => item.source === 'cli');
  const appChats = conversations.filter((item) => item.source === 'app');

  return (
    <aside
      className="conversation-drawer"
      aria-label={t('sidePanel.historySectionAria')}
    >
      <div className="conversation-drawer__header">
        <button
          type="button"
          className="conversation-drawer__new-button"
          onClick={onNewChat}
        >
          {t('actions.newChat')}
        </button>
        <button
          type="button"
          className="conversation-drawer__close-button"
          onClick={onClose}
          aria-label={t('actions.closeHistory')}
        >
          {t('actions.closeHistory')}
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
                {cliChats.map((item) => {
                  const isActive = item.id === activeConversationId;
                  const titlePrefix = item.title.replace(/…$/, '');
                  const showPreview =
                    Boolean(item.preview) && !item.preview.startsWith(titlePrefix);
                  return (
                    <li key={`cli-${item.id}`} className="conversation-drawer__item">
                      <button
                        type="button"
                        className={`conversation-drawer__entry${
                          isActive ? ' conversation-drawer__entry--active' : ''
                        }`}
                        onClick={() => onSelect(item.id, 'cli')}
                      >
                        <span className="conversation-drawer__entry-title">
                          {item.title}
                        </span>
                        {showPreview ? (
                          <span className="conversation-drawer__entry-preview">
                            {item.preview}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {appChats.length > 0 ? (
            <div className="conversation-drawer__group">
              <h2 className="conversation-drawer__group-title">
                {t('sidePanel.appSectionLabel')}
              </h2>
              <ul className="conversation-drawer__list">
                {appChats.map((item) => {
                  const isActive = item.id === activeConversationId;
                  const titlePrefix = item.title.replace(/…$/, '');
                  const showPreview =
                    Boolean(item.preview) && !item.preview.startsWith(titlePrefix);
                  return (
                    <li key={`app-${item.id}`} className="conversation-drawer__item">
                      <button
                        type="button"
                        className={`conversation-drawer__entry${
                          isActive ? ' conversation-drawer__entry--active' : ''
                        }`}
                        onClick={() => onSelect(item.id, 'app')}
                      >
                        <span className="conversation-drawer__entry-row">
                          <span className="conversation-drawer__entry-title">
                            {item.title}
                          </span>
                          <span className="conversation-drawer__badge">
                            {t('sidePanel.readOnlyBadge')}
                          </span>
                        </span>
                        {showPreview ? (
                          <span className="conversation-drawer__entry-preview">
                            {item.preview}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </aside>
  );
}
