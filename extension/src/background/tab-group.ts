import type {
  AgentTabGroupColor,
  TabGroupNameFormat,
  ToolSessionContext,
} from '../shared/messages';

export const TAB_GROUP_TITLE = 'Antigravity';
const STORAGE_FORMAT_KEY = 'antigravityTabGroupFormat';
const STORAGE_MUTE_GROUP_TABS_KEY = 'antigravityMuteGroupTabs';
const STORAGE_COLLAPSE_NEW_GROUPS_KEY = 'antigravityCollapseNewGroups';
const SESSION_GROUPS_KEY = 'antigravityManagedGroupsV1';
const SESSION_OWNERS_KEY = 'antigravityTabOwnersV1';

export interface ManagedGroupMeta {
  sessionKey: string;
  label: string | null;
  color: AgentTabGroupColor;
}

export interface TabOwnerMeta {
  sessionKey: string;
  label: string | null;
  color: AgentTabGroupColor;
}

export interface SyncSessionSpec {
  sessionKey: string;
  label: string | null;
  color: AgentTabGroupColor;
  isSoloDefault?: boolean;
  tabIds?: number[];
}

export interface ManagedGroupSnapshotItem {
  groupId: number;
  sessionKey: string;
  color: AgentTabGroupColor;
}

const AGENT_COLOR_PALETTE: readonly AgentTabGroupColor[] = [
  'blue',
  'purple',
  'cyan',
  'green',
  'orange',
  'pink',
  'yellow',
  'red',
];

const VALID_COLORS = new Set<AgentTabGroupColor>(AGENT_COLOR_PALETTE);

/**
 * Selects a distinct Chrome Tab Group color, preserving `preferred` when
 * unused and otherwise picking the first free or least-used palette color.
 */
export function pickDistinctGroupColor(
  preferred: AgentTabGroupColor,
  usedColors: Iterable<string>
): AgentTabGroupColor {
  const counts = new Map<AgentTabGroupColor, number>();
  for (const c of AGENT_COLOR_PALETTE) {
    counts.set(c, 0);
  }
  for (const raw of usedColors) {
    if (VALID_COLORS.has(raw as AgentTabGroupColor)) {
      const c = raw as AgentTabGroupColor;
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
  }
  if ((counts.get(preferred) ?? 0) === 0) {
    return preferred;
  }
  for (const c of AGENT_COLOR_PALETTE) {
    if ((counts.get(c) ?? 0) === 0) {
      return c;
    }
  }
  let best = AGENT_COLOR_PALETTE[0];
  let bestCount = counts.get(best) ?? 0;
  for (const c of AGENT_COLOR_PALETTE) {
    const count = counts.get(c) ?? 0;
    if (count < bestCount) {
      best = c;
      bestCount = count;
    }
  }
  return best;
}

let currentFormat: TabGroupNameFormat = 'antigravity_dot';
let currentMuteGroupTabs = true;
let currentCollapseNewGroups = true;
let stateHydrated = false;
const managedGroups = new Map<number, ManagedGroupMeta>();
const tabOwners = new Map<number, TabOwnerMeta>();
const windowGroupLocks = new Map<number, Promise<void>>();
let syncGroupsQueue: Promise<void> = Promise.resolve();

async function withWindowGroupLock<T>(
  windowId: number,
  fn: () => Promise<T>
): Promise<T> {
  const prev = windowGroupLocks.get(windowId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  windowGroupLocks.set(windowId, tail);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (windowGroupLocks.get(windowId) === tail) {
      windowGroupLocks.delete(windowId);
    }
  }
}

export function normalizeTabGroupFormat(raw: unknown): TabGroupNameFormat {
  if (raw === 'agy_dot' || raw === 'label_agy' || raw === 'antigravity_dot') {
    return raw;
  }
  return 'antigravity_dot';
}

export function normalizeMuteGroupTabs(raw: unknown): boolean {
  return typeof raw === 'boolean' ? raw : true;
}

export function normalizeCollapseNewGroups(raw: unknown): boolean {
  return typeof raw === 'boolean' ? raw : true;
}

function sanitizeLabel(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const clean = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) {
    return null;
  }
  return clean.length <= 22 ? clean : `${clean.slice(0, 21).trimEnd()}…`;
}

