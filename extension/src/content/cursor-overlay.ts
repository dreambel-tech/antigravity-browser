import { t } from '../i18n';
import type { AgentTabGroupColor } from '../shared/messages';

const OVERLAY_ROOT_ID = 'antigravity-browser-overlay-root';

export interface OverlayThemeOptions {
  color?: AgentTabGroupColor;
  agentLabel?: string | null;
}

interface OverlayState {
  host: HTMLDivElement;
  shadow: ShadowRoot;
  cursorEl: HTMLDivElement;
  pointerEl: HTMLDivElement;
  brandEl: HTMLSpanElement;
  subLabelEl: HTMLSpanElement;
  visible: boolean;
  x: number;
  y: number;
  animFrame: number | null;
  stateTimer: ReturnType<typeof setTimeout> | null;
  clickTimer: ReturnType<typeof setTimeout> | null;
}

let overlayState: OverlayState | null = null;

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
      --frame-inner: oklch(0.76 0.16 235 / 0.45);
      --cursor-accent: oklch(0.56 0.21 258);
      --cursor-ring: oklch(0.68 0.18 250 / 0.45);
      --cursor-ring-bg: oklch(0.68 0.18 250 / 0.16);
      --cursor-badge-ink: #ffffff;
      --cursor-sub-ink: rgba(255, 255, 255, 0.86);
      font-family: var(--en-font);
    }

    :host([data-agent-color='purple']) {
      --frame-border: oklch(0.54 0.22 295 / 0.86);
      --frame-glow: oklch(0.56 0.23 295 / 0.22);
      --frame-inner: oklch(0.74 0.16 295 / 0.44);
      --cursor-accent: oklch(0.52 0.22 295);
      --cursor-ring: oklch(0.66 0.19 295 / 0.45);
      --cursor-ring-bg: oklch(0.66 0.19 295 / 0.16);
    }

    :host([data-agent-color='cyan']) {
      --frame-border: oklch(0.52 0.14 210 / 0.86);
      --frame-glow: oklch(0.56 0.15 210 / 0.22);
      --frame-inner: oklch(0.76 0.12 205 / 0.44);
      --cursor-accent: oklch(0.50 0.14 210);
      --cursor-ring: oklch(0.66 0.14 208 / 0.45);
      --cursor-ring-bg: oklch(0.66 0.14 208 / 0.16);
    }

    :host([data-agent-color='green']) {
      --frame-border: oklch(0.52 0.16 156 / 0.86);
      --frame-glow: oklch(0.55 0.16 158 / 0.22);
      --frame-inner: oklch(0.74 0.14 162 / 0.42);
      --cursor-accent: oklch(0.49 0.15 156);
      --cursor-ring: oklch(0.66 0.15 160 / 0.45);
      --cursor-ring-bg: oklch(0.66 0.15 160 / 0.16);
    }

    :host([data-agent-color='orange']) {
      --frame-border: oklch(0.60 0.19 46 / 0.88);
      --frame-glow: oklch(0.62 0.20 46 / 0.22);
      --frame-inner: oklch(0.78 0.15 52 / 0.44);
      --cursor-accent: oklch(0.57 0.19 44);
      --cursor-ring: oklch(0.70 0.17 48 / 0.48);
      --cursor-ring-bg: oklch(0.70 0.17 48 / 0.18);
    }

    :host([data-agent-color='pink']) {
      --frame-border: oklch(0.56 0.21 350 / 0.86);
      --frame-glow: oklch(0.58 0.22 350 / 0.22);
      --frame-inner: oklch(0.76 0.16 346 / 0.44);
      --cursor-accent: oklch(0.54 0.21 350);
      --cursor-ring: oklch(0.68 0.18 348 / 0.45);
      --cursor-ring-bg: oklch(0.68 0.18 348 / 0.16);
    }

    :host([data-agent-color='yellow']) {
      --frame-border: oklch(0.74 0.17 85 / 0.90);
      --frame-glow: oklch(0.78 0.16 86 / 0.24);
      --frame-inner: oklch(0.86 0.14 90 / 0.46);
      --cursor-accent: oklch(0.80 0.16 86);
      --cursor-ring: oklch(0.78 0.16 86 / 0.50);
      --cursor-ring-bg: oklch(0.80 0.16 86 / 0.20);
      --cursor-badge-ink: #16181b;
      --cursor-sub-ink: rgba(22, 24, 27, 0.78);
    }

    :host([data-agent-color='red']) {
      --frame-border: oklch(0.55 0.21 25 / 0.88);
      --frame-glow: oklch(0.58 0.22 25 / 0.22);
      --frame-inner: oklch(0.74 0.16 20 / 0.44);
      --cursor-accent: oklch(0.53 0.21 25);
      --cursor-ring: oklch(0.66 0.19 22 / 0.46);
      --cursor-ring-bg: oklch(0.66 0.19 22 / 0.18);
    }

    @media (prefers-color-scheme: dark) {
      :host {
        --frame-border: oklch(0.68 0.20 250 / 0.86);
        --frame-glow: oklch(0.62 0.24 260 / 0.32);
        --frame-inner: oklch(0.76 0.16 235 / 0.45);
        --cursor-accent: oklch(0.64 0.20 254);
        --cursor-ring: oklch(0.74 0.16 245 / 0.5);
        --cursor-ring-bg: oklch(0.68 0.18 250 / 0.18);
      }
      :host([data-agent-color='purple']) {
        --frame-border: oklch(0.68 0.21 295 / 0.88);
        --frame-glow: oklch(0.64 0.23 295 / 0.32);
        --cursor-accent: oklch(0.62 0.21 295);
        --cursor-ring: oklch(0.74 0.18 295 / 0.50);
        --cursor-ring-bg: oklch(0.68 0.19 295 / 0.18);
      }
      :host([data-agent-color='cyan']) {
        --frame-border: oklch(0.70 0.14 206 / 0.88);
        --frame-glow: oklch(0.66 0.16 208 / 0.30);
        --cursor-accent: oklch(0.58 0.14 208);
        --cursor-ring: oklch(0.74 0.14 205 / 0.50);
        --cursor-ring-bg: oklch(0.68 0.14 208 / 0.18);
      }
      :host([data-agent-color='green']) {
        --frame-border: oklch(0.68 0.16 158 / 0.88);
        --frame-glow: oklch(0.62 0.17 160 / 0.30);
        --cursor-accent: oklch(0.56 0.15 158);
        --cursor-ring: oklch(0.74 0.14 162 / 0.50);
        --cursor-ring-bg: oklch(0.66 0.15 160 / 0.18);
      }
      :host([data-agent-color='orange']) {
        --frame-border: oklch(0.72 0.18 48 / 0.90);
        --frame-glow: oklch(0.68 0.20 48 / 0.32);
        --cursor-accent: oklch(0.64 0.18 46);
        --cursor-ring: oklch(0.76 0.16 50 / 0.52);
        --cursor-ring-bg: oklch(0.70 0.17 48 / 0.20);
      }
      :host([data-agent-color='pink']) {
        --frame-border: oklch(0.70 0.20 348 / 0.88);
        --frame-glow: oklch(0.64 0.22 348 / 0.32);
        --cursor-accent: oklch(0.62 0.20 348);
        --cursor-ring: oklch(0.74 0.18 346 / 0.50);
        --cursor-ring-bg: oklch(0.68 0.18 348 / 0.18);
      }
      :host([data-agent-color='yellow']) {
        --frame-border: oklch(0.82 0.16 88 / 0.90);
        --frame-glow: oklch(0.78 0.16 86 / 0.32);
        --cursor-accent: oklch(0.82 0.16 88);
        --cursor-ring: oklch(0.84 0.15 90 / 0.52);
        --cursor-ring-bg: oklch(0.82 0.16 88 / 0.20);
        --cursor-badge-ink: #16181b;
        --cursor-sub-ink: rgba(22, 24, 27, 0.78);
      }
      :host([data-agent-color='red']) {
        --frame-border: oklch(0.68 0.20 24 / 0.88);
        --frame-glow: oklch(0.62 0.22 24 / 0.32);
        --cursor-accent: oklch(0.60 0.20 24);
        --cursor-ring: oklch(0.72 0.18 22 / 0.50);
        --cursor-ring-bg: oklch(0.66 0.19 22 / 0.20);
      }
    }

    .en-frame {
      position: fixed;
      inset: 0;
      box-sizing: border-box;
      border: 2.5px solid var(--frame-border);
      box-shadow:
        inset 0 0 28px 3px var(--frame-glow),
        inset 0 0 8px 1px var(--frame-inner);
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
      color: var(--cursor-sub-ink);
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
      background: var(--cursor-ring-bg);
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

function formatBrandLabel(agentLabel?: string | null): string {
  const clean =
    typeof agentLabel === 'string'
      ? agentLabel.replace(/\s+/g, ' ').trim()
      : '';
  if (!clean) {
    return 'AGY';
  }
  const clipped = clean.length <= 18 ? clean : `${clean.slice(0, 17).trimEnd()}…`;
  return `AGY • ${clipped}`;
}

function applyOverlayTheme(
  host: HTMLDivElement,
  brandEl: HTMLSpanElement,
  theme?: OverlayThemeOptions
): void {
  const color = theme?.color && theme.color !== 'blue' ? theme.color : null;
  if (color) {
    host.setAttribute('data-agent-color', color);
  } else {
    host.removeAttribute('data-agent-color');
  }
  brandEl.textContent = formatBrandLabel(theme?.agentLabel);
}

export function mountOverlay(
  showThinkingCursor = true,
  theme?: OverlayThemeOptions
): OverlayState {
  if (overlayState) {
    if (theme) {
      applyOverlayTheme(overlayState.host, overlayState.brandEl, theme);
    }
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
  applyOverlayTheme(host, brandEl, theme);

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
    brandEl,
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

export function moveAgentCursor(
  action: 'click' | 'focus' | 'hover',
  rawX: number,
  rawY: number,
  theme?: OverlayThemeOptions,
  options?: { instant?: boolean }
): number {
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
    return 0;
  }
  const state = mountOverlay(false, theme);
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

  if (options?.instant) {
    state.visible = true;
    state.cursorEl.classList.add('en-cursor--visible');
    finalizeArrival();
    return 0;
  }

  if (reducedMotion || distance < 3) {
    finalizeArrival();
    return action === 'click' ? 50 : 30;
  }

  // Snappy, readable glide: easy for the eye to follow without sluggish click latency.
  const durationMs = Math.round(
    Math.min(260, Math.max(140, distance * 0.24))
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
  return durationMs + (action === 'click' ? 35 : 15);
}

export function unmountOverlay(): void {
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
