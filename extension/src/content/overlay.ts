import { t } from '../i18n';
import type { ExtensionRuntimeMessage } from '../shared/messages';

const OVERLAY_ROOT_ID = 'antigravity-browser-overlay-root';
const GUARD_PROP = '__antigravityOverlayRegistered';

interface OverlayState {
  host: HTMLDivElement;
  labelElement: HTMLSpanElement;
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
      --ease-breath: cubic-bezier(0.45, 0, 0.55, 1);
      --elevated: #ffffff;
      --ink-blue: oklch(0.54 0.18 262);
      --tonal: rgba(22, 24, 27, 0.06);
      --tonal-hover: rgba(22, 24, 27, 0.12);
      --critical: oklch(0.52 0.20 27);
      --shadow-cap: 0 6px 28px rgba(16, 24, 40, 0.09), 0 1px 3px rgba(16, 24, 40, 0.05);
      --lit: linear-gradient(
        90deg,
        oklch(0.62 0.19 262 / 0) 0%,
        oklch(0.62 0.19 262) 22%,
        oklch(0.76 0.15 238) 50%,
        oklch(0.62 0.19 262) 78%,
        oklch(0.62 0.19 262 / 0) 100%
      );
      --glow-opacity: 0.55;
      --glow-blend: normal;
      font-family: var(--en-font);
    }

    @media (prefers-color-scheme: dark) {
      :host {
        --elevated: #17181c;
        --ink-blue: oklch(0.86 0.10 225);
        --tonal: rgba(255, 255, 255, 0.09);
        --tonal-hover: rgba(255, 255, 255, 0.16);
        --critical: oklch(0.74 0.15 22);
        --shadow-cap: inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 10px 32px rgba(0, 0, 0, 0.55);
        --glow-opacity: 0.9;
        --glow-blend: plus-lighter;
      }
    }

    .en-frame {
      position: fixed;
      inset: 0;
      box-sizing: border-box;
      border: 1.5px solid oklch(0.62 0.19 262 / 0.55);
      pointer-events: none;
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
    }

    .en-lit__glow {
      position: absolute;
      inset: -24px;
      pointer-events: none;
      -webkit-mask: linear-gradient(to bottom, transparent 40%, #000 72%);
      mask: linear-gradient(to bottom, transparent 40%, #000 72%);
    }

    .en-lit__glow i {
      position: absolute;
      inset: 26px 10px 20px;
      border-radius: 999px;
      background: var(--lit);
      background-size: 100% 100%;
      filter: blur(10px);
      opacity: var(--glow-opacity);
      mix-blend-mode: var(--glow-blend);
      animation: en-lit 9s var(--ease-breath) infinite alternate;
    }

    .en-capsule {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 10px;
      height: 44px;
      padding: 0 6px 0 16px;
      border-radius: 999px;
      background: var(--elevated);
      color: var(--ink-blue);
      box-shadow: var(--shadow-cap);
      font-size: 14px;
      font-weight: 500;
      white-space: nowrap;
    }

    .en-capsule::before {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: inherit;
      padding: 1.5px;
      background: var(--lit);
      background-size: 100% 100%;
      pointer-events: none;
      animation: en-lit 9s var(--ease-breath) infinite alternate;
      -webkit-mask:
        linear-gradient(to bottom, transparent 30%, #000 75%),
        linear-gradient(#000 0 0) content-box,
        linear-gradient(#000 0 0);
      -webkit-mask-composite: source-in, xor;
      mask:
        linear-gradient(to bottom, transparent 30%, #000 75%),
        linear-gradient(#000 0 0) content-box,
        linear-gradient(#000 0 0);
      mask-composite: intersect, exclude;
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

    @keyframes en-lit {
      from {
        background-position: 0% 0;
      }
      to {
        background-position: 100% 0;
      }
    }

    @media (prefers-reduced-motion: reduce) {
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
  rect.setAttribute('x', '4');
  rect.setAttribute('y', '4');
  rect.setAttribute('width', '16');
  rect.setAttribute('height', '16');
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

  capsule.append(labelElement, stopButton);
  lit.append(glow, capsule);
  dock.appendChild(lit);
  shadow.append(style, frame, dock);

  (document.documentElement || document.body).appendChild(host);
  overlayState = { host, labelElement };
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
  return candidate.type === 'OVERLAY_SHOW' || candidate.type === 'OVERLAY_HIDE';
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
    }
  });
}
