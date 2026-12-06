import { isUrlAllowed } from '../shared/url-guard';

export interface WindowCandidateSummary {
  windowId: number;
  focused: boolean;
  hasAntigravityGroup: boolean;
  sharedTabCount: number;
  activeTabId: number | null;
  activeTabTitle: string;
  activeTabUrl: string;
  activeTabOrigin: string | null;
  activeTabShareable: boolean;
  activeTabAlreadyShared: boolean;
  activeTabGroupId: number | null;
}

export type OpenTabWindowStrategy =
  | { kind: 'use'; windowId: number | undefined }
  | { kind: 'confirm'; candidates: WindowCandidateSummary[] };

export type AccessRequestWindowStrategy =
  | { kind: 'none' }
  | { kind: 'none_shareable' }
  | { kind: 'single'; candidate: WindowCandidateSummary }
  | { kind: 'confirm'; candidates: WindowCandidateSummary[] };

export type UrlAllowanceChecker = (
  rawUrl: string
) => { allowed: true; origin: string } | { allowed: false; reason: string };

/**
 * Orders candidate windows deterministically: focused window first, then windows
 * that already have an Antigravity group, then ascending window ID.
 */
export function sortWindowCandidates(
  candidates: WindowCandidateSummary[]
): WindowCandidateSummary[] {
  return [...candidates].sort((a, b) => {
    if (a.focused !== b.focused) {
      return a.focused ? -1 : 1;
    }
    if (a.hasAntigravityGroup !== b.hasAntigravityGroup) {
      return a.hasAntigravityGroup ? -1 : 1;
    }
    return a.windowId - b.windowId;
  });
}

/**
 * Builds normalized candidate summaries from open normal Chromium windows and
 * existing Antigravity Tab Groups.
 */
export function buildWindowCandidateSummaries(
  windows: chrome.windows.Window[],
  groups: chrome.tabGroups.TabGroup[],
  urlChecker: UrlAllowanceChecker = isUrlAllowed
): WindowCandidateSummary[] {
  const groupIdsByWindow = new Map<number, Set<number>>();
  for (const group of groups) {
    let set = groupIdsByWindow.get(group.windowId);
    if (!set) {
      set = new Set<number>();
      groupIdsByWindow.set(group.windowId, set);
    }
    set.add(group.id);
  }

  const summaries: WindowCandidateSummary[] = [];

  for (const win of windows) {
    if (typeof win.id !== 'number') {
      continue;
    }
    if (win.type && win.type !== 'normal') {
      continue;
    }

    const tabs = Array.isArray(win.tabs) ? win.tabs : [];
    const windowGroupIds = groupIdsByWindow.get(win.id) ?? new Set<number>();
    const sharedTabCount = tabs.filter(
      (tab) => typeof tab.groupId === 'number' && windowGroupIds.has(tab.groupId)
    ).length;

    const activeTab = tabs.find((tab) => tab.active) ?? tabs[0] ?? null;
    const activeTabUrl = activeTab?.url ?? '';
    const check = activeTabUrl ? urlChecker(activeTabUrl) : null;
    const activeTabShareable = Boolean(activeTab?.id && check?.allowed);
    const activeTabOrigin = check?.allowed ? check.origin : null;
    const activeTabGroupId =
      typeof activeTab?.groupId === 'number' ? activeTab.groupId : null;
    const activeTabAlreadyShared = Boolean(
      activeTabGroupId !== null && windowGroupIds.has(activeTabGroupId)
    );

    summaries.push({
      windowId: win.id,
      focused: Boolean(win.focused),
      hasAntigravityGroup: windowGroupIds.size > 0,
      sharedTabCount,
      activeTabId: typeof activeTab?.id === 'number' ? activeTab.id : null,
      activeTabTitle: activeTab?.title?.trim() || 'Active tab',
      activeTabUrl,
      activeTabOrigin,
      activeTabShareable,
      activeTabAlreadyShared,
      activeTabGroupId,
    });
  }

  return sortWindowCandidates(summaries);
}

/**
 * Decides whether `browser_open_tab` can target a window unambiguously or must
 * ask the user to confirm a window across open Chromium windows.
 */
export function decideOpenTabWindowStrategy(
  candidates: WindowCandidateSummary[],
  requestedWindowId?: number
): OpenTabWindowStrategy {
  if (requestedWindowId !== undefined) {
    const matched = candidates.find((c) => c.windowId === requestedWindowId);
    if (matched) {
      return { kind: 'use', windowId: matched.windowId };
    }
  }

  if (candidates.length === 0) {
    return { kind: 'use', windowId: undefined };
  }

  if (candidates.length === 1) {
    return { kind: 'use', windowId: candidates[0].windowId };
  }

  const groupedWindows = candidates.filter((c) => c.hasAntigravityGroup);
  if (groupedWindows.length === 1) {
    return { kind: 'use', windowId: groupedWindows[0].windowId };
  }

  return { kind: 'confirm', candidates: sortWindowCandidates(candidates) };
}

/**
 * Decides whether `browser_request_access` targets a single window directly
 * (using the existing in-page overlay) or opens multi-window confirmation tabs.
 */
export function decideAccessRequestWindowStrategy(
  candidates: WindowCandidateSummary[],
  requestedWindowId?: number
): AccessRequestWindowStrategy {
  if (candidates.length === 0) {
    return { kind: 'none' };
  }

  if (requestedWindowId !== undefined) {
    const matched = candidates.find((c) => c.windowId === requestedWindowId);
    if (matched) {
      return { kind: 'single', candidate: matched };
    }
  }

  if (candidates.length === 1) {
    return { kind: 'single', candidate: candidates[0] };
  }

  const hasAnyShareable = candidates.some((c) => c.activeTabShareable);
  if (!hasAnyShareable) {
    return { kind: 'none_shareable' };
  }

  return { kind: 'confirm', candidates: sortWindowCandidates(candidates) };
}
