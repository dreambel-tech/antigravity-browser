import { t } from '../i18n';
import type {
  AgentTabGroupColor,
  ExtensionActionResponse,
  ExtensionRuntimeMessage,
  ExtensionStatus,
  PendingAccessRequest,
  RegionCaptureRect,
  SidePanelPortMessage,
  ToolSessionContext,
  WindowConfirmationPayload,
} from '../shared/messages';
import { isUrlAllowed } from '../shared/url-guard';
import {
  clearActiveActionsForSession,
  connectToBridge,
  getBridgeConnectionState,
  notifyManagedGroupsSync,
  notifyTabClosed,
  notifyTabsUnshared,
  notifyUserTakeover,
  pairWithCode,
  refreshPairingState,
  setActiveActionListener,
  unpairBridge,
} from './bridge-client';
import {
  BrowserControlError,
  type TargetWindowResolution,
  emergencyStopAll,
  registerCdpListeners,
  releaseTabControl,
  setAccessRequestHandler,
  setTabTakeoverListener,
  setTargetWindowResolver,
  stopSessionControl,
} from './cdp-controller';
import {
  applyGroupMutePolicy,
  clearManagedGroup,
  clearTabOwner,
  ensureAntigravityTabGroup,
  findAntigravityGroups,
  getAgentTabGroupPrefixPolicy,
  getAntigravitySharedTabs,
  getCollapseNewGroups,
  getManagedGroupMeta,
  getMuteGroupTabs,
  getSessionTabIds,
  getTabGroupFormat,
  getTabGroupPrefix,
  getTabOwner,
  isManagedTabGroupTitle,
  isTabInAntigravityGroup,
  normalizeAgentTabGroupPrefixPolicy,
  normalizeCollapseNewGroups,
  normalizeMuteGroupTabs,
  normalizeTabGroupFormat,
  normalizeTabGroupPrefix,
  restoreTabMuteIfExtensionMuted,
  setAgentTabGroupPrefixPolicy,
  setCollapseNewGroups,
  setMuteGroupTabs,
  setTabGroupFormat,
  setTabGroupPrefix,
  syncManagedGroupColor,
  unshareAllTabs,
  unshareTab,
} from './tab-group';
import {
  type WindowCandidateSummary,
  buildWindowCandidateSummaries,
  decideAccessRequestWindowStrategy,
  decideOpenTabWindowStrategy,
} from './window-selection';

const WATCHDOG_ALARM_NAME = 'antigravity-bridge-watchdog';
const SIDE_PANEL_PORT_NAME = 'antigravity-sidepanel';
const SIDE_PANEL_CLOSE_DEBOUNCE_MS = 120;
const WINDOW_CONFIRM_TIMEOUT_MS = 120_000;
const MAX_SELECTION_CHARS = 8000;
const MAX_CAPTURE_EDGE = 1600;

const activeSidePanelPorts = new Set<chrome.runtime.Port>();
const trackedSelectionTabIds = new Set<number>();
let sidePanelCloseTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSidePanelNewConversationUntil = 0;

interface PendingAccessState {
  requestId: string;
  tabId: number;
  reason: string | null;
  tabTitle: string;
  tabOrigin: string;
  requestedAt: string;
  sessionKey: string | null;
  agentLabel: string | null;
  agentColor: AgentTabGroupColor;
  resolve: (decision: { approved: boolean; reason?: string }) => void;
}

interface PendingWindowConfirmationEntry {
  candidate: WindowCandidateSummary;
  payload: WindowConfirmationPayload;
  confirmTabId: number | null;
}

interface PendingWindowConfirmationState {
  requestId: string;
  mode: 'open_tab' | 'request_access';
  entriesByWindowId: Map<number, PendingWindowConfirmationEntry>;
  confirmTabIds: Set<number>;
  resolve: (decision: {
    approved: boolean;
    windowId?: number;
    reason?: string;
  }) => void;
}

const pendingAccessStates = new Map<string, PendingAccessState>();
const pendingWindowConfirmations = new Map<string, PendingWindowConfirmationState>();

function toPendingAccessRequest(
  state: PendingAccessState | null | undefined
): PendingAccessRequest | null {
  if (!state) return null;
  return {
    requestId: state.requestId,
    reason: state.reason,
    tabTitle: state.tabTitle,
    tabOrigin: state.tabOrigin,
    requestedAt: state.requestedAt,
    sessionKey: state.sessionKey,
    agentLabel: state.agentLabel,
    agentColor: state.agentColor,
  };
}

function getPendingAccessRequestsList(): PendingAccessRequest[] {
  return [...pendingAccessStates.values()]
    .map((entry) => toPendingAccessRequest(entry))
    .filter((entry): entry is PendingAccessRequest => entry !== null);
}

function broadcastPendingAccessRequests(): void {
  const requests = getPendingAccessRequestsList();
  broadcastToSidePanelPorts({
    type: 'ACCESS_REQUEST_UPDATED',
    request: requests[0] ?? null,
    requests,
  });
}

function setAccessBadge(active: boolean): void {
  try {
    void chrome.action?.setBadgeText?.({ text: active ? '!' : '' });
    if (active) {
      void chrome.action?.setBadgeBackgroundColor?.({ color: '#2563eb' });
    }
  } catch {
    // Ignore badge API errors on browsers that restrict action badges.
  }
}

