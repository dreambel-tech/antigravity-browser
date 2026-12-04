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
