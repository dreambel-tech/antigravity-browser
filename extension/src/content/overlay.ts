import { t } from '../i18n';
import type { ExtensionRuntimeMessage } from '../shared/messages';

const OVERLAY_ROOT_ID = 'antigravity-browser-overlay-root';
const REGION_CAPTURE_ROOT_ID = 'antigravity-region-capture-root';
const ACCESS_REQUEST_ROOT_ID = 'antigravity-access-request-root';
const GUARD_PROP = '__antigravityOverlayRegistered';
const MAX_SELECTION_CHARS = 8000;
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'email', 'tel', 'number']);
const SENSITIVE_AUTOCOMPLETE_RE =
  /\b(current-password|new-password|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)\b/i;

interface OverlayState {
  host: HTMLDivElement;
  shadow: ShadowRoot;
  cursorEl: HTMLDivElement;
  pointerEl: HTMLDivElement;
  subLabelEl: HTMLSpanElement;
  visible: boolean;
  x: number;
  y: number;
  animFrame: number | null;
  stateTimer: ReturnType<typeof setTimeout> | null;
  clickTimer: ReturnType<typeof setTimeout> | null;
}

interface RegionCaptureState {
  host: HTMLDivElement;
  shadow: ShadowRoot;
  cleanup: () => void;
}

interface AccessRequestBannerState {
  requestId: string;
  host: HTMLDivElement;
  cleanup: () => void;
}

let overlayState: OverlayState | null = null;
let regionCaptureState: RegionCaptureState | null = null;
let accessRequestState: AccessRequestBannerState | null = null;
let selectionTrackingEnabled = false;
let selectionListenersAttached = false;
let selectionDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let lastReportedSelection: string | null = null;

function safeSendRuntimeMessage(message: ExtensionRuntimeMessage): void {
  try {
    const maybePromise = chrome.runtime.sendMessage(message) as unknown;
    if (
      maybePromise &&
      typeof (maybePromise as Promise<unknown>).catch === 'function'
    ) {
      void (maybePromise as Promise<unknown>).catch(() => {});
    }
  } catch {
    // Extension context may be invalidated during reloads.
  }
}

function buildOverlayStyles(): string {
  return `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      pointer-events: none;
      --en-font: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
      --frame-border: oklch(0.56 0.21 258 / 0.84);
      --frame-glow: oklch(0.58 0.22 260 / 0.22);
      --cursor-accent: oklch(0.56 0.21 258);
      --cursor-ring: oklch(0.68 0.18 250 / 0.45);
      --cursor-badge-ink: #ffffff;
      font-family: var(--en-font);
    }

    @media (prefers-color-scheme: dark) {
      :host {
        --frame-border: oklch(0.68 0.20 250 / 0.86);
        --frame-glow: oklch(0.62 0.24 260 / 0.32);
        --cursor-accent: oklch(0.64 0.20 254);
        --cursor-ring: oklch(0.74 0.16 245 / 0.5);
      }
    }

    .en-frame {
      position: fixed;
      inset: 0;
      box-sizing: border-box;
      border: 2.5px solid var(--frame-border);
      box-shadow:
        inset 0 0 28px 3px var(--frame-glow),
        inset 0 0 8px 1px oklch(0.76 0.16 235 / 0.45);
      pointer-events: none;
      animation: en-frame-pulse 2.6s ease-in-out infinite;
    }

    .en-cursor {
      position: fixed;
      left: 0;
      top: 0;
      pointer-events: none;
      opacity: 0;
      will-change: transform, opacity;
      transition: opacity 260ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .en-cursor--visible {
      opacity: 1;
    }

    .en-cursor__pointer {
      position: relative;
      display: inline-flex;
      align-items: flex-start;
      transform-origin: 3px 3px;
      transition: transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
      filter: drop-shadow(0 4px 10px rgba(10, 16, 32, 0.36));
    }

    .en-cursor__pointer--clicking {
      transform: scale(0.80);
    }

    .en-cursor__svg {
      display: block;
      width: 24px;
      height: 24px;
      overflow: visible;
    }

    .en-cursor__badge {
      margin-left: 3px;
      margin-top: 15px;
      padding: 4px 9px;
      border-radius: 11px;
      background: var(--cursor-accent);
      color: var(--cursor-badge-ink);
      border: 1px solid rgba(255, 255, 255, 0.28);
      box-shadow: 0 6px 18px rgba(16, 24, 40, 0.30);
      display: inline-flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 1px;
      white-space: nowrap;
      user-select: none;
    }

    .en-cursor__brand {
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.06em;
      line-height: 13px;
    }

    .en-cursor__sub {
      font-size: 10px;
      font-weight: 500;
      line-height: 12px;
      color: rgba(255, 255, 255, 0.86);
      letter-spacing: 0.01em;
    }

    .en-cursor__sub--thinking {
      animation: en-sub-breathe 1.8s ease-in-out infinite;
    }

    .en-cursor__sub[hidden] {
      display: none;
    }

    .en-click-ring {
      position: fixed;
      left: 0;
      top: 0;
      width: 22px;
      height: 22px;
      margin-left: -11px;
      margin-top: -11px;
      border-radius: 50%;
      pointer-events: none;
      border: 2px solid var(--cursor-ring);
      background: oklch(0.68 0.18 250 / 0.16);
      animation: en-click-ring-fade 460ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }

    .en-click-ring--outer {
      border-width: 1.5px;
      background: transparent;
      animation-delay: 65ms;
      animation-duration: 520ms;
    }

    @keyframes en-frame-pulse {
      0%, 100% {
        opacity: 0.72;
      }
      50% {
        opacity: 1;
      }
    }

    @keyframes en-sub-breathe {
      0%, 100% {
        opacity: 0.62;
      }
      50% {
        opacity: 1;
      }
    }

    @keyframes en-click-ring-fade {
      0% {
        opacity: 0.92;
        transform: scale(0.35);
      }
      100% {
        opacity: 0;
        transform: scale(2.15);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .en-frame,
      .en-sub-breathe,
      .en-cursor__sub--thinking,
      .en-click-ring {
        animation: none;
      }
      .en-cursor {
        transition: opacity 80ms linear;
      }
    }
  `;
}