function syncAccessBadge(): void {
  setAccessBadge(
    pendingAccessStates.size > 0 || pendingWindowConfirmations.size > 0
  );
}

function resolvePendingAccess(
  requestId: string,
  approved: boolean,
  reasonCode?: string
): boolean {
  const target = pendingAccessStates.get(requestId);
  if (!target) {
    return false;
  }
  target.resolve({ approved, reason: reasonCode });
  return true;
}

function resolvePendingWindowConfirmation(
  requestId: string,
  windowId: number,
  approved: boolean,
  reasonCode?: string
): boolean {
  const target = pendingWindowConfirmations.get(requestId);
  if (!target) {
    return false;
  }
  const entry = target.entriesByWindowId.get(windowId);
  if (!entry) {
    return false;
  }
  if (
    approved &&
    entry.payload.mode === 'request_access' &&
    !entry.payload.targetTabShareable
  ) {
    return false;
  }
  if (approved) {
    pendingSidePanelNewConversationUntil = Date.now() + 8_000;
    if (activeSidePanelPorts.size > 0) {
      broadcastToSidePanelPorts({ type: 'START_NEW_CONVERSATION' });
    }
  }
  target.resolve({
    approved,
    windowId: approved ? windowId : undefined,
    reason: reasonCode,
  });
  return true;
}

async function collectNormalWindowCandidates(
  sessionKey?: string | null
): Promise<WindowCandidateSummary[]> {
  const [windows, groups] = await Promise.all([
    chrome.windows.getAll({ windowTypes: ['normal'], populate: true }),
    findAntigravityGroups(undefined, sessionKey),
  ]);
  return buildWindowCandidateSummaries(windows, groups, isUrlAllowed);
}

