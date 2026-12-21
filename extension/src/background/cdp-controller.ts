import { t } from '../i18n';
import type { AgentTabGroupColor, ToolSessionContext } from '../shared/messages';
import { isUrlAllowed } from '../shared/url-guard';
import {
  type CdpAxNode,
  type RectLike,
  type ScrollContainerMetrics,
  type SmoothScrollStep,
  type ViewportBounds,
  canScrollContainerInDirection,
  clampPointToViewportRect,
  computeClickSamplePoints,
  createKeyedFifoQueue,
  formatAxSnapshot,
  hasPointShifted,
  isHashOnlyNavigation,
  pickBestQuadCenter,
  planOrganicTypingSteps,
  planSmoothScrollSteps,
  quadToCenter,
  resolveKeySpec,
  splitTextForTyping,
  summarizeScrollState,
  toModifierBitmask,
} from './cdp-helpers';
import {
  TAB_GROUP_TITLE,
  configureTabGroupFromAgent,
  ensureAntigravityTabGroup,
  getAntigravitySharedTabs,
  getManagedGroupMeta,
  getSessionTabIds,
  getTabOwner,
  isTabInAntigravityGroup,
  restoreTabMuteIfExtensionMuted,
  unshareTab,
} from './tab-group';

const MAX_LOG_ENTRIES = 200;
const IDLE_DETACH_MS = 120_000;
const COLD_ATTACH_SETTLE_POLL_MS = 40;
const COLD_ATTACH_SETTLE_MAX_MS = 240;
const COLD_ATTACH_UNCHANGED_CAP_MS = 160;

export class BrowserControlError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BrowserControlError';
    this.code = code;
  }
}

export interface ConsoleLogEntry {
  level: string;
  text: string;
  timestamp: number;
}

export interface NetworkRequestEntry {
  requestId: string;
  url: string;
  method: string;
  status?: number;
  failed?: boolean;
  errorText?: string;
}

export interface ViewportMetrics {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  scrollWidth: number;
  scrollHeight: number;
  devicePixelRatio: number;
  title: string;
  url: string;
}

export type AccessRequestHandler = (
  args: Record<string, unknown>,
  signal: AbortSignal,
  session?: ToolSessionContext | null
) => Promise<{ data: unknown; origin: string | null }>;

export type TargetWindowResolution =
  | { approved: true; windowId?: number }
  | { approved: false; reason: string; message: string };

export type TargetWindowResolver = (
  options: {
    url: string;
    origin: string;
    requestedWindowId?: number;
    session?: ToolSessionContext | null;
  },
  signal: AbortSignal
) => Promise<TargetWindowResolution>;

interface ActiveRequestEntry {
  controller: AbortController;
  sessionKey: string | null;
  tabId: number | null;
}

const attachedTabs = new Set<number>();
const attachingTabs = new Map<number, Promise<void>>();
const tabRefs = new Map<number, Map<string, number>>();
const consoleLogs = new Map<number, ConsoleLogEntry[]>();
const networkLogs = new Map<number, NetworkRequestEntry[]>();
const activeAborts = new Set<AbortController>();
const requestAborts = new Map<string, AbortController>();
const activeRequests = new Map<string, ActiveRequestEntry>();
const idleDetachTimers = new Map<number, ReturnType<typeof setTimeout>>();
const runTabQueued = createKeyedFifoQueue();

let listenersRegistered = false;
let accessRequestHandler: AccessRequestHandler | null = null;
let targetWindowResolver: TargetWindowResolver | null = null;
let tabTakeoverListener:
  | ((tabId: number, sessionKey: string | null) => void)
  | null = null;

export function setAccessRequestHandler(handler: AccessRequestHandler | null): void {
  accessRequestHandler = handler;
}

export function setTargetWindowResolver(resolver: TargetWindowResolver | null): void {
  targetWindowResolver = resolver;
}

export function setTabTakeoverListener(
  listener: ((tabId: number, sessionKey: string | null) => void) | null
): void {
  tabTakeoverListener = listener;
}

function hasActiveRequestForTab(tabId: number): boolean {
  for (const entry of activeRequests.values()) {
    if (entry.tabId === tabId) {
      return true;
    }
  }
  return false;
}

function clearIdleDetachTimer(tabId: number): void {
  const existing = idleDetachTimers.get(tabId);
  if (existing !== undefined) {
    clearTimeout(existing);
    idleDetachTimers.delete(tabId);
  }
}

function scheduleIdleDetach(tabId: number): void {
  clearIdleDetachTimer(tabId);
  const timer = setTimeout(() => {
    idleDetachTimers.delete(tabId);
    if (attachedTabs.has(tabId) && !hasActiveRequestForTab(tabId)) {
      void detachDebugger(tabId);
    }
  }, IDLE_DETACH_MS);
  idleDetachTimers.set(tabId, timer);
}

function pushBounded<T>(map: Map<number, T[]>, tabId: number, item: T): void {
  let list = map.get(tabId);
  if (!list) {
    list = [];
    map.set(tabId, list);
  }
  list.push(item);
  if (list.length > MAX_LOG_ENTRIES) {
    list.splice(0, list.length - MAX_LOG_ENTRIES);
  }
}

function clearTabState(tabId: number): void {
  clearIdleDetachTimer(tabId);
  attachedTabs.delete(tabId);
  attachingTabs.delete(tabId);
  tabRefs.delete(tabId);
  consoleLogs.delete(tabId);
  networkLogs.delete(tabId);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeConsoleLevel(raw: unknown): string {
  const normalized = String(raw ?? 'log').trim().toLowerCase();
  if (normalized === 'warning') {
    return 'warn';
  }
  return normalized || 'log';
}

function parseTabId(args: Record<string, unknown>): number {
  const raw = args.tabId;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    throw new BrowserControlError(
      'INVALID_ARGUMENT',
      'A valid positive integer tabId is required.'
    );
  }
  return raw;
}

function parseOptionalCoordinates(
  args: Record<string, unknown>
): { x: number; y: number } | null {
  const hasX = args.x !== undefined;
  const hasY = args.y !== undefined;
  if (!hasX && !hasY) {
    return null;
  }
  if (
    typeof args.x !== 'number' ||
    typeof args.y !== 'number' ||
    !Number.isFinite(args.x) ||
    !Number.isFinite(args.y) ||
    args.x < 0 ||
    args.y < 0
  ) {
    throw new BrowserControlError(
      'INVALID_ARGUMENT',
      'Both x and y must be finite non-negative CSS pixel coordinates.'
    );
  }
  return { x: Math.round(args.x), y: Math.round(args.y) };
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

function sendCdp<T = unknown>(
  tabId: number,
  method: string,
  commandParams?: Record<string, unknown>
): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, commandParams, (result) => {
      if (chrome.runtime.lastError) {
        reject(
          new BrowserControlError(
            'CDP_ERROR',
            chrome.runtime.lastError.message ?? `CDP ${method} failed`
          )
        );
        return;
      }
      resolve(result as T);
    });
  });
}

function attachDebugger(tabId: number): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, '1.3', () => {
      if (chrome.runtime.lastError) {
        const msg = chrome.runtime.lastError.message ?? 'Debugger attach failed';
        if (msg.toLowerCase().includes('already attached')) {
          resolve();
          return;
        }
        reject(new BrowserControlError('DEBUGGER_ATTACH_FAILED', msg));
        return;
      }
      resolve();
    });
  });
}

function detachDebugger(tabId: number): Promise<void> {
  clearIdleDetachTimer(tabId);
  void hideOverlay(tabId);
  return new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => {
      attachedTabs.delete(tabId);
      resolve();
    });
  });
}

export async function detachAllDebuggers(): Promise<void> {
  for (const tabId of [...idleDetachTimers.keys()]) {
    clearIdleDetachTimer(tabId);
  }
  const tabsToRelease = new Set(attachedTabs);
  await Promise.all([...tabsToRelease].map((tabId) => detachDebugger(tabId)));
}

export async function detachScopedDebuggers(options: {
  tabIds?: number[];
  sessionKeys?: string[];
}): Promise<void> {
  const allowedSessions = new Set(
    (options.sessionKeys ?? [])
      .filter((key): key is string => typeof key === 'string' && key.trim().length > 0)
      .map((key) => key.trim())
  );
  const candidateTabs = new Set<number>();

  for (const rawId of options.tabIds ?? []) {
    if (typeof rawId === 'number' && Number.isInteger(rawId) && rawId > 0) {
      const owner = getTabOwner(rawId);
      if (!owner || allowedSessions.has(owner.sessionKey)) {
        candidateTabs.add(rawId);
      }
    }
  }
  for (const sessionKey of allowedSessions) {
    for (const tabId of getSessionTabIds(sessionKey)) {
      candidateTabs.add(tabId);
    }
  }

  const tabsToDetach = [...candidateTabs].filter(
    (tabId) => attachedTabs.has(tabId) && !hasActiveRequestForTab(tabId)
  );
  await Promise.all(tabsToDetach.map((tabId) => detachDebugger(tabId)));
}

export async function releaseTabControl(tabId: number): Promise<void> {
  clearIdleDetachTimer(tabId);
  await hideOverlay(tabId);
  if (attachedTabs.has(tabId)) {
    await detachDebugger(tabId);
  }
}

async function assertTabIsolated(
  tabId: number,
  session?: ToolSessionContext | null
): Promise<chrome.tabs.Tab> {
  const inGroup = await isTabInAntigravityGroup(tabId);
  if (!inGroup) {
    throw new BrowserControlError(
      'TAB_NOT_IN_GROUP',
      `Tab ${tabId} is not in the "${TAB_GROUP_TITLE}" Tab Group. Use browser_request_access or ask the user to share the tab first.`
    );
  }

  const owner = getTabOwner(tabId);
  if (owner && session?.sessionKey && owner.sessionKey !== session.sessionKey) {
    throw new BrowserControlError(
      'TAB_OWNED_BY_OTHER_SESSION',
      `Tab ${tabId} is owned by another active agent session (${owner.label ?? owner.sessionKey}).`
    );
  }

  const tab = await chrome.tabs.get(tabId);
  const currentUrl = tab.url ?? '';
  if (currentUrl && currentUrl !== 'about:blank') {
    const check = isUrlAllowed(currentUrl);
    if (!check.allowed) {
      throw new BrowserControlError('URL_BLOCKED', check.reason);
    }
  }
  return tab;
}