function createCursorSvg(): SVGSVGElement {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('class', 'en-cursor__svg');
  svg.setAttribute('width', '24');
  svg.setAttribute('height', '24');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');

  const path = document.createElementNS(svgNs, 'path');
  path.setAttribute(
    'd',
    'M4.2 3.2L19.4 10.1C20.2 10.5 20.1 11.7 19.2 12L13.1 13.8L10.6 19.7C10.2 20.5 9 20.4 8.7 19.5L3.3 4.3C3 3.5 3.5 2.9 4.2 3.2Z'
  );
  path.setAttribute('fill', 'var(--cursor-accent)');
  path.setAttribute('stroke', '#ffffff');
  path.setAttribute('stroke-width', '1.8');
  path.setAttribute('stroke-linejoin', 'round');

  svg.appendChild(path);
  return svg;
}

function setCursorSubLabel(
  state: OverlayState,
  text: string | null,
  thinking = false
): void {
  if (text && text.trim().length > 0) {
    state.subLabelEl.textContent = text;
    state.subLabelEl.hidden = false;
    state.subLabelEl.classList.toggle('en-cursor__sub--thinking', thinking);
  } else {
    state.subLabelEl.textContent = '';
    state.subLabelEl.hidden = true;
    state.subLabelEl.classList.remove('en-cursor__sub--thinking');
  }
}

function mountOverlay(showThinkingCursor = true): OverlayState {
  if (overlayState) {
    if (showThinkingCursor && overlayState.animFrame === null) {
      if (!overlayState.visible) {
        overlayState.visible = true;
        requestAnimationFrame(() => {
          overlayState?.cursorEl.classList.add('en-cursor--visible');
        });
      }
      setCursorSubLabel(overlayState, t('overlay.cursorThinking'), true);
    }
    return overlayState;
  }

  const existingHost = document.getElementById(OVERLAY_ROOT_ID);
  if (existingHost) {
    existingHost.remove();
  }

  const host = document.createElement('div');
  host.id = OVERLAY_ROOT_ID;

  const shadow = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = buildOverlayStyles();

  const frame = document.createElement('div');
  frame.className = 'en-frame';

  const cursorEl = document.createElement('div');
  cursorEl.className = 'en-cursor';
  cursorEl.setAttribute('aria-hidden', 'true');

  const pointerEl = document.createElement('div');
  pointerEl.className = 'en-cursor__pointer';

  const badge = document.createElement('span');
  badge.className = 'en-cursor__badge';

  const brandEl = document.createElement('span');
  brandEl.className = 'en-cursor__brand';
  brandEl.textContent = 'AGY';

  const subLabelEl = document.createElement('span');
  subLabelEl.className = 'en-cursor__sub';
  subLabelEl.hidden = true;

  badge.append(brandEl, subLabelEl);
  pointerEl.append(createCursorSvg(), badge);
  cursorEl.appendChild(pointerEl);
  shadow.append(style, frame, cursorEl);

  const vw = Math.max(window.innerWidth || 1280, 1);
  const vh = Math.max(window.innerHeight || 720, 1);
  const initialX = Math.round(vw * 0.56);
  const initialY = Math.round(vh * 0.36);
  cursorEl.style.transform = `translate3d(${initialX}px, ${initialY}px, 0)`;

  (document.documentElement || document.body).appendChild(host);
  overlayState = {
    host,
    shadow,
    cursorEl,
    pointerEl,
    subLabelEl,
    visible: false,
    x: initialX,
    y: initialY,
    animFrame: null,
    stateTimer: null,
    clickTimer: null,
  };

  if (showThinkingCursor) {
    overlayState.visible = true;
    setCursorSubLabel(overlayState, t('overlay.cursorThinking'), true);
    if (document.hidden) {
      overlayState.cursorEl.classList.add('en-cursor--visible');
    } else {
      requestAnimationFrame(() => {
        overlayState?.cursorEl.classList.add('en-cursor--visible');
      });
    }
  }

  return overlayState;
}

