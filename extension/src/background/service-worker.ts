import { t } from '../i18n';
import type {
  ExtensionActionResponse,
  ExtensionRuntimeMessage,
  ExtensionStatus,
  RegionCaptureRect,
  SidePanelPortMessage,
} from '../shared/messages';
import { isUrlAllowed } from '../shared/url-guard';
import {
  connectToBridge,
  getBridgeConnectionState,
  notifyUserTakeover,
  pairWithCode,
  refreshPairingState,
  unpairBridge,
} from './bridge-client';
import {
  emergencyStopAll,
  registerCdpListeners,
  releaseTabControl,
} from './cdp-controller';
import {
  ensureAntigravityTabGroup,
  findAntigravityGroup,
  unshareAllTabs,
  unshareTab,
} from './tab-group';

const WATCHDOG_ALARM_NAME = 'antigravity-bridge-watchdog';
const SIDE_PANEL_PORT_NAME = 'antigravity-sidepanel';
const SIDE_PANEL_CLOSE_DEBOUNCE_MS = 120;
const MAX_SELECTION_CHARS = 8000;
const MAX_CAPTURE_EDGE = 1600;

const activeSidePanelPorts = new Set<chrome.runtime.Port>();
const trackedSelectionTabIds = new Set<number>();
let sidePanelCloseTimer: ReturnType<typeof setTimeout> | null = null;

function broadcastToSidePanelPorts(message: SidePanelPortMessage): void {
  for (const port of activeSidePanelPorts) {
    try {
      port.postMessage(message);
    } catch {
      // Ignore disconnected ports; cleanup runs on onDisconnect.
    }
  }
}

async function queryActiveTab(): Promise<chrome.tabs.Tab | null> {
  const normalFocused = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
    windowType: 'normal',
  });
  if (normalFocused[0]) {
    return normalFocused[0];
  }
  const lastFocused = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });
  if (lastFocused[0]) {
    return lastFocused[0];
  }
  const currentWindow = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  return currentWindow[0] ?? null;
}

async function syncSelectionTrackingForActiveTab(): Promise<void> {
  if (activeSidePanelPorts.size === 0) {
    return;
  }
  const activeTab = await queryActiveTab();
  if (!activeTab?.id || !isUrlAllowed(activeTab.url ?? '').allowed) {
    broadcastToSidePanelPorts({ type: 'TEXT_SELECTION_UPDATED', selection: null });
    return;
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: activeTab.id },
      files: ['content-overlay.js'],
    });
    trackedSelectionTabIds.add(activeTab.id);
    await chrome.tabs.sendMessage(activeTab.id, {
      type: 'OVERLAY_ENABLE_SELECTION_TRACKING',
      enabled: true,
    });
  } catch {
    broadcastToSidePanelPorts({ type: 'TEXT_SELECTION_UPDATED', selection: null });
  }
}

async function disableAllSelectionTracking(): Promise<void> {
  const tabIds = [...trackedSelectionTabIds];
  trackedSelectionTabIds.clear();
  await Promise.all(
    tabIds.map(async (tabId) => {
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'OVERLAY_ENABLE_SELECTION_TRACKING',
          enabled: false,
        });
      } catch {
        // Ignore closed or restricted tabs.
      }
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'OVERLAY_CANCEL_REGION_CAPTURE',
        });
      } catch {
        // Ignore closed or restricted tabs.
      }
    })
  );
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 8192;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function cropCapturedTabImage(
  fullDataUrl: string,
  rect: RegionCaptureRect
): Promise<{ dataUrl: string; width: number; height: number }> {
  const response = await fetch(fullDataUrl);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);

  try {
    const fallbackDpr =
      typeof rect.dpr === 'number' && Number.isFinite(rect.dpr) && rect.dpr > 0
        ? rect.dpr
        : 1;
    const scaleX =
      rect.viewportWidth > 0 ? bitmap.width / rect.viewportWidth : fallbackDpr;
    const scaleY =
      rect.viewportHeight > 0 ? bitmap.height / rect.viewportHeight : fallbackDpr;

    const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(rect.x * scaleX)));
    const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(rect.y * scaleY)));
    const sw = Math.max(
      1,
      Math.min(bitmap.width - sx, Math.round(rect.width * scaleX))
    );
    const sh = Math.max(
      1,
      Math.min(bitmap.height - sy, Math.round(rect.height * scaleY))
    );

    const maxEdge = Math.max(sw, sh);
    const ratio = maxEdge > MAX_CAPTURE_EDGE ? MAX_CAPTURE_EDGE / maxEdge : 1;
    const outW = Math.max(1, Math.round(sw * ratio));
    const outH = Math.max(1, Math.round(sh * ratio));

    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize 2D OffscreenCanvas context.');
    }
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);

    const pngBlob = await canvas.convertToBlob({ type: 'image/png' });
    const bytes = new Uint8Array(await pngBlob.arrayBuffer());
    return {
      dataUrl: `data:image/png;base64,${uint8ToBase64(bytes)}`,
      width: outW,
      height: outH,
    };
  } finally {
    bitmap.close();
  }
}