async function promptForWindowConfirmation(
  options: {
    mode: 'open_tab' | 'request_access';
    candidates: WindowCandidateSummary[];
    targetUrl: string | null;
    targetOrigin: string | null;
    reason: string | null;
    timeoutMs: number;
    session?: ToolSessionContext | null;
  },
  signal: AbortSignal
): Promise<{ approved: boolean; windowId?: number; reason?: string }> {
  const requestId = crypto.randomUUID();
  const requestedAt = new Date().toISOString();
  const entriesByWindowId = new Map<number, PendingWindowConfirmationEntry>();
  const confirmTabIds = new Set<number>();
  const agentLabel =
    options.session && !options.session.isSoloDefault
      ? options.session.label ?? null
      : null;
  const agentColor: AgentTabGroupColor =
    options.session && !options.session.isSoloDefault
      ? options.session.color
      : 'blue';

  options.candidates.forEach((candidate, index) => {
    const payload: WindowConfirmationPayload = {
      requestId,
      mode: options.mode,
      windowId: candidate.windowId,
      windowIndex: index + 1,
      windowCount: options.candidates.length,
      targetUrl: options.mode === 'open_tab' ? options.targetUrl : null,
      targetOrigin:
        options.mode === 'open_tab'
          ? options.targetOrigin
          : candidate.activeTabOrigin,
      targetTabTitle:
        options.mode === 'request_access' ? candidate.activeTabTitle : null,
      targetTabShareable:
        options.mode === 'open_tab' ? true : candidate.activeTabShareable,
      targetTabAlreadyShared:
        options.mode === 'request_access'
          ? candidate.activeTabAlreadyShared
          : false,
      reason: options.reason,
      hasAntigravityGroup: candidate.hasAntigravityGroup,
      sharedTabCount: candidate.sharedTabCount,
      requestedAt,
      agentLabel,
      agentColor,
    };
    entriesByWindowId.set(candidate.windowId, {
      candidate,
      payload,
      confirmTabId: null,
    });
  });

  return new Promise<{ approved: boolean; windowId?: number; reason?: string }>(
    (resolve) => {
      let settled = false;
      let tabsCreationFinished = false;

      const finish = (result: {
        approved: boolean;
        windowId?: number;
        reason?: string;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onRemoved.removeListener(onTabRemoved);
        chrome.windows.onRemoved.removeListener(onWindowRemoved);
        signal.removeEventListener('abort', onAbort);
        pendingWindowConfirmations.delete(requestId);
        syncAccessBadge();

        const tabsToClose = [...confirmTabIds];
        confirmTabIds.clear();
        void Promise.all(
          tabsToClose.map((tabId) => chrome.tabs.remove(tabId).catch(() => {}))
        ).finally(() => {
          resolve(result);
        });
      };

      const onTabRemoved = (removedTabId: number) => {
        if (!confirmTabIds.has(removedTabId)) {
          return;
        }
        confirmTabIds.delete(removedTabId);
        for (const entry of entriesByWindowId.values()) {
          if (entry.confirmTabId === removedTabId) {
            entry.confirmTabId = null;
          }
        }
        if (tabsCreationFinished && confirmTabIds.size === 0) {
          finish({ approved: false, reason: 'USER_DENIED' });
        }
      };

      const onWindowRemoved = (removedWindowId: number) => {
        const entry = entriesByWindowId.get(removedWindowId);
        if (!entry) {
          return;
        }
        if (entry.confirmTabId !== null) {
          confirmTabIds.delete(entry.confirmTabId);
          entry.confirmTabId = null;
        }
        entriesByWindowId.delete(removedWindowId);
        if (tabsCreationFinished && confirmTabIds.size === 0) {
          finish({ approved: false, reason: 'USER_DENIED' });
        }
      };

      const onAbort = () => {
        const abortReason =
          typeof signal.reason === 'string' && signal.reason.length > 0
            ? signal.reason
            : 'USER_TAKEOVER';
        finish({ approved: false, reason: abortReason });
      };

      const timer = setTimeout(() => {
        finish({ approved: false, reason: 'TIMEOUT' });
      }, options.timeoutMs);

      pendingWindowConfirmations.set(requestId, {
        requestId,
        mode: options.mode,
        entriesByWindowId,
        confirmTabIds,
        resolve: finish,
      });

      chrome.tabs.onRemoved.addListener(onTabRemoved);
      chrome.windows.onRemoved.addListener(onWindowRemoved);
      signal.addEventListener('abort', onAbort, { once: true });
      syncAccessBadge();

      if (signal.aborted) {
        const abortReason =
          typeof signal.reason === 'string' && signal.reason.length > 0
            ? signal.reason
            : 'USER_TAKEOVER';
        finish({ approved: false, reason: abortReason });
        return;
      }

      void Promise.all(
        options.candidates.map(async (candidate) => {
          const confirmUrl = chrome.runtime.getURL(
            `confirm.html?requestId=${encodeURIComponent(requestId)}&windowId=${candidate.windowId}`
          );
          try {
            const created = await chrome.tabs.create({
              windowId: candidate.windowId,
              url: confirmUrl,
              active: true,
            });
            if (created.id === undefined) {
              return;
            }
            if (settled) {
              void chrome.tabs.remove(created.id).catch(() => {});
              return;
            }
            confirmTabIds.add(created.id);
            const entry = entriesByWindowId.get(candidate.windowId);
            if (entry) {
              entry.confirmTabId = created.id;
            }
            void chrome.windows
              .update(candidate.windowId, { drawAttention: true })
              .catch(() => {});
          } catch {
            // Ignore windows that closed or refused tab creation.
          }
        })
      ).then(() => {
        tabsCreationFinished = true;
        if (!settled && confirmTabIds.size === 0) {
          finish({ approved: false, reason: 'CONFIRM_TAB_FAILED' });
        }
      });
    }
  );
}

async function handleResolveTargetWindow(
  options: {
    url: string;
    origin: string;
    requestedWindowId?: number;
    session?: ToolSessionContext | null;
  },
  signal: AbortSignal
): Promise<TargetWindowResolution> {
  const sessionKeyForGroup =
    options.session && !options.session.isSoloDefault
      ? options.session.sessionKey
      : undefined;
  const candidates = await collectNormalWindowCandidates(sessionKeyForGroup);
  const strategy = decideOpenTabWindowStrategy(
    candidates,
    options.requestedWindowId
  );
  if (strategy.kind === 'use') {
    return { approved: true, windowId: strategy.windowId };
  }

  const decision = await promptForWindowConfirmation(
    {
      mode: 'open_tab',
      candidates: strategy.candidates,
      targetUrl: options.url,
      targetOrigin: options.origin,
      reason: null,
      timeoutMs: WINDOW_CONFIRM_TIMEOUT_MS,
      session: options.session,
    },
    signal
  );

  if (!decision.approved || decision.windowId === undefined) {
    const reasonCode = decision.reason ?? 'USER_DENIED';
    return {
      approved: false,
      reason: reasonCode,
      message:
        reasonCode === 'TIMEOUT'
          ? 'Timed out waiting for the user to confirm which Chromium window should open the tab.'
          : reasonCode === 'USER_TAKEOVER'
            ? 'User stopped automation and took over control.'
            : 'User canceled opening the tab in Chromium.',
    };
  }

  return { approved: true, windowId: decision.windowId };
}

async function handleBrowserAccessRequest(
  args: Record<string, unknown>,
  signal: AbortSignal,
  session?: ToolSessionContext | null
): Promise<{ data: unknown; origin: string | null }> {
  const rawReason =
    typeof args.reason === 'string'
      ? args.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200)
      : '';
  const reason = rawReason.length > 0 ? rawReason : null;
  const timeoutMs =
    typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
      ? Math.min(120_000, Math.max(5_000, Math.round(args.timeoutMs)))
      : 120_000;
  const requestedWindowId =
    typeof args.windowId === 'number' &&
    Number.isInteger(args.windowId) &&
    args.windowId > 0
      ? args.windowId
      : undefined;

  const candidates = await collectNormalWindowCandidates();
  const strategy = decideAccessRequestWindowStrategy(
    candidates,
    requestedWindowId
  );

  if (strategy.kind === 'none') {
    return {
      data: {
        approved: false,
        reason: 'NO_ACTIVE_TAB',
        message:
          'No active Chromium tab is open. Use browser_open_tab to open a URL in the Antigravity group.',
      },
      origin: null,
    };
  }

  if (strategy.kind === 'none_shareable') {
    return {
      data: {
        approved: false,
        reason: 'ACTIVE_TAB_NOT_SHAREABLE',
        message:
          'Active Chromium tabs are browser internal pages or protected domains and cannot be shared. Ask the user to switch to an HTTP(S) tab or use browser_open_tab.',
      },
      origin: null,
    };
  }

  if (strategy.kind === 'confirm') {
    const decision = await promptForWindowConfirmation(
      {
        mode: 'request_access',
        candidates: strategy.candidates,
        targetUrl: null,
        targetOrigin: null,
        reason,
        timeoutMs,
        session,
      },
      signal
    );

    if (!decision.approved || decision.windowId === undefined) {
      if (decision.reason === 'USER_TAKEOVER') {
        throw new BrowserControlError(
          'USER_TAKEOVER',
          'User stopped automation and took over control.'
        );
      }
      const reasonCode = decision.reason ?? 'USER_DENIED';
      return {
        data: {
          approved: false,
          reason: reasonCode,
          message:
            reasonCode === 'TIMEOUT'
              ? 'Timed out waiting for the user to confirm tab access in Chromium.'
              : 'User declined sharing an active tab.',
        },
        origin: null,
      };
    }

    const chosen = strategy.candidates.find(
      (candidate) => candidate.windowId === decision.windowId
    );
    const targetTabId = chosen?.activeTabId ?? null;
    if (targetTabId === null) {
      return {
        data: {
          approved: false,
          reason: 'TAB_CLOSED',
          message: 'The requested tab was closed before approval.',
        },
        origin: null,
      };
    }

    let latestTab: chrome.tabs.Tab;
    try {
      latestTab = await chrome.tabs.get(targetTabId);
    } catch {
      return {
        data: {
          approved: false,
          reason: 'TAB_CLOSED',
          message: 'The requested tab was closed before approval.',
        },
        origin: null,
      };
    }

    const latestUrl = latestTab.url ?? '';
    const latestCheck = isUrlAllowed(latestUrl);
    if (!latestCheck.allowed) {
      throw new BrowserControlError('URL_BLOCKED', latestCheck.reason);
    }

    const existingOwner = getTabOwner(targetTabId);
    if (
      existingOwner &&
      session?.sessionKey &&
      existingOwner.sessionKey !== session.sessionKey
    ) {
      throw new BrowserControlError(
        'TAB_OWNED_BY_OTHER_SESSION',
        `Tab ${targetTabId} is owned by another active agent session (${existingOwner.label ?? existingOwner.sessionKey}).`
      );
    }

    const alreadyShared = await isTabInAntigravityGroup(targetTabId);
    const groupId = await ensureAntigravityTabGroup(targetTabId, session, {
      assignOwner: true,
    });
    await chrome.tabs.update(targetTabId, { active: true }).catch(() => {});
    void syncSelectionTrackingForActiveTab();

    return {
      data: {
        approved: true,
        alreadyShared,
        tabId: targetTabId,
        windowId: latestTab.windowId,
        title: latestTab.title ?? '',
        url: latestUrl,
        origin: latestCheck.origin,
        groupId,
      },
      origin: latestCheck.origin,
    };
  }

  let activeTab: chrome.tabs.Tab | null = null;
  if (strategy.candidate.activeTabId !== null) {
    try {
      activeTab = await chrome.tabs.get(strategy.candidate.activeTabId);
    } catch {
      activeTab = null;
    }
  }
  if (!activeTab) {
    activeTab = await queryActiveTab();
  }
  if (!activeTab?.id) {
    return {
      data: {
        approved: false,
        reason: 'NO_ACTIVE_TAB',
        message:
          'No active Chromium tab is open. Use browser_open_tab to open a URL in the Antigravity group.',
      },
      origin: null,
    };
  }

  const tabId = activeTab.id;
  const tabUrl = activeTab.url ?? '';
  const urlCheck = isUrlAllowed(tabUrl);

  if (await isTabInAntigravityGroup(tabId)) {
    if (!urlCheck.allowed) {
      throw new BrowserControlError('URL_BLOCKED', urlCheck.reason);
    }
    const existingOwner = getTabOwner(tabId);
    if (
      existingOwner &&
      session?.sessionKey &&
      existingOwner.sessionKey !== session.sessionKey
    ) {
      throw new BrowserControlError(
        'TAB_OWNED_BY_OTHER_SESSION',
        `Tab ${tabId} is owned by another active agent session (${existingOwner.label ?? existingOwner.sessionKey}).`
      );
    }
    const groupId = await ensureAntigravityTabGroup(tabId, session, {
      assignOwner: true,
    });
    return {
      data: {
        approved: true,
        alreadyShared: true,
        tabId,
        windowId: activeTab.windowId,
        title: activeTab.title ?? '',
        url: tabUrl,
        origin: urlCheck.origin,
        groupId,
      },
      origin: urlCheck.origin,
    };
  }

  if (!urlCheck.allowed) {
    return {
      data: {
        approved: false,
        reason: 'ACTIVE_TAB_NOT_SHAREABLE',
        message:
          'The active Chromium tab is a browser internal page or protected domain and cannot be shared. Ask the user to switch to an HTTP(S) tab or use browser_open_tab.',
      },
      origin: null,
    };
  }

  for (const existing of [...pendingAccessStates.values()]) {
    if (existing.tabId === tabId) {
      existing.resolve({ approved: false, reason: 'SUPERSEDED' });
      pendingAccessStates.delete(existing.requestId);
    }
  }

  const requestId = crypto.randomUUID();
  const requestedAt = new Date().toISOString();
  const requestAgentLabel =
    session && !session.isSoloDefault ? session.label ?? null : null;
  const requestAgentColor: AgentTabGroupColor =
    session && !session.isSoloDefault ? session.color : 'blue';

  const decision = await new Promise<{ approved: boolean; reason?: string }>(
    (resolve) => {
      let settled = false;
      const finish = (result: { approved: boolean; reason?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onRemoved.removeListener(onRemoved);
        signal.removeEventListener('abort', onAbort);
        pendingAccessStates.delete(requestId);
        syncAccessBadge();
        broadcastPendingAccessRequests();
        void chrome.tabs
          .sendMessage(tabId, {
            type: 'OVERLAY_HIDE_ACCESS_REQUEST',
            requestId,
          })
          .catch(() => {});
        resolve(result);
      };

      const onRemoved = (removedTabId: number) => {
        if (removedTabId === tabId) {
          finish({ approved: false, reason: 'TAB_CLOSED' });
        }
      };

      const onAbort = () => {
        const abortReason =
          typeof signal.reason === 'string' && signal.reason.length > 0
            ? signal.reason
            : 'USER_TAKEOVER';
        finish({ approved: false, reason: abortReason });
      };

      const timer = setTimeout(() => {
        finish({ approved: false, reason: 'TIMEOUT' });
      }, timeoutMs);

      const nextState: PendingAccessState = {
        requestId,
        tabId,
        reason,
        tabTitle: activeTab.title?.trim() || 'Active tab',
        tabOrigin: urlCheck.origin,
        requestedAt,
        sessionKey: session?.sessionKey ?? null,
        agentLabel: requestAgentLabel,
        agentColor: requestAgentColor,
        resolve: finish,
      };
      pendingAccessStates.set(requestId, nextState);

      chrome.tabs.onRemoved.addListener(onRemoved);
      signal.addEventListener('abort', onAbort, { once: true });

      syncAccessBadge();
      broadcastPendingAccessRequests();

      if (activeTab.windowId !== undefined) {
        void chrome.windows
          .update(activeTab.windowId, { drawAttention: true })
          .catch(() => {});
      }

      void chrome.scripting
        .executeScript({
          target: { tabId },
          files: ['content-overlay.js'],
        })
        .then(() =>
          chrome.tabs.sendMessage(tabId, {
            type: 'OVERLAY_SHOW_ACCESS_REQUEST',
            requestId,
            reason,
            agentLabel: requestAgentLabel,
            color: requestAgentColor,
          })
        )
        .catch(() => {
          // Even if in-page prompt injection fails, Side Panel and Popup show the prompt.
        });
    }
  );

  if (!decision.approved) {
    if (decision.reason === 'USER_TAKEOVER') {
      throw new BrowserControlError(
        'USER_TAKEOVER',
        'User stopped automation and took over control.'
      );
    }
    const reasonCode = decision.reason ?? 'USER_DENIED';
    return {
      data: {
        approved: false,
        reason: reasonCode,
        message:
          reasonCode === 'TIMEOUT'
            ? 'Timed out waiting for the user to approve tab access in Chromium.'
            : reasonCode === 'TAB_CLOSED'
              ? 'The requested tab was closed before approval.'
              : 'User declined sharing the active tab.',
      },
      origin: null,
    };
  }

  const latestTab = await chrome.tabs.get(tabId);
  const latestUrl = latestTab.url ?? '';
  const latestCheck = isUrlAllowed(latestUrl);
  if (!latestCheck.allowed) {
    throw new BrowserControlError('URL_BLOCKED', latestCheck.reason);
  }

  const groupId = await ensureAntigravityTabGroup(tabId, session, {
    assignOwner: true,
  });
  void syncSelectionTrackingForActiveTab();

  return {
    data: {
      approved: true,
      alreadyShared: false,
      tabId,
      windowId: latestTab.windowId,
      title: latestTab.title ?? '',
      url: latestUrl,
      origin: latestCheck.origin,
      groupId,
    },
    origin: latestCheck.origin,
  };
}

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
setActiveActionListener((activeAction, activeSessionActions) => {
  broadcastToSidePanelPorts({
    type: 'ACTIVE_ACTION_UPDATED',
    activeAction,
    activeSessionActions,
  });
});
setTabTakeoverListener((tabId, sessionKey) => {
  clearActiveActionsForSession(sessionKey);
  notifyUserTakeover({ tabId, sessionKey });
});
setAccessRequestHandler(handleBrowserAccessRequest);
setTargetWindowResolver(handleResolveTargetWindow);
ensureWatchdogAlarm();
void refreshPairingState().then(() => connectToBridge());

function isRuntimeMessage(value: unknown): value is ExtensionRuntimeMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as {
    type?: unknown;
    code?: unknown;
    tabId?: unknown;
    format?: unknown;
    prefix?: unknown;
    policy?: unknown;
  };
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
    case 'OVERLAY_SHOW_ACCESS_REQUEST':
    case 'OVERLAY_HIDE_ACCESS_REQUEST':
    case 'REGION_CAPTURE_CANCELLED':
      return true;
    case 'SET_TAB_GROUP_FORMAT':
      return typeof candidate.format === 'string';
    case 'SET_TAB_GROUP_PREFIX':
      return typeof candidate.prefix === 'string';
    case 'SET_AGENT_PREFIX_POLICY':
      return typeof candidate.policy === 'string';
    case 'SET_MUTE_GROUP_TABS':
      return typeof (candidate as { enabled?: unknown }).enabled === 'boolean';
    case 'SET_COLLAPSE_NEW_GROUPS':
      return typeof (candidate as { enabled?: unknown }).enabled === 'boolean';
    case 'RESOLVE_ACCESS_REQUEST':
    case 'ACCESS_REQUEST_DECISION':
      return (
        typeof (candidate as { requestId?: unknown }).requestId === 'string' &&
        typeof (candidate as { approved?: unknown }).approved === 'boolean'
      );
    case 'GET_WINDOW_CONFIRMATION':
      return (
        typeof (candidate as { requestId?: unknown }).requestId === 'string' &&
        typeof (candidate as { windowId?: unknown }).windowId === 'number'
      );
    case 'RESOLVE_WINDOW_CONFIRMATION':
      return (
        typeof (candidate as { requestId?: unknown }).requestId === 'string' &&
        typeof (candidate as { windowId?: unknown }).windowId === 'number' &&
        typeof (candidate as { approved?: unknown }).approved === 'boolean'
      );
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
    case 'FOCUS_TAB':
      return typeof candidate.tabId === 'number' && Number.isInteger(candidate.tabId);
    case 'PAIR_WITH_CODE':
      return typeof candidate.code === 'string';
    default:
      return false;
  }
}