function easeOutCubic(tVal: number): number {
  return 1 - (1 - tVal) ** 3;
}

function easeInOutCubic(tVal: number): number {
  return tVal < 0.5
    ? 4 * tVal * tVal * tVal
    : 1 - (-2 * tVal + 2) ** 3 / 2;
}

function scheduleThinkingLabel(state: OverlayState, delayMs: number): void {
  if (state.stateTimer !== null) {
    clearTimeout(state.stateTimer);
  }
  state.stateTimer = setTimeout(() => {
    state.stateTimer = null;
    if (state.animFrame === null && state.visible) {
      setCursorSubLabel(state, t('overlay.cursorThinking'), true);
    }
  }, delayMs);
}

function triggerClickFeedback(state: OverlayState, x: number, y: number): void {
  state.pointerEl.classList.add('en-cursor__pointer--clicking');
  if (state.clickTimer !== null) {
    clearTimeout(state.clickTimer);
  }
  state.clickTimer = setTimeout(() => {
    state.clickTimer = null;
    state.pointerEl.classList.remove('en-cursor__pointer--clicking');
  }, 160);

  const innerRing = document.createElement('div');
  innerRing.className = 'en-click-ring';
  innerRing.style.left = `${x}px`;
  innerRing.style.top = `${y}px`;

  const outerRing = document.createElement('div');
  outerRing.className = 'en-click-ring en-click-ring--outer';
  outerRing.style.left = `${x}px`;
  outerRing.style.top = `${y}px`;

  state.shadow.append(innerRing, outerRing);
  setTimeout(() => {
    innerRing.remove();
    outerRing.remove();
  }, 620);
}

