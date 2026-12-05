import { t } from '../i18n';
import type { ExtensionRuntimeMessage } from '../shared/messages';

const OVERLAY_ROOT_ID = 'antigravity-browser-overlay-root';
const GUARD_PROP = '__antigravityOverlayRegistered';

interface OverlayState {
  host: HTMLDivElement;
  shadow: ShadowRoot;
  labelElement: HTMLSpanElement;
}

let overlayState: OverlayState | null = null;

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
    candidate.type === 'OVERLAY_ACTION'
  );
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
    }
  });
}