async function waitForViewportSettle(
  tabId: number,
  signal?: AbortSignal
): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const isVisible = Boolean(tab?.active);
  if (!isVisible) {
    // Background tabs do not animate rAF; give Chromium a brief beat for any layout pass.
    if (signal) {
      await sleepAbortable(60, signal);
    }
    return;
  }

  const readHeight = async (): Promise<number | null> => {
    try {
      const res = await sendCdp<{ result?: { value?: number } }>(
        tabId,
        'Runtime.evaluate',
        { expression: 'Math.round(window.innerHeight || 0)', returnByValue: true }
      );
      return typeof res.result?.value === 'number' ? res.result.value : null;
    } catch {
      return null;
    }
  };

  const initialHeight = await readHeight();
  if (initialHeight === null) {
    return;
  }

  const startedAt = Date.now();
  let lastHeight = initialHeight;
  let shifted = false;
  let stableAfterShift = 0;

  while (Date.now() - startedAt < COLD_ATTACH_SETTLE_MAX_MS) {
    if (signal) {
      await sleepAbortable(COLD_ATTACH_SETTLE_POLL_MS, signal);
    } else {
      await new Promise((r) => setTimeout(r, COLD_ATTACH_SETTLE_POLL_MS));
    }
    const currentHeight = await readHeight();
    if (currentHeight === null) {
      return;
    }
    if (currentHeight !== initialHeight) {
      shifted = true;
    }
    if (shifted) {
      if (currentHeight === lastHeight) {
        stableAfterShift += 1;
        if (stableAfterShift >= 1) {
          return;
        }
      } else {
        stableAfterShift = 0;
      }
    } else if (Date.now() - startedAt >= COLD_ATTACH_UNCHANGED_CAP_MS) {
      return;
    }
    lastHeight = currentHeight;
  }
}

async function ensureAttached(
  tabId: number,
  session?: ToolSessionContext | null,
  signal?: AbortSignal
): Promise<string> {
  const tab = await assertTabIsolated(tabId, session);
  const origin = (() => {
    try {
      return tab.url ? new URL(tab.url).origin : 'unknown';
    } catch {
      return 'unknown';
    }
  })();

  if (!attachedTabs.has(tabId)) {
    let pending = attachingTabs.get(tabId);
    if (!pending) {
      pending = (async () => {
        await attachDebugger(tabId);
        attachedTabs.add(tabId);
        await Promise.all([
          sendCdp(tabId, 'DOM.enable'),
          sendCdp(tabId, 'Accessibility.enable'),
          sendCdp(tabId, 'Runtime.enable'),
          sendCdp(tabId, 'Log.enable'),
          sendCdp(tabId, 'Network.enable'),
          sendCdp(tabId, 'Page.enable'),
        ]);
        // Keep page focus emulation enabled so clicking/typing in background tabs works
        // reliably without stealing focus from the user's active tab.
        await sendCdp(tabId, 'Emulation.setFocusEmulationEnabled', {
          enabled: true,
        }).catch(() => {});
        // Wait briefly for Chrome's asynchronous debugging infobar to finish resizing
        // the viewport before any DOM geometry or click coordinates are queried.
        await waitForViewportSettle(tabId, signal);
      })().finally(() => {
        attachingTabs.delete(tabId);
      });
      attachingTabs.set(tabId, pending);
    }
    await pending;
  }

  return origin;
}

interface OverlayTheme {
  agentLabel?: string | null;
  color?: AgentTabGroupColor;
}

function resolveOverlayTheme(
  tabId: number,
  session?: ToolSessionContext | null
): OverlayTheme {
  if (session && !session.isSoloDefault) {
    return {
      agentLabel: session.label ?? null,
      color: session.color,
    };
  }
  const owner = getTabOwner(tabId);
  if (owner && owner.sessionKey !== 'default') {
    return {
      agentLabel: owner.label ?? null,
      color: owner.color,
    };
  }
  return { agentLabel: null, color: 'blue' };
}

async function showOverlay(
  tabId: number,
  label: string,
  theme?: OverlayTheme
): Promise<void> {
  const payload = {
    type: 'OVERLAY_SHOW' as const,
    label,
    ...(theme?.agentLabel !== undefined ? { agentLabel: theme.agentLabel } : {}),
    ...(theme?.color ? { color: theme.color } : {}),
  };
  try {
    const res = (await chrome.tabs.sendMessage(tabId, payload)) as
      | { ok?: boolean }
      | undefined;
    if (res?.ok) {
      return;
    }
  } catch {
    // Content script is not injected yet in this document — inject once below.
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content-overlay.js'],
    });
    await chrome.tabs.sendMessage(tabId, payload);
  } catch {
    // Overlay injection may fail on transitional/unloaded frames without blocking CDP.
  }
}

async function hideOverlay(tabId: number): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'OVERLAY_HIDE' });
  } catch {
    // Ignore when tab has no active content listener.
  }
}

async function sendOverlayAction(
  tabId: number,
  action: 'click' | 'focus' | 'hover',
  x: number,
  y: number,
  signal?: AbortSignal,
  theme?: OverlayTheme,
  instant = false
): Promise<void> {
  try {
    const response = (await chrome.tabs.sendMessage(tabId, {
      type: 'OVERLAY_ACTION',
      action,
      x,
      y,
      ...(instant ? { instant: true } : {}),
      ...(theme?.agentLabel !== undefined ? { agentLabel: theme.agentLabel } : {}),
      ...(theme?.color ? { color: theme.color } : {}),
    })) as { durationMs?: unknown } | undefined;
    const durationMs =
      !instant &&
      typeof response?.durationMs === 'number' &&
      Number.isFinite(response.durationMs)
        ? Math.min(450, Math.max(0, Math.round(response.durationMs)))
        : 0;
    if (durationMs > 0 && signal) {
      await sleepAbortable(durationMs, signal);
    }
  } catch {
    // Ignore when tab has no active content listener.
  }
}

function getActionLabel(tool: string): string {
  if (tool === 'browser_request_access') {
    return t('overlay.requestingAccess');
  }
  return t('overlay.agentActiveInTab');
}

function createAbortableSignal(
  requestId?: string,
  sessionKey: string | null = null
): {
  controller: AbortController;
  setTabId: (tabId: number | null) => void;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const entry: ActiveRequestEntry = {
    controller,
    sessionKey,
    tabId: null,
  };
  const mapKey = requestId || `anon-${crypto.randomUUID()}`;
  activeAborts.add(controller);
  activeRequests.set(mapKey, entry);
  if (requestId) {
    requestAborts.set(requestId, controller);
  }
  return {
    controller,
    setTabId: (tabId: number | null) => {
      entry.tabId = tabId;
    },
    cleanup: () => {
      activeAborts.delete(controller);
      activeRequests.delete(mapKey);
      if (requestId && requestAborts.get(requestId) === controller) {
        requestAborts.delete(requestId);
      }
    },
  };
}

export function cancelBrowserToolRequest(
  requestId: string,
  reason = 'TIMEOUT'
): boolean {
  const controller = requestAborts.get(requestId);
  if (!controller) {
    return false;
  }
  requestAborts.delete(requestId);
  activeRequests.delete(requestId);
  activeAborts.delete(controller);
  controller.abort(reason);
  return true;
}

function createAbortError(signal: AbortSignal): BrowserControlError {
  if (signal.reason === 'TIMEOUT') {
    return new BrowserControlError('TIMEOUT', 'Browser tool request timed out.');
  }
  return new BrowserControlError(
    'USER_TAKEOVER',
    'User stopped automation and took over control.'
  );
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw createAbortError(signal);
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(
        new BrowserControlError(
          'USER_TAKEOVER',
          'User stopped automation and took over control.'
        )
      );
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new BrowserControlError(
          'USER_TAKEOVER',
          'User stopped automation and took over control.'
        )
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForTabLoad(
  tabId: number,
  signal: AbortSignal,
  timeoutMs: number,
  checkImmediate: boolean
): Promise<{ loaded: boolean; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(
        new BrowserControlError(
          'USER_TAKEOVER',
          'User stopped automation and took over control.'
        )
      );
      return;
    }

    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      signal.removeEventListener('abort', onAbort);
    };

    const finish = (result: { loaded: boolean; timedOut: boolean }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onUpdated = (
      updatedTabId: number,
      changeInfo: chrome.tabs.TabChangeInfo
    ) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        finish({ loaded: true, timedOut: false });
      }
    };

    const onRemoved = (removedTabId: number) => {
      if (removedTabId === tabId) {
        fail(
          new BrowserControlError(
            'TAB_CLOSED',
            `Tab ${tabId} was closed before finishing navigation.`
          )
        );
      }
    };

    const onAbort = () => {
      fail(
        new BrowserControlError(
          'USER_TAKEOVER',
          'User stopped automation and took over control.'
        )
      );
    };

    const timer = setTimeout(() => {
      finish({ loaded: false, timedOut: true });
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    signal.addEventListener('abort', onAbort, { once: true });

    if (checkImmediate) {
      void chrome.tabs
        .get(tabId)
        .then((tab) => {
          if (
            tab.status === 'complete' &&
            tab.url &&
            tab.url !== 'about:blank'
          ) {
            finish({ loaded: true, timedOut: false });
          }
        })
        .catch(() => {
          // Tab might have closed; onRemoved handles rejection.
        });
    }
  });
}