/**
 * Formats a Chrome Tab Group title according to the user's configured format.
 */
export function formatAgentTabGroupTitle(
  label?: string | null,
  format: TabGroupNameFormat = currentFormat
): string {
  const clean = sanitizeLabel(label);
  if (!clean) {
    return TAB_GROUP_TITLE;
  }
  if (format === 'agy_dot') {
    return `AGY • ${clean}`;
  }
  if (format === 'label_agy') {
    return `${clean} (AGY)`;
  }
  return `${TAB_GROUP_TITLE} • ${clean}`;
}

/**
 * Checks whether a Chrome Tab Group title belongs to Antigravity Browser.
 */
export function isManagedTabGroupTitle(title: string | undefined): boolean {
  if (typeof title !== 'string' || title.length === 0) {
    return false;
  }
  return (
    title === TAB_GROUP_TITLE ||
    title.startsWith(`${TAB_GROUP_TITLE} • `) ||
    title.startsWith('AGY • ') ||
    /^.+\s\(AGY\)$/.test(title)
  );
}

async function hydrateStateOnce(): Promise<void> {
  if (stateHydrated) {
    return;
  }
  stateHydrated = true;
  if (typeof chrome === 'undefined') {
    return;
  }
  try {
    const localData = await chrome.storage?.local?.get?.([
      STORAGE_FORMAT_KEY,
      STORAGE_MUTE_GROUP_TABS_KEY,
      STORAGE_COLLAPSE_NEW_GROUPS_KEY,
    ]);
    if (localData && STORAGE_FORMAT_KEY in localData) {
      currentFormat = normalizeTabGroupFormat(localData[STORAGE_FORMAT_KEY]);
    }
    if (localData && STORAGE_MUTE_GROUP_TABS_KEY in localData) {
      currentMuteGroupTabs = normalizeMuteGroupTabs(
        localData[STORAGE_MUTE_GROUP_TABS_KEY]
      );
    }
    if (localData && STORAGE_COLLAPSE_NEW_GROUPS_KEY in localData) {
      currentCollapseNewGroups = normalizeCollapseNewGroups(
        localData[STORAGE_COLLAPSE_NEW_GROUPS_KEY]
      );
    }
  } catch {
    // Ignore storage unavailability in tests/restricted contexts.
  }
  try {
    const sessionStorage = chrome.storage?.session;
    if (!sessionStorage?.get) {
      return;
    }
    const stored = await sessionStorage.get([SESSION_GROUPS_KEY, SESSION_OWNERS_KEY]);
    const rawGroups = stored?.[SESSION_GROUPS_KEY];
    if (rawGroups && typeof rawGroups === 'object' && !Array.isArray(rawGroups)) {
      for (const [rawId, meta] of Object.entries(rawGroups as Record<string, unknown>)) {
        const gid = Number.parseInt(rawId, 10);
        const rec = meta as Partial<ManagedGroupMeta> | null;
        if (
          Number.isInteger(gid) &&
          gid > 0 &&
          rec &&
          typeof rec.sessionKey === 'string' &&
          VALID_COLORS.has(rec.color as AgentTabGroupColor)
        ) {
          managedGroups.set(gid, {
            sessionKey: rec.sessionKey,
            label: sanitizeLabel(rec.label),
            color: rec.color as AgentTabGroupColor,
          });
        }
      }
    }
    const rawOwners = stored?.[SESSION_OWNERS_KEY];
    if (rawOwners && typeof rawOwners === 'object' && !Array.isArray(rawOwners)) {
      for (const [rawId, meta] of Object.entries(rawOwners as Record<string, unknown>)) {
        const tid = Number.parseInt(rawId, 10);
        const rec = meta as Partial<TabOwnerMeta> | null;
        if (
          Number.isInteger(tid) &&
          tid > 0 &&
          rec &&
          typeof rec.sessionKey === 'string' &&
          VALID_COLORS.has(rec.color as AgentTabGroupColor)
        ) {
          tabOwners.set(tid, {
            sessionKey: rec.sessionKey,
            label: sanitizeLabel(rec.label),
            color: rec.color as AgentTabGroupColor,
          });
        }
      }
    }
  } catch {
    // Ignore session storage errors.
  }
}

