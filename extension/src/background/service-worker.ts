import type {
  ExtensionActionResponse,
  ExtensionRuntimeMessage,
  ExtensionStatus,
} from '../shared/messages';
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

const activeSidePanelPorts = new Set<chrome.runtime.Port>();
let sidePanelCloseTimer: ReturnType<typeof setTimeout> | null = null;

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
    case 'OVERLAY_SHOW':
    case 'OVERLAY_HIDE':
    case 'OVERLAY_ACTION':
      return true;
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
  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (activeTab?.id !== undefined) {
    await ensureAntigravityTabGroup(activeTab.id);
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
        }
      });
    }, SIDE_PANEL_CLOSE_DEBOUNCE_MS);
  });
});

chrome.runtime.onMessage.addListener((rawMessage, _sender, sendResponse) => {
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
