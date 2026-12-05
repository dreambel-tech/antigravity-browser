import { t } from '../i18n';
import { isUrlAllowed } from '../shared/url-guard';
import {
  TAB_GROUP_TITLE,
  ensureAntigravityTabGroup,
  findAntigravityGroup,
  isTabInAntigravityGroup,
} from './tab-group';

const MAX_LOG_ENTRIES = 200;
const IDLE_DETACH_MS = 12_000;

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

interface CdpAxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  backendDOMNodeId?: number;
  childIds?: string[];
}

const attachedTabs = new Set<number>();
const tabRefs = new Map<number, Map<string, number>>();
const consoleLogs = new Map<number, ConsoleLogEntry[]>();
const networkLogs = new Map<number, NetworkRequestEntry[]>();
const activeAborts = new Set<AbortController>();
const idleDetachTimers = new Map<number, ReturnType<typeof setTimeout>>();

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
    if (attachedTabs.has(tabId) && activeAborts.size === 0) {
      void detachDebugger(tabId);
    }
  }, IDLE_DETACH_MS);
  idleDetachTimers.set(tabId, timer);
}

let listenersRegistered = false;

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

export async function releaseTabControl(tabId: number): Promise<void> {
  clearIdleDetachTimer(tabId);
  await hideOverlay(tabId);
  if (attachedTabs.has(tabId)) {
    await detachDebugger(tabId);
  }
}

async function assertTabIsolated(tabId: number): Promise<chrome.tabs.Tab> {
  const inGroup = await isTabInAntigravityGroup(tabId);
  if (!inGroup) {
    throw new BrowserControlError(
      'TAB_NOT_IN_GROUP',
      `Tab ${tabId} is not in the "${TAB_GROUP_TITLE}" Tab Group. Ask the user to share the tab first.`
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

async function ensureAttached(tabId: number): Promise<string> {
  const tab = await assertTabIsolated(tabId);
  const origin = (() => {
    try {
      return tab.url ? new URL(tab.url).origin : 'unknown';
    } catch {
      return 'unknown';
    }
  })();

  if (!attachedTabs.has(tabId)) {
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
  }

  return origin;
}

async function showOverlay(tabId: number, label: string): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content-overlay.js'],
    });
    await chrome.tabs.sendMessage(tabId, { type: 'OVERLAY_SHOW', label });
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
  action: 'click' | 'focus',
  x: number,
  y: number
): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'OVERLAY_ACTION',
      action,
      x,
      y,
    });
  } catch {
    // Ignore when tab has no active content listener.
  }
}

function getActionLabel(tool: string): string {
  switch (tool) {
    case 'browser_screenshot':
      return t('overlay.takingScreenshot');
    case 'browser_wait':
      return t('overlay.waiting');
    case 'browser_click':
    case 'browser_type':
    case 'browser_press_key':
    case 'browser_select':
    case 'browser_scroll':
    case 'browser_navigate':
      return t('overlay.actingOnPage');
    default:
      return t('overlay.readingPage');
  }
}

function createAbortableSignal(): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  activeAborts.add(controller);
  return {
    controller,
    cleanup: () => {
      activeAborts.delete(controller);
    },
  };
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new BrowserControlError(
      'USER_TAKEOVER',
      'User stopped automation and took over control.'
    );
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

