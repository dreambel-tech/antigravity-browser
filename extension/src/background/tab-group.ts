export const TAB_GROUP_TITLE = 'Antigravity';

/**
 * Finds the dedicated Antigravity Chrome Tab Group if it exists.
 */
export async function findAntigravityGroup(
  windowId?: number
): Promise<chrome.tabGroups.TabGroup | null> {
  const query: chrome.tabGroups.QueryInfo =
    windowId === undefined
      ? { title: TAB_GROUP_TITLE }
      : { title: TAB_GROUP_TITLE, windowId };
  const groups = await chrome.tabGroups.query(query);
  return groups[0] ?? null;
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
 * Removes all tabs from the Antigravity Tab Group and returns their IDs.
 */
export async function unshareAllTabs(): Promise<number[]> {
  const groups = await chrome.tabGroups.query({ title: TAB_GROUP_TITLE });
  if (groups.length === 0) {
    return [];
  }
  const tabLists = await Promise.all(
    groups.map((group) => chrome.tabs.query({ groupId: group.id }))
  );
  const tabIds = Array.from(
    new Set(
      tabLists
        .flat()
        .map((tab) => tab.id)
        .filter((id): id is number => typeof id === 'number')
    )
  );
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
