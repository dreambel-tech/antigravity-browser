import {
  type CSSProperties,
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import type {
  ConversationFilterSource,
  ConversationSummary,
} from '../../shared/messages';
import { HistoryFilter } from './HistoryFilter';
import './ConversationDrawer.scss';

export interface ConversationDrawerProps {
  conversations: ConversationSummary[];
  loadedFilter: ConversationFilterSource;
  totalCount: number;
  hasMore: boolean;
  isLoading: boolean;
  isLoadingMore: boolean;
  hasLoadedOnce: boolean;
  lastAppendedIndex: number | null;
  filter: ConversationFilterSource;
  searchQuery: string;
  activeConversationId: string | null;
  canDelete?: boolean;
  onFilterChange: (next: ConversationFilterSource) => void;
  onClearSearch: () => void;
  onFocusSearch?: () => void;
  onLoadMore: () => void;
  onSelect: (conversationId: string, source: 'cli' | 'app') => void;
  onDelete: (conversationIds: string[]) => void;
  onClose: () => void;
}

const SKELETON_ROWS = [
  { titleWidth: '72%', previewWidth: '88%', hasBadge: false },
  { titleWidth: '58%', previewWidth: '76%', hasBadge: true },
  { titleWidth: '81%', previewWidth: '64%', hasBadge: false },
  { titleWidth: '64%', previewWidth: '82%', hasBadge: true },
  { titleWidth: '76%', previewWidth: '54%', hasBadge: false },
] as const;

function stripMarkdownPreview(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/(?:^|\s)[-*•]\s+/g, ' ')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function renderHighlightedText(text: string, query: string): ReactNode {
  const tokens = query
    .trim()
    .split(/\s+/)
    .map((token) => normalizeForMatch(token))
    .filter((token) => token.length > 0);
  if (tokens.length === 0 || text.length === 0) {
    return text;
  }

  const chars = Array.from(text);
  const foldedChars: string[] = [];
  const foldedToOrig: number[] = [];

  chars.forEach((char, idx) => {
    const folded = normalizeForMatch(char);
    for (const fc of folded) {
      foldedChars.push(fc);
      foldedToOrig.push(idx);
    }
  });

  const foldedText = foldedChars.join('');
  const highlightFlags = new Array<boolean>(chars.length).fill(false);

  for (const token of tokens) {
    let startAt = 0;
    while (startAt < foldedText.length) {
      const found = foldedText.indexOf(token, startAt);
      if (found === -1) break;
      const end = found + token.length;
      for (let i = found; i < end; i += 1) {
        const origIdx = foldedToOrig[i];
        if (origIdx !== undefined) {
          highlightFlags[origIdx] = true;
        }
      }
      startAt = end;
    }
  }

  const segments: Array<{ text: string; hit: boolean }> = [];
  for (let i = 0; i < chars.length; i += 1) {
    const hit = highlightFlags[i];
    const last = segments.at(-1);
    if (last && last.hit === hit) {
      last.text += chars[i];
    } else {
      segments.push({ text: chars[i], hit });
    }
  }

  if (segments.every((seg) => !seg.hit)) {
    return text;
  }

  return segments.map((seg, idx) =>
    seg.hit ? (
      <mark key={idx} className="conversation-drawer__match">
        {seg.text}
      </mark>
    ) : (
      <Fragment key={idx}>{seg.text}</Fragment>
    )
  );
}

export function ConversationDrawer({
  conversations,
  loadedFilter,
  totalCount,
  hasMore,
  isLoading,
  isLoadingMore,
  hasLoadedOnce,
  lastAppendedIndex,
  filter,
  searchQuery,
  activeConversationId,
  canDelete = true,
  onFilterChange,
  onClearSearch,
  onFocusSearch,
  onLoadMore,
  onSelect,
  onDelete,
  onClose,
}: ConversationDrawerProps) {
  const [isSelectMode, setIsSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const cliChats = useMemo(
    () => conversations.filter((item) => item.source === 'cli'),
    [conversations]
  );

  useEffect(() => {
    if (filter === 'app') {
      setIsSelectMode(false);
      setSelectedIds(new Set());
      setConfirmBulkDelete(false);
    }
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [filter]);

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
  const canShowSelectToggle = filter !== 'app' && totalCliCount > 0;
  const allSelected = totalCliCount > 0 && selectedCount === totalCliCount;
  const someSelected = selectedCount > 0 && selectedCount < totalCliCount;
  const trimmedSearch = searchQuery.trim();
  const remainingCount = Math.max(0, totalCount - conversations.length);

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
    if (event.key === '/' && onFocusSearch) {
      const target = event.target as HTMLElement | null;
      if (
        !target ||
        (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA')
      ) {
        event.preventDefault();
        onFocusSearch();
      }
      return;
    }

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

  const renderEntry = (item: ConversationSummary, index: number) => {
    const isActive = item.id === activeConversationId;
    const cleanPreview = stripMarkdownPreview(item.preview);
    const titlePrefix = item.title.replace(/…$/, '');
    const showPreview =
      Boolean(cleanPreview) && !cleanPreview.startsWith(titlePrefix);
    const batchOrigin = lastAppendedIndex ?? 0;
    const staggerIndex =
      index >= batchOrigin ? Math.min(index - batchOrigin, 8) : 0;
    const itemStyle = { '--cd-stagger': staggerIndex } as CSSProperties;

    if (item.source === 'cli' && isSelectMode) {
      const isSelected = selectedIds.has(item.id);
      return (
        <li
          key={`cli-${item.id}`}
          className="conversation-drawer__item"
          style={itemStyle}
        >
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
                {renderHighlightedText(item.title, trimmedSearch)}
              </span>
              {showPreview ? (
                <span className="conversation-drawer__entry-preview">
                  {renderHighlightedText(cleanPreview, trimmedSearch)}
                </span>
              ) : null}
            </span>
          </label>
        </li>
      );
    }

    if (item.source === 'cli') {
      return (
        <li
          key={`cli-${item.id}`}
          className={`conversation-drawer__item conversation-drawer__item--deletable${
            isActive ? ' conversation-drawer__item--active' : ''
          }`}
          style={itemStyle}
        >
          <button
            type="button"
            className={`conversation-drawer__entry${
              isActive ? ' conversation-drawer__entry--active' : ''
            }`}
            onClick={() => onSelect(item.id, 'cli')}
          >
            <span className="conversation-drawer__entry-title">
              {renderHighlightedText(item.title, trimmedSearch)}
            </span>
            {showPreview ? (
              <span className="conversation-drawer__entry-preview">
                {renderHighlightedText(cleanPreview, trimmedSearch)}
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
      <li
        key={`app-${item.id}`}
        className="conversation-drawer__item"
        style={itemStyle}
      >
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
              {renderHighlightedText(item.title, trimmedSearch)}
            </span>
            <span className="conversation-drawer__badge">
              {t('sidePanel.readOnlyBadge')}
            </span>
          </span>
          {showPreview ? (
            <span className="conversation-drawer__entry-preview">
              {renderHighlightedText(cleanPreview, trimmedSearch)}
            </span>
          ) : null}
        </button>
      </li>
    );
  };

  const renderEmptyState = () => {
    if (trimmedSearch.length > 0) {
      return (
        <div className="conversation-drawer__empty-state" role="status">
          <span className="conversation-drawer__empty-icon" aria-hidden="true">
            <Icon name="search_off" size={22} />
          </span>
          <p className="conversation-drawer__empty-title">
            {t('sidePanel.searchEmptyTitle')}
          </p>
          <p className="conversation-drawer__empty-copy">
            {t('sidePanel.searchEmptySubtitle', { query: trimmedSearch })}
          </p>
          <button
            type="button"
            className="conversation-drawer__empty-action"
            onClick={onClearSearch}
          >
            {t('actions.clearSearch')}
          </button>
        </div>
      );
    }

    if (filter === 'cli') {
      return (
        <div className="conversation-drawer__empty-state" role="status">
          <span className="conversation-drawer__empty-icon" aria-hidden="true">
            <Icon name="forum" size={22} />
          </span>
          <p className="conversation-drawer__empty-title">
            {t('sidePanel.emptyPanelTitle')}
          </p>
          <p className="conversation-drawer__empty-copy">
            {t('sidePanel.emptyPanelSubtitle')}
          </p>
          <button
            type="button"
            className="conversation-drawer__empty-action"
            onClick={() => onFilterChange('all')}
          >
            {t('actions.showAllChats')}
          </button>
        </div>
      );
    }

    if (filter === 'app') {
      return (
        <div className="conversation-drawer__empty-state" role="status">
          <span className="conversation-drawer__empty-icon" aria-hidden="true">
            <Icon name="forum" size={22} />
          </span>
          <p className="conversation-drawer__empty-title">
            {t('sidePanel.emptyAppTitle')}
          </p>
          <p className="conversation-drawer__empty-copy">
            {t('sidePanel.emptyAppSubtitle')}
          </p>
          <button
            type="button"
            className="conversation-drawer__empty-action"
            onClick={() => onFilterChange('all')}
          >
            {t('actions.showAllChats')}
          </button>
        </div>
      );
    }

    return (
      <div className="conversation-drawer__empty-state" role="status">
        <span className="conversation-drawer__empty-icon" aria-hidden="true">
          <Icon name="history" size={22} />
        </span>
        <p className="conversation-drawer__empty-title">
          {t('sidePanel.conversationsEmptyTitle')}
        </p>
        <p className="conversation-drawer__empty-copy">
          {t('sidePanel.conversationsEmpty')}
        </p>
      </div>
    );
  };

  const confirmText =
    selectedCount === 1
      ? t('sidePanel.confirmDeleteOne')
      : t('sidePanel.confirmDeleteMany', { count: selectedCount });

  const showSkeleton = isLoading && conversations.length === 0;
  const showInlineLoader =
    isLoading && hasLoadedOnce && conversations.length > 0;

  const showSelectionBar = isSelectMode && canShowSelectToggle;

  return (
    <aside
      className={`conversation-drawer${
        showSelectionBar ? ' conversation-drawer--selecting' : ''
      }`}
      aria-label={t('sidePanel.historySectionAria')}
      onKeyDown={handleKeyDown}
    >
      <div
        className={`conversation-drawer__progress${
          showInlineLoader ? ' conversation-drawer__progress--active' : ''
        }`}
        role={showInlineLoader ? 'progressbar' : undefined}
        aria-label={showInlineLoader ? t('sidePanel.loadingHistory') : undefined}
        aria-hidden={!showInlineLoader}
      />

      <div className="conversation-drawer__top-overlay">
        <div className="conversation-drawer__header">
          <div className="conversation-drawer__header-left">
            <h1 className="conversation-drawer__title">{t('actions.history')}</h1>
            <HistoryFilter value={filter} onChange={onFilterChange} />
          </div>

          <div className="conversation-drawer__header-actions">
            {canShowSelectToggle ? (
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

        {showSelectionBar ? (
          <div
            className={`conversation-drawer__selection-bar${
              confirmBulkDelete ? ' conversation-drawer__selection-bar--confirm' : ''
            }`}
          >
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
      </div>

      <div className="conversation-drawer__content">
        <div className="conversation-drawer__scroll" ref={scrollRef}>
          {showSkeleton ? (
            <div
              className="conversation-drawer__skeleton"
              role="status"
              aria-label={t('sidePanel.loadingHistory')}
            >
              {SKELETON_ROWS.map((row, index) => (
                <div
                  key={index}
                  className="conversation-drawer__skeleton-row"
                  style={{ '--cd-stagger': index } as CSSProperties}
                >
                  <div className="conversation-drawer__skeleton-head">
                    <span
                      className="conversation-drawer__skeleton-bar conversation-drawer__skeleton-bar--title"
                      style={{ width: row.titleWidth }}
                    />
                    {row.hasBadge ? (
                      <span className="conversation-drawer__skeleton-badge" />
                    ) : null}
                  </div>
                  <span
                    className="conversation-drawer__skeleton-bar conversation-drawer__skeleton-bar--preview"
                    style={{ width: row.previewWidth }}
                  />
                </div>
              ))}
            </div>
          ) : conversations.length === 0 ? (
            renderEmptyState()
          ) : (
            <>
              <ul
                key={loadedFilter}
                className={`conversation-drawer__list${
                  showInlineLoader ? ' conversation-drawer__list--updating' : ''
                }`}
              >
                {conversations.map((item, index) => renderEntry(item, index))}
              </ul>

              {hasMore ? (
                <div className="conversation-drawer__load-more">
                  <button
                    type="button"
                    className="conversation-drawer__load-more-btn"
                    disabled={isLoadingMore || isLoading}
                    onClick={onLoadMore}
                  >
                    {isLoadingMore ? (
                      <>
                        <Icon
                          name="progress_activity"
                          size={15}
                          className="conversation-drawer__spinner"
                        />
                        <span>{t('sidePanel.loadingMore')}</span>
                      </>
                    ) : (
                      <span>
                        {remainingCount > 0
                          ? t('actions.loadMoreCount', { count: remainingCount })
                          : t('actions.loadMore')}
                      </span>
                    )}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>

      <div className="conversation-drawer__bottom-fade" aria-hidden="true" />
    </aside>
  );
}