function resolveRefBackendNodeId(tabId: number, rawRef: unknown): number {
  const ref = String(rawRef ?? '').trim().replace(/^\[|\]$/g, '');
  const refMap = tabRefs.get(tabId);
  const backendDOMNodeId = ref ? refMap?.get(ref) : undefined;
  if (!backendDOMNodeId) {
    throw new BrowserControlError(
      'REF_NOT_FOUND',
      `Unknown element ref "${ref}" for tab ${tabId}. Run browser_snapshot first.`
    );
  }
  return backendDOMNodeId;
}

async function readViewportMetrics(tabId: number): Promise<ViewportMetrics> {
  try {
    const res = await sendCdp<{ result?: { value?: Partial<ViewportMetrics> } }>(
      tabId,
      'Runtime.evaluate',
      {
        expression: `(() => ({
          width: Math.round(window.innerWidth || 0),
          height: Math.round(window.innerHeight || 0),
          scrollX: Math.round(window.scrollX || 0),
          scrollY: Math.round(window.scrollY || 0),
          scrollWidth: Math.round(document.documentElement?.scrollWidth || 0),
          scrollHeight: Math.round(document.documentElement?.scrollHeight || 0),
          devicePixelRatio: Number(window.devicePixelRatio || 1),
          title: String(document.title || ''),
          url: String(window.location?.href || '')
        }))()`,
        returnByValue: true,
      }
    );
    const val = res.result?.value ?? {};
    return {
      width: typeof val.width === 'number' ? val.width : 0,
      height: typeof val.height === 'number' ? val.height : 0,
      scrollX: typeof val.scrollX === 'number' ? val.scrollX : 0,
      scrollY: typeof val.scrollY === 'number' ? val.scrollY : 0,
      scrollWidth: typeof val.scrollWidth === 'number' ? val.scrollWidth : 0,
      scrollHeight: typeof val.scrollHeight === 'number' ? val.scrollHeight : 0,
      devicePixelRatio:
        typeof val.devicePixelRatio === 'number' && val.devicePixelRatio > 0
          ? val.devicePixelRatio
          : 1,
      title: typeof val.title === 'string' ? val.title : '',
      url: typeof val.url === 'string' ? val.url : '',
    };
  } catch {
    return {
      width: 0,
      height: 0,
      scrollX: 0,
      scrollY: 0,
      scrollWidth: 0,
      scrollHeight: 0,
      devicePixelRatio: 1,
      title: '',
      url: '',
    };
  }
}