function persistSessionMaps(): void {
  if (typeof chrome === 'undefined' || !chrome.storage?.session?.set) {
    return;
  }
  const groupsObj: Record<string, ManagedGroupMeta> = {};
  for (const [gid, meta] of managedGroups.entries()) {
    groupsObj[String(gid)] = meta;
  }
  const ownersObj: Record<string, TabOwnerMeta> = {};
  for (const [tid, meta] of tabOwners.entries()) {
    ownersObj[String(tid)] = meta;
  }
  void chrome.storage.session
    .set({
      [SESSION_GROUPS_KEY]: groupsObj,
      [SESSION_OWNERS_KEY]: ownersObj,
    })
    .catch(() => {});
}

export async function getTabGroupFormat(): Promise<TabGroupNameFormat> {
  await hydrateStateOnce();
  return currentFormat;
}

export async function setTabGroupFormat(
  nextFormat: TabGroupNameFormat
): Promise<TabGroupNameFormat> {
  await hydrateStateOnce();
  const normalized = normalizeTabGroupFormat(nextFormat);
  currentFormat = normalized;
  if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
    await chrome.storage.local.set({ [STORAGE_FORMAT_KEY]: normalized }).catch(() => {});
  }
  // Retitle all existing managed groups with explicit labels immediately.
  const groups = await findAntigravityGroups();
  await Promise.all(
    groups.map(async (group) => {
      const meta = managedGroups.get(group.id);
      if (!meta?.label) {
        return;
      }
      const nextTitle = formatAgentTabGroupTitle(meta.label, normalized);
      if (group.title !== nextTitle) {
        await chrome.tabGroups?.update?.(group.id, { title: nextTitle }).catch(() => {});
      }
    })
  );
  return normalized;
}

/**
 * Mutes a tab if the user setting is enabled and the tab is not already muted.
 */
export async function applyGroupMutePolicy(tabId: number): Promise<void> {
  await hydrateStateOnce();
  if (!currentMuteGroupTabs || typeof chrome === 'undefined') {
    return;
  }
  const tab = await chrome.tabs?.get?.(tabId).catch(() => null);
  if (!tab || tab.mutedInfo?.muted) {
    return;
  }
  await chrome.tabs?.update?.(tabId, { muted: true }).catch(() => {});
}

/**
 * Restores audio on a tab only if it was muted by this extension (preserving manual user mutes).
 */
export async function restoreTabMuteIfExtensionMuted(tabId: number): Promise<void> {
  if (typeof chrome === 'undefined') {
    return;
  }
  const tab = await chrome.tabs?.get?.(tabId).catch(() => null);
  if (!tab?.mutedInfo?.muted || tab.mutedInfo.reason !== 'extension') {
    return;
  }
  const selfId =
    typeof chrome.runtime?.id === 'string' && chrome.runtime.id.length > 0
      ? chrome.runtime.id
      : null;
  if (selfId && tab.mutedInfo.extensionId && tab.mutedInfo.extensionId !== selfId) {
    return;
  }
  await chrome.tabs?.update?.(tabId, { muted: false }).catch(() => {});
}

export async function getMuteGroupTabs(): Promise<boolean> {
  await hydrateStateOnce();
  return currentMuteGroupTabs;
}

export async function setMuteGroupTabs(enabled: boolean): Promise<boolean> {
  await hydrateStateOnce();
  const normalized = normalizeMuteGroupTabs(enabled);
  currentMuteGroupTabs = normalized;
  if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
    await chrome.storage.local
      .set({ [STORAGE_MUTE_GROUP_TABS_KEY]: normalized })
      .catch(() => {});
  }
  if (typeof chrome !== 'undefined' && typeof chrome.tabs?.query === 'function') {
    const { tabs } = await getAntigravitySharedTabs().catch(() => ({
      groups: [],
      tabs: [],
    }));
    await Promise.all(
      tabs.map((tab) => {
        if (typeof tab.id !== 'number') {
          return Promise.resolve();
        }
        return normalized
          ? applyGroupMutePolicy(tab.id)
          : restoreTabMuteIfExtensionMuted(tab.id);
      })
    );
  }
  return normalized;
}

