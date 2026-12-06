export const TAB_GROUP_TITLE = 'Antigravity';

/**
 * Finds all dedicated Antigravity Chrome Tab Groups (optionally scoped to one window).
 */
export async function findAntigravityGroups(
  windowId?: number
): Promise<chrome.tabGroups.TabGroup[]> {
  const query: chrome.tabGroups.QueryInfo =
    windowId === undefined
      ? { title: TAB_GROUP_TITLE }
      : { title: TAB_GROUP_TITLE, windowId };
  return chrome.tabGroups.query(query);
}

/**
 * Finds the first matching Antigravity Chrome Tab Group if it exists.
 */
export async function findAntigravityGroup(
  windowId?: number
): Promise<chrome.tabGroups.TabGroup | null> {
  const groups = await findAntigravityGroups(windowId);
  return groups[0] ?? null;
}

/**
 * Returns all Antigravity Tab Groups and their deduplicated member tabs across windows.
 */
export async function getAntigravitySharedTabs(
  windowId?: number
): Promise<{ groups: chrome.tabGroups.TabGroup[]; tabs: chrome.tabs.Tab[] }> {
  const groups = await findAntigravityGroups(windowId);
  if (groups.length === 0) {
    return { groups: [], tabs: [] };
  }
  const tabLists = await Promise.all(
    groups.map((group) => chrome.tabs.query({ groupId: group.id }))
  );
  const seenIds = new Set<number>();
  const tabs: chrome.tabs.Tab[] = [];
  for (const tab of tabLists.flat()) {
    if (typeof tab.id === 'number') {
      if (seenIds.has(tab.id)) {
        continue;
      }
      seenIds.add(tab.id);
    }
    tabs.push(tab);
  }
  return { groups, tabs };
}

/**
 * Adds a tab to the Antigravity Tab Group, creating the group if needed.
 */
export async function ensureAntigravityTabGroup(tabId: number): Promise<number> {
  const tab = await chrome.tabs.get(tabId);
  const existing = await findAntigravityGroup(tab.windowId);

  if (existing) {
    await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id });
    return existing.id;
  }

  const groupId = await chrome.tabs.group({
    tabIds: [tabId],
    createProperties: { windowId: tab.windowId },
  });
  await chrome.tabGroups.update(groupId, {
    title: TAB_GROUP_TITLE,
    color: 'blue',
  });
  return groupId;
}

/**
 * Enforces strict Tab Group isolation before inspecting or acting on any tab.
 */
export async function isTabInAntigravityGroup(tabId: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) {
      return false;
    }
    const group = await chrome.tabGroups.get(tab.groupId);
    return group.title === TAB_GROUP_TITLE;
  } catch {
    return false;
  }
}

/**
 * Removes a single tab from the Antigravity Tab Group without closing it.
 */
export async function unshareTab(tabId: number): Promise<void> {
  try {
    await chrome.tabs.ungroup(tabId);
  } catch {
    // Ignore if tab is already closed or ungrouped.
  }
}

/**
 * Removes all tabs from the Antigravity Tab Group across all windows and returns their IDs.
 */
export async function unshareAllTabs(): Promise<number[]> {
  const { tabs } = await getAntigravitySharedTabs();
  const tabIds = tabs
    .map((tab) => tab.id)
    .filter((id): id is number => typeof id === 'number');
  if (tabIds.length === 0) {
    return [];
  }
  try {
    await chrome.tabs.ungroup(tabIds as [number, ...number[]]);
  } catch {
    // Ignore partial ungroup failures.
  }
  return tabIds;
}