function moveAgentCursor(
  action: 'click' | 'focus' | 'hover',
  rawX: number,
  rawY: number
): number {
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
    return 0;
  }
  const state = mountOverlay(false);
  const vw = Math.max(window.innerWidth || 1280, 1);
  const vh = Math.max(window.innerHeight || 720, 1);
  const targetX = Math.max(0, Math.min(vw, rawX));
  const targetY = Math.max(0, Math.min(vh, rawY));

  if (state.animFrame !== null) {
    cancelAnimationFrame(state.animFrame);
    state.animFrame = null;
  }
  if (state.stateTimer !== null) {
    clearTimeout(state.stateTimer);
    state.stateTimer = null;
  }

  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  const wasVisible = state.visible;

  let startX = state.x;
  let startY = state.y;
  if (!wasVisible) {
    // Enter gently from a comfortable readable distance so the eye tracks it smoothly.
    const offsetX = targetX > vw * 0.5 ? -150 : 150;
    const offsetY = targetY > vh * 0.5 ? -95 : 95;
    startX = Math.max(16, Math.min(vw - 16, targetX + offsetX));
    startY = Math.max(16, Math.min(vh - 16, targetY + offsetY));
    state.x = startX;
    state.y = startY;
    state.cursorEl.style.transform = `translate3d(${startX}px, ${startY}px, 0)`;
    state.visible = true;
    requestAnimationFrame(() => {
      state.cursorEl.classList.add('en-cursor--visible');
    });
  } else {
    state.cursorEl.classList.add('en-cursor--visible');
  }

  // Show "Typing" during focus glide, or clear "Thinking" while moving to click/hover.
  setCursorSubLabel(
    state,
    action === 'focus' ? t('overlay.cursorTyping') : null,
    false
  );

  const dx = targetX - startX;
  const dy = targetY - startY;
  const distance = Math.hypot(dx, dy);

  const finalizeArrival = () => {
    state.x = targetX;
    state.y = targetY;
    state.cursorEl.style.transform = `translate3d(${targetX}px, ${targetY}px, 0)`;
    if (action === 'click') {
      triggerClickFeedback(state, targetX, targetY);
      scheduleThinkingLabel(state, 520);
    } else if (action === 'focus') {
      triggerClickFeedback(state, targetX, targetY);
      setCursorSubLabel(state, t('overlay.cursorTyping'), false);
      scheduleThinkingLabel(state, 1600);
    } else {
      scheduleThinkingLabel(state, 650);
    }
  };

  if (document.hidden) {
    // Background tab: update position immediately without blocking on throttled rAF
    // so tasks run smoothly while the user stays in their own tab.
    state.x = targetX;
    state.y = targetY;
    state.visible = true;
    state.cursorEl.style.transform = `translate3d(${targetX}px, ${targetY}px, 0)`;
    state.cursorEl.classList.add('en-cursor--visible');
    setCursorSubLabel(
      state,
      action === 'focus' ? t('overlay.cursorTyping') : t('overlay.cursorThinking'),
      action !== 'focus'
    );
    return 0;
  }

  if (reducedMotion || distance < 3) {
    finalizeArrival();
    return action === 'click' ? 120 : 60;
  }

  // Readable, calm glide duration: fast enough to feel snappy, slow enough for the eye to follow.
  const durationMs = Math.round(
    Math.min(760, Math.max(380, distance * 0.56))
  );

  // Subtle organic curve perpendicular to the vector so motion feels natural.
  const arcMagnitude = Math.min(40, distance * 0.14);
  const perpX = (-dy / distance) * arcMagnitude;
  const perpY = (dx / distance) * arcMagnitude;
  const controlX = (startX + targetX) / 2 + perpX;
  const controlY = (startY + targetY) / 2 + perpY;

  const startTime = performance.now();
  const ease = wasVisible ? easeInOutCubic : easeOutCubic;

  const step = (now: number) => {
    const rawProgress = Math.min(1, (now - startTime) / durationMs);
    const p = ease(rawProgress);
    const inv = 1 - p;
    const cx = inv * inv * startX + 2 * inv * p * controlX + p * p * targetX;
    const cy = inv * inv * startY + 2 * inv * p * controlY + p * p * targetY;

    state.x = cx;
    state.y = cy;
    state.cursorEl.style.transform = `translate3d(${cx.toFixed(1)}px, ${cy.toFixed(1)}px, 0)`;

    if (rawProgress < 1) {
      state.animFrame = requestAnimationFrame(step);
    } else {
      state.animFrame = null;
      finalizeArrival();
    }
  };

  state.animFrame = requestAnimationFrame(step);
  return durationMs + (action === 'click' ? 75 : 30);
}

function unmountOverlay(): void {
  if (overlayState) {
    if (overlayState.animFrame !== null) {
      cancelAnimationFrame(overlayState.animFrame);
    }
    if (overlayState.stateTimer !== null) {
      clearTimeout(overlayState.stateTimer);
    }
    if (overlayState.clickTimer !== null) {
      clearTimeout(overlayState.clickTimer);
    }
    overlayState.host.remove();
    overlayState = null;
    return;
  }
  document.getElementById(OVERLAY_ROOT_ID)?.remove();
}

function isOverlayMessage(value: unknown): value is ExtensionRuntimeMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as { type?: unknown };
  return (
    candidate.type === 'OVERLAY_SHOW' ||
    candidate.type === 'OVERLAY_HIDE' ||
    candidate.type === 'OVERLAY_ACTION' ||
    candidate.type === 'OVERLAY_START_REGION_CAPTURE' ||
    candidate.type === 'OVERLAY_CANCEL_REGION_CAPTURE' ||
    candidate.type === 'OVERLAY_ENABLE_SELECTION_TRACKING' ||
    candidate.type === 'OVERLAY_SHOW_ACCESS_REQUEST' ||
    candidate.type === 'OVERLAY_HIDE_ACCESS_REQUEST'
  );
}