export async function getCollapseNewGroups(): Promise<boolean> {
  await hydrateStateOnce();
  return currentCollapseNewGroups;
}

export async function setCollapseNewGroups(enabled: boolean): Promise<boolean> {
  await hydrateStateOnce();
  const normalized = normalizeCollapseNewGroups(enabled);
  currentCollapseNewGroups = normalized;
  if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
    await chrome.storage.local
      .set({ [STORAGE_COLLAPSE_NEW_GROUPS_KEY]: normalized })
      .catch(() => {});
  }
  return normalized;
}

/**
 * Finds all managed Antigravity Chrome Tab Groups (optionally scoped to one window
 * and/or a specific agent session key).
 */
export async function findAntigravityGroups(
  windowId?: number,
  sessionKey?: string | null
): Promise<chrome.tabGroups.TabGroup[]> {
  await hydrateStateOnce();
  const query: chrome.tabGroups.QueryInfo =
    windowId === undefined ? {} : { windowId };
  const allGroups = await chrome.tabGroups.query(query);
  return allGroups.filter((group) => {
    const meta = managedGroups.get(group.id);
    const managed = Boolean(meta) || isManagedTabGroupTitle(group.title);
    if (!managed) {
      return false;
    }
    if (sessionKey) {
      if (meta) {
        return meta.sessionKey === sessionKey;
      }
      return sessionKey === 'default' && group.title === TAB_GROUP_TITLE;
    }
    return true;
  });
}

/**
 * Finds the first matching managed Antigravity Tab Group if it exists.
 */
export async function findAntigravityGroup(
  windowId?: number,
  sessionKey?: string | null
): Promise<chrome.tabGroups.TabGroup | null> {
  const groups = await findAntigravityGroups(windowId, sessionKey);
  return groups[0] ?? null;
}

/**
 * Returns all managed Antigravity Tab Groups and their deduplicated member tabs.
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

export function getTabOwner(tabId: number): TabOwnerMeta | null {
  return tabOwners.get(tabId) ?? null;
}

export function getManagedGroupMeta(groupId: number): ManagedGroupMeta | null {
  return managedGroups.get(groupId) ?? null;
}

export function clearTabOwner(tabId: number): void {
  if (tabOwners.delete(tabId)) {
    persistSessionMaps();
  }
}

export function clearManagedGroup(groupId: number): void {
  if (managedGroups.delete(groupId)) {
    persistSessionMaps();
  }
}

export function syncManagedGroupColor(groupId: number, rawColor: unknown): boolean {
  if (!VALID_COLORS.has(rawColor as AgentTabGroupColor)) {
    return false;
  }
  const meta = managedGroups.get(groupId);
  if (!meta) {
    return false;
  }
  const nextColor = rawColor as AgentTabGroupColor;
  if (meta.color !== nextColor) {
    managedGroups.set(groupId, { ...meta, color: nextColor });
    persistSessionMaps();
  }
  return true;
}

export async function getManagedGroupsSnapshot(): Promise<ManagedGroupSnapshotItem[]> {
  const groups = await findAntigravityGroups();
  return groups.map((group) => {
    const meta = managedGroups.get(group.id);
    const sessionKey =
      meta?.sessionKey ??
      (group.title === TAB_GROUP_TITLE ? 'default' : `chrome-group:${group.id}`);
    const rawColor = meta?.color ?? group.color;
    const color: AgentTabGroupColor = VALID_COLORS.has(rawColor as AgentTabGroupColor)
      ? (rawColor as AgentTabGroupColor)
      : 'blue';
    return {
      groupId: group.id,
      sessionKey,
      color,
    };
  });
}

export function getSessionTabIds(sessionKey: string): number[] {
  const ids: number[] = [];
  for (const [tabId, meta] of tabOwners.entries()) {
    if (meta.sessionKey === sessionKey) {
      ids.push(tabId);
    }
  }
  return ids;
}

/**
 * Adds a tab to the target session's Antigravity Tab Group, creating or styling
 * the group cleanly (solo = blue `Antigravity`; multi/named = colored `Antigravity • <label>`).
 */
