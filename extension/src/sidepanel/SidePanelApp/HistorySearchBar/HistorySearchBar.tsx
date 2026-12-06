import { type KeyboardEvent, type RefObject, useRef } from 'react';
import { Icon } from '../../../components/Icon';
import { t } from '../../../i18n';
import './HistorySearchBar.scss';

export interface HistorySearchBarProps {
  value: string;
  onChange: (nextValue: string) => void;
  onClear: () => void;
  onEscapeWhenEmpty?: () => void;
  inputRef?: RefObject<HTMLInputElement | null>;
}

export function HistorySearchBar({
  value,
  onChange,
  onClear,
  onEscapeWhenEmpty,
  inputRef: externalRef,
}: HistorySearchBarProps) {
  const internalRef = useRef<HTMLInputElement | null>(null);
  const resolvedRef = externalRef ?? internalRef;
  const hasValue = value.length > 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    if (hasValue) {
      onClear();
    } else {
      resolvedRef.current?.blur();
      onEscapeWhenEmpty?.();
    }
  };

  return (
    <div
      className={`history-search-bar${hasValue ? ' history-search-bar--has-value' : ''}`}
      role="search"
    >
      <Icon
        name="search"
        size={17}
        className="history-search-bar__icon"
      />
      <input
        ref={resolvedRef}
        type="search"
        className="history-search-bar__input"
        value={value}
        placeholder={t('sidePanel.searchHistoryPlaceholder')}
        aria-label={t('sidePanel.searchHistoryAria')}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={handleKeyDown}
      />
      {hasValue ? (
        <button
          type="button"
          className="history-search-bar__clear"
          aria-label={t('actions.clearSearch')}
          title={t('actions.clearSearch')}
          onClick={() => {
            onClear();
            resolvedRef.current?.focus();
          }}
        >
          <Icon name="close" size={14} />
        </button>
      ) : null}
    </div>
  );
}