function readSafePageSelection(): string {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement) {
    const type = (active.type || 'text').toLowerCase();
    const autocomplete = active.autocomplete || '';
    if (type === 'password' || SENSITIVE_AUTOCOMPLETE_RE.test(autocomplete)) {
      return '';
    }
    if (
      TEXT_INPUT_TYPES.has(type) &&
      active.selectionStart !== null &&
      active.selectionEnd !== null &&
      active.selectionEnd > active.selectionStart
    ) {
      return active.value
        .slice(active.selectionStart, active.selectionEnd)
        .trim()
        .slice(0, MAX_SELECTION_CHARS);
    }
  } else if (active instanceof HTMLTextAreaElement) {
    const autocomplete = active.autocomplete || '';
    if (SENSITIVE_AUTOCOMPLETE_RE.test(autocomplete)) {
      return '';
    }
    if (
      active.selectionStart !== null &&
      active.selectionEnd !== null &&
      active.selectionEnd > active.selectionStart
    ) {
      return active.value
        .slice(active.selectionStart, active.selectionEnd)
        .trim()
        .slice(0, MAX_SELECTION_CHARS);
    }
  }

  const raw = window.getSelection()?.toString() ?? '';
  return raw.trim().slice(0, MAX_SELECTION_CHARS);
}

function reportCurrentSelection(force = false): void {
  if (!selectionTrackingEnabled || regionCaptureState) {
    return;
  }
  const text = readSafePageSelection();
  if (!force && text === lastReportedSelection) {
    return;
  }
  lastReportedSelection = text;
  safeSendRuntimeMessage({
    type: 'PAGE_SELECTION_CHANGED',
    text,
    url: window.location.href,
    title: document.title || '',
  });
}

function scheduleSelectionReport(delayMs: number): void {
  if (!selectionTrackingEnabled) {
    return;
  }
  if (selectionDebounceTimer !== null) {
    clearTimeout(selectionDebounceTimer);
  }
  selectionDebounceTimer = setTimeout(() => {
    selectionDebounceTimer = null;
    reportCurrentSelection(false);
  }, delayMs);
}

const handleSelectionChange = (): void => {
  scheduleSelectionReport(140);
};

const handleSelectionInteractionEnd = (): void => {
  scheduleSelectionReport(80);
};

function setSelectionTrackingEnabled(enabled: boolean): void {
  selectionTrackingEnabled = enabled;
  if (selectionDebounceTimer !== null) {
    clearTimeout(selectionDebounceTimer);
    selectionDebounceTimer = null;
  }

  if (enabled) {
    if (!selectionListenersAttached) {
      selectionListenersAttached = true;
      document.addEventListener('selectionchange', handleSelectionChange);
      document.addEventListener('mouseup', handleSelectionInteractionEnd, true);
      document.addEventListener('keyup', handleSelectionInteractionEnd, true);
    }
    lastReportedSelection = null;
    reportCurrentSelection(true);
  } else {
    if (selectionListenersAttached) {
      selectionListenersAttached = false;
      document.removeEventListener('selectionchange', handleSelectionChange);
      document.removeEventListener('mouseup', handleSelectionInteractionEnd, true);
      document.removeEventListener('keyup', handleSelectionInteractionEnd, true);
    }
    lastReportedSelection = null;
  }
}

function buildRegionCaptureStyles(): string {
  return `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
    }

    .en-cap-backdrop {
      position: fixed;
      inset: 0;
      cursor: crosshair;
      user-select: none;
      -webkit-user-select: none;
      touch-action: none;
      background: rgba(8, 10, 16, 0.44);
    }

    .en-cap-backdrop--dragging {
      background: transparent;
    }

    .en-cap-hint {
      position: fixed;
      top: 18px;
      left: 50%;
      transform: translateX(-50%);
      padding: 8px 16px;
      border-radius: 999px;
      background: rgba(20, 22, 28, 0.86);
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.42);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      color: #f3f5f8;
      font-size: 13px;
      font-weight: 500;
      line-height: 18px;
      white-space: nowrap;
      pointer-events: none;
    }

    .en-cap-hint[hidden] {
      display: none;
    }

    .en-cap-box {
      position: fixed;
      display: none;
      box-sizing: border-box;
      border: 1px solid rgba(255, 255, 255, 0.32);
      border-radius: 8px;
      box-shadow: 0 0 0 99999px rgba(8, 10, 16, 0.48);
      pointer-events: none;
    }

    .en-cap-box--visible {
      display: block;
    }

    .en-cap-corner {
      position: absolute;
      width: 14px;
      height: 14px;
      border-color: #ffffff;
      border-style: solid;
      border-width: 0;
      filter: drop-shadow(0 0 6px oklch(0.68 0.20 250 / 0.6));
    }

    .en-cap-corner--tl {
      top: -2px;
      left: -2px;
      border-top-width: 3px;
      border-left-width: 3px;
      border-top-left-radius: 8px;
    }

    .en-cap-corner--tr {
      top: -2px;
      right: -2px;
      border-top-width: 3px;
      border-right-width: 3px;
      border-top-right-radius: 8px;
    }

    .en-cap-corner--bl {
      bottom: -2px;
      left: -2px;
      border-bottom-width: 3px;
      border-left-width: 3px;
      border-bottom-left-radius: 8px;
    }

    .en-cap-corner--br {
      bottom: -2px;
      right: -2px;
      border-bottom-width: 3px;
      border-right-width: 3px;
      border-bottom-right-radius: 8px;
    }

    .en-cap-dims {
      position: absolute;
      right: 0;
      bottom: -28px;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(16, 18, 24, 0.88);
      border: 1px solid rgba(255, 255, 255, 0.14);
      color: #f3f5f8;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      font-weight: 500;
      line-height: 16px;
      white-space: nowrap;
    }

    .en-cap-dims--inside {
      bottom: 8px;
      right: 8px;
    }
  `;
}