export async function getExtensionStatus(): Promise<ExtensionStatus> {
  await refreshPairingState();
  let bridge = getBridgeConnectionState();
  if (bridge.paired && !bridge.bridgeConnected && !bridge.connectionSuperseded) {
    await connectToBridge();
    bridge = getBridgeConnectionState();
  }
  const [
    { groups, tabs: sharedTabsRaw },
    activeTab,
    tabGroupFormat,
    tabGroupPrefix,
    agentTabGroupPrefixPolicy,
    muteGroupTabs,
    collapseNewGroups,
  ] = await Promise.all([
    getAntigravitySharedTabs(),
    queryActiveTab(),
    getTabGroupFormat(),
    getTabGroupPrefix(),
    getAgentTabGroupPrefixPolicy(),
    getMuteGroupTabs(),
    getCollapseNewGroups(),
  ]);

  const groupsById = new Map(groups.map((group) => [group.id, group]));
  const extractGroupLabelFromTitle = (title?: string): string | null => {
    if (!title) return null;
    if (tabGroupPrefix) {
      const dotPrefix = `${tabGroupPrefix} • `;
      if (title.startsWith(dotPrefix)) {
        return title.slice(dotPrefix.length).trim() || null;
      }
      const parenSuffix = ` (${tabGroupPrefix})`;
      if (title.endsWith(parenSuffix)) {
        return title.slice(0, -parenSuffix.length).trim() || null;
      }
    }
    if (title.startsWith('Antigravity • ')) {
      return title.slice('Antigravity • '.length).trim() || null;
    }
    if (title.startsWith('AGY • ')) {
      return title.slice('AGY • '.length).trim() || null;
    }
    if (title.endsWith(' (AGY)')) {
      return title.slice(0, -' (AGY)'.length).trim() || null;
    }
    return null;
  };
  const toAgentColor = (raw: unknown): AgentTabGroupColor => {
    if (
      raw === 'blue' ||
      raw === 'purple' ||
      raw === 'cyan' ||
      raw === 'green' ||
      raw === 'orange' ||
      raw === 'pink' ||
      raw === 'yellow' ||
      raw === 'red'
    ) {
      return raw;
    }
    return 'blue';
  };

  const sharedTabs = sharedTabsRaw
    .filter((tab): tab is chrome.tabs.Tab & { id: number } => typeof tab.id === 'number')
    .map((tab) => {
      const owner = getTabOwner(tab.id);
      const groupMeta =
        typeof tab.groupId === 'number' ? getManagedGroupMeta(tab.groupId) : null;
      const chromeGroup =
        typeof tab.groupId === 'number' ? groupsById.get(tab.groupId) : undefined;
      return {
        id: tab.id,
        title: tab.title?.trim() || 'Untitled tab',
        url: tab.url ?? '',
        windowId: tab.windowId,
        groupId: tab.groupId,
        sessionKey: owner?.sessionKey ?? groupMeta?.sessionKey ?? null,
        agentLabel:
          owner?.label ??
          groupMeta?.label ??
          extractGroupLabelFromTitle(chromeGroup?.title),
        groupColor:
          owner?.color ?? groupMeta?.color ?? toAgentColor(chromeGroup?.color),
      };
    });
  const groupIds = groups.map((group) => group.id);
  const activeChromeGroup =
    activeTab && typeof activeTab.groupId === 'number'
      ? groupsById.get(activeTab.groupId) ?? null
      : null;
  const activeTabShared = Boolean(activeChromeGroup);
  const activeTabOwner =
    activeTabShared && typeof activeTab?.id === 'number'
      ? getTabOwner(activeTab.id)
      : null;
  const activeTabGroupMeta =
    activeChromeGroup ? getManagedGroupMeta(activeChromeGroup.id) : null;
  const pendingAccessRequests = getPendingAccessRequestsList();

  return {
    bridgeConnected: bridge.bridgeConnected,
    paired: bridge.paired,
    connectionSuperseded: bridge.connectionSuperseded,
    sharedTabCount: sharedTabs.length,
    activeTabShared,
    activeTabId: activeTab?.id ?? null,
    activeTabGroupId: activeChromeGroup ? activeChromeGroup.id : null,
    activeTabSessionKey: activeTabShared
      ? activeTabOwner?.sessionKey ?? activeTabGroupMeta?.sessionKey ?? null
      : null,
    activeTabGroupColor: activeTabShared
      ? activeTabOwner?.color ??
        activeTabGroupMeta?.color ??
        toAgentColor(activeChromeGroup?.color)
      : null,
    activeTabGroupLabel: activeTabShared
      ? activeTabOwner?.label ??
        activeTabGroupMeta?.label ??
        extractGroupLabelFromTitle(activeChromeGroup?.title)
      : null,
    sharedTabs,
    groupId: groupIds[0] ?? null,
    groupIds,
    activeAction: bridge.activeAction,
    activeSessionActions: bridge.activeSessionActions,
    pendingAccessRequest: pendingAccessRequests[0] ?? null,
    pendingAccessRequests,
    tabGroupFormat,
    tabGroupPrefix,
    agentTabGroupPrefixPolicy,
    muteGroupTabs,
    collapseNewGroups,
  };
}