function formatAxSnapshot(
  nodes: CdpAxNode[],
  maxNodes: number
): { text: string; refMap: Map<string, number> } {
  const nodeById = new Map<string, CdpAxNode>();
  for (const node of nodes) {
    if (node.nodeId) {
      nodeById.set(node.nodeId, node);
    }
  }

  const refMap = new Map<string, number>();
  const lines: string[] = [];
  const visited = new Set<string>();
  const MAX_AX_DEPTH = 64;
  let refCounter = 0;

  const visit = (nodeId: string, depth: number) => {
    if (lines.length >= maxNodes || depth > MAX_AX_DEPTH || visited.has(nodeId)) {
      return;
    }
    visited.add(nodeId);
    const node = nodeById.get(nodeId);
    if (!node) {
      return;
    }

    const role = node.role?.value ?? '';
    const name = typeof node.name?.value === 'string' ? node.name.value.trim() : '';
    const rawVal = node.value?.value;
    const valStr =
      rawVal !== undefined && rawVal !== null && String(rawVal).trim().length > 0
        ? ` value=${JSON.stringify(String(rawVal).slice(0, 120))}`
        : '';

    const shouldPrint =
      !node.ignored &&
      role !== 'none' &&
      role !== 'generic' &&
      (name.length > 0 || typeof node.backendDOMNodeId === 'number');

    let nextDepth = depth;
    if (shouldPrint && role) {
      let refBadge = '';
      if (typeof node.backendDOMNodeId === 'number') {
        refCounter += 1;
        const refId = `e${refCounter}`;
        refMap.set(refId, node.backendDOMNodeId);
        refBadge = `[${refId}] `;
      }
      const indent = '  '.repeat(Math.min(depth, 10));
      const labelPart = name ? ` ${JSON.stringify(name.slice(0, 160))}` : '';
      lines.push(`${indent}${refBadge}${role}${labelPart}${valStr}`);
      nextDepth = depth + 1;
    }

    for (const childId of node.childIds ?? []) {
      if (lines.length >= maxNodes) break;
      visit(childId, nextDepth);
    }
  };

  if (nodes[0]?.nodeId) {
    visit(nodes[0].nodeId, 0);
  }

  return { text: lines.join('\n'), refMap };
}

async function getElementCenter(
  tabId: number,
  backendNodeId: number
): Promise<{ x: number; y: number }> {
  try {
    await sendCdp(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId });
  } catch {
    // Non-fatal if already in view.
  }
  const boxResult = await sendCdp<{
    model?: { content?: number[] };
  }>(tabId, 'DOM.getBoxModel', { backendNodeId });
  const content = boxResult.model?.content;
  if (!content || content.length < 6) {
    throw new BrowserControlError(
      'ELEMENT_NOT_VISIBLE',
      'Element has no visible bounding box on screen.'
    );
  }
  const x = (content[0] + content[4]) / 2;
  const y = (content[1] + content[5]) / 2;
  return { x, y };
}

function toModifierBitmask(rawModifiers: unknown): number {
  if (!Array.isArray(rawModifiers)) return 0;
  let mask = 0;
  for (const mod of rawModifiers) {
    if (mod === 'Alt') mask |= 1;
    else if (mod === 'Control') mask |= 2;
    else if (mod === 'Meta') mask |= 4;
    else if (mod === 'Shift') mask |= 8;
  }
  return mask;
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

  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId !== undefined) {
      attachedTabs.delete(source.tabId);
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    clearTabState(tabId);
  });
}

export async function emergencyStopAll(): Promise<void> {
  for (const controller of [...activeAborts]) {
    controller.abort();
    activeAborts.delete(controller);
  }

  await Promise.all([...attachedTabs].map((tabId) => detachDebugger(tabId)));

  const group = await findAntigravityGroup();
  if (group) {
    const groupTabs = await chrome.tabs.query({ groupId: group.id });
    await Promise.all(
      groupTabs.map((tab) => (tab.id !== undefined ? hideOverlay(tab.id) : Promise.resolve()))
    );
  }
}