function unmountRegionCapture(): void {
  if (regionCaptureState) {
    regionCaptureState.cleanup();
    regionCaptureState.host.remove();
    regionCaptureState = null;
    return;
  }
  document.getElementById(REGION_CAPTURE_ROOT_ID)?.remove();
}

function cancelRegionCapture(): void {
  const wasActive = Boolean(
    regionCaptureState || document.getElementById(REGION_CAPTURE_ROOT_ID)
  );
  unmountRegionCapture();
  if (wasActive) {
    safeSendRuntimeMessage({ type: 'REGION_CAPTURE_CANCELLED' });
  }
}

function startRegionCapture(): void {
  unmountRegionCapture();

  const host = document.createElement('div');
  host.id = REGION_CAPTURE_ROOT_ID;
  const shadow = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = buildRegionCaptureStyles();

  const backdrop = document.createElement('div');
  backdrop.className = 'en-cap-backdrop';

  const hint = document.createElement('div');
  hint.className = 'en-cap-hint';
  hint.textContent = t('overlay.captureHint');

  const box = document.createElement('div');
  box.className = 'en-cap-box';

  for (const cornerClass of ['tl', 'tr', 'bl', 'br'] as const) {
    const corner = document.createElement('span');
    corner.className = `en-cap-corner en-cap-corner--${cornerClass}`;
    box.appendChild(corner);
  }

  const dims = document.createElement('span');
  dims.className = 'en-cap-dims';
  box.appendChild(dims);

  backdrop.append(hint, box);
  shadow.append(style, backdrop);

  let dragging = false;
  let startX = 0;
  let startY = 0;
  let currentRect = { x: 0, y: 0, width: 0, height: 0 };

  const resetToIdle = () => {
    dragging = false;
    backdrop.classList.remove('en-cap-backdrop--dragging');
    box.classList.remove('en-cap-box--visible');
    hint.hidden = false;
  };

  const updateBox = (clientX: number, clientY: number) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const clampedX = Math.max(0, Math.min(vw, clientX));
    const clampedY = Math.max(0, Math.min(vh, clientY));

    const x = Math.min(startX, clampedX);
    const y = Math.min(startY, clampedY);
    const width = Math.abs(clampedX - startX);
    const height = Math.abs(clampedY - startY);
    currentRect = { x, y, width, height };

    box.style.left = `${x}px`;
    box.style.top = `${y}px`;
    box.style.width = `${width}px`;
    box.style.height = `${height}px`;
    dims.textContent = `${Math.round(width)} × ${Math.round(height)}`;
    dims.classList.toggle('en-cap-dims--inside', y + height + 32 > vh);
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    dragging = true;
    startX = Math.max(0, Math.min(window.innerWidth, event.clientX));
    startY = Math.max(0, Math.min(window.innerHeight, event.clientY));
    hint.hidden = true;
    backdrop.classList.add('en-cap-backdrop--dragging');
    box.classList.add('en-cap-box--visible');
    updateBox(startX, startY);

    try {
      backdrop.setPointerCapture(event.pointerId);
    } catch {
      // Ignore environments where synthetic events lack pointer capture.
    }
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!dragging) return;
    event.preventDefault();
    updateBox(event.clientX, event.clientY);
  };

  const finishDrag = (event: PointerEvent) => {
    if (!dragging) return;
    event.preventDefault();
    event.stopPropagation();
    updateBox(event.clientX, event.clientY);

    try {
      if (backdrop.hasPointerCapture(event.pointerId)) {
        backdrop.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore release errors.
    }

    const { x, y, width, height } = currentRect;
    if (width < 8 || height < 8) {
      resetToIdle();
      return;
    }

    const captureUrl = window.location.href;
    const captureTitle = document.title || '';
    const rectPayload = {
      x,
      y,
      width,
      height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
    };

    unmountRegionCapture();

    // Wait two painted frames so the overlay disappears completely before captureVisibleTab.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        safeSendRuntimeMessage({
          type: 'REGION_CAPTURE_SELECTED',
          rect: rectPayload,
          url: captureUrl,
          title: captureTitle,
        });
      });
    });
  };

  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    cancelRegionCapture();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelRegionCapture();
    }
  };

  backdrop.addEventListener('pointerdown', onPointerDown);
  backdrop.addEventListener('pointermove', onPointerMove);
  backdrop.addEventListener('pointerup', finishDrag);
  backdrop.addEventListener('pointercancel', resetToIdle);
  backdrop.addEventListener('contextmenu', onContextMenu);
  window.addEventListener('keydown', onKeyDown, true);

  const cleanup = () => {
    backdrop.removeEventListener('pointerdown', onPointerDown);
    backdrop.removeEventListener('pointermove', onPointerMove);
    backdrop.removeEventListener('pointerup', finishDrag);
    backdrop.removeEventListener('pointercancel', resetToIdle);
    backdrop.removeEventListener('contextmenu', onContextMenu);
    window.removeEventListener('keydown', onKeyDown, true);
  };

  (document.documentElement || document.body).appendChild(host);
  regionCaptureState = { host, shadow, cleanup };
}

