import { t } from '../i18n';
import type {
  ExtensionActionResponse,
  ExtensionRuntimeMessage,
  ExtensionStatus,
  PendingAccessRequest,
  RegionCaptureRect,
  SidePanelPortMessage,
  WindowConfirmationPayload,
} from '../shared/messages';
import { isUrlAllowed } from '../shared/url-guard';
import {
  connectToBridge,
  getBridgeConnectionState,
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
  setTargetWindowResolver,
} from './cdp-controller';
import {
  ensureAntigravityTabGroup,
  findAntigravityGroups,
  getAntigravitySharedTabs,
  isTabInAntigravityGroup,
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

let pendingAccessState: PendingAccessState | null = null;
let pendingWindowConfirmation: PendingWindowConfirmationState | null = null;

function toPendingAccessRequest(
  state: PendingAccessState | null
): PendingAccessRequest | null {
  if (!state) return null;
  return {
    requestId: state.requestId,
    reason: state.reason,
    tabTitle: state.tabTitle,
    tabOrigin: state.tabOrigin,
    requestedAt: state.requestedAt,
  };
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
  setAccessBadge(Boolean(pendingAccessState || pendingWindowConfirmation));
}

function resolvePendingAccess(
  requestId: string,
  approved: boolean,
  reasonCode?: string
): boolean {
  if (!pendingAccessState || pendingAccessState.requestId !== requestId) {
    return false;
  }
  const target = pendingAccessState;
  target.resolve({ approved, reason: reasonCode });
  return true;
}

function resolvePendingWindowConfirmation(
  requestId: string,
  windowId: number,
  approved: boolean,
  reasonCode?: string
): boolean {
  if (
    !pendingWindowConfirmation ||
    pendingWindowConfirmation.requestId !== requestId
  ) {
    return false;
  }
  const entry = pendingWindowConfirmation.entriesByWindowId.get(windowId);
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
  const target = pendingWindowConfirmation;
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

async function collectNormalWindowCandidates(): Promise<WindowCandidateSummary[]> {
  const [windows, groups] = await Promise.all([
    chrome.windows.getAll({ windowTypes: ['normal'], populate: true }),
    findAntigravityGroups(),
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
  },
  signal: AbortSignal
): Promise<{ approved: boolean; windowId?: number; reason?: string }> {
  if (pendingWindowConfirmation) {
    pendingWindowConfirmation.resolve({ approved: false, reason: 'SUPERSEDED' });
    pendingWindowConfirmation = null;
  }

  const requestId = crypto.randomUUID();
  const requestedAt = new Date().toISOString();
  const entriesByWindowId = new Map<number, PendingWindowConfirmationEntry>();
  const confirmTabIds = new Set<number>();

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
        if (pendingWindowConfirmation?.requestId === requestId) {
          pendingWindowConfirmation = null;
        }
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

      pendingWindowConfirmation = {
        requestId,
        mode: options.mode,
        entriesByWindowId,
        confirmTabIds,
        resolve: finish,
      };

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
  },
  signal: AbortSignal
): Promise<TargetWindowResolution> {
  const candidates = await collectNormalWindowCandidates();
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
  signal: AbortSignal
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

    const alreadyShared = await isTabInAntigravityGroup(targetTabId);
    const groupId = alreadyShared
      ? latestTab.groupId
      : await ensureAntigravityTabGroup(targetTabId);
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
    return {
      data: {
        approved: true,
        alreadyShared: true,
        tabId,
        windowId: activeTab.windowId,
        title: activeTab.title ?? '',
        url: tabUrl,
        origin: urlCheck.origin,
        groupId: activeTab.groupId,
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

  if (pendingAccessState) {
    pendingAccessState.resolve({ approved: false, reason: 'SUPERSEDED' });
    pendingAccessState = null;
  }

  const requestId = crypto.randomUUID();
  const requestedAt = new Date().toISOString();

  const decision = await new Promise<{ approved: boolean; reason?: string }>(
    (resolve) => {
      let settled = false;
      const finish = (result: { approved: boolean; reason?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onRemoved.removeListener(onRemoved);
        signal.removeEventListener('abort', onAbort);
        if (pendingAccessState?.requestId === requestId) {
          pendingAccessState = null;
        }
        syncAccessBadge();
        broadcastToSidePanelPorts({ type: 'ACCESS_REQUEST_UPDATED', request: null });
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

      pendingAccessState = {
        requestId,
        tabId,
        reason,
        tabTitle: activeTab.title?.trim() || 'Active tab',
        tabOrigin: urlCheck.origin,
        requestedAt,
        resolve: finish,
      };

      chrome.tabs.onRemoved.addListener(onRemoved);
      signal.addEventListener('abort', onAbort, { once: true });

      syncAccessBadge();
      broadcastToSidePanelPorts({
        type: 'ACCESS_REQUEST_UPDATED',
        request: toPendingAccessRequest(pendingAccessState),
      });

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

  const groupId = await ensureAntigravityTabGroup(tabId);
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
setActiveActionListener((activeAction) => {
  broadcastToSidePanelPorts({ type: 'ACTIVE_ACTION_UPDATED', activeAction });
});
setAccessRequestHandler(handleBrowserAccessRequest);
setTargetWindowResolver(handleResolveTargetWindow);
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
    case 'OVERLAY_SHOW_ACCESS_REQUEST':
    case 'OVERLAY_HIDE_ACCESS_REQUEST':
    case 'REGION_CAPTURE_CANCELLED':
      return true;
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
  const [{ groups, tabs: sharedTabsRaw }, activeTab] = await Promise.all([
    getAntigravitySharedTabs(),
    queryActiveTab(),
  ]);

  const sharedTabs = sharedTabsRaw
    .filter((tab): tab is chrome.tabs.Tab & { id: number } => typeof tab.id === 'number')
    .map((tab) => ({
      id: tab.id,
      title: tab.title?.trim() || 'Untitled tab',
      url: tab.url ?? '',
      windowId: tab.windowId,
    }));
  const groupIds = groups.map((group) => group.id);
  const activeTabShared = Boolean(
    activeTab && groups.some((group) => group.id === activeTab.groupId)
  );

  return {
    bridgeConnected: bridge.bridgeConnected,
    paired: bridge.paired,
    connectionSuperseded: bridge.connectionSuperseded,
    sharedTabCount: sharedTabs.length,
    activeTabShared,
    sharedTabs,
    groupId: groupIds[0] ?? null,
    groupIds,
    activeAction: bridge.activeAction,
    pendingAccessRequest: toPendingAccessRequest(pendingAccessState),
  };
}

async function handleShareActiveTab(): Promise<ExtensionStatus> {
  const activeTab = await queryActiveTab();
  if (activeTab?.id !== undefined) {
    if (pendingAccessState && pendingAccessState.tabId === activeTab.id) {
      resolvePendingAccess(pendingAccessState.requestId, true);
    }
    await ensureAntigravityTabGroup(activeTab.id);
    void syncSelectionTrackingForActiveTab();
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
  }
  return getExtensionStatus();
}

async function handleUnshareAllTabs(): Promise<ExtensionStatus> {
  const ungroupedIds = await unshareAllTabs();
  await Promise.all(ungroupedIds.map((id) => releaseTabControl(id)));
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
  if (pendingAccessState) {
    try {
      port.postMessage({
        type: 'ACCESS_REQUEST_UPDATED',
        request: toPendingAccessRequest(pendingAccessState),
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
      case 'FOCUS_TAB':
        return { ok: true, status: await handleFocusTab(rawMessage.tabId) };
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
        if (!sender.tab?.id || pendingAccessState?.tabId !== sender.tab.id) {
          return { ok: false, error: 'No matching pending access request for this tab.' };
        }
        resolvePendingAccess(rawMessage.requestId, rawMessage.approved);
        return { ok: true };
      }
      case 'GET_WINDOW_CONFIRMATION': {
        if (
          sender.id !== chrome.runtime.id ||
          !sender.tab?.id ||
          !pendingWindowConfirmation ||
          pendingWindowConfirmation.requestId !== rawMessage.requestId ||
          !pendingWindowConfirmation.confirmTabIds.has(sender.tab.id)
        ) {
          return { ok: true, confirmation: null };
        }
        const entry = pendingWindowConfirmation.entriesByWindowId.get(
          rawMessage.windowId
        );
        return { ok: true, confirmation: entry?.payload ?? null };
      }
      case 'RESOLVE_WINDOW_CONFIRMATION': {
        if (
          sender.id !== chrome.runtime.id ||
          !sender.tab?.id ||
          !pendingWindowConfirmation ||
          pendingWindowConfirmation.requestId !== rawMessage.requestId ||
          !pendingWindowConfirmation.confirmTabIds.has(sender.tab.id) ||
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
