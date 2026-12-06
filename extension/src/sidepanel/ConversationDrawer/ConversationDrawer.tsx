import { type KeyboardEvent, useEffect, useMemo, useState } from 'react';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import type { ConversationSummary } from '../../shared/messages';
import './ConversationDrawer.scss';

export interface ConversationDrawerProps {
  conversations: ConversationSummary[];
  activeConversationId: string | null;
  canDelete?: boolean;
  onSelect: (conversationId: string, source: 'cli' | 'app') => void;
  onDelete: (conversationIds: string[]) => void;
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
  canDelete = true,
  onSelect,
  onDelete,
  onClose,
}: ConversationDrawerProps) {
  const [isSelectMode, setIsSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);

  const cliChats = useMemo(
    () => conversations.filter((item) => item.source === 'cli'),
    [conversations]
  );
  const appChats = useMemo(
    () => conversations.filter((item) => item.source === 'app'),
    [conversations]
  );

  useEffect(() => {
    const validIds = new Set(cliChats.map((item) => item.id));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) {
          next.add(id);
        }
      }
      return next.size === prev.size ? prev : next;
    });
    if (cliChats.length === 0) {
      setIsSelectMode(false);
      setConfirmBulkDelete(false);
    }
  }, [cliChats]);

  useEffect(() => {
    if (selectedIds.size === 0) {
      setConfirmBulkDelete(false);
    }
  }, [selectedIds]);

  const selectedCount = selectedIds.size;
  const totalCliCount = cliChats.length;
  const allSelected = totalCliCount > 0 && selectedCount === totalCliCount;
  const someSelected = selectedCount > 0 && selectedCount < totalCliCount;

  const toggleSelectMode = () => {
    setIsSelectMode((prev) => !prev);
    setSelectedIds(new Set());
    setConfirmBulkDelete(false);
  };

  const toggleSelectId = (id: string) => {
    setConfirmBulkDelete(false);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleSelectAll = () => {
    setConfirmBulkDelete(false);
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(cliChats.map((item) => item.id)));
    }
  };

  const handleConfirmBulkDelete = () => {
    if (selectedIds.size === 0 || !canDelete) {
      return;
    }
    onDelete(Array.from(selectedIds));
    setSelectedIds(new Set());
    setConfirmBulkDelete(false);
    setIsSelectMode(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return;
    if (confirmBulkDelete) {
      event.stopPropagation();
      setConfirmBulkDelete(false);
    } else if (isSelectMode) {
      event.stopPropagation();
      setIsSelectMode(false);
      setSelectedIds(new Set());
    }
  };

  const renderEntry = (item: ConversationSummary, source: 'cli' | 'app') => {
    const isActive = item.id === activeConversationId;
    const cleanPreview = stripMarkdownPreview(item.preview);
    const titlePrefix = item.title.replace(/…$/, '');
    const showPreview =
      Boolean(cleanPreview) && !cleanPreview.startsWith(titlePrefix);

    if (source === 'cli' && isSelectMode) {
      const isSelected = selectedIds.has(item.id);
      return (
        <li key={`cli-${item.id}`} className="conversation-drawer__item">
          <label
            className={`conversation-drawer__entry conversation-drawer__entry--selectable${
              isSelected ? ' conversation-drawer__entry--selected' : ''
            }`}
          >
            <input
              type="checkbox"
              className="conversation-drawer__checkbox-input"
              checked={isSelected}
              onChange={() => toggleSelectId(item.id)}
            />
            <span
              className="conversation-drawer__checkbox-box"
              aria-hidden="true"
            >
              {isSelected ? (
                <Icon name="check" size={13} weight={600} />
              ) : null}
            </span>
            <span className="conversation-drawer__entry-body">
              <span className="conversation-drawer__entry-title">
                {item.title}
              </span>
              {showPreview ? (
                <span className="conversation-drawer__entry-preview">
                  {cleanPreview}
                </span>
              ) : null}
            </span>
          </label>
        </li>
      );
    }

    if (source === 'cli') {
      return (
        <li
          key={`cli-${item.id}`}
          className={`conversation-drawer__item conversation-drawer__item--deletable${
            isActive ? ' conversation-drawer__item--active' : ''
          }`}
        >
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
                {cleanPreview}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            className="conversation-drawer__delete-btn"
            aria-label={t('actions.deleteChatAria', { title: item.title })}
            title={t('actions.deleteChat')}
            disabled={!canDelete}
            onClick={() => onDelete([item.id])}
          >
            <Icon name="delete" size={16} />
          </button>
        </li>
      );
    }

    return (
      <li key={`app-${item.id}`} className="conversation-drawer__item">
        <button
          type="button"
          className={`conversation-drawer__entry${
            isActive ? ' conversation-drawer__entry--active' : ''
          }${isSelectMode ? ' conversation-drawer__entry--dimmed' : ''}`}
          disabled={isSelectMode}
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
              {cleanPreview}
            </span>
          ) : null}
        </button>
      </li>
    );
  };

  const confirmText =
    selectedCount === 1
      ? t('sidePanel.confirmDeleteOne')
      : t('sidePanel.confirmDeleteMany', { count: selectedCount });

  return (
    <aside
      className="conversation-drawer"
      aria-label={t('sidePanel.historySectionAria')}
      onKeyDown={handleKeyDown}
    >
      <div className="conversation-drawer__header">
        <h1 className="conversation-drawer__title">{t('actions.history')}</h1>
        <div className="conversation-drawer__header-actions">
          {totalCliCount > 0 ? (
            <button
              type="button"
              className={`conversation-drawer__select-toggle${
                isSelectMode ? ' conversation-drawer__select-toggle--active' : ''
              }`}
              onClick={toggleSelectMode}
            >
              {isSelectMode ? t('actions.cancel') : t('actions.select')}
            </button>
          ) : null}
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
      </div>

      {isSelectMode && totalCliCount > 0 ? (
        <div className="conversation-drawer__selection-bar">
          {confirmBulkDelete ? (
            <div
              className="conversation-drawer__confirm-bar"
              role="alertdialog"
              aria-label={confirmText}
            >
              <span className="conversation-drawer__confirm-text">
                {confirmText}
              </span>
              <div className="conversation-drawer__confirm-actions">
                <button
                  type="button"
                  className="conversation-drawer__confirm-btn"
                  onClick={() => setConfirmBulkDelete(false)}
                >
                  {t('actions.cancel')}
                </button>
                <button
                  type="button"
                  className="conversation-drawer__confirm-btn conversation-drawer__confirm-btn--danger"
                  disabled={!canDelete}
                  onClick={handleConfirmBulkDelete}
                >
                  {t('actions.delete')}
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="conversation-drawer__selection-left">
                <button
                  type="button"
                  className="conversation-drawer__select-all-btn"
                  onClick={toggleSelectAll}
                >
                  <Icon
                    name={
                      allSelected
                        ? 'check_box'
                        : someSelected
                          ? 'indeterminate_check_box'
                          : 'check_box_outline_blank'
                    }
                    size={17}
                    className={
                      allSelected || someSelected
                        ? 'conversation-drawer__select-all-icon--checked'
                        : undefined
                    }
                  />
                  <span>
                    {allSelected
                      ? t('actions.deselectAll')
                      : t('actions.selectAll')}
                  </span>
                </button>
                <span className="conversation-drawer__selection-count">
                  {t('sidePanel.selectedProgress', {
                    selected: selectedCount,
                    total: totalCliCount,
                  })}
                </span>
              </div>

              <button
                type="button"
                className="conversation-drawer__bulk-delete-btn"
                disabled={selectedCount === 0 || !canDelete}
                onClick={() => setConfirmBulkDelete(true)}
              >
                <Icon name="delete" size={15} />
                <span>{t('actions.deleteCount', { count: selectedCount })}</span>
              </button>
            </>
          )}
        </div>
      ) : null}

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