function buildAccessRequestStyles(): string {
  return `
    :host {
      all: initial;
      position: fixed;
      top: 18px;
      right: 18px;
      z-index: 2147483647;
      pointer-events: auto;
      --en-font: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
      --elevated: #ffffff;
      --ink: #16181b;
      --ink-2: #474c54;
      --hairline: rgba(22, 24, 27, 0.12);
      --tonal: rgba(22, 24, 27, 0.07);
      --tonal-hover: rgba(22, 24, 27, 0.13);
      --accent: oklch(0.52 0.20 262);
      --accent-hover: oklch(0.46 0.20 262);
      --on-accent: #ffffff;
      --shadow-card: 0 14px 40px rgba(16, 24, 40, 0.2), 0 2px 6px rgba(16, 24, 40, 0.08);
      font-family: var(--en-font);
    }

    @media (prefers-color-scheme: dark) {
      :host {
        --elevated: #171a22;
        --ink: #eef0f4;
        --ink-2: #b8bec9;
        --hairline: rgba(255, 255, 255, 0.12);
        --tonal: rgba(255, 255, 255, 0.1);
        --tonal-hover: rgba(255, 255, 255, 0.18);
        --accent: oklch(0.66 0.18 252);
        --accent-hover: oklch(0.72 0.16 248);
        --on-accent: #090c12;
        --shadow-card: inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 18px 48px rgba(0, 0, 0, 0.65);
      }
    }

    .en-access-card {
      width: min(352px, calc(100vw - 36px));
      padding: 16px;
      border-radius: 18px;
      background: var(--elevated);
      border: 1px solid var(--hairline);
      box-shadow: var(--shadow-card);
      color: var(--ink);
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .en-access-head {
      display: flex;
      align-items: center;
      gap: 9px;
    }

    .en-access-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 10px oklch(0.68 0.20 250 / 0.7);
      flex: none;
    }

    .en-access-title {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      line-height: 19px;
      color: var(--ink);
    }

    .en-access-copy {
      margin: 0;
      font-size: 13px;
      line-height: 18px;
      color: var(--ink-2);
      word-break: break-word;
    }

    .en-access-reason {
      margin: 0;
      padding: 8px 10px;
      border-radius: 10px;
      background: var(--tonal);
      font-size: 12.5px;
      line-height: 17px;
      color: var(--ink);
      word-break: break-word;
    }

    .en-access-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 2px;
    }

    .en-access-btn {
      appearance: none;
      height: 34px;
      padding: 0 14px;
      border: 0;
      border-radius: 999px;
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background 160ms ease, transform 120ms ease;
    }

    .en-access-btn:active {
      transform: scale(0.97);
    }

    .en-access-btn:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .en-access-btn--deny {
      background: var(--tonal);
      color: var(--ink);
    }

    .en-access-btn--deny:hover {
      background: var(--tonal-hover);
    }

    .en-access-btn--allow {
      background: var(--accent);
      color: var(--on-accent);
    }

    .en-access-btn--allow:hover {
      background: var(--accent-hover);
    }
  `;
}