async function hasOpenSidePanelContext(): Promise<boolean> {
  const runtimeWithContexts = chrome.runtime as typeof chrome.runtime & {
    getContexts?: (filter: { contextTypes?: string[] }) => Promise<unknown[]>;
  };
  if (typeof runtimeWithContexts.getContexts === 'function') {
    try {
      const contexts = await runtimeWithContexts.getContexts({
        contextTypes: ['SIDE_PANEL'],
      });
      return Array.isArray(contexts) && contexts.length > 0;
    } catch {
      // Fall back to tracked port count if getContexts fails.
    }
  }
  return activeSidePanelPorts.size > 0;
}

function enableSidePanelOnActionClick(): void {
  void chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
}

function ensureWatchdogAlarm(): void {
  chrome.alarms.get(WATCHDOG_ALARM_NAME, (existing) => {
    if (!existing) {
      void chrome.alarms.create(WATCHDOG_ALARM_NAME, { periodInMinutes: 1 });
    }
  });
}

enableSidePanelOnActionClick();
registerCdpListeners();
ensureWatchdogAlarm();
void refreshPairingState().then(() => connectToBridge());

function isRuntimeMessage(value: unknown): value is ExtensionRuntimeMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as { type?: unknown; code?: unknown; tabId?: unknown };
  switch (candidate.type) {
    case 'GET_STATUS':
    case 'SHARE_ACTIVE_TAB':
    case 'UNSHARE_ALL_TABS':
    case 'OPEN_SIDE_PANEL':
    case 'EMERGENCY_STOP':
    case 'UNPAIR':
    case 'RECONNECT_BRIDGE':
    case 'START_REGION_CAPTURE':
    case 'CANCEL_REGION_CAPTURE':
    case 'OVERLAY_SHOW':
    case 'OVERLAY_HIDE':
    case 'OVERLAY_ACTION':
    case 'OVERLAY_START_REGION_CAPTURE':
    case 'OVERLAY_CANCEL_REGION_CAPTURE':
    case 'OVERLAY_ENABLE_SELECTION_TRACKING':
    case 'REGION_CAPTURE_CANCELLED':
      return true;
    case 'PAGE_SELECTION_CHANGED':
      return typeof (candidate as { text?: unknown }).text === 'string';
    case 'REGION_CAPTURE_SELECTED': {
      const rect = (candidate as { rect?: Record<string, unknown> }).rect;
      return (
        typeof rect === 'object' &&
        rect !== null &&
        typeof rect.x === 'number' &&
        typeof rect.y === 'number' &&
        typeof rect.width === 'number' &&
        typeof rect.height === 'number'
      );
    }
    case 'UNSHARE_TAB':
      return candidate.tabId === undefined || typeof candidate.tabId === 'number';
    case 'PAIR_WITH_CODE':
      return typeof candidate.code === 'string';
    default:
      return false;
  }
}

export async function getExtensionStatus(): Promise<ExtensionStatus> {
  await refreshPairingState();
  let bridge = getBridgeConnectionState();
  if (bridge.paired && !bridge.bridgeConnected) {
    await connectToBridge();
    bridge = getBridgeConnectionState();
  }
  const [group, activeTabs] = await Promise.all([
    findAntigravityGroup(),
    chrome.tabs.query({ active: true, currentWindow: true }),
  ]);

  const sharedTabsRaw = group
    ? await chrome.tabs.query({ groupId: group.id })
    : [];
  const sharedTabs = sharedTabsRaw
    .filter((tab): tab is chrome.tabs.Tab & { id: number } => typeof tab.id === 'number')
    .map((tab) => ({
      id: tab.id,
      title: tab.title?.trim() || 'Untitled tab',
      url: tab.url ?? '',
    }));
  const activeTab = activeTabs[0];
  const activeTabShared = Boolean(
    activeTab && group && activeTab.groupId === group.id
  );

  return {
    bridgeConnected: bridge.bridgeConnected,
    paired: bridge.paired,
    sharedTabCount: sharedTabs.length,
    activeTabShared,
    sharedTabs,
    groupId: group ? group.id : null,
    activeAction: bridge.activeAction,
  };
}

async function handleShareActiveTab(): Promise<ExtensionStatus> {
  const activeTab = await queryActiveTab();
  if (activeTab?.id !== undefined) {
    await ensureAntigravityTabGroup(activeTab.id);
    void syncSelectionTrackingForActiveTab();
  }
  return getExtensionStatus();
}

