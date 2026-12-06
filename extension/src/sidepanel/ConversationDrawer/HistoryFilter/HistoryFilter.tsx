import {
  type CSSProperties,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { t } from '../../../i18n';
import type { ConversationFilterSource } from '../../../shared/messages';
import './HistoryFilter.scss';

export interface HistoryFilterProps {
  value: ConversationFilterSource;
  onChange: (next: ConversationFilterSource) => void;
  embedded?: boolean;
}

interface FilterOption {
  value: ConversationFilterSource;
  labelKey: 'sidePanel.filterAll' | 'sidePanel.filterPanel' | 'sidePanel.filterApp';
}

const FILTER_OPTIONS: readonly FilterOption[] = [
  { value: 'all', labelKey: 'sidePanel.filterAll' },
  { value: 'cli', labelKey: 'sidePanel.filterPanel' },
  { value: 'app', labelKey: 'sidePanel.filterApp' },
];

interface IndicatorGeometry {
  left: number;
  width: number;
  ready: boolean;
}

export function HistoryFilter({
  value,
  onChange,
  embedded = false,
}: HistoryFilterProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<
    Record<ConversationFilterSource, HTMLButtonElement | null>
  >({
    all: null,
    cli: null,
    app: null,
  });

  const [indicator, setIndicator] = useState<IndicatorGeometry>({
    left: 0,
    width: 0,
    ready: false,
  });
  const [canAnimate, setCanAnimate] = useState(false);

  const measureActiveOption = useCallback(() => {
    const activeButton = optionRefs.current[value];
    if (!activeButton) {
      return;
    }
    const nextLeft = activeButton.offsetLeft;
    const nextWidth = activeButton.offsetWidth;
    setIndicator((prev) =>
      prev.ready && prev.left === nextLeft && prev.width === nextWidth
        ? prev
        : { left: nextLeft, width: nextWidth, ready: true }
    );
  }, [value]);

  useLayoutEffect(() => {
    measureActiveOption();
  }, [measureActiveOption]);

  useEffect(() => {
    if (!indicator.ready || canAnimate) {
      return;
    }
    const frameId = requestAnimationFrame(() => {
      setCanAnimate(true);
    });
    return () => cancelAnimationFrame(frameId);
  }, [indicator.ready, canAnimate]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => {
      measureActiveOption();
    });
    observer.observe(track);
    return () => observer.disconnect();
  }, [measureActiveOption]);

  useEffect(() => {
    const fonts = document.fonts;
    if (!fonts?.ready) {
      return;
    }
    let cancelled = false;
    void fonts.ready.then(() => {
      if (!cancelled) {
        measureActiveOption();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [measureActiveOption]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = FILTER_OPTIONS.findIndex((opt) => opt.value === value);
    if (currentIndex === -1) return;

    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % FILTER_OPTIONS.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex =
        (currentIndex - 1 + FILTER_OPTIONS.length) % FILTER_OPTIONS.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = FILTER_OPTIONS.length - 1;
    }

    if (nextIndex === null) return;
    event.preventDefault();
    const nextOption = FILTER_OPTIONS[nextIndex];
    onChange(nextOption.value);
    optionRefs.current[nextOption.value]?.focus();
  };

  const indicatorStyle: CSSProperties = {
    width: `${indicator.width}px`,
    transform: `translate3d(${indicator.left}px, 0, 0)`,
    opacity: indicator.ready ? 1 : 0,
  };

  return (
    <div
      ref={trackRef}
      className={`history-filter${embedded ? ' history-filter--embedded' : ''}`}
      role="tablist"
      aria-label={t('sidePanel.filterAria')}
      onKeyDown={handleKeyDown}
    >
      <span
        className={`history-filter__indicator${
          canAnimate ? ' history-filter__indicator--animated' : ''
        }`}
        style={indicatorStyle}
        aria-hidden="true"
      />
      {FILTER_OPTIONS.map((option) => {
        const isActive = option.value === value;
        return (
          <button
            key={option.value}
            ref={(el) => {
              optionRefs.current[option.value] = el;
            }}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            className={`history-filter__option${
              isActive ? ' history-filter__option--active' : ''
            }`}
            onClick={() => onChange(option.value)}
          >
            {t(option.labelKey)}
          </button>
        );
      })}
    </div>
  );
}