async function handleShareActiveTab(): Promise<ExtensionStatus> {
  const activeTab = await queryActiveTab();
  if (activeTab?.id !== undefined) {
    for (const pending of [...pendingAccessStates.values()]) {
      if (pending.tabId === activeTab.id) {
        resolvePendingAccess(pending.requestId, true);
      }
    }
    await ensureAntigravityTabGroup(activeTab.id);
    void syncSelectionTrackingForActiveTab();
    void notifyManagedGroupsSync();
  }
  return getExtensionStatus();
}

async function handleUnshareTab(tabId?: number): Promise<ExtensionStatus> {
  let targetTabId = tabId;
  if (targetTabId === undefined) {
    const activeTab = await queryActiveTab();
    targetTabId = activeTab?.id;
  }
  if (targetTabId !== undefined) {
    await releaseTabControl(targetTabId);
    await unshareTab(targetTabId);
    notifyTabsUnshared([targetTabId]);
    void notifyManagedGroupsSync();
  }
  return getExtensionStatus();
}

async function handleUnshareAllTabs(
  options: { preserveOwnedTabs?: boolean } = {}
): Promise<ExtensionStatus> {
  const ungroupedIds = await unshareAllTabs(options);
  await Promise.all(ungroupedIds.map((id) => releaseTabControl(id)));
  if (ungroupedIds.length > 0) {
    notifyTabsUnshared(ungroupedIds);
    void notifyManagedGroupsSync();
  }
  return getExtensionStatus();
}