export async function executeBrowserTool(
  tool: string,
  args: Record<string, unknown>,
  onActivity?: (label: string | null) => void
): Promise<{ data: unknown; origin: string | null }> {
  const { controller, cleanup } = createAbortableSignal();
  const label = getActionLabel(tool);
  let targetTabForOverlay: number | null = null;
  onActivity?.(label);

  try {
    if (tool === 'browser_list_tabs') {
      const group = await findAntigravityGroup();
      if (!group) {
        return { data: { tabs: [], groupId: null }, origin: null };
      }
      const tabs = await chrome.tabs.query({ groupId: group.id });
      return {
        data: {
          groupId: group.id,
          tabs: tabs.map((tab) => ({
            tabId: tab.id,
            title: tab.title ?? '',
            url: tab.url ?? '',
            active: tab.active,
          })),
        },
        origin: null,
      };
    }

    if (tool === 'browser_open_tab') {
      const url = String(args.url ?? '');
      const check = isUrlAllowed(url);
      if (!check.allowed) {
        throw new BrowserControlError('URL_BLOCKED', check.reason);
      }
      const created = await chrome.tabs.create({ url, active: true });
      if (created.id === undefined) {
        throw new BrowserControlError('TAB_CREATE_FAILED', 'Chromium did not return a tab ID.');
      }
      const groupId = await ensureAntigravityTabGroup(created.id);
      return {
        data: { tabId: created.id, url, groupId },
        origin: check.origin,
      };
    }

    const tabId = parseTabId(args);
    targetTabForOverlay = tabId;
    clearIdleDetachTimer(tabId);

    if (tool === 'browser_close_tab') {
      const tab = await assertTabIsolated(tabId);
      const origin = tab.url ? new URL(tab.url).origin : null;
      if (attachedTabs.has(tabId)) {
        await detachDebugger(tabId);
      }
      await chrome.tabs.remove(tabId);
      clearTabState(tabId);
      return { data: { closedTabId: tabId }, origin };
    }

    if (tool === 'browser_navigate') {
      await assertTabIsolated(tabId);
      const url = String(args.url ?? '');
      const check = isUrlAllowed(url);
      if (!check.allowed) {
        throw new BrowserControlError('URL_BLOCKED', check.reason);
      }
      await showOverlay(tabId, label);
      await chrome.tabs.update(tabId, { url });
      await sleepAbortable(350, controller.signal);
      return {
        data: { tabId, url, origin: check.origin },
        origin: check.origin,
      };
    }

    const origin = await ensureAttached(tabId);
    throwIfAborted(controller.signal);
    await showOverlay(tabId, label);

    switch (tool) {
      case 'browser_snapshot': {
        const maxNodes =
          typeof args.maxNodes === 'number' && args.maxNodes > 0
            ? Math.min(args.maxNodes, 2000)
            : 300;
        const ax = await sendCdp<{ nodes?: CdpAxNode[] }>(
          tabId,
          'Accessibility.getFullAXTree'
        );
        throwIfAborted(controller.signal);
        const { text, refMap } = formatAxSnapshot(ax.nodes ?? [], maxNodes);
        tabRefs.set(tabId, refMap);
        return {
          data: {
            tabId,
            origin,
            refCount: refMap.size,
            snapshot: text,
          },
          origin,
        };
      }

      case 'browser_screenshot': {
        const fullPage = Boolean(args.fullPage);
        await hideOverlay(tabId);
        try {
          const shot = await sendCdp<{ data: string }>(tabId, 'Page.captureScreenshot', {
            format: 'png',
            captureBeyondViewport: fullPage,
          });
          return {
            data: {
              tabId,
              origin,
              fullPage,
              base64Png: shot.data,
            },
            origin,
          };
        } finally {
          await showOverlay(tabId, label);
        }
      }

      case 'browser_click': {
        const backendNodeId = resolveRefBackendNodeId(tabId, args.ref);
        const { x, y } = await getElementCenter(tabId, backendNodeId);
        throwIfAborted(controller.signal);
        await sendOverlayAction(tabId, 'click', x, y);
        await sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x,
          y,
        });
        await sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x,
          y,
          button: 'left',
          clickCount: 1,
        });
        await sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x,
          y,
          button: 'left',
          clickCount: 1,
        });
        return { data: { tabId, clickedRef: args.ref, x, y }, origin };
      }

      case 'browser_type': {
        const backendNodeId = resolveRefBackendNodeId(tabId, args.ref);
        const text = String(args.text ?? '');
        try {
          const { x, y } = await getElementCenter(tabId, backendNodeId);
          await sendOverlayAction(tabId, 'focus', x, y);
        } catch {
          // Best-effort visual focus ripple.
        }
        await sendCdp(tabId, 'DOM.focus', { backendNodeId });
        throwIfAborted(controller.signal);

        if (args.clear) {
          const resolved = await sendCdp<{ object?: { objectId?: string } }>(
            tabId,
            'DOM.resolveNode',
            { backendNodeId }
          );
          if (resolved.object?.objectId) {
            await sendCdp(tabId, 'Runtime.callFunctionOn', {
              objectId: resolved.object.objectId,
              functionDeclaration:
                'function() { if ("value" in this) { this.value = ""; } else if (this.isContentEditable) { this.textContent = ""; } this.dispatchEvent(new Event("input", { bubbles: true })); }',
            });
          }
        }

        if (text.length > 0) {
          await sendCdp(tabId, 'Input.insertText', { text });
        }

        if (args.submit) {
          await sendCdp(tabId, 'Input.dispatchKeyEvent', {
            type: 'rawKeyDown',
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
          });
          await sendCdp(tabId, 'Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
          });
        }
        return { data: { tabId, ref: args.ref, typedLength: text.length }, origin };
      }

      case 'browser_press_key': {
        const key = String(args.key ?? '');
        const modifiers = toModifierBitmask(args.modifiers);
        await sendCdp(tabId, 'Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key,
          modifiers,
        });
        await sendCdp(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key,
          modifiers,
        });
        return { data: { tabId, key }, origin };
      }

      case 'browser_select': {
        const backendNodeId = resolveRefBackendNodeId(tabId, args.ref);
        const value = String(args.value ?? '');
        try {
          const { x, y } = await getElementCenter(tabId, backendNodeId);
          await sendOverlayAction(tabId, 'focus', x, y);
        } catch {
          // Best-effort visual focus ripple.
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
        if (typeof args.ref === 'string' && args.ref.trim().length > 0) {
          const backendNodeId = resolveRefBackendNodeId(tabId, args.ref);
          await sendCdp(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId });
        }
        let deltaX = 0;
        let deltaY = 0;
        if (direction === 'down') deltaY = amount;
        else if (direction === 'up') deltaY = -amount;
        else if (direction === 'right') deltaX = amount;
        else if (direction === 'left') deltaX = -amount;

        await sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: 200,
          y: 200,
          deltaX,
          deltaY,
        });
        return { data: { tabId, direction, deltaX, deltaY }, origin };
      }

      case 'browser_wait': {
        const text = typeof args.text === 'string' ? args.text : null;
        const selector = typeof args.selector === 'string' ? args.selector : null;
        const timeoutMs =
          typeof args.timeoutMs === 'number' && args.timeoutMs >= 100
            ? Math.min(args.timeoutMs, 30_000)
            : 5000;
        const deadline = Date.now() + timeoutMs;

        while (Date.now() < deadline) {
          throwIfAborted(controller.signal);
          const evalRes = await sendCdp<{ result?: { value?: boolean } }>(
            tabId,
            'Runtime.evaluate',
            {
              expression: `(() => {
                const wantText = ${JSON.stringify(text)};
                const wantSel = ${JSON.stringify(selector)};
                const hasText = wantText ? document.body?.innerText?.includes(wantText) : true;
                const hasSel = wantSel ? Boolean(document.querySelector(wantSel)) : true;
                return Boolean(hasText && hasSel);
              })()`,
              returnByValue: true,
            }
          );
          if (evalRes.result?.value === true) {
            return { data: { tabId, matched: true, text, selector }, origin };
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
  } finally {
    cleanup();
    onActivity?.(null);
    if (targetTabForOverlay !== null) {
      if (attachedTabs.has(targetTabForOverlay)) {
        await showOverlay(targetTabForOverlay, t('overlay.statusLabel'));
        scheduleIdleDetach(targetTabForOverlay);
      } else {
        await hideOverlay(targetTabForOverlay);
      }
    }
  }
}
