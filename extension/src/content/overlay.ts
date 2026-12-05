import { t } from '../i18n';
import type { ExtensionRuntimeMessage } from '../shared/messages';

const OVERLAY_ROOT_ID = 'antigravity-browser-overlay-root';
const REGION_CAPTURE_ROOT_ID = 'antigravity-region-capture-root';
const GUARD_PROP = '__antigravityOverlayRegistered';
const MAX_SELECTION_CHARS = 8000;
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'email', 'tel', 'number']);
const SENSITIVE_AUTOCOMPLETE_RE =
  /\b(current-password|new-password|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)\b/i;

interface OverlayState {
  host: HTMLDivElement;
  shadow: ShadowRoot;
  labelElement: HTMLSpanElement;
}

interface RegionCaptureState {
  host: HTMLDivElement;
  shadow: ShadowRoot;
  cleanup: () => void;
}

let overlayState: OverlayState | null = null;
let regionCaptureState: RegionCaptureState | null = null;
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
    @property --en-angle {
      syntax: '<angle>';
      initial-value: 0deg;
      inherits: false;
    }

    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      pointer-events: none;
      --en-font: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
      --elevated: #ffffff;
      --ink-blue: oklch(0.48 0.19 262);
      --frame-border: oklch(0.56 0.21 258 / 0.88);
      --frame-glow: oklch(0.58 0.22 260 / 0.26);
      --tonal: rgba(22, 24, 27, 0.06);
      --tonal-hover: rgba(22, 24, 27, 0.14);
      --critical: oklch(0.52 0.20 27);
      --shadow-cap: 0 8px 30px rgba(16, 24, 40, 0.16), 0 1px 3px rgba(16, 24, 40, 0.08);
      --lit-conic: conic-gradient(
        from var(--en-angle),
        transparent 0deg 210deg,
        oklch(0.56 0.22 272) 265deg,
        oklch(0.72 0.18 238) 318deg,
        oklch(0.92 0.08 215) 346deg,
        transparent 360deg
      );
      font-family: var(--en-font);
    }

    @media (prefers-color-scheme: dark) {
      :host {
        --elevated: #17181c;
        --ink-blue: oklch(0.86 0.10 225);
        --frame-border: oklch(0.68 0.20 250 / 0.9);
        --frame-glow: oklch(0.62 0.24 260 / 0.36);
        --tonal: rgba(255, 255, 255, 0.09);
        --tonal-hover: rgba(255, 255, 255, 0.18);
        --critical: oklch(0.74 0.15 22);
        --shadow-cap: inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 12px 36px rgba(0, 0, 0, 0.65);
      }
    }

    .en-frame {
      position: fixed;
      inset: 0;
      box-sizing: border-box;
      border: 2.5px solid var(--frame-border);
      box-shadow:
        inset 0 0 32px 4px var(--frame-glow),
        inset 0 0 8px 1px oklch(0.76 0.16 235 / 0.55);
      pointer-events: none;
      animation: en-frame-pulse 2.2s ease-in-out infinite;
    }

    .en-dock {
      position: fixed;
      left: 50%;
      bottom: 18px;
      transform: translateX(-50%);
      pointer-events: auto;
    }

    .en-lit {
      position: relative;
      display: inline-block;
      border-radius: 999px;
    }

    .en-lit__glow {
      position: absolute;
      inset: -3px;
      border-radius: inherit;
      pointer-events: none;
    }

    .en-lit__glow i {
      position: absolute;
      inset: 0;
      border-radius: inherit;
      background: var(--lit-conic);
      filter: blur(8px);
      opacity: 0.42;
      animation: en-orbit 2.4s linear infinite;
    }

    .en-capsule {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 10px;
      height: 44px;
      padding: 0 6px 0 14px;
      border-radius: 999px;
      background: var(--elevated);
      color: var(--ink-blue);
      box-shadow: var(--shadow-cap);
      font-size: 13.5px;
      font-weight: 500;
      white-space: nowrap;
    }

    .en-capsule::before {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: inherit;
      padding: 1.5px;
      background: var(--lit-conic);
      pointer-events: none;
      animation: en-orbit 2.4s linear infinite;
      -webkit-mask:
        linear-gradient(#000 0 0) content-box,
        linear-gradient(#000 0 0);
      -webkit-mask-composite: xor;
      mask:
        linear-gradient(#000 0 0) content-box,
        linear-gradient(#000 0 0);
      mask-composite: exclude;
    }

    .en-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: oklch(0.72 0.18 240);
      box-shadow: 0 0 8px oklch(0.72 0.18 240 / 0.85);
      flex: none;
      animation: en-dot-pulse 1.3s ease-in-out infinite;
    }

    .en-stop {
      appearance: none;
      width: 34px;
      height: 34px;
      border-radius: 999px;
      border: 0;
      background: var(--tonal);
      color: var(--critical);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex: none;
      transition: background 200ms cubic-bezier(0.2, 0, 0, 1);
    }

    .en-stop:hover {
      background: var(--tonal-hover);
    }

    .en-stop:focus-visible {
      outline: 2px solid var(--ink-blue);
      outline-offset: 2px;
    }

    .en-ripple {
      position: fixed;
      left: 0;
      top: 0;
      width: 36px;
      height: 36px;
      margin-left: -18px;
      margin-top: -18px;
      border-radius: 50%;
      pointer-events: none;
      border: 2px solid oklch(0.74 0.18 238);
      background: oklch(0.74 0.18 238 / 0.22);
      box-shadow: 0 0 14px oklch(0.68 0.20 250 / 0.55);
      animation: en-ripple-burst 620ms cubic-bezier(0.1, 0.7, 0.2, 1) forwards;
    }

    .en-ripple--focus {
      width: 30px;
      height: 30px;
      margin-left: -15px;
      margin-top: -15px;
      border-color: oklch(0.78 0.15 205);
      background: oklch(0.78 0.15 205 / 0.16);
    }

    @keyframes en-orbit {
      from {
        --en-angle: 0deg;
      }
      to {
        --en-angle: 360deg;
      }
    }

    @keyframes en-frame-pulse {
      0%, 100% {
        opacity: 0.78;
      }
      50% {
        opacity: 1;
      }
    }

    @keyframes en-dot-pulse {
      0%, 100% {
        opacity: 0.55;
        transform: scale(0.88);
      }
      50% {
        opacity: 1;
        transform: scale(1.12);
      }
    }

    @keyframes en-ripple-burst {
      0% {
        opacity: 0.95;
        transform: scale(0.45);
      }
      100% {
        opacity: 0;
        transform: scale(1.85);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .en-lit {
        --en-angle: 225deg;
      }
      .en-frame,
      .en-dot,
      .en-lit__glow i,
      .en-capsule::before {
        animation: none;
      }
    }
  `;
}

function createStopSvg(): SVGSVGElement {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');

  const rect = document.createElementNS(svgNs, 'rect');
  rect.setAttribute('x', '5');
  rect.setAttribute('y', '5');
  rect.setAttribute('width', '14');
  rect.setAttribute('height', '14');
  rect.setAttribute('rx', '3');
  rect.setAttribute('fill', 'currentColor');

  svg.appendChild(rect);
  return svg;
}

function mountOverlay(statusText?: string): void {
  const label = statusText?.trim() || t('overlay.statusLabel');
  if (overlayState) {
    overlayState.labelElement.textContent = label;
    return;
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

  const dock = document.createElement('div');
  dock.className = 'en-dock';

  const lit = document.createElement('div');
  lit.className = 'en-lit';

  const glow = document.createElement('span');
  glow.className = 'en-lit__glow';
  glow.appendChild(document.createElement('i'));

  const capsule = document.createElement('div');
  capsule.className = 'en-capsule';
  capsule.setAttribute('role', 'status');
  capsule.setAttribute('aria-live', 'polite');

  const dot = document.createElement('span');
  dot.className = 'en-dot';
  dot.setAttribute('aria-hidden', 'true');

  const labelElement = document.createElement('span');
  labelElement.textContent = label;

  const stopButton = document.createElement('button');
  stopButton.type = 'button';
  stopButton.className = 'en-stop';
  stopButton.setAttribute('aria-label', t('overlay.stopButtonAriaLabel'));
  stopButton.title = t('actions.stopTakeOver');
  stopButton.appendChild(createStopSvg());
  stopButton.addEventListener('click', () => {
    unmountOverlay();
    chrome.runtime.sendMessage({ type: 'EMERGENCY_STOP' });
  });

  capsule.append(dot, labelElement, stopButton);
  lit.append(glow, capsule);
  dock.appendChild(lit);
  shadow.append(style, frame, dock);

  (document.documentElement || document.body).appendChild(host);
  overlayState = { host, shadow, labelElement };
}

function showActionRipple(action: 'click' | 'focus', x: number, y: number): void {
  if (!overlayState) {
    mountOverlay();
  }
  const shadow = overlayState?.shadow;
  if (!shadow || !Number.isFinite(x) || !Number.isFinite(y)) {
    return;
  }
  const ripple = document.createElement('div');
  ripple.className =
    action === 'focus' ? 'en-ripple en-ripple--focus' : 'en-ripple';
  ripple.style.left = `${x}px`;
  ripple.style.top = `${y}px`;
  shadow.appendChild(ripple);
  setTimeout(() => {
    ripple.remove();
  }, 650);
}

function unmountOverlay(): void {
  if (overlayState) {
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
    candidate.type === 'OVERLAY_ENABLE_SELECTION_TRACKING'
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

const globalRecord = globalThis as Record<string, unknown>;
if (!globalRecord[GUARD_PROP]) {
  globalRecord[GUARD_PROP] = true;
  chrome.runtime.onMessage.addListener((rawMessage) => {
    if (!isOverlayMessage(rawMessage)) {
      return;
    }

    if (rawMessage.type === 'OVERLAY_SHOW') {
      mountOverlay(rawMessage.label);
    } else if (rawMessage.type === 'OVERLAY_HIDE') {
      unmountOverlay();
    } else if (rawMessage.type === 'OVERLAY_ACTION') {
      showActionRipple(rawMessage.action, rawMessage.x, rawMessage.y);
    } else if (rawMessage.type === 'OVERLAY_START_REGION_CAPTURE') {
      startRegionCapture();
    } else if (rawMessage.type === 'OVERLAY_CANCEL_REGION_CAPTURE') {
      unmountRegionCapture();
    } else if (rawMessage.type === 'OVERLAY_ENABLE_SELECTION_TRACKING') {
      setSelectionTrackingEnabled(Boolean(rawMessage.enabled));
    }
  });
}