async function handleFocusTab(tabId: number): Promise<ExtensionStatus> {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.windowId !== undefined) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    await chrome.tabs.update(tabId, { active: true });
  } catch {
    // Tab may already be closed; returning latest status prunes it from UI.
  }
  return getExtensionStatus();
}

async function handleEmergencyStop(sessionKey?: string): Promise<ExtensionStatus> {
  if (sessionKey && sessionKey.trim()) {
    const trimmed = sessionKey.trim();
    await stopSessionControl(trimmed);
    clearActiveActionsForSession(trimmed);
    notifyUserTakeover({ sessionKey: trimmed });
  } else {
    await emergencyStopAll();
    notifyUserTakeover();
  }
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
    void notifyManagedGroupsSync();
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

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.groupId === chrome.tabGroups?.TAB_GROUP_ID_NONE) {
    if (getTabOwner(tabId)) {
      clearTabOwner(tabId);
      notifyTabsUnshared([tabId]);
    }
    void restoreTabMuteIfExtensionMuted(tabId);
  } else if (
    typeof changeInfo.groupId === 'number' &&
    changeInfo.groupId !== chrome.tabGroups?.TAB_GROUP_ID_NONE
  ) {
    if (getManagedGroupMeta(changeInfo.groupId)) {
      void applyGroupMutePolicy(tabId);
    } else {
      void isTabInAntigravityGroup(tabId).then((inGrp) => {
        if (inGrp) {
          void applyGroupMutePolicy(tabId);
        } else {
          void restoreTabMuteIfExtensionMuted(tabId);
        }
      });
    }
  }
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
  clearTabOwner(tabId);
  notifyTabClosed(tabId);
});