function unmountAccessRequestBanner(requestId?: string): void {
  if (accessRequestState) {
    if (requestId && accessRequestState.requestId !== requestId) {
      return;
    }
    accessRequestState.cleanup();
    accessRequestState.host.remove();
    accessRequestState = null;
    return;
  }
  if (!requestId) {
    document.getElementById(ACCESS_REQUEST_ROOT_ID)?.remove();
  }
}

function showAccessRequestBanner(requestId: string, reason: string | null): void {
  unmountAccessRequestBanner();

  const host = document.createElement('div');
  host.id = ACCESS_REQUEST_ROOT_ID;
  const shadow = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = buildAccessRequestStyles();

  const card = document.createElement('section');
  card.className = 'en-access-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', t('accessRequest.title'));

  const head = document.createElement('div');
  head.className = 'en-access-head';

  const dot = document.createElement('span');
  dot.className = 'en-access-dot';
  dot.setAttribute('aria-hidden', 'true');

  const title = document.createElement('h2');
  title.className = 'en-access-title';
  title.textContent = t('accessRequest.title');
  head.append(dot, title);

  const copy = document.createElement('p');
  copy.className = 'en-access-copy';
  copy.textContent = t('accessRequest.subtitle');

  const actions = document.createElement('div');
  actions.className = 'en-access-actions';

  const sendDecision = (approved: boolean) => {
    unmountAccessRequestBanner(requestId);
    safeSendRuntimeMessage({
      type: 'ACCESS_REQUEST_DECISION',
      requestId,
      approved,
    });
  };

  const denyBtn = document.createElement('button');
  denyBtn.type = 'button';
  denyBtn.className = 'en-access-btn en-access-btn--deny';
  denyBtn.setAttribute('aria-label', t('accessRequest.denyAria'));
  denyBtn.textContent = t('accessRequest.deny');
  denyBtn.addEventListener('click', () => sendDecision(false));

  const allowBtn = document.createElement('button');
  allowBtn.type = 'button';
  allowBtn.className = 'en-access-btn en-access-btn--allow';
  allowBtn.setAttribute('aria-label', t('accessRequest.allowAria'));
  allowBtn.textContent = t('accessRequest.allow');
  allowBtn.addEventListener('click', () => sendDecision(true));

  actions.append(denyBtn, allowBtn);

  card.append(head, copy);
  if (reason && reason.trim().length > 0) {
    const reasonEl = document.createElement('p');
    reasonEl.className = 'en-access-reason';
    reasonEl.textContent = reason.trim();
    card.append(reasonEl);
  }
  card.append(actions);
  shadow.append(style, card);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      sendDecision(false);
    }
  };
  window.addEventListener('keydown', onKeyDown, true);

  (document.documentElement || document.body).appendChild(host);
  accessRequestState = {
    requestId,
    host,
    cleanup: () => {
      window.removeEventListener('keydown', onKeyDown, true);
    },
  };
}

const globalRecord = globalThis as Record<string, unknown>;
if (!globalRecord[GUARD_PROP]) {
  globalRecord[GUARD_PROP] = true;
  chrome.runtime.onMessage.addListener((rawMessage, _sender, sendResponse) => {
    if (!isOverlayMessage(rawMessage)) {
      return;
    }

    if (rawMessage.type === 'OVERLAY_SHOW') {
      mountOverlay();
    } else if (rawMessage.type === 'OVERLAY_HIDE') {
      unmountOverlay();
    } else if (rawMessage.type === 'OVERLAY_ACTION') {
      const durationMs = moveAgentCursor(
        rawMessage.action,
        rawMessage.x,
        rawMessage.y
      );
      sendResponse({ ok: true, durationMs });
      return false;
    } else if (rawMessage.type === 'OVERLAY_START_REGION_CAPTURE') {
      startRegionCapture();
    } else if (rawMessage.type === 'OVERLAY_CANCEL_REGION_CAPTURE') {
      unmountRegionCapture();
    } else if (rawMessage.type === 'OVERLAY_ENABLE_SELECTION_TRACKING') {
      setSelectionTrackingEnabled(Boolean(rawMessage.enabled));
    } else if (rawMessage.type === 'OVERLAY_SHOW_ACCESS_REQUEST') {
      showAccessRequestBanner(rawMessage.requestId, rawMessage.reason);
    } else if (rawMessage.type === 'OVERLAY_HIDE_ACCESS_REQUEST') {
      unmountAccessRequestBanner(rawMessage.requestId);
    }
  });
}
