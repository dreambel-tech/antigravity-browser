import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import './EffortSlider.scss';

export interface EffortStep {
  key: string;
  label: string;
}

export interface EffortSliderProps {
  title: string;
  familyKey: string;
  steps: EffortStep[];
  valueIndex: number;
  ariaLabel: string;
  onChange: (index: number) => void;
}

interface VanishState {
  outgoing: EffortStep | null;
  direction: 'forward' | 'backward';
  seq: number;
}

const THUMB_INSET_PX = 14;
const SWITCH_THRESHOLD = 0.55;

function applyMagneticWell(rawPos: number, maxIdx: number): number {
  if (maxIdx <= 0) {
    return 0;
  }
  const clamped = Math.max(0, Math.min(maxIdx, rawPos));
  const nearest = Math.round(clamped);
  const phase = clamped - nearest;
  const shaped =
    nearest + Math.sign(phase) * 0.5 * Math.pow(Math.abs(phase) * 2, 2.2);
  return Math.max(0, Math.min(1, shaped / maxIdx));
}

export function EffortSlider({
  title,
  familyKey,
  steps,
  valueIndex,
  ariaLabel,
  onChange,
}: EffortSliderProps) {
  const count = steps.length;
  const maxIdx = Math.max(1, count - 1);
  const clampedValue = count > 0 ? Math.max(0, Math.min(count - 1, valueIndex)) : 0;
  const currentStep = steps[clampedValue];
  const restRatio = count > 1 ? clampedValue / maxIdx : 0;

  const [isDragging, setIsDragging] = useState(false);
  const [vanishState, setVanishState] = useState<VanishState>({
    outgoing: null,
    direction: 'forward',
    seq: 0,
  });

  const rootRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef(false);
  const dragIndexRef = useRef<number>(clampedValue);
  const prevTitleRef = useRef<{
    familyKey: string;
    index: number;
    step: EffortStep | undefined;
  }>({
    familyKey,
    index: clampedValue,
    step: currentStep,
  });

  useLayoutEffect(() => {
    if (!isDraggingRef.current) {
      dragIndexRef.current = clampedValue;
      rootRef.current?.style.setProperty('--slider-ratio', String(restRatio));
    }
  }, [clampedValue, restRatio]);

  useEffect(() => {
    const prev = prevTitleRef.current;
    if (prev.familyKey !== familyKey) {
      prevTitleRef.current = { familyKey, index: clampedValue, step: currentStep };
      setVanishState({ outgoing: null, direction: 'forward', seq: 0 });
      return;
    }

    if (prev.index !== clampedValue) {
      const direction: 'forward' | 'backward' =
        clampedValue > prev.index ? 'forward' : 'backward';
      const outgoingStep = prev.step ?? null;
      prevTitleRef.current = { familyKey, index: clampedValue, step: currentStep };
      setVanishState((state) => ({
        outgoing: outgoingStep,
        direction,
        seq: state.seq + 1,
      }));
      const timer = setTimeout(() => {
        setVanishState((state) => ({ ...state, outgoing: null }));
      }, 340);
      return () => clearTimeout(timer);
    }

    prevTitleRef.current = { familyKey, index: clampedValue, step: currentStep };
  }, [familyKey, clampedValue]);

  const computeRawPos = (clientX: number): number => {
    const trackEl = trackRef.current;
    if (!trackEl || count <= 1) {
      return 0;
    }
    const rect = trackEl.getBoundingClientRect();
    const usableWidth = Math.max(1, rect.width - THUMB_INSET_PX * 2);
    const rawRatio = Math.max(
      0,
      Math.min(1, (clientX - (rect.left + THUMB_INSET_PX)) / usableWidth)
    );
    return rawRatio * maxIdx;
  };

  const setSliderRatio = (ratio: number) => {
    rootRef.current?.style.setProperty('--slider-ratio', String(ratio));
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (count <= 1 || event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const rawPos = computeRawPos(event.clientX);
    const nearestIdx = Math.max(0, Math.min(maxIdx, Math.round(rawPos)));
    isDraggingRef.current = true;
    setIsDragging(true);
    setSliderRatio(applyMagneticWell(rawPos, maxIdx));
    if (nearestIdx !== dragIndexRef.current) {
      dragIndexRef.current = nearestIdx;
      onChange(nearestIdx);
    }
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!isDraggingRef.current || count <= 1) {
      return;
    }
    const rawPos = computeRawPos(event.clientX);
    setSliderRatio(applyMagneticWell(rawPos, maxIdx));
    const activeIdx = dragIndexRef.current;
    if (Math.abs(rawPos - activeIdx) >= SWITCH_THRESHOLD) {
      const targetIdx = Math.max(0, Math.min(maxIdx, Math.round(rawPos)));
      if (targetIdx !== activeIdx) {
        dragIndexRef.current = targetIdx;
        onChange(targetIdx);
      }
    }
  };

  const handlePointerRelease = () => {
    if (!isDraggingRef.current) {
      return;
    }
    isDraggingRef.current = false;
    setIsDragging(false);
    const settleRatio = count > 1 ? dragIndexRef.current / maxIdx : 0;
    setSliderRatio(settleRatio);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (count <= 1) {
      return;
    }
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      nextIdx = Math.min(count - 1, clampedValue + 1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      nextIdx = Math.max(0, clampedValue - 1);
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = count - 1;
    }

    if (nextIdx !== null) {
      event.preventDefault();
      if (nextIdx !== clampedValue) {
        dragIndexRef.current = nextIdx;
        onChange(nextIdx);
      }
    }
  };

  const outgoingChars = vanishState.outgoing
    ? Array.from(vanishState.outgoing.label)
    : [];
  const currentChars = Array.from(currentStep?.label ?? '');

  return (
    <div
      ref={rootRef}
      className={`effort-slider${isDragging ? ' effort-slider--dragging' : ''}`}
    >
      <div className="effort-slider__header">
        <span className="effort-slider__title">{title}</span>
        <span className="effort-slider__value-slot">
          <span className="effort-slider__sr-only" aria-live="polite">
            {currentStep?.label ?? ''}
          </span>
          {vanishState.outgoing ? (
            <span
              key={`out-${vanishState.seq}`}
              aria-hidden="true"
              className="effort-slider__word effort-slider__word--out"
            >
              {outgoingChars.map((ch, idx) => {
                const delayMs =
                  (vanishState.direction === 'forward'
                    ? idx
                    : outgoingChars.length - 1 - idx) * 18;
                return (
                  <span
                    key={`${idx}-${ch}`}
                    className={`effort-slider__char effort-slider__char--out-${vanishState.direction}`}
                    style={{ '--char-delay': `${delayMs}ms` } as CSSProperties}
                  >
                    {ch}
                  </span>
                );
              })}
            </span>
          ) : null}
          <span
            key={`${currentStep?.key ?? 'none'}-${vanishState.seq}`}
            aria-hidden="true"
            className="effort-slider__word effort-slider__word--in"
          >
            {currentChars.map((ch, idx) => {
              const delayMs =
                (vanishState.direction === 'forward'
                  ? idx
                  : currentChars.length - 1 - idx) *
                  18 +
                30;
              return (
                <span
                  key={`${idx}-${ch}`}
                  className={`effort-slider__char${
                    vanishState.seq > 0
                      ? ` effort-slider__char--in-${vanishState.direction}`
                      : ''
                  }`}
                  style={
                    vanishState.seq > 0
                      ? ({ '--char-delay': `${delayMs}ms` } as CSSProperties)
                      : undefined
                  }
                >
                  {ch}
                </span>
              );
            })}
          </span>
        </span>
      </div>

      <div
        className="effort-slider__control"
        role="slider"
        tabIndex={0}
        aria-label={ariaLabel}
        aria-valuemin={0}
        aria-valuemax={count > 1 ? maxIdx : 0}
        aria-valuenow={clampedValue}
        aria-valuetext={currentStep?.label}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerRelease}
        onPointerCancel={handlePointerRelease}
        onKeyDown={handleKeyDown}
      >
        <div className="effort-slider__track" ref={trackRef}>
          <div className="effort-slider__fill" aria-hidden="true" />
          {steps.map((step, idx) => {
            const pipRatio = count > 1 ? idx / maxIdx : 0;
            return (
              <span
                key={step.key}
                aria-hidden="true"
                className={`effort-slider__pip${
                  idx <= clampedValue ? ' effort-slider__pip--passed' : ''
                }`}
                style={{ '--pip-ratio': pipRatio } as CSSProperties}
              />
            );
          })}
          <span className="effort-slider__thumb" aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}
