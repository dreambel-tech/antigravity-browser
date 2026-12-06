import { t } from '../i18n';
import { safeSendRuntimeMessage } from './runtime';

const REGION_CAPTURE_ROOT_ID = 'antigravity-region-capture-root';

interface RegionCaptureState {
  host: HTMLDivElement;
  shadow: ShadowRoot;
  cleanup: () => void;
}

let regionCaptureState: RegionCaptureState | null = null;

export function isRegionCaptureActive(): boolean {
  return Boolean(regionCaptureState);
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

export function unmountRegionCapture(): void {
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

export function startRegionCapture(): void {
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