async function getElementCenter(
  tabId: number,
  backendNodeId: number
): Promise<{ x: number; y: number }> {
  try {
    await sendCdp(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId });
  } catch {
    // Non-fatal if already in view or node uses display: contents.
  }

  try {
    const quadsRes = await sendCdp<{ quads?: number[][] }>(
      tabId,
      'DOM.getContentQuads',
      { backendNodeId }
    );
    const best = pickBestQuadCenter(quadsRes.quads ?? []);
    if (best) {
      return { x: best.x, y: best.y };
    }
  } catch {
    // Fall through to getBoxModel / getBoundingClientRect.
  }

  try {
    const boxResult = await sendCdp<{
      model?: { content?: number[]; border?: number[] };
    }>(tabId, 'DOM.getBoxModel', { backendNodeId });
    const fromContent = boxResult.model?.content
      ? quadToCenter(boxResult.model.content)
      : null;
    if (fromContent) {
      return { x: fromContent.x, y: fromContent.y };
    }
    const fromBorder = boxResult.model?.border
      ? quadToCenter(boxResult.model.border)
      : null;
    if (fromBorder) {
      return { x: fromBorder.x, y: fromBorder.y };
    }
  } catch {
    // Fall through to DOM.resolveNode + getBoundingClientRect.
  }

  try {
    const resolved = await sendCdp<{ object?: { objectId?: string } }>(
      tabId,
      'DOM.resolveNode',
      { backendNodeId }
    );
    if (resolved.object?.objectId) {
      const rectRes = await sendCdp<{
        result?: { value?: { x: number; y: number; ok: boolean } };
      }>(tabId, 'Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration: `function() {
          const el = this instanceof Element ? this : this?.parentElement;
          if (!el) return { ok: false, x: 0, y: 0 };
          try {
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          } catch {}
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            return {
              ok: true,
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2)
            };
          }
          const child = el.firstElementChild;
          if (child) {
            const cr = child.getBoundingClientRect();
            if (cr.width > 0 && cr.height > 0) {
              return {
                ok: true,
                x: Math.round(cr.left + cr.width / 2),
                y: Math.round(cr.top + cr.height / 2)
              };
            }
          }
          return { ok: false, x: 0, y: 0 };
        }`,
        returnByValue: true,
      });
      if (rectRes.result?.value?.ok) {
        return { x: rectRes.result.value.x, y: rectRes.result.value.y };
      }
    }
  } catch {
    // Handled below with ELEMENT_NOT_VISIBLE.
  }

  throw new BrowserControlError(
    'ELEMENT_NOT_VISIBLE',
    'Element has no visible bounding box on screen.'
  );
}

interface ResolvedScrollContainer {
  objectId: string;
  x: number;
  y: number;
  metrics: ScrollContainerMetrics;
  isScrollableContainer: boolean;
}

async function resolveScrollContainerTarget(
  tabId: number,
  backendNodeId: number,
  direction: string
): Promise<ResolvedScrollContainer | null> {
  const resolved = await sendCdp<{ object?: { objectId?: string } }>(
    tabId,
    'DOM.resolveNode',
    { backendNodeId }
  ).catch(() => null);
  const sourceObjectId = resolved?.object?.objectId;
  if (!sourceObjectId) {
    return null;
  }

  let containerObjectId: string | null = null;
  try {
    const findRes = await sendCdp<{ result?: { objectId?: string } }>(
      tabId,
      'Runtime.callFunctionOn',
      {
        objectId: sourceObjectId,
        arguments: [{ value: direction }],
        functionDeclaration: `function(dir) {
          const start = this instanceof Element ? this : this?.parentElement;
          if (!start) return null;
          const isVertical = dir === 'up' || dir === 'down';
          const isScrollable = (el) => {
            if (!(el instanceof Element)) return false;
            const style = window.getComputedStyle(el);
            if (isVertical) {
              const oy = style.overflowY;
              return (
                (oy === 'auto' || oy === 'scroll' || oy === 'overlay') &&
                el.scrollHeight > el.clientHeight + 1
              );
            }
            const ox = style.overflowX;
            return (
              (ox === 'auto' || ox === 'scroll' || ox === 'overlay') &&
              el.scrollWidth > el.clientWidth + 1
            );
          };
          let cur = start;
          while (cur && cur !== document.documentElement && cur !== document.body) {
            if (isScrollable(cur)) {
              return cur;
            }
            cur = cur.parentElement;
          }
          return start;
        }`,
        returnByValue: false,
      }
    ).catch(() => null);

    containerObjectId = findRes?.result?.objectId ?? null;
    if (!containerObjectId) {
      return null;
    }

    const inspectRes = await sendCdp<{
      result?: {
        value?: {
          rect?: RectLike;
          viewport?: ViewportBounds;
          metrics?: ScrollContainerMetrics;
          isScrollableContainer?: boolean;
        };
      };
    }>(tabId, 'Runtime.callFunctionOn', {
      objectId: containerObjectId,
      arguments: [{ value: direction }],
      functionDeclaration: `function(dir) {
        const el = this instanceof Element ? this : null;
        if (!el) return null;
        const vw = Math.round(window.innerWidth || 0);
        const vh = Math.round(window.innerHeight || 0);
        let rect = el.getBoundingClientRect();
        const offscreen =
          rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw;
        if (offscreen) {
          try {
            el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
            rect = el.getBoundingClientRect();
          } catch {}
        }
        const style = window.getComputedStyle(el);
        const isVertical = dir === 'up' || dir === 'down';
        const overflowProp = isVertical ? style.overflowY : style.overflowX;
        const hasScrollableOverflow = isVertical
          ? el.scrollHeight > el.clientHeight + 1
          : el.scrollWidth > el.clientWidth + 1;
        const isScrollableContainer =
          (overflowProp === 'auto' ||
            overflowProp === 'scroll' ||
            overflowProp === 'overlay' ||
            el === document.documentElement ||
            el === document.body) &&
          hasScrollableOverflow;
        return {
          rect: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          },
          viewport: { width: vw, height: vh },
          metrics: {
            scrollLeft: el.scrollLeft,
            scrollTop: el.scrollTop,
            scrollWidth: el.scrollWidth,
            scrollHeight: el.scrollHeight,
            clientWidth: el.clientWidth,
            clientHeight: el.clientHeight,
          },
          isScrollableContainer,
        };
      }`,
      returnByValue: true,
    }).catch(() => null);

    const payload = inspectRes?.result?.value;
    if (!payload?.rect || !payload?.viewport || !payload?.metrics) {
      await sendCdp(tabId, 'Runtime.releaseObject', {
        objectId: containerObjectId,
      }).catch(() => {});
      return null;
    }

    const point = clampPointToViewportRect(payload.rect, payload.viewport);
    if (!point) {
      await sendCdp(tabId, 'Runtime.releaseObject', {
        objectId: containerObjectId,
      }).catch(() => {});
      return null;
    }

    const ownedObjectId = containerObjectId;
    containerObjectId = null;
    return {
      objectId: ownedObjectId,
      x: point.x,
      y: point.y,
      metrics: payload.metrics,
      isScrollableContainer: Boolean(payload.isScrollableContainer),
    };
  } finally {
    if (containerObjectId) {
      await sendCdp(tabId, 'Runtime.releaseObject', {
        objectId: containerObjectId,
      }).catch(() => {});
    }
    await sendCdp(tabId, 'Runtime.releaseObject', {
      objectId: sourceObjectId,
    }).catch(() => {});
  }
}

async function readScrollContainerMetrics(
  tabId: number,
  objectId: string
): Promise<ScrollContainerMetrics | null> {
  const res = await sendCdp<{
    result?: { value?: ScrollContainerMetrics | null };
  }>(tabId, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: `function() {
      if (!(this instanceof Element)) return null;
      return {
        scrollLeft: this.scrollLeft,
        scrollTop: this.scrollTop,
        scrollWidth: this.scrollWidth,
        scrollHeight: this.scrollHeight,
        clientWidth: this.clientWidth,
        clientHeight: this.clientHeight,
      };
    }`,
    returnByValue: true,
  }).catch(() => null);
  return res?.result?.value ?? null;
}

async function scrollContainerBySteps(
  tabId: number,
  objectId: string,
  steps: SmoothScrollStep[],
  signal: AbortSignal
): Promise<void> {
  for (const step of steps) {
    throwIfAborted(signal);
    await sendCdp(tabId, 'Runtime.callFunctionOn', {
      objectId,
      arguments: [{ value: step.deltaX }, { value: step.deltaY }],
      functionDeclaration: `function(dx, dy) {
        if (this instanceof Element && typeof this.scrollBy === 'function') {
          this.scrollBy({ left: dx, top: dy, behavior: 'instant' });
        }
      }`,
      returnByValue: true,
    });
    if (step.delayMs > 0) {
      await sleepAbortable(step.delayMs, signal);
    }
  }
}

interface VerifiedClickTarget {
  x: number;
  y: number;
  repositioned: boolean;
  hitVerified: boolean;
  occludedBy?: string;
}

async function verifyAndRefineRefClickPoint(
  tabId: number,
  backendNodeId: number,
  initial: { x: number; y: number }
): Promise<VerifiedClickTarget> {
  let x = initial.x;
  let y = initial.y;
  let repositioned = false;

  const fresh = await getElementCenter(tabId, backendNodeId).catch(() => null);
  if (fresh && hasPointShifted(initial, fresh, 2)) {
    x = fresh.x;
    y = fresh.y;
    repositioned = true;
  }

  try {
    const resolved = await sendCdp<{ object?: { objectId?: string } }>(
      tabId,
      'DOM.resolveNode',
      { backendNodeId }
    );
    const objectId = resolved.object?.objectId;
    if (!objectId) {
      return { x, y, repositioned, hitVerified: true };
    }
    try {
      const probeRes = await sendCdp<{
        result?: {
          value?: {
            hit: boolean;
            hitLabel?: string;
            rect?: RectLike;
            viewport?: ViewportBounds;
          };
        };
      }>(tabId, 'Runtime.callFunctionOn', {
        objectId,
        arguments: [{ value: x }, { value: y }],
        functionDeclaration: `function(px, py) {
          const el = this instanceof Element ? this : this?.parentElement;
          if (!el) return { hit: false };
          const deepElementFromPoint = (cx, cy) => {
            let cur = document.elementFromPoint(cx, cy);
            let guard = 0;
            while (cur && cur.shadowRoot && guard < 6) {
              const nested = cur.shadowRoot.elementFromPoint(cx, cy);
              if (!nested || nested === cur) break;
              cur = nested;
              guard += 1;
            }
            return cur;
          };
          const hitEl = deepElementFromPoint(px, py);
          const isMatch = Boolean(
            hitEl && (hitEl === el || el.contains(hitEl) || hitEl.contains(el))
          );
          if (isMatch) {
            return { hit: true };
          }
          const r = el.getBoundingClientRect();
          const hitTag = hitEl ? String(hitEl.tagName || '').toLowerCase() : 'none';
          const hitText = hitEl
            ? String(hitEl.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60)
            : '';
          return {
            hit: false,
            hitLabel: hitText ? hitTag + ' "' + hitText + '"' : hitTag,
            rect: {
              left: r.left,
              top: r.top,
              right: r.right,
              bottom: r.bottom,
              width: r.width,
              height: r.height,
            },
            viewport: {
              width: Math.round(window.innerWidth || 0),
              height: Math.round(window.innerHeight || 0),
            },
          };
        }`,
        returnByValue: true,
      });

      const probe = probeRes.result?.value;
      if (!probe || probe.hit) {
        return { x, y, repositioned, hitVerified: true };
      }

      if (probe.rect && probe.viewport) {
        const candidates = computeClickSamplePoints(probe.rect, probe.viewport).filter(
          (pt) => pt.x !== x || pt.y !== y
        );
        if (candidates.length > 0) {
          const altRes = await sendCdp<{
            result?: { value?: { x: number; y: number } | null };
          }>(tabId, 'Runtime.callFunctionOn', {
            objectId,
            arguments: [{ value: candidates }],
            functionDeclaration: `function(points) {
              const el = this instanceof Element ? this : this?.parentElement;
              if (!el || !Array.isArray(points)) return null;
              const deepElementFromPoint = (cx, cy) => {
                let cur = document.elementFromPoint(cx, cy);
                let guard = 0;
                while (cur && cur.shadowRoot && guard < 6) {
                  const nested = cur.shadowRoot.elementFromPoint(cx, cy);
                  if (!nested || nested === cur) break;
                  cur = nested;
                  guard += 1;
                }
                return cur;
              };
              for (const pt of points) {
                const hitEl = deepElementFromPoint(pt.x, pt.y);
                if (hitEl && (hitEl === el || el.contains(hitEl) || hitEl.contains(el))) {
                  return { x: pt.x, y: pt.y };
                }
              }
              return null;
            }`,
            returnByValue: true,
          });
          const alt = altRes.result?.value;
          if (alt && Number.isFinite(alt.x) && Number.isFinite(alt.y)) {
            return {
              x: alt.x,
              y: alt.y,
              repositioned: true,
              hitVerified: true,
            };
          }
        }
      }

      return {
        x,
        y,
        repositioned,
        hitVerified: false,
        ...(probe.hitLabel ? { occludedBy: probe.hitLabel } : {}),
      };
    } finally {
      await sendCdp(tabId, 'Runtime.releaseObject', { objectId }).catch(() => {});
    }
  } catch {
    return { x, y, repositioned, hitVerified: true };
  }
}

async function captureSnapshotData(
  tabId: number,
  origin: string,
  args: Record<string, unknown>,
  signal: AbortSignal
): Promise<{
  url: string;
  title: string;
  viewport: {
    width: number;
    height: number;
    scrollX: number;
    scrollY: number;
    scrollWidth: number;
    scrollHeight: number;
  };
  refCount: number;
  snapshot: string;
}> {
  const maxNodes =
    typeof args.maxNodes === 'number' && args.maxNodes > 0
      ? Math.min(args.maxNodes, 2000)
      : 400;
  const interactiveOnly = Boolean(args.interactiveOnly);
  const [ax, metrics] = await Promise.all([
    sendCdp<{ nodes?: CdpAxNode[] }>(tabId, 'Accessibility.getFullAXTree'),
    readViewportMetrics(tabId),
  ]);
  throwIfAborted(signal);
  const { text, refMap } = formatAxSnapshot(ax.nodes ?? [], {
    maxNodes,
    interactiveOnly,
  });
  tabRefs.set(tabId, refMap);
  return {
    url: metrics.url || origin,
    title: metrics.title,
    viewport: {
      width: metrics.width,
      height: metrics.height,
      scrollX: metrics.scrollX,
      scrollY: metrics.scrollY,
      scrollWidth: metrics.scrollWidth,
      scrollHeight: metrics.scrollHeight,
    },
    refCount: refMap.size,
    snapshot: text,
  };
}

async function resolveTargetPoint(
  tabId: number,
  args: Record<string, unknown>
): Promise<{
  x: number;
  y: number;
  ref: string | null;
  backendNodeId: number | null;
}> {
  if (typeof args.ref === 'string' && args.ref.trim().length > 0) {
    const ref = args.ref.trim();
    const backendNodeId = resolveRefBackendNodeId(tabId, ref);
    const { x, y } = await getElementCenter(tabId, backendNodeId);
    return { x, y, ref, backendNodeId };
  }
  const coords = parseOptionalCoordinates(args);
  if (coords) {
    return { x: coords.x, y: coords.y, ref: null, backendNodeId: null };
  }
  throw new BrowserControlError(
    'INVALID_ARGUMENT',
    'Provide either an element ref (from browser_snapshot) or viewport coordinates (x, y).'
  );
}

async function dispatchMouseClick(
  tabId: number,
  x: number,
  y: number,
  options: {
    button?: 'left' | 'right' | 'middle';
    clickCount?: number;
    modifiers?: number;
  } = {}
): Promise<void> {
  const button = options.button ?? 'left';
  const clickCount = options.clickCount ?? 1;
  const modifiers = options.modifiers ?? 0;

  await sendCdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    modifiers,
  });

  for (let count = 1; count <= clickCount; count += 1) {
    await sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button,
      clickCount: count,
      modifiers,
    });
    await sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button,
      clickCount: count,
      modifiers,
    });
  }
}

async function dispatchKeyPress(
  tabId: number,
  rawKey: string,
  modifiersMask = 0
): Promise<void> {
  const spec = resolveKeySpec(rawKey, modifiersMask);
  const downParams: Record<string, unknown> = {
    type: spec.useKeyDown ? 'keyDown' : 'rawKeyDown',
    key: spec.key,
    modifiers: modifiersMask,
  };
  if (spec.code) downParams.code = spec.code;
  if (spec.windowsVirtualKeyCode !== undefined) {
    downParams.windowsVirtualKeyCode = spec.windowsVirtualKeyCode;
    downParams.nativeVirtualKeyCode = spec.nativeVirtualKeyCode ?? spec.windowsVirtualKeyCode;
  }
  if (spec.text !== undefined) {
    downParams.text = spec.text;
    downParams.unmodifiedText = spec.unmodifiedText ?? spec.text;
  }
  if (spec.commands) {
    downParams.commands = spec.commands;
  }

  const upParams: Record<string, unknown> = {
    type: 'keyUp',
    key: spec.key,
    modifiers: modifiersMask,
  };
  if (spec.code) upParams.code = spec.code;
  if (spec.windowsVirtualKeyCode !== undefined) {
    upParams.windowsVirtualKeyCode = spec.windowsVirtualKeyCode;
    upParams.nativeVirtualKeyCode = spec.nativeVirtualKeyCode ?? spec.windowsVirtualKeyCode;
  }

  await sendCdp(tabId, 'Input.dispatchKeyEvent', downParams);
  await sendCdp(tabId, 'Input.dispatchKeyEvent', upParams);
}

async function normalizeViewportScreenshotPng(
  base64Png: string,
  viewportWidth: number,
  viewportHeight: number,
  fullPage: boolean
): Promise<{ base64Png: string; imageWidth: number; imageHeight: number }> {
  try {
    const response = await fetch(`data:image/png;base64,${base64Png}`);
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob);
    try {
      const targetW = Math.round(viewportWidth);
      const targetH = Math.round(viewportHeight);
      const shouldNormalize =
        !fullPage &&
        targetW > 0 &&
        targetH > 0 &&
        (bitmap.width !== targetW || bitmap.height !== targetH);

      if (!shouldNormalize) {
        return {
          base64Png,
          imageWidth: bitmap.width,
          imageHeight: bitmap.height,
        };
      }

      const canvas = new OffscreenCanvas(targetW, targetH);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        return {
          base64Png,
          imageWidth: bitmap.width,
          imageHeight: bitmap.height,
        };
      }
      ctx.drawImage(bitmap, 0, 0, targetW, targetH);
      const normalizedBlob = await canvas.convertToBlob({ type: 'image/png' });
      const bytes = new Uint8Array(await normalizedBlob.arrayBuffer());
      return {
        base64Png: uint8ToBase64(bytes),
        imageWidth: targetW,
        imageHeight: targetH,
      };
    } finally {
      bitmap.close();
    }
  } catch {
    return {
      base64Png,
      imageWidth: Math.round(viewportWidth),
      imageHeight: Math.round(viewportHeight),
    };
  }
}

export function registerCdpListeners(): void {
  if (listenersRegistered) {
    return;
  }
  listenersRegistered = true;

  chrome.debugger.onEvent.addListener((source, method, rawParams) => {
    const tabId = source.tabId;
    if (tabId === undefined) return;
    const params = asRecord(rawParams);

    if (method === 'Log.entryAdded') {
      const entry = asRecord(params.entry);
      pushBounded(consoleLogs, tabId, {
        level: normalizeConsoleLevel(entry.level ?? 'info'),
        text: String(entry.text ?? ''),
        timestamp: typeof entry.timestamp === 'number' ? entry.timestamp : Date.now(),
      });
      return;
    }

    if (method === 'Runtime.consoleAPICalled') {
      const argsList = Array.isArray(params.args) ? params.args : [];
      const text = argsList
        .map((arg) => {
          const item = asRecord(arg);
          if (item.value !== undefined) return String(item.value);
          return String(item.description ?? item.type ?? '');
        })
        .join(' ');
      pushBounded(consoleLogs, tabId, {
        level: normalizeConsoleLevel(params.type ?? 'log'),
        text,
        timestamp: typeof params.timestamp === 'number' ? params.timestamp : Date.now(),
      });
      return;
    }

    if (method === 'Network.requestWillBeSent') {
      const request = asRecord(params.request);
      pushBounded(networkLogs, tabId, {
        requestId: String(params.requestId ?? ''),
        url: String(request.url ?? ''),
        method: String(request.method ?? 'GET'),
      });
      return;
    }

    if (method === 'Network.responseReceived') {
      const requestId = String(params.requestId ?? '');
      const response = asRecord(params.response);
      const list = networkLogs.get(tabId);
      const entry = list?.find((item) => item.requestId === requestId);
      if (entry) {
        const status = typeof response.status === 'number' ? response.status : undefined;
        entry.status = status;
        if (status !== undefined && status >= 400) {
          entry.failed = true;
        }
      }
      return;
    }

    if (method === 'Network.loadingFailed') {
      const requestId = String(params.requestId ?? '');
      const list = networkLogs.get(tabId);
      const entry = list?.find((item) => item.requestId === requestId);
      if (entry) {
        entry.failed = true;
        entry.errorText = String(params.errorText ?? 'Failed');
      }
    }
  });

  chrome.debugger.onDetach.addListener((source, reason) => {
    const detachedTabId = source.tabId;
    if (detachedTabId !== undefined) {
      attachedTabs.delete(detachedTabId);
      void hideOverlay(detachedTabId);
    }
    if (reason === 'canceled_by_user') {
      if (detachedTabId !== undefined) {
        let abortedAny = false;
        for (const [reqKey, entry] of [...activeRequests.entries()]) {
          if (entry.tabId === detachedTabId) {
            entry.controller.abort('USER_TAKEOVER');
            activeAborts.delete(entry.controller);
            requestAborts.delete(reqKey);
            activeRequests.delete(reqKey);
            abortedAny = true;
          }
        }
        const ownerSessionKey = getTabOwner(detachedTabId)?.sessionKey ?? null;
        if (!abortedAny && activeRequests.size <= 1) {
          for (const controller of [...activeAborts]) {
            controller.abort('USER_TAKEOVER');
            activeAborts.delete(controller);
          }
        }
        tabTakeoverListener?.(detachedTabId, ownerSessionKey);
      } else {
        for (const controller of [...activeAborts]) {
          controller.abort('USER_TAKEOVER');
          activeAborts.delete(controller);
        }
      }
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    clearTabState(tabId);
  });
}

export async function stopSessionControl(sessionKey: string): Promise<void> {
  const tabsToStop = new Set<number>(getSessionTabIds(sessionKey));

  for (const [reqKey, entry] of [...activeRequests.entries()]) {
    if (entry.sessionKey === sessionKey) {
      if (entry.tabId !== null) {
        tabsToStop.add(entry.tabId);
      }
      entry.controller.abort('USER_TAKEOVER');
      activeAborts.delete(entry.controller);
      requestAborts.delete(reqKey);
      activeRequests.delete(reqKey);
    }
  }

  await Promise.all(
    [...tabsToStop].map(async (tabId) => {
      if (attachedTabs.has(tabId)) {
        await detachDebugger(tabId);
      } else {
        await hideOverlay(tabId);
      }
    })
  );
}

export async function emergencyStopAll(): Promise<void> {
  requestAborts.clear();
  activeRequests.clear();
  for (const controller of [...activeAborts]) {
    controller.abort('USER_TAKEOVER');
    activeAborts.delete(controller);
  }

  await Promise.all([...attachedTabs].map((tabId) => detachDebugger(tabId)));

  const { tabs: groupTabs } = await getAntigravitySharedTabs();
  await Promise.all(
    groupTabs.map((tab) =>
      tab.id !== undefined ? hideOverlay(tab.id) : Promise.resolve()
    )
  );
}

export async function executeBrowserTool(
  tool: string,
  args: Record<string, unknown>,
  onActivity?: (label: string | null) => void,
  requestId?: string,
  session?: ToolSessionContext | null
): Promise<{ data: unknown; origin: string | null }> {
  const { controller, setTabId, cleanup } = createAbortableSignal(
    requestId,
    session?.sessionKey ?? null
  );
  const label = getActionLabel(tool);
  let targetTabForOverlay: number | null = null;
  if (tool !== 'browser_list_tabs' && tool !== 'browser_configure_tab_group') {
    onActivity?.(label);
  }

  try {
    if (tool === 'browser_configure_tab_group') {
      const configured = await configureTabGroupFromAgent({
        prefix: args.prefix,
        format: args.format,
        scope: args.scope,
        reset: args.reset,
        sessionKey: session?.sessionKey ?? null,
      });
      if (!configured.ok) {
        throw new BrowserControlError(configured.code, configured.message);
      }
      return { data: configured.data, origin: null };
    }

    if (tool === 'browser_list_tabs') {
      const { groups, tabs } = await getAntigravitySharedTabs();
      if (groups.length === 0) {
        return { data: { tabs: [], groupId: null, groupIds: [] }, origin: null };
      }
      const callerKey = session?.sessionKey ?? null;
      const visibleTabs = tabs
        .filter((tab) => {
          if (typeof tab.id !== 'number') {
            return false;
          }
          const owner = getTabOwner(tab.id);
          if (!callerKey || !owner) {
            return true;
          }
          return owner.sessionKey === callerKey;
        })
        .map((tab) => {
          const owner = typeof tab.id === 'number' ? getTabOwner(tab.id) : null;
          const groupMeta =
            typeof tab.groupId === 'number' ? getManagedGroupMeta(tab.groupId) : null;
          return {
            tabId: tab.id,
            windowId: tab.windowId,
            groupId: tab.groupId,
            title: tab.title ?? '',
            url: tab.url ?? '',
            active: tab.active,
            sessionKey: owner?.sessionKey ?? groupMeta?.sessionKey ?? null,
            agentLabel: owner?.label ?? groupMeta?.label ?? null,
            groupColor: owner?.color ?? groupMeta?.color ?? 'blue',
            sharedManually: owner === null,
          };
        });
      const visibleGroupIds = Array.from(
        new Set(
          visibleTabs
            .map((tab) => tab.groupId)
            .filter((gid): gid is number => typeof gid === 'number' && gid > 0)
        )
      );
      return {
        data: {
          groupId: visibleGroupIds[0] ?? groups[0].id,
          groupIds: visibleGroupIds.length > 0 ? visibleGroupIds : groups.map((g) => g.id),
          tabs: visibleTabs,
        },
        origin: null,
      };
    }

    if (tool === 'browser_request_access') {
      if (!accessRequestHandler) {
        throw new BrowserControlError(
          'ACCESS_REQUEST_UNAVAILABLE',
          'Tab access requests are not initialized in the extension service worker.'
        );
      }
      return await accessRequestHandler(args, controller.signal, session);
    }

    if (tool === 'browser_open_tab') {
      const url = String(args.url ?? '');
      const check = isUrlAllowed(url);
      if (!check.allowed) {
        throw new BrowserControlError('URL_BLOCKED', check.reason);
      }
      const waitForLoad = args.waitForLoad !== false;
      const timeoutMs =
        typeof args.timeoutMs === 'number' && args.timeoutMs >= 500
          ? Math.min(args.timeoutMs, 30_000)
          : 12_000;
      const requestedWindowId =
        typeof args.windowId === 'number' &&
        Number.isInteger(args.windowId) &&
        args.windowId > 0
          ? args.windowId
          : undefined;

      let targetWindowId = requestedWindowId;
      if (targetWindowResolver) {
        const resolution = await targetWindowResolver(
          { url, origin: check.origin, requestedWindowId, session },
          controller.signal
        );
        if (!resolution.approved) {
          if (resolution.reason === 'USER_TAKEOVER') {
            throw new BrowserControlError(
              'USER_TAKEOVER',
              'User stopped automation and took over control.'
            );
          }
          return {
            data: {
              opened: false,
              approved: false,
              reason: resolution.reason,
              message: resolution.message,
            },
            origin: null,
          };
        }
        targetWindowId = resolution.windowId;
      }

      const createProps: chrome.tabs.CreateProperties = { url, active: false };
      if (targetWindowId !== undefined) {
        createProps.windowId = targetWindowId;
      }
      const created = await chrome.tabs.create(createProps);
      if (created.id === undefined) {
        throw new BrowserControlError('TAB_CREATE_FAILED', 'Chromium did not return a tab ID.');
      }
      setTabId(created.id);
      const groupId = await ensureAntigravityTabGroup(created.id, session, {
        assignOwner: true,
        collapseIfNew: true,
      });

      let loaded = false;
      if (waitForLoad) {
        const loadResult = await waitForTabLoad(
          created.id,
          controller.signal,
          timeoutMs,
          true
        );
        loaded = loadResult.loaded;
        await sleepAbortable(150, controller.signal);
      }

      const finalTab = await chrome.tabs.get(created.id);
      const finalUrl = finalTab.url || url;
      let finalOrigin = check.origin;
      if (finalUrl && finalUrl !== 'about:blank') {
        const finalCheck = isUrlAllowed(finalUrl);
        if (!finalCheck.allowed) {
          throw new BrowserControlError('URL_BLOCKED', finalCheck.reason);
        }
        finalOrigin = finalCheck.origin;
      }

      let snapshotExtra: Record<string, unknown> = {};
      if (args.includeSnapshot === true && finalUrl && finalUrl !== 'about:blank') {
        targetTabForOverlay = created.id;
        clearIdleDetachTimer(created.id);
        await ensureAttached(created.id, session, controller.signal);
        throwIfAborted(controller.signal);
        const snap = await captureSnapshotData(
          created.id,
          finalOrigin,
          args,
          controller.signal
        );
        snapshotExtra = {
          viewport: snap.viewport,
          refCount: snap.refCount,
          snapshot: snap.snapshot,
        };
      }

      return {
        data: {
          tabId: created.id,
          windowId: finalTab.windowId,
          url: finalUrl,
          title: finalTab.title ?? '',
          origin: finalOrigin,
          groupId,
          loaded,
          ...snapshotExtra,
        },
        origin: finalOrigin,
      };
    }

    const tabId = parseTabId(args);
    targetTabForOverlay = tabId;
    setTabId(tabId);
    const overlayTheme = resolveOverlayTheme(tabId, session);

    return await runTabQueued(
      tabId,
      controller.signal,
      async () => {
        clearIdleDetachTimer(tabId);

        if (tool === 'browser_close_tab') {
          const tab = await assertTabIsolated(tabId, session);
          const origin = tab.url ? new URL(tab.url).origin : null;
          if (attachedTabs.has(tabId)) {
            await detachDebugger(tabId);
          }
          await chrome.tabs.remove(tabId);
          clearTabState(tabId);
          targetTabForOverlay = null;
          return { data: { closedTabId: tabId }, origin };
        }

        if (tool === 'browser_release_tab') {
          const tab = await assertTabIsolated(tabId, session);
          let origin: string | null = null;
          if (tab.url) {
            try {
              origin = new URL(tab.url).origin;
            } catch {
              origin = null;
            }
          }
          await releaseTabControl(tabId);
          const shouldUngroup = args.ungroup !== false;
          const rawReason =
            typeof args.reason === 'string'
              ? args.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200)
              : '';
          if (shouldUngroup) {
            await unshareTab(tabId);
          } else {
            await restoreTabMuteIfExtensionMuted(tabId);
          }
          targetTabForOverlay = null;
          return {
            data: {
              releasedTabId: tabId,
              ungrouped: shouldUngroup,
              url: tab.url ?? '',
              title: tab.title ?? '',
              ...(rawReason ? { reason: rawReason } : {}),
            },
            origin,
          };
        }

        if (tool === 'browser_navigate') {
          const existingTab = await assertTabIsolated(tabId, session);
          const url = String(args.url ?? '');
          const check = isUrlAllowed(url);
          if (!check.allowed) {
            throw new BrowserControlError('URL_BLOCKED', check.reason);
          }
          const waitForLoad = args.waitForLoad !== false;
          const timeoutMs =
            typeof args.timeoutMs === 'number' && args.timeoutMs >= 500
              ? Math.min(args.timeoutMs, 30_000)
              : 15_000;

          tabRefs.delete(tabId);
          await showOverlay(tabId, label, overlayTheme);

          const hashOnly = isHashOnlyNavigation(existingTab.url ?? '', url);
          let loaded = true;
          if (waitForLoad && !hashOnly) {
            const loadPromise = waitForTabLoad(tabId, controller.signal, timeoutMs, false);
            await chrome.tabs.update(tabId, { url });
            const loadResult = await loadPromise;
            loaded = loadResult.loaded;
            await sleepAbortable(150, controller.signal);
          } else {
            await chrome.tabs.update(tabId, { url });
            await sleepAbortable(150, controller.signal);
          }

          const finalTab = await chrome.tabs.get(tabId);
          const finalUrl = finalTab.url || url;
          let finalOrigin = check.origin;
          if (finalUrl && finalUrl !== 'about:blank') {
            const finalCheck = isUrlAllowed(finalUrl);
            if (!finalCheck.allowed) {
              if (attachedTabs.has(tabId)) {
                await detachDebugger(tabId);
              }
              throw new BrowserControlError('URL_BLOCKED', finalCheck.reason);
            }
            finalOrigin = finalCheck.origin;
          }

          let snapshotExtra: Record<string, unknown> = {};
          if (args.includeSnapshot === true && finalUrl && finalUrl !== 'about:blank') {
            await ensureAttached(tabId, session, controller.signal);
            throwIfAborted(controller.signal);
            const snap = await captureSnapshotData(
              tabId,
              finalOrigin,
              args,
              controller.signal
            );
            snapshotExtra = {
              viewport: snap.viewport,
              refCount: snap.refCount,
              snapshot: snap.snapshot,
            };
          }

          return {
            data: {
              tabId,
              url: finalUrl,
              title: finalTab.title ?? '',
              origin: finalOrigin,
              loaded,
              ...snapshotExtra,
            },
            origin: finalOrigin,
          };
        }

        const origin = await ensureAttached(tabId, session, controller.signal);
        throwIfAborted(controller.signal);
        await showOverlay(tabId, label, overlayTheme);

        switch (tool) {
          case 'browser_snapshot': {
            const snap = await captureSnapshotData(tabId, origin, args, controller.signal);
            return {
              data: {
                tabId,
                origin,
                url: snap.url,
                title: snap.title,
                viewport: snap.viewport,
                refCount: snap.refCount,
                snapshot: snap.snapshot,
              },
              origin,
            };
          }

          case 'browser_screenshot': {
            const fullPage = Boolean(args.fullPage);
            const metrics = await readViewportMetrics(tabId);
            await hideOverlay(tabId);
            try {
              const shot = await sendCdp<{ data: string }>(tabId, 'Page.captureScreenshot', {
                format: 'png',
                captureBeyondViewport: fullPage,
              });
              const normalized = await normalizeViewportScreenshotPng(
                shot.data,
                metrics.width,
                metrics.height,
                fullPage
              );
              return {
                data: {
                  tabId,
                  origin,
                  fullPage,
                  base64Png: normalized.base64Png,
                  viewportWidth: metrics.width,
                  viewportHeight: metrics.height,
                  devicePixelRatio: metrics.devicePixelRatio,
                  imageWidth: normalized.imageWidth,
                  imageHeight: normalized.imageHeight,
                },
                origin,
              };
            } finally {
              await showOverlay(tabId, label, overlayTheme);
            }
          }

          case 'browser_click': {
            const target = await resolveTargetPoint(tabId, args);
            throwIfAborted(controller.signal);
            const tabBefore = await chrome.tabs.get(tabId).catch(() => null);
            const urlBefore = tabBefore?.url ?? '';
            const button =
              args.button === 'right' || args.button === 'middle' ? args.button : 'left';
            const clickCount =
              typeof args.clickCount === 'number' && Number.isInteger(args.clickCount)
                ? Math.min(3, Math.max(1, args.clickCount))
                : 1;
            const modifiers = toModifierBitmask(args.modifiers);

            await sendOverlayAction(
              tabId,
              'click',
              target.x,
              target.y,
              controller.signal,
              overlayTheme
            );

            let clickX = target.x;
            let clickY = target.y;
            let repositioned = false;
            let hitVerified: boolean | undefined;
            let occludedBy: string | undefined;

            if (target.backendNodeId !== null) {
              const verified = await verifyAndRefineRefClickPoint(
                tabId,
                target.backendNodeId,
                { x: target.x, y: target.y }
              );
              clickX = verified.x;
              clickY = verified.y;
              repositioned = verified.repositioned;
              hitVerified = verified.hitVerified;
              occludedBy = verified.occludedBy;
              if (repositioned) {
                await sendOverlayAction(
                  tabId,
                  'click',
                  clickX,
                  clickY,
                  controller.signal,
                  overlayTheme,
                  true
                );
              }
            }

            await dispatchMouseClick(tabId, clickX, clickY, {
              button,
              clickCount,
              modifiers,
            });
            await sleepAbortable(60, controller.signal);
            const tabAfter = await chrome.tabs.get(tabId).catch(() => null);
            const urlAfter = tabAfter?.url ?? urlBefore;
            const urlChanged = Boolean(urlAfter && urlBefore && urlAfter !== urlBefore);

            let snapshotExtra: Record<string, unknown> = {};
            let finalOrigin = origin;
            if (args.includeSnapshot === true) {
              if (urlAfter) {
                try {
                  finalOrigin = new URL(urlAfter).origin;
                } catch {
                  // Keep existing origin.
                }
              }
              const snap = await captureSnapshotData(
                tabId,
                finalOrigin,
                args,
                controller.signal
              );
              snapshotExtra = {
                viewport: snap.viewport,
                refCount: snap.refCount,
                snapshot: snap.snapshot,
              };
            }

            return {
              data: {
                tabId,
                ...(target.ref ? { clickedRef: target.ref } : {}),
                x: clickX,
                y: clickY,
                button,
                clickCount,
                ...(urlAfter ? { url: urlAfter } : {}),
                urlChanged,
                ...(repositioned ? { repositioned: true } : {}),
                ...(hitVerified !== undefined ? { hitVerified } : {}),
                ...(occludedBy ? { occludedBy } : {}),
                ...snapshotExtra,
              },
              origin: finalOrigin,
            };
          }

          case 'browser_hover': {
            const target = await resolveTargetPoint(tabId, args);
            throwIfAborted(controller.signal);
            await sendOverlayAction(
              tabId,
              'hover',
              target.x,
              target.y,
              controller.signal,
              overlayTheme
            );
            let hoverX = target.x;
            let hoverY = target.y;
            if (target.backendNodeId !== null) {
              const fresh = await getElementCenter(tabId, target.backendNodeId).catch(
                () => null
              );
              if (fresh && hasPointShifted(target, fresh, 2)) {
                hoverX = fresh.x;
                hoverY = fresh.y;
                await sendOverlayAction(
                  tabId,
                  'hover',
                  hoverX,
                  hoverY,
                  controller.signal,
                  overlayTheme,
                  true
                );
              }
            }
            await sendCdp(tabId, 'Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: hoverX,
              y: hoverY,
            });
            return {
              data: {
                tabId,
                ...(target.ref ? { hoveredRef: target.ref } : {}),
                x: hoverX,
                y: hoverY,
              },
              origin,
            };
          }

          case 'browser_type': {
            const text = String(args.text ?? '');
            const hasRef = typeof args.ref === 'string' && args.ref.trim().length > 0;
            const coords = parseOptionalCoordinates(args);
            let usedRef: string | null = null;

            if (hasRef) {
              usedRef = String(args.ref).trim();
              const backendNodeId = resolveRefBackendNodeId(tabId, usedRef);
              let clickedBox = false;
              try {
                // Resolve box geometry and glide/click BEFORE DOM.focus so React/SPA
                // inputs that re-render on focus do not invalidate backendNodeId first.
                const initialPos = await getElementCenter(tabId, backendNodeId);
                throwIfAborted(controller.signal);
                await sendOverlayAction(
                  tabId,
                  'focus',
                  initialPos.x,
                  initialPos.y,
                  controller.signal,
                  overlayTheme
                );
                let focusX = initialPos.x;
                let focusY = initialPos.y;
                const freshPos = await getElementCenter(tabId, backendNodeId).catch(
                  () => null
                );
                if (freshPos && hasPointShifted(initialPos, freshPos, 2)) {
                  focusX = freshPos.x;
                  focusY = freshPos.y;
                  await sendOverlayAction(
                    tabId,
                    'focus',
                    focusX,
                    focusY,
                    controller.signal,
                    overlayTheme,
                    true
                  );
                }
                await dispatchMouseClick(tabId, focusX, focusY, {
                  button: 'left',
                  clickCount: 1,
                });
                clickedBox = true;
              } catch (err) {
                if (err instanceof BrowserControlError && err.code === 'USER_TAKEOVER') {
                  throw err;
                }
                // Fall back to DOM.focus when the element has no clickable bounding box.
                await sendCdp(tabId, 'DOM.focus', { backendNodeId });
              }
          if (clickedBox) {
            // Ensure focus landed if clicking a wrapper did not focus an editable element.
            const activeCheck = await sendCdp<{ result?: { value?: boolean } }>(
              tabId,
              'Runtime.evaluate',
              {
                expression: `(() => {
                  const el = document.activeElement;
                  return Boolean(
                    el &&
                    (el instanceof HTMLInputElement ||
                      el instanceof HTMLTextAreaElement ||
                      (el instanceof HTMLElement && el.isContentEditable))
                  );
                })()`,
                returnByValue: true,
              }
            );
            if (!activeCheck.result?.value) {
              try {
                await sendCdp(tabId, 'DOM.focus', { backendNodeId });
              } catch {
                // Non-fatal if node re-rendered after click.
              }
            }
          }
        } else if (coords) {
          await sendOverlayAction(
            tabId,
            'focus',
            coords.x,
            coords.y,
            controller.signal,
            overlayTheme
          );
          await dispatchMouseClick(tabId, coords.x, coords.y, {
            button: 'left',
            clickCount: 1,
          });
        }

        const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
        const isTabVisible = Boolean(tabInfo?.active);

        throwIfAborted(controller.signal);
        await sleepAbortable(isTabVisible ? 120 : 30, controller.signal);

        if (args.clear) {
          // Use native Blink selectAll + deleteBackward commands so rich editors
          // (Lexical, Draft.js, ProseMirror, Slate) update their internal state safely.
          await dispatchKeyPress(tabId, 'a', 2);
          await dispatchKeyPress(tabId, 'Backspace', 0);
          await sleepAbortable(isTabVisible ? 80 : 20, controller.signal);

          // Safe fallback for native <input>/<textarea> only (never mutate contenteditable DOM).
          await sendCdp(tabId, 'Runtime.evaluate', {
            expression: `(() => {
              const el = document.activeElement;
              if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
                if (el.value.length > 0) {
                  const proto = el instanceof HTMLTextAreaElement
                    ? HTMLTextAreaElement.prototype
                    : HTMLInputElement.prototype;
                  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                  if (setter) setter.call(el, '');
                  else el.value = '';
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                }
              }
            })()`,
            returnByValue: true,
          });
        }

        const chunks = splitTextForTyping(text);
        for (let i = 0; i < chunks.length; i += 1) {
          throwIfAborted(controller.signal);
          const chunk = chunks[i];
          if (chunk.length > 0) {
            if (isTabVisible) {
              const steps = planOrganicTypingSteps(chunk);
              for (let s = 0; s < steps.length; s += 1) {
                throwIfAborted(controller.signal);
                await sendCdp(tabId, 'Input.insertText', { text: steps[s].text });
                if (s < steps.length - 1) {
                  await sleepAbortable(steps[s].delayMs, controller.signal);
                }
              }
            } else {
              await sendCdp(tabId, 'Input.insertText', { text: chunk });
            }
          }
          if (i < chunks.length - 1) {
            if (isTabVisible) {
              await sleepAbortable(70, controller.signal);
            }
            // Shift+Enter inserts a line break without accidentally submitting chat inputs.
            await dispatchKeyPress(tabId, 'Enter', 8);
            if (isTabVisible) {
              await sleepAbortable(60, controller.signal);
            }
          }
        }

        if (args.submit) {
          if (isTabVisible) {
            await sleepAbortable(260, controller.signal);
          }
          await dispatchKeyPress(tabId, 'Enter', 0);
        }

        return {
          data: {
            tabId,
            ...(usedRef ? { ref: usedRef } : {}),
            typedLength: text.length,
          },
          origin,
        };
      }

      case 'browser_press_key': {
        const key = String(args.key ?? '');
        if (!key) {
          throw new BrowserControlError('INVALID_ARGUMENT', 'A non-empty key name is required.');
        }
        const modifiers = toModifierBitmask(args.modifiers);
        await dispatchKeyPress(tabId, key, modifiers);
        return { data: { tabId, key }, origin };
      }

      case 'browser_select': {
        const backendNodeId = resolveRefBackendNodeId(tabId, args.ref);
        const value = String(args.value ?? '');
        try {
          const { x, y } = await getElementCenter(tabId, backendNodeId);
          await sendOverlayAction(tabId, 'focus', x, y, controller.signal, overlayTheme);
        } catch {
          // Best-effort visual focus cursor glide.
        }
        const resolved = await sendCdp<{ object?: { objectId?: string } }>(
          tabId,
          'DOM.resolveNode',
          { backendNodeId }
        );
        if (!resolved.object?.objectId) {
          throw new BrowserControlError(
            'ELEMENT_NOT_FOUND',
            `Could not resolve element ref "${String(args.ref)}".`
          );
        }
        const evalResult = await sendCdp<{ result?: { value?: unknown } }>(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId: resolved.object.objectId,
            arguments: [{ value }],
            functionDeclaration: `function(target) {
              const options = Array.from(this.options || []);
              const match = options.find((o) => o.value === target || o.textContent.trim() === target);
              if (!match) return { ok: false };
              this.value = match.value;
              this.dispatchEvent(new Event('input', { bubbles: true }));
              this.dispatchEvent(new Event('change', { bubbles: true }));
              return { ok: true, value: this.value };
            }`,
            returnByValue: true,
          }
        );
        return { data: { tabId, ref: args.ref, selected: evalResult.result?.value }, origin };
      }

      case 'browser_scroll': {
        const direction = String(args.direction ?? 'down');
        const amount =
          typeof args.amount === 'number' && args.amount > 0 ? args.amount : 480;

        let deltaX = 0;
        let deltaY = 0;
        if (direction === 'down') deltaY = amount;
        else if (direction === 'up') deltaY = -amount;
        else if (direction === 'right') deltaX = amount;
        else if (direction === 'left') deltaX = -amount;

        let wheelX = 400;
        let wheelY = 300;
        let targetRef: string | null = null;
        let containerTarget: ResolvedScrollContainer | null = null;

        if (typeof args.ref === 'string' && args.ref.trim().length > 0) {
          targetRef = args.ref.trim();
          const backendNodeId = resolveRefBackendNodeId(tabId, targetRef);
          containerTarget = await resolveScrollContainerTarget(
            tabId,
            backendNodeId,
            direction
          );
          if (containerTarget) {
            wheelX = containerTarget.x;
            wheelY = containerTarget.y;
          } else {
            const center = await getElementCenter(tabId, backendNodeId);
            const metrics = await readViewportMetrics(tabId);
            const clamped = clampPointToViewportRect(
              {
                left: center.x - 1,
                top: center.y - 1,
                right: center.x + 1,
                bottom: center.y + 1,
                width: 2,
                height: 2,
              },
              { width: metrics.width || 1280, height: metrics.height || 800 }
            );
            wheelX = clamped?.x ?? center.x;
            wheelY = clamped?.y ?? center.y;
          }
        } else {
          const coords = parseOptionalCoordinates(args);
          if (coords) {
            wheelX = coords.x;
            wheelY = coords.y;
          } else {
            const metrics = await readViewportMetrics(tabId);
            if (metrics.width > 0 && metrics.height > 0) {
              wheelX = Math.round(metrics.width / 2);
              wheelY = Math.round(metrics.height / 2);
            }
          }
        }

        try {
          const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
          const isTabVisible = Boolean(tabInfo?.active);
          let reducedMotion = !isTabVisible;
          if (isTabVisible) {
            const motionEval = await sendCdp<{ result?: { value?: boolean } }>(
              tabId,
              'Runtime.evaluate',
              {
                expression:
                  "Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)",
                returnByValue: true,
              }
            ).catch(() => null);
            if (motionEval?.result?.value === true) {
              reducedMotion = true;
            }
          }

          const scrollSteps = planSmoothScrollSteps(deltaX, deltaY, { reducedMotion });
          for (const step of scrollSteps) {
            throwIfAborted(controller.signal);
            await sendCdp(tabId, 'Input.dispatchMouseEvent', {
              type: 'mouseWheel',
              x: wheelX,
              y: wheelY,
              deltaX: step.deltaX,
              deltaY: step.deltaY,
            });
            if (step.delayMs > 0) {
              await sleepAbortable(step.delayMs, controller.signal);
            }
          }

          let containerSummary: ReturnType<typeof summarizeScrollState> | null = null;
          if (containerTarget) {
            let afterMetrics = await readScrollContainerMetrics(
              tabId,
              containerTarget.objectId
            );
            const moved =
              afterMetrics !== null &&
              (Math.abs(afterMetrics.scrollTop - containerTarget.metrics.scrollTop) > 0 ||
                Math.abs(afterMetrics.scrollLeft - containerTarget.metrics.scrollLeft) > 0);
            if (
              !moved &&
              containerTarget.isScrollableContainer &&
              canScrollContainerInDirection(containerTarget.metrics, direction)
            ) {
              await scrollContainerBySteps(
                tabId,
                containerTarget.objectId,
                scrollSteps,
                controller.signal
              );
              afterMetrics = await readScrollContainerMetrics(
                tabId,
                containerTarget.objectId
              );
            }
            if (afterMetrics) {
              containerSummary = summarizeScrollState(afterMetrics);
            }
          }

          return {
            data: {
              tabId,
              ...(targetRef ? { ref: targetRef } : {}),
              direction,
              deltaX,
              deltaY,
              x: wheelX,
              y: wheelY,
              ...(containerSummary ? { container: containerSummary } : {}),
            },
            origin,
          };
        } finally {
          if (containerTarget) {
            await sendCdp(tabId, 'Runtime.releaseObject', {
              objectId: containerTarget.objectId,
            }).catch(() => {});
          }
        }
      }

      case 'browser_wait': {
        const text =
          typeof args.text === 'string' && args.text.length > 0 ? args.text : null;
        const textGone =
          typeof args.textGone === 'string' && args.textGone.length > 0
            ? args.textGone
            : null;
        const selector =
          typeof args.selector === 'string' && args.selector.length > 0
            ? args.selector
            : null;
        const urlIncludes =
          typeof args.urlIncludes === 'string' && args.urlIncludes.length > 0
            ? args.urlIncludes
            : null;

        if (!text && !textGone && !selector && !urlIncludes) {
          throw new BrowserControlError(
            'INVALID_ARGUMENT',
            'Provide at least one wait condition: text, textGone, selector, or urlIncludes.'
          );
        }

        const timeoutMs =
          typeof args.timeoutMs === 'number' && args.timeoutMs >= 100
            ? Math.min(args.timeoutMs, 30_000)
            : 5000;
        const deadline = Date.now() + timeoutMs;

        while (Date.now() < deadline) {
          throwIfAborted(controller.signal);
          let matched = false;
          try {
            const evalRes = await sendCdp<{ result?: { value?: boolean } }>(
              tabId,
              'Runtime.evaluate',
              {
                expression: `(() => {
                  const bodyText = document.body?.innerText ?? '';
                  const wantText = ${JSON.stringify(text)};
                  const wantGone = ${JSON.stringify(textGone)};
                  const wantSel = ${JSON.stringify(selector)};
                  const wantUrl = ${JSON.stringify(urlIncludes)};
                  const hasText = wantText ? bodyText.includes(wantText) : true;
                  const isGone = wantGone ? !bodyText.includes(wantGone) : true;
                  const hasSel = wantSel ? Boolean(document.querySelector(wantSel)) : true;
                  const hasUrl = wantUrl ? String(window.location?.href ?? '').includes(wantUrl) : true;
                  return Boolean(hasText && isGone && hasSel && hasUrl);
                })()`,
                returnByValue: true,
              }
            );
            matched = evalRes.result?.value === true;
          } catch (err) {
            // Ignore transient Runtime.evaluate errors during cross-origin navigations.
            if (
              err instanceof BrowserControlError &&
              (err.code === 'USER_TAKEOVER' || err.code === 'TIMEOUT')
            ) {
              throw err;
            }
          }
          if (matched) {
            let finalOrigin = origin;
            const currentTab = await chrome.tabs.get(tabId).catch(() => null);
            const currentUrl = currentTab?.url ?? '';
            if (currentUrl) {
              try {
                finalOrigin = new URL(currentUrl).origin;
              } catch {
                // Keep existing origin.
              }
            }
            let snapshotExtra: Record<string, unknown> = {};
            if (args.includeSnapshot === true) {
              const snap = await captureSnapshotData(
                tabId,
                finalOrigin,
                args,
                controller.signal
              );
              snapshotExtra = {
                url: snap.url,
                title: snap.title,
                viewport: snap.viewport,
                refCount: snap.refCount,
                snapshot: snap.snapshot,
              };
            }
            return {
              data: {
                tabId,
                matched: true,
                ...(currentUrl ? { url: currentUrl } : {}),
                text,
                textGone,
                selector,
                urlIncludes,
                ...snapshotExtra,
              },
              origin: finalOrigin,
            };
          }
          await sleepAbortable(200, controller.signal);
        }

        throw new BrowserControlError(
          'TIMEOUT',
          `Timed out after ${timeoutMs}ms waiting for condition.`
        );
      }

      case 'browser_console_logs': {
        const rawLevel = typeof args.level === 'string' ? args.level : 'all';
        const level = rawLevel === 'all' ? 'all' : normalizeConsoleLevel(rawLevel);
        const limit =
          typeof args.limit === 'number' && args.limit > 0
            ? Math.min(args.limit, 500)
            : 100;
        const all = consoleLogs.get(tabId) ?? [];
        const filtered =
          level === 'all'
            ? all
            : all.filter((entry) => normalizeConsoleLevel(entry.level) === level);
        return {
          data: { tabId, origin, logs: filtered.slice(-limit) },
          origin,
        };
      }

      case 'browser_network_requests': {
        const failedOnly = Boolean(args.failedOnly);
        const limit =
          typeof args.limit === 'number' && args.limit > 0
            ? Math.min(args.limit, 500)
            : 100;
        const all = networkLogs.get(tabId) ?? [];
        const filtered = failedOnly ? all.filter((entry) => entry.failed) : all;
        return {
          data: { tabId, origin, requests: filtered.slice(-limit) },
          origin,
        };
      }

      case 'browser_evaluate': {
        const expression = String(args.expression ?? '');
        const evaluated = await sendCdp<{
          result?: { value?: unknown; description?: string };
          exceptionDetails?: { text?: string };
        }>(tabId, 'Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (evaluated.exceptionDetails) {
          throw new BrowserControlError(
            'EVALUATE_ERROR',
            evaluated.exceptionDetails.text ?? 'JavaScript evaluation threw an error.'
          );
        }
        return {
          data: {
            tabId,
            origin,
            value: evaluated.result?.value ?? evaluated.result?.description ?? null,
          },
          origin,
        };
      }

      default:
        throw new BrowserControlError('UNKNOWN_TOOL', `Unsupported browser tool: ${tool}`);
        }
      },
      () => createAbortError(controller.signal)
    );
  } finally {
    cleanup();
    onActivity?.(null);
    if (targetTabForOverlay !== null && !hasActiveRequestForTab(targetTabForOverlay)) {
      if (attachedTabs.has(targetTabForOverlay)) {
        await showOverlay(
          targetTabForOverlay,
          t('overlay.statusLabel'),
          resolveOverlayTheme(targetTabForOverlay, session)
        );
        scheduleIdleDetach(targetTabForOverlay);
      } else {
        await hideOverlay(targetTabForOverlay);
      }
    }
  }
}