async function handleUnshareTab(tabId?: number): Promise<ExtensionStatus> {
  let targetTabId = tabId;
  if (targetTabId === undefined) {
    const [activeTab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    targetTabId = activeTab?.id;
  }
  if (targetTabId !== undefined) {
    await releaseTabControl(targetTabId);
    await unshareTab(targetTabId);
  }
  return getExtensionStatus();
}

async function handleUnshareAllTabs(): Promise<ExtensionStatus> {
  const ungroupedIds = await unshareAllTabs();
  await Promise.all(ungroupedIds.map((id) => releaseTabControl(id)));
  return getExtensionStatus();
}

async function handleEmergencyStop(): Promise<ExtensionStatus> {
  await emergencyStopAll();
  notifyUserTakeover();
  return getExtensionStatus();
}

async function handleOpenSidePanel(): Promise<ExtensionStatus> {
  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (activeTab?.windowId !== undefined) {
    await chrome.sidePanel.open({ windowId: activeTab.windowId });
  }
  return getExtensionStatus();
}

async function handleStartRegionCapture(): Promise<ExtensionActionResponse> {
  const activeTab = await queryActiveTab();
  if (!activeTab?.id || !isUrlAllowed(activeTab.url ?? '').allowed) {
    const error = t('sidePanel.captureFailed');
    broadcastToSidePanelPorts({
      type: 'REGION_CAPTURE_STATE',
      active: false,
      error,
    });
    return { ok: false, error };
  }

  try {
    await ensureAntigravityTabGroup(activeTab.id);
    await chrome.scripting.executeScript({
      target: { tabId: activeTab.id },
      files: ['content-overlay.js'],
    });
    trackedSelectionTabIds.add(activeTab.id);
    await chrome.tabs.sendMessage(activeTab.id, {
      type: 'OVERLAY_START_REGION_CAPTURE',
    });
    broadcastToSidePanelPorts({ type: 'REGION_CAPTURE_STATE', active: true });
    return { ok: true, status: await getExtensionStatus() };
  } catch (err) {
    const error = err instanceof Error ? err.message : t('sidePanel.captureFailed');
    broadcastToSidePanelPorts({
      type: 'REGION_CAPTURE_STATE',
      active: false,
      error,
    });
    return { ok: false, error };
  }
}

async function handleCancelRegionCapture(): Promise<ExtensionActionResponse> {
  const activeTab = await queryActiveTab();
  if (activeTab?.id !== undefined) {
    try {
      await chrome.tabs.sendMessage(activeTab.id, {
        type: 'OVERLAY_CANCEL_REGION_CAPTURE',
      });
    } catch {
      // Ignore if tab cannot receive runtime messages.
    }
  }
  broadcastToSidePanelPorts({ type: 'REGION_CAPTURE_STATE', active: false });
  return { ok: true };
}

chrome.tabs.onActivated.addListener(() => {
  if (activeSidePanelPorts.size > 0) {
    void syncSelectionTrackingForActiveTab();
  }
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (
    activeSidePanelPorts.size > 0 &&
    tab.active &&
    changeInfo.status === 'complete'
  ) {
    void syncSelectionTrackingForActiveTab();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  trackedSelectionTabIds.delete(tabId);
});

chrome.windows?.onFocusChanged?.addListener((windowId) => {
  if (
    activeSidePanelPorts.size > 0 &&
    windowId !== chrome.windows.WINDOW_ID_NONE
  ) {
    void syncSelectionTrackingForActiveTab();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  enableSidePanelOnActionClick();
  ensureWatchdogAlarm();
  void connectToBridge();
});

chrome.runtime.onStartup.addListener(() => {
  enableSidePanelOnActionClick();
  ensureWatchdogAlarm();
  void connectToBridge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCHDOG_ALARM_NAME) {
    void connectToBridge();
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== SIDE_PANEL_PORT_NAME) {
    return;
  }
  activeSidePanelPorts.add(port);
  if (sidePanelCloseTimer !== null) {
    clearTimeout(sidePanelCloseTimer);
    sidePanelCloseTimer = null;
  }
  void syncSelectionTrackingForActiveTab();
  port.onDisconnect.addListener(() => {
    activeSidePanelPorts.delete(port);
    if (activeSidePanelPorts.size > 0) {
      return;
    }
    if (sidePanelCloseTimer !== null) {
      clearTimeout(sidePanelCloseTimer);
    }
    sidePanelCloseTimer = setTimeout(() => {
      sidePanelCloseTimer = null;
      if (activeSidePanelPorts.size > 0) {
        return;
      }
      void hasOpenSidePanelContext().then((stillOpen) => {
        if (!stillOpen && activeSidePanelPorts.size === 0) {
          void handleUnshareAllTabs();
          void disableAllSelectionTracking();
        }
      });
    }, SIDE_PANEL_CLOSE_DEBOUNCE_MS);
  });
});

chrome.runtime.onMessage.addListener((rawMessage, sender, sendResponse) => {
  if (!isRuntimeMessage(rawMessage)) {
    return false;
  }

  const run = async (): Promise<ExtensionActionResponse> => {
    switch (rawMessage.type) {
      case 'GET_STATUS':
        return { ok: true, status: await getExtensionStatus() };
      case 'SHARE_ACTIVE_TAB':
        return { ok: true, status: await handleShareActiveTab() };
      case 'UNSHARE_TAB':
        return { ok: true, status: await handleUnshareTab(rawMessage.tabId) };
      case 'UNSHARE_ALL_TABS':
        return { ok: true, status: await handleUnshareAllTabs() };
      case 'OPEN_SIDE_PANEL':
        return { ok: true, status: await handleOpenSidePanel() };
      case 'EMERGENCY_STOP':
        return { ok: true, status: await handleEmergencyStop() };
      case 'PAIR_WITH_CODE':
        await pairWithCode(rawMessage.code);
        return { ok: true, status: await getExtensionStatus() };
      case 'UNPAIR':
        await unpairBridge();
        return { ok: true, status: await getExtensionStatus() };
      case 'RECONNECT_BRIDGE':
        await connectToBridge();
        return { ok: true, status: await getExtensionStatus() };
      case 'START_REGION_CAPTURE':
        return handleStartRegionCapture();
      case 'CANCEL_REGION_CAPTURE':
        return handleCancelRegionCapture();
      case 'PAGE_SELECTION_CHANGED': {
        const senderTab = sender.tab;
        if (!senderTab?.id || !senderTab.active) {
          return { ok: true };
        }
        const pageUrl = senderTab.url || rawMessage.url || '';
        if (!isUrlAllowed(pageUrl).allowed) {
          broadcastToSidePanelPorts({
            type: 'TEXT_SELECTION_UPDATED',
            selection: null,
          });
          return { ok: true };
        }
        const text = rawMessage.text.trim().slice(0, MAX_SELECTION_CHARS);
        broadcastToSidePanelPorts({
          type: 'TEXT_SELECTION_UPDATED',
          selection: text
            ? {
                text,
                url: pageUrl,
                title: (senderTab.title || rawMessage.title || '').trim(),
                tabId: senderTab.id,
              }
            : null,
        });
        return { ok: true };
      }
      case 'REGION_CAPTURE_CANCELLED':
        broadcastToSidePanelPorts({
          type: 'REGION_CAPTURE_STATE',
          active: false,
        });
        return { ok: true };
      case 'REGION_CAPTURE_SELECTED': {
        const senderTab = sender.tab;
        if (!senderTab?.id || senderTab.windowId === undefined) {
          broadcastToSidePanelPorts({
            type: 'REGION_CAPTURE_STATE',
            active: false,
            error: t('sidePanel.captureFailed'),
          });
          return { ok: false, error: t('sidePanel.captureFailed') };
        }
        const pageUrl = senderTab.url || rawMessage.url || '';
        if (!isUrlAllowed(pageUrl).allowed) {
          const error = t('sidePanel.captureFailed');
          broadcastToSidePanelPorts({
            type: 'REGION_CAPTURE_STATE',
            active: false,
            error,
          });
          return { ok: false, error };
        }
        try {
          const fullDataUrl = await chrome.tabs.captureVisibleTab(
            senderTab.windowId,
            { format: 'png' }
          );
          const cropped = await cropCapturedTabImage(fullDataUrl, rawMessage.rect);
          const captureId = `capture-${Date.now()}-${Math.random()
            .toString(36)
            .slice(2, 7)}`;
          broadcastToSidePanelPorts({
            type: 'REGION_CAPTURE_READY',
            capture: {
              id: captureId,
              dataUrl: cropped.dataUrl,
              width: cropped.width,
              height: cropped.height,
              url: pageUrl,
              title: (senderTab.title || rawMessage.title || '').trim(),
            },
          });
          broadcastToSidePanelPorts({
            type: 'REGION_CAPTURE_STATE',
            active: false,
          });
          return { ok: true };
        } catch (err) {
          const error =
            err instanceof Error ? err.message : t('sidePanel.captureFailed');
          broadcastToSidePanelPorts({
            type: 'REGION_CAPTURE_STATE',
            active: false,
            error,
          });
          return { ok: false, error };
        }
      }
      default:
        return { ok: true };
    }
  };

  void run()
    .then(sendResponse)
    .catch((err: unknown) => {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });

  return true;
});
