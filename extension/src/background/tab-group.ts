import type {
  AgentTabGroupColor,
  AgentTabGroupPrefixPolicy,
  TabGroupNameFormat,
  ToolSessionContext,
} from '../shared/messages';

export const TAB_GROUP_TITLE = 'Antigravity';
export const MAX_TAB_GROUP_PREFIX_CHARS = 16;
export const DEFAULT_AGENT_PREFIX_POLICY: AgentTabGroupPrefixPolicy = 'temporary';
const STORAGE_FORMAT_KEY = 'antigravityTabGroupFormat';
const STORAGE_PREFIX_KEY = 'antigravityTabGroupPrefix';
const STORAGE_AGENT_PREFIX_POLICY_KEY = 'antigravityAgentTabGroupPrefixPolicy';
const STORAGE_MUTE_GROUP_TABS_KEY = 'antigravityMuteGroupTabs';
const STORAGE_COLLAPSE_NEW_GROUPS_KEY = 'antigravityCollapseNewGroups';
const SESSION_GROUPS_KEY = 'antigravityManagedGroupsV1';
const SESSION_OWNERS_KEY = 'antigravityTabOwnersV1';
const SESSION_PREFIX_OVERRIDES_KEY = 'antigravitySessionPrefixOverridesV1';

export interface SessionPrefixOverride {
  prefix: string;
  format?: 'prefix_dot' | 'label_prefix';
}

export interface AgentTabGroupConfigResult {
  action: 'read' | 'updated' | 'reset';
  scope: 'none' | 'temporary' | 'permanent';
  sessionKey: string;
  prefix: string;
  format: 'prefix_dot' | 'label_prefix';
  defaultPrefix: string;
  defaultFormat: 'prefix_dot' | 'label_prefix';
  sessionOverride: SessionPrefixOverride | null;
  policy: AgentTabGroupPrefixPolicy;
  updatedGroups: number;
}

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
  previousSessionKey?: string | null;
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

let currentFormat: 'prefix_dot' | 'label_prefix' = 'prefix_dot';
let currentPrefix: string = TAB_GROUP_TITLE;
let currentAgentPrefixPolicy: AgentTabGroupPrefixPolicy = DEFAULT_AGENT_PREFIX_POLICY;
let currentMuteGroupTabs = true;
let currentCollapseNewGroups = true;
let stateHydrated = false;
const managedGroups = new Map<number, ManagedGroupMeta>();
const tabOwners = new Map<number, TabOwnerMeta>();
const sessionPrefixOverrides = new Map<string, SessionPrefixOverride>();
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

export function normalizeTabGroupFormat(raw: unknown): 'prefix_dot' | 'label_prefix' {
  if (raw === 'label_prefix' || raw === 'label_agy') {
    return 'label_prefix';
  }
  return 'prefix_dot';
}

export function normalizeTabGroupPrefix(raw: unknown): string {
  if (raw === undefined || raw === null) {
    return TAB_GROUP_TITLE;
  }
  if (typeof raw !== 'string') {
    return TAB_GROUP_TITLE;
  }
  const clean = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) {
    return '';
  }
  return clean.length <= MAX_TAB_GROUP_PREFIX_CHARS
    ? clean
    : clean.slice(0, MAX_TAB_GROUP_PREFIX_CHARS).trimEnd();
}

