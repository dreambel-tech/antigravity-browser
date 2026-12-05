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
import { emergencyStopAll, registerCdpListeners } from './cdp-controller';
import { ensureAntigravityTabGroup, findAntigravityGroup } from './tab-group';

const WATCHDOG_ALARM_NAME = 'antigravity-bridge-watchdog';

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
  const candidate = value as { type?: unknown; code?: unknown };
  switch (candidate.type) {
    case 'GET_STATUS':
    case 'SHARE_ACTIVE_TAB':
    case 'OPEN_SIDE_PANEL':
    case 'EMERGENCY_STOP':
    case 'UNPAIR':
    case 'RECONNECT_BRIDGE':
    case 'OVERLAY_SHOW':
    case 'OVERLAY_HIDE':
      return true;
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