chrome.tabGroups?.onRemoved?.addListener((group) => {
  const meta = getManagedGroupMeta(group.id);
  clearManagedGroup(group.id);
  void notifyManagedGroupsSync();
  if (!meta) {
    return;
  }
  const candidateTabIds = getSessionTabIds(meta.sessionKey);
  if (candidateTabIds.length === 0) {
    return;
  }
  void (async () => {
    const unshared: number[] = [];
    for (const tabId of candidateTabIds) {
      try {
        const current = await chrome.tabs.get(tabId);
        if (current.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) {
          clearTabOwner(tabId);
          unshared.push(tabId);
        }
      } catch {
        clearTabOwner(tabId);
        unshared.push(tabId);
      }
    }
    if (unshared.length > 0) {
      notifyTabsUnshared(unshared);
      void notifyManagedGroupsSync();
    }
  })();
});

chrome.tabGroups?.onUpdated?.addListener((group) => {
  if (getManagedGroupMeta(group.id) || isManagedTabGroupTitle(group.title)) {
    syncManagedGroupColor(group.id, group.color);
    void notifyManagedGroupsSync();
  }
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
  if (pendingAccessStates.size > 0) {
    const requests = getPendingAccessRequestsList();
    try {
      port.postMessage({
        type: 'ACCESS_REQUEST_UPDATED',
        request: requests[0] ?? null,
        requests,
      } satisfies SidePanelPortMessage);
    } catch {
      // Ignore transient disconnect.
    }
  }
  if (Date.now() < pendingSidePanelNewConversationUntil) {
    pendingSidePanelNewConversationUntil = 0;
    try {
      port.postMessage({
        type: 'START_NEW_CONVERSATION',
      } satisfies SidePanelPortMessage);
    } catch {
      // Ignore transient disconnect.
    }
  }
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
          void handleUnshareAllTabs({ preserveOwnedTabs: true });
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
      case 'FOCUS_TAB':
        return { ok: true, status: await handleFocusTab(rawMessage.tabId) };
      case 'UNSHARE_ALL_TABS':
        return { ok: true, status: await handleUnshareAllTabs() };
      case 'OPEN_SIDE_PANEL':
        return { ok: true, status: await handleOpenSidePanel() };
      case 'EMERGENCY_STOP':
        return { ok: true, status: await handleEmergencyStop(rawMessage.sessionKey) };
      case 'SET_TAB_GROUP_FORMAT':
        await setTabGroupFormat(normalizeTabGroupFormat(rawMessage.format));
        return { ok: true, status: await getExtensionStatus() };
      case 'SET_TAB_GROUP_PREFIX':
        await setTabGroupPrefix(normalizeTabGroupPrefix(rawMessage.prefix));
        return { ok: true, status: await getExtensionStatus() };
      case 'SET_AGENT_PREFIX_POLICY':
        await setAgentTabGroupPrefixPolicy(
          normalizeAgentTabGroupPrefixPolicy(rawMessage.policy)
        );
        return { ok: true, status: await getExtensionStatus() };
      case 'SET_MUTE_GROUP_TABS':
        await setMuteGroupTabs(normalizeMuteGroupTabs(rawMessage.enabled));
        return { ok: true, status: await getExtensionStatus() };
      case 'SET_COLLAPSE_NEW_GROUPS':
        await setCollapseNewGroups(normalizeCollapseNewGroups(rawMessage.enabled));
        return { ok: true, status: await getExtensionStatus() };
      case 'PAIR_WITH_CODE':
        await pairWithCode(rawMessage.code);
        return { ok: true, status: await getExtensionStatus() };
      case 'UNPAIR':
        await unpairBridge();
        return { ok: true, status: await getExtensionStatus() };
      case 'RECONNECT_BRIDGE':
        await connectToBridge({ force: true });
        return { ok: true, status: await getExtensionStatus() };
      case 'START_REGION_CAPTURE':
        return handleStartRegionCapture();
      case 'CANCEL_REGION_CAPTURE':
        return handleCancelRegionCapture();
      case 'RESOLVE_ACCESS_REQUEST': {
        if (sender.tab) {
          return { ok: false, error: 'Unauthorized sender' };
        }
        resolvePendingAccess(rawMessage.requestId, rawMessage.approved);
        return { ok: true, status: await getExtensionStatus() };
      }
      case 'ACCESS_REQUEST_DECISION': {
        const pending = pendingAccessStates.get(rawMessage.requestId);
        if (!sender.tab?.id || !pending || pending.tabId !== sender.tab.id) {
          return { ok: false, error: 'No matching pending access request for this tab.' };
        }
        resolvePendingAccess(rawMessage.requestId, rawMessage.approved);
        return { ok: true };
      }
      case 'GET_WINDOW_CONFIRMATION': {
        const pendingWin = pendingWindowConfirmations.get(rawMessage.requestId);
        if (
          sender.id !== chrome.runtime.id ||
          !sender.tab?.id ||
          !pendingWin ||
          !pendingWin.confirmTabIds.has(sender.tab.id)
        ) {
          return { ok: true, confirmation: null };
        }
        const entry = pendingWin.entriesByWindowId.get(rawMessage.windowId);
        return { ok: true, confirmation: entry?.payload ?? null };
      }
      case 'RESOLVE_WINDOW_CONFIRMATION': {
        const pendingWin = pendingWindowConfirmations.get(rawMessage.requestId);
        if (
          sender.id !== chrome.runtime.id ||
          !sender.tab?.id ||
          !pendingWin ||
          !pendingWin.confirmTabIds.has(sender.tab.id) ||
          sender.tab.windowId !== rawMessage.windowId
        ) {
          return { ok: false, error: 'No matching pending window confirmation.' };
        }
        const resolved = resolvePendingWindowConfirmation(
          rawMessage.requestId,
          rawMessage.windowId,
          rawMessage.approved
        );
        return { ok: resolved };
      }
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