export async function ensureAntigravityTabGroup(
  tabId: number,
  session?: ToolSessionContext | null,
  options: { assignOwner?: boolean; collapseIfNew?: boolean } = {}
): Promise<number> {
  await hydrateStateOnce();
  await syncGroupsQueue.catch(() => {});
  const tab = await chrome.tabs.get(tabId);

  return withWindowGroupLock(tab.windowId, async () => {
    const isSolo = !session || session.isSoloDefault;
    const sessionKey = session?.sessionKey?.trim() || 'default';
    const label = isSolo ? null : sanitizeLabel(session.label);
    const desiredColor: AgentTabGroupColor = isSolo
      ? 'blue'
      : VALID_COLORS.has(session.color)
        ? session.color
        : 'blue';
    const targetTitle = isSolo
      ? TAB_GROUP_TITLE
      : formatAgentTabGroupTitle(label, currentFormat);

    const existing = await findAntigravityGroup(tab.windowId, sessionKey);
    let groupId: number;
    let color: AgentTabGroupColor;

    if (existing) {
      color =
        isSolo && VALID_COLORS.has(existing.color as AgentTabGroupColor)
          ? (existing.color as AgentTabGroupColor)
          : desiredColor;
      const preserveCollapsed = Boolean(existing.collapsed) && !tab.active;
      await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id });
      groupId = existing.id;
      if (
        existing.title !== targetTitle ||
        existing.color !== color ||
        preserveCollapsed
      ) {
        await chrome.tabGroups
          ?.update?.(groupId, {
            title: targetTitle,
            color,
            ...(preserveCollapsed ? { collapsed: true } : {}),
          })
          .catch(() => {});
      }
    } else {
      const allManaged = await findAntigravityGroups();
      const otherColors: AgentTabGroupColor[] = [];
      for (const g of allManaged) {
        const meta = managedGroups.get(g.id);
        const isSameSession = meta
          ? meta.sessionKey === sessionKey
          : sessionKey === 'default' && g.title === TAB_GROUP_TITLE;
        if (isSameSession) {
          continue;
        }
        const c = meta?.color ?? g.color;
        if (VALID_COLORS.has(c as AgentTabGroupColor)) {
          otherColors.push(c as AgentTabGroupColor);
        }
      }
      color = pickDistinctGroupColor(desiredColor, otherColors);
      const shouldCollapse =
        Boolean(options.collapseIfNew) && currentCollapseNewGroups && !tab.active;
      groupId = await chrome.tabs.group({
        tabIds: [tabId],
        createProperties: { windowId: tab.windowId },
      });
      await chrome.tabGroups.update(groupId, {
        title: targetTitle,
        color,
        ...(shouldCollapse ? { collapsed: true } : {}),
      });
    }

    managedGroups.set(groupId, { sessionKey, label, color });
    if (options.assignOwner && session) {
      tabOwners.set(tabId, {
        sessionKey,
        label,
        color,
      });
    }
    persistSessionMaps();
    if (currentMuteGroupTabs && !tab.mutedInfo?.muted) {
      await chrome.tabs?.update?.(tabId, { muted: true }).catch(() => {});
    }
    return groupId;
  });
}

/**
 * Synchronizes existing Chrome Tab Groups with Hub session descriptors (e.g. when a
 * second concurrent agent enters and solo `Antigravity` promotes to a labeled group).
 */