export function normalizeAgentTabGroupPrefixPolicy(
  raw: unknown
): AgentTabGroupPrefixPolicy {
  if (raw === 'off' || raw === 'temporary' || raw === 'permanent') {
    return raw;
  }
  return DEFAULT_AGENT_PREFIX_POLICY;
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

function resolveSessionTitleConfig(sessionKey?: string | null): {
  prefix: string;
  format: 'prefix_dot' | 'label_prefix';
} {
  const key = typeof sessionKey === 'string' && sessionKey.trim() ? sessionKey.trim() : null;
  if (key) {
    const override = sessionPrefixOverrides.get(key);
    if (override) {
      return {
        prefix: override.prefix,
        format: override.format ?? currentFormat,
      };
    }
  }
  return {
    prefix: currentPrefix,
    format: currentFormat,
  };
}

/**
 * Formats a Chrome Tab Group title according to the configured format and prefix.
 */
export function formatAgentTabGroupTitle(
  label?: string | null,
  format: TabGroupNameFormat = currentFormat,
  prefix?: string | null
): string {
  const clean = sanitizeLabel(label);
  const resolvedPrefix =
    prefix !== undefined
      ? normalizeTabGroupPrefix(prefix)
      : format === 'agy_dot' || format === 'label_agy'
        ? 'AGY'
        : format === 'antigravity_dot'
          ? TAB_GROUP_TITLE
          : currentPrefix;

  if (!clean) {
    return resolvedPrefix;
  }
  if (!resolvedPrefix) {
    return clean;
  }
  if (format === 'label_prefix' || format === 'label_agy') {
    return `${clean} (${resolvedPrefix})`;
  }
  return `${resolvedPrefix} • ${clean}`;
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
      STORAGE_PREFIX_KEY,
      STORAGE_AGENT_PREFIX_POLICY_KEY,
      STORAGE_MUTE_GROUP_TABS_KEY,
      STORAGE_COLLAPSE_NEW_GROUPS_KEY,
    ]);
    const rawStoredFormat =
      localData && STORAGE_FORMAT_KEY in localData
        ? localData[STORAGE_FORMAT_KEY]
        : undefined;
    if (rawStoredFormat !== undefined) {
      currentFormat = normalizeTabGroupFormat(rawStoredFormat);
    }
    if (localData && STORAGE_PREFIX_KEY in localData) {
      currentPrefix = normalizeTabGroupPrefix(localData[STORAGE_PREFIX_KEY]);
    } else if (rawStoredFormat === 'agy_dot' || rawStoredFormat === 'label_agy') {
      currentPrefix = 'AGY';
    }
    if (localData && STORAGE_AGENT_PREFIX_POLICY_KEY in localData) {
      currentAgentPrefixPolicy = normalizeAgentTabGroupPrefixPolicy(
        localData[STORAGE_AGENT_PREFIX_POLICY_KEY]
      );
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
    const stored = await sessionStorage.get([
      SESSION_GROUPS_KEY,
      SESSION_OWNERS_KEY,
      SESSION_PREFIX_OVERRIDES_KEY,
    ]);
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
    const rawOverrides = stored?.[SESSION_PREFIX_OVERRIDES_KEY];
    if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
      for (const [sessionKey, rawOverride] of Object.entries(
        rawOverrides as Record<string, unknown>
      )) {
        const rec = rawOverride as Partial<SessionPrefixOverride> | null;
        if (sessionKey && rec && typeof rec.prefix === 'string') {
          sessionPrefixOverrides.set(sessionKey, {
            prefix: normalizeTabGroupPrefix(rec.prefix),
            ...(rec.format
              ? { format: normalizeTabGroupFormat(rec.format) }
              : {}),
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
  const overridesObj: Record<string, SessionPrefixOverride> = {};
  for (const [sessionKey, override] of sessionPrefixOverrides.entries()) {
    overridesObj[sessionKey] = override;
  }
  void chrome.storage.session
    .set({
      [SESSION_GROUPS_KEY]: groupsObj,
      [SESSION_OWNERS_KEY]: ownersObj,
      [SESSION_PREFIX_OVERRIDES_KEY]: overridesObj,
    })
    .catch(() => {});
}

async function retitleManagedGroups(
  options: { onlySessionKey?: string | null } = {}
): Promise<number> {
  if (typeof chrome === 'undefined' || typeof chrome.tabGroups?.query !== 'function') {
    return 0;
  }
  const onlySessionKey =
    typeof options.onlySessionKey === 'string' && options.onlySessionKey.trim()
      ? options.onlySessionKey.trim()
      : null;
  const groups = await findAntigravityGroups();
  let updated = 0;
  let mapsChanged = false;
  await Promise.all(
    groups.map(async (group) => {
      let meta = managedGroups.get(group.id) ?? null;
      const inferredSessionKey =
        meta?.sessionKey ?? (group.title === TAB_GROUP_TITLE ? 'default' : null);

      if (onlySessionKey && inferredSessionKey !== onlySessionKey) {
        return;
      }

      if (!meta && inferredSessionKey) {
        const color: AgentTabGroupColor = VALID_COLORS.has(
          group.color as AgentTabGroupColor
        )
          ? (group.color as AgentTabGroupColor)
          : 'blue';
        meta = {
          sessionKey: inferredSessionKey,
          label: null,
          color,
        };
        managedGroups.set(group.id, meta);
        mapsChanged = true;
      }

      if (!meta) {
        return;
      }

      const { prefix, format } = resolveSessionTitleConfig(meta.sessionKey);
      const nextTitle = formatAgentTabGroupTitle(meta.label, format, prefix);
      if (group.title !== nextTitle) {
        await chrome.tabGroups?.update?.(group.id, { title: nextTitle }).catch(() => {});
        updated += 1;
      }
    })
  );
  if (mapsChanged) {
    persistSessionMaps();
  }
  return updated;
}

export async function getTabGroupFormat(): Promise<'prefix_dot' | 'label_prefix'> {
  await hydrateStateOnce();
  return currentFormat;
}

export async function getTabGroupPrefix(): Promise<string> {
  await hydrateStateOnce();
  return currentPrefix;
}

export async function getAgentTabGroupPrefixPolicy(): Promise<AgentTabGroupPrefixPolicy> {
  await hydrateStateOnce();
  return currentAgentPrefixPolicy;
}

export function getSessionPrefixOverride(sessionKey: string): SessionPrefixOverride | null {
  return sessionPrefixOverrides.get(sessionKey) ?? null;
}

export function clearSessionPrefixOverride(sessionKey?: string | null): void {
  if (!sessionKey) {
    if (sessionPrefixOverrides.size > 0) {
      sessionPrefixOverrides.clear();
      persistSessionMaps();
    }
    return;
  }
  if (sessionPrefixOverrides.delete(sessionKey)) {
    persistSessionMaps();
  }
}

export async function setTabGroupFormat(
  nextFormat: TabGroupNameFormat
): Promise<'prefix_dot' | 'label_prefix'> {
  await hydrateStateOnce();
  const normalized = normalizeTabGroupFormat(nextFormat);
  currentFormat = normalized;
  const storagePatch: Record<string, unknown> = {
    [STORAGE_FORMAT_KEY]: normalized,
  };
  // Preserve legacy preset semantics when callers pass old format IDs directly.
  if (nextFormat === 'agy_dot' || nextFormat === 'label_agy') {
    currentPrefix = 'AGY';
    storagePatch[STORAGE_PREFIX_KEY] = currentPrefix;
  } else if (nextFormat === 'antigravity_dot') {
    currentPrefix = TAB_GROUP_TITLE;
    storagePatch[STORAGE_PREFIX_KEY] = currentPrefix;
  }
  if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
    await chrome.storage.local.set(storagePatch).catch(() => {});
  }
  await retitleManagedGroups();
  return normalized;
}

export async function setTabGroupPrefix(nextPrefix: string): Promise<string> {
  await hydrateStateOnce();
  const normalized = normalizeTabGroupPrefix(nextPrefix);
  currentPrefix = normalized;
  if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
    await chrome.storage.local
      .set({ [STORAGE_PREFIX_KEY]: normalized })
      .catch(() => {});
  }
  await retitleManagedGroups();
  return normalized;
}

export async function setAgentTabGroupPrefixPolicy(
  nextPolicy: AgentTabGroupPrefixPolicy
): Promise<AgentTabGroupPrefixPolicy> {
  await hydrateStateOnce();
  const normalized = normalizeAgentTabGroupPrefixPolicy(nextPolicy);
  currentAgentPrefixPolicy = normalized;
  if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
    await chrome.storage.local
      .set({ [STORAGE_AGENT_PREFIX_POLICY_KEY]: normalized })
      .catch(() => {});
  }
  return normalized;
}

export async function configureTabGroupFromAgent(options: {
  prefix?: unknown;
  format?: unknown;
  scope?: unknown;
  reset?: unknown;
  sessionKey?: string | null;
}): Promise<
  | { ok: true; data: AgentTabGroupConfigResult }
  | { ok: false; code: string; message: string }
> {
  await hydrateStateOnce();
  const targetSessionKey =
    typeof options.sessionKey === 'string' && options.sessionKey.trim()
      ? options.sessionKey.trim()
      : 'default';

  const hasPrefix = options.prefix !== undefined;
  const hasFormat = options.format !== undefined;
  const reset = options.reset === true;

  if (hasPrefix && typeof options.prefix !== 'string') {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'prefix must be a string (use "" for no prefix).',
    };
  }
  if (
    hasFormat &&
    options.format !== 'prefix_dot' &&
    options.format !== 'label_prefix' &&
    options.format !== 'antigravity_dot' &&
    options.format !== 'agy_dot' &&
    options.format !== 'label_agy'
  ) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'format must be "prefix_dot" or "label_prefix".',
    };
  }

  // Read-only inspection is always permitted.
  if (!hasPrefix && !hasFormat && !reset) {
    const resolved = resolveSessionTitleConfig(targetSessionKey);
    return {
      ok: true,
      data: {
        action: 'read',
        scope: 'none',
        sessionKey: targetSessionKey,
        prefix: resolved.prefix,
        format: resolved.format,
        defaultPrefix: currentPrefix,
        defaultFormat: currentFormat,
        sessionOverride: sessionPrefixOverrides.get(targetSessionKey) ?? null,
        policy: currentAgentPrefixPolicy,
        updatedGroups: 0,
      },
    };
  }

  const rawScope = options.scope === undefined ? 'temporary' : options.scope;
  if (rawScope !== 'temporary' && rawScope !== 'permanent') {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'scope must be "temporary" or "permanent".',
    };
  }

  if (currentAgentPrefixPolicy === 'off') {
    return {
      ok: false,
      code: 'AGENT_PREFIX_DISABLED',
      message:
        'Agent tab group prefix configuration is disabled in extension Settings. Enable "Temporary" or "Temp & perm" under Settings → Tab Groups.',
    };
  }

  if (rawScope === 'permanent' && currentAgentPrefixPolicy !== 'permanent') {
    return {
      ok: false,
      code: 'AGENT_PREFIX_PERMANENT_DISABLED',
      message:
        'Permanent tab group prefix changes by agents are disabled in extension Settings. Enable "Temp & perm" under Settings → Tab Groups, or use scope: "temporary" for this session only.',
    };
  }

  if (rawScope === 'temporary') {
    if (reset) {
      sessionPrefixOverrides.delete(targetSessionKey);
      persistSessionMaps();
      const updatedGroups = await retitleManagedGroups({
        onlySessionKey: targetSessionKey,
      });
      const resolved = resolveSessionTitleConfig(targetSessionKey);
      return {
        ok: true,
        data: {
          action: 'reset',
          scope: 'temporary',
          sessionKey: targetSessionKey,
          prefix: resolved.prefix,
          format: resolved.format,
          defaultPrefix: currentPrefix,
          defaultFormat: currentFormat,
          sessionOverride: null,
          policy: currentAgentPrefixPolicy,
          updatedGroups,
        },
      };
    }

    const existing = sessionPrefixOverrides.get(targetSessionKey);
    const nextPrefix = hasPrefix
      ? normalizeTabGroupPrefix(options.prefix)
      : existing?.prefix ?? currentPrefix;
    const nextFormat = hasFormat
      ? normalizeTabGroupFormat(options.format)
      : existing?.format;
    const nextOverride: SessionPrefixOverride = {
      prefix: nextPrefix,
      ...(nextFormat ? { format: nextFormat } : {}),
    };
    sessionPrefixOverrides.set(targetSessionKey, nextOverride);
    persistSessionMaps();
    const updatedGroups = await retitleManagedGroups({
      onlySessionKey: targetSessionKey,
    });
    const resolved = resolveSessionTitleConfig(targetSessionKey);
    return {
      ok: true,
      data: {
        action: 'updated',
        scope: 'temporary',
        sessionKey: targetSessionKey,
        prefix: resolved.prefix,
        format: resolved.format,
        defaultPrefix: currentPrefix,
        defaultFormat: currentFormat,
        sessionOverride: nextOverride,
        policy: currentAgentPrefixPolicy,
        updatedGroups,
      },
    };
  }

  // Permanent scope: update persisted user defaults and clear calling session's temporary override.
  sessionPrefixOverrides.delete(targetSessionKey);
  persistSessionMaps();

  const storagePatch: Record<string, unknown> = {};
  if (reset) {
    currentPrefix = TAB_GROUP_TITLE;
    currentFormat = 'prefix_dot';
    storagePatch[STORAGE_PREFIX_KEY] = currentPrefix;
    storagePatch[STORAGE_FORMAT_KEY] = currentFormat;
  } else {
    if (hasPrefix) {
      currentPrefix = normalizeTabGroupPrefix(options.prefix);
      storagePatch[STORAGE_PREFIX_KEY] = currentPrefix;
    }
    if (hasFormat) {
      currentFormat = normalizeTabGroupFormat(options.format);
      storagePatch[STORAGE_FORMAT_KEY] = currentFormat;
    }
  }
  if (
    Object.keys(storagePatch).length > 0 &&
    typeof chrome !== 'undefined' &&
    chrome.storage?.local?.set
  ) {
    await chrome.storage.local.set(storagePatch).catch(() => {});
  }
  const updatedGroups = await retitleManagedGroups();
  return {
    ok: true,
    data: {
      action: reset ? 'reset' : 'updated',
      scope: 'permanent',
      sessionKey: targetSessionKey,
      prefix: currentPrefix,
      format: currentFormat,
      defaultPrefix: currentPrefix,
      defaultFormat: currentFormat,
      sessionOverride: null,
      policy: currentAgentPrefixPolicy,
      updatedGroups,
    },
  };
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
    const { prefix: effectivePrefix, format: effectiveFormat } =
      resolveSessionTitleConfig(sessionKey);
    const targetTitle = formatAgentTabGroupTitle(
      isSolo ? null : label,
      effectiveFormat,
      effectivePrefix
    );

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
      if (
        spec.previousSessionKey &&
        spec.previousSessionKey !== spec.sessionKey &&
        sessionPrefixOverrides.has(spec.previousSessionKey) &&
        !sessionPrefixOverrides.has(spec.sessionKey)
      ) {
        const inherited = sessionPrefixOverrides.get(spec.previousSessionKey)!;
        sessionPrefixOverrides.delete(spec.previousSessionKey);
        sessionPrefixOverrides.set(spec.sessionKey, inherited);
      }

      const isSolo = !multiAgent && Boolean(spec.isSoloDefault);
      const label = isSolo ? null : sanitizeLabel(spec.label);
      const color: AgentTabGroupColor = isSolo
        ? 'blue'
        : VALID_COLORS.has(spec.color)
          ? spec.color
          : 'blue';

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
              const prevMeta = managedGroups.get(tab.groupId);
              if (
                prevMeta &&
                prevMeta.sessionKey === 'default' &&
                spec.sessionKey !== 'default' &&
                sessionPrefixOverrides.has('default') &&
                !sessionPrefixOverrides.has(spec.sessionKey)
              ) {
                const inherited = sessionPrefixOverrides.get('default')!;
                sessionPrefixOverrides.delete('default');
                sessionPrefixOverrides.set(spec.sessionKey, inherited);
              }
              groupIdsToUpdate.add(tab.groupId);
            }
          } catch {
            // Ignore closed tabs.
          }
        }
      }

      const { prefix: effectivePrefix, format: effectiveFormat } =
        resolveSessionTitleConfig(spec.sessionKey);
      const nextTitle = formatAgentTabGroupTitle(
        isSolo ? null : label,
        effectiveFormat,
        effectivePrefix
      );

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
    sessionPrefixOverrides.clear();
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
