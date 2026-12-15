import type { ExtensionRuntimeMessage } from '../shared/messages';
import {
  showAccessRequestBanner,
  unmountAccessRequestBanner,
} from './access-banner';
import {
  mountOverlay,
  moveAgentCursor,
  unmountOverlay,
} from './cursor-overlay';
import {
  startRegionCapture,
  unmountRegionCapture,
} from './region-capture';
import { setSelectionTrackingEnabled } from './selection-tracker';

const GUARD_PROP = '__antigravityOverlayRegistered';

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

const globalRecord = globalThis as Record<string, unknown>;
if (!globalRecord[GUARD_PROP]) {
  globalRecord[GUARD_PROP] = true;
  chrome.runtime.onMessage.addListener((rawMessage, _sender, sendResponse) => {
    if (!isOverlayMessage(rawMessage)) {
      return;
    }

    if (rawMessage.type === 'OVERLAY_SHOW') {
      mountOverlay(true, {
        color: rawMessage.color,
        agentLabel: rawMessage.agentLabel,
      });
      sendResponse({ ok: true });
      return false;
    } else if (rawMessage.type === 'OVERLAY_HIDE') {
      unmountOverlay();
      sendResponse({ ok: true });
      return false;
    } else if (rawMessage.type === 'OVERLAY_ACTION') {
      const durationMs = moveAgentCursor(
        rawMessage.action,
        rawMessage.x,
        rawMessage.y,
        {
          color: rawMessage.color,
          agentLabel: rawMessage.agentLabel,
        },
        { instant: Boolean(rawMessage.instant) }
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
      showAccessRequestBanner(rawMessage.requestId, rawMessage.reason, {
        agentLabel: rawMessage.agentLabel,
        color: rawMessage.color,
      });
    } else if (rawMessage.type === 'OVERLAY_HIDE_ACCESS_REQUEST') {
      unmountAccessRequestBanner(rawMessage.requestId);
    }
  });
}