export async function syncManagedGroupsWithSessions(
  sessions: SyncSessionSpec[],
  multiAgent: boolean
): Promise<void> {
  const run = syncGroupsQueue.catch(() => {}).then(async () => {
    await hydrateStateOnce();
    if (!Array.isArray(sessions) || sessions.length === 0) {
      return;
    }

    const allGroups = await findAntigravityGroups();
    const groupsById = new Map(allGroups.map((g) => [g.id, g]));

    for (const spec of sessions) {
      const isSolo = !multiAgent && Boolean(spec.isSoloDefault);
      const label = isSolo ? null : sanitizeLabel(spec.label);
      const color: AgentTabGroupColor = isSolo
        ? 'blue'
        : VALID_COLORS.has(spec.color)
          ? spec.color
          : 'blue';
      const nextTitle = isSolo
        ? TAB_GROUP_TITLE
        : formatAgentTabGroupTitle(label, currentFormat);

      const groupIdsToUpdate = new Set<number>();
      for (const [gid, meta] of managedGroups.entries()) {
        if (meta.sessionKey === spec.sessionKey && groupsById.has(gid)) {
          groupIdsToUpdate.add(gid);
        }
      }

      if (Array.isArray(spec.tabIds)) {
        for (const tid of spec.tabIds) {
          tabOwners.set(tid, { sessionKey: spec.sessionKey, label, color });
          try {
            const tab = await chrome.tabs.get(tid);
            if (
              typeof tab.groupId === 'number' &&
              tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE &&
              groupsById.has(tab.groupId)
            ) {
              groupIdsToUpdate.add(tab.groupId);
            }
          } catch {
            // Ignore closed tabs.
          }
        }
      }

      for (const gid of groupIdsToUpdate) {
        const grp = groupsById.get(gid);
        managedGroups.set(gid, { sessionKey: spec.sessionKey, label, color });
        if (grp && (grp.title !== nextTitle || grp.color !== color)) {
          await chrome.tabGroups
            ?.update?.(gid, { title: nextTitle, color })
            .catch(() => {});
        }
      }
    }

    persistSessionMaps();
  });
  syncGroupsQueue = run;
  await run;
}

/**
 * Enforces strict Tab Group isolation before inspecting or acting on any tab.
 */
export async function isTabInAntigravityGroup(tabId: number): Promise<boolean> {
  await hydrateStateOnce();
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) {
      return false;
    }
    if (managedGroups.has(tab.groupId)) {
      return true;
    }
    const group = await chrome.tabGroups.get(tab.groupId);
    return isManagedTabGroupTitle(group.title);
  } catch {
    return false;
  }
}

/**
 * Removes a single tab from its managed Antigravity Tab Group without closing it.
 */
export async function unshareTab(tabId: number): Promise<void> {
  clearTabOwner(tabId);
  await restoreTabMuteIfExtensionMuted(tabId);
  try {
    await chrome.tabs.ungroup(tabId);
  } catch {
    // Ignore if tab is already closed or ungrouped.
  }
}

/**
 * Removes tabs from managed Antigravity Tab Groups across all windows.
 * When `preserveOwnedTabs` is true (e.g., passive Side Panel close), tabs
 * owned by an active agent session are left untouched so closing the panel
 * does not interrupt an external IDE agent mid-task.
 */
export async function unshareAllTabs(
  options: { preserveOwnedTabs?: boolean } = {}
): Promise<number[]> {
  const { tabs } = await getAntigravitySharedTabs();
  const preserveOwned = Boolean(options.preserveOwnedTabs);
  const tabIds = tabs
    .map((tab) => tab.id)
    .filter((id): id is number => {
      if (typeof id !== 'number') {
        return false;
      }
      if (preserveOwned && tabOwners.has(id)) {
        return false;
      }
      return true;
    });
  if (tabIds.length === 0) {
    return [];
  }
  for (const id of tabIds) {
    tabOwners.delete(id);
  }
  if (!preserveOwned) {
    managedGroups.clear();
  }
  persistSessionMaps();
  await Promise.all(tabIds.map((id) => restoreTabMuteIfExtensionMuted(id)));
  try {
    await chrome.tabs.ungroup(tabIds as [number, ...number[]]);
  } catch {
    // Ignore partial ungroup failures.
  }
  return tabIds;
}
