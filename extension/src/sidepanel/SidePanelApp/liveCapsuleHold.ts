import type { AgentTabGroupColor } from '../../shared/messages';

export const LIVE_CAPSULE_SETTLE_MS = 700;
export const LIVE_CAPSULE_HOLD_MS = 6000;

export interface LiveSessionSample {
  sessionKey: string;
  label: string | null;
  color: AgentTabGroupColor;
  actionLabel: string;
}

export interface HeldSessionEntry {
  sessionKey: string;
  label: string | null;
  color: AgentTabGroupColor;
  actionLabel: string;
  phase: 'active' | 'holding';
  lastActiveAt: number;
  endedAt: number | null;
  seenWithLiveTab: boolean;
}

export interface ReconcileHeldSessionsOptions {
  now: number;
  isConnected: boolean;
  liveTabSessionKeys: ReadonlySet<string>;
  clearedSessionKeys?: ReadonlySet<string>;
}

export interface ResolveGroupLiveCapsuleOptions {
  scopedSessionKey: string | null;
  isStreaming: boolean;
  fallbackToolLabel?: string | null;
  holdingFallbackLabel: string;
  formatMultiAgentsLabel: (count: number) => string;
}

export interface LiveCapsuleResolution {
  visible: boolean;
  label: string | null;
  color: AgentTabGroupColor;
  targetSessionKey: string | null;
  activeCount: number;
  isHolding: boolean;
}

export function reconcileHeldSessions(
  prev: ReadonlyMap<string, HeldSessionEntry>,
  liveSamples: readonly LiveSessionSample[],
  options: ReconcileHeldSessionsOptions
): Map<string, HeldSessionEntry> {
  const next = new Map<string, HeldSessionEntry>();
  if (!options.isConnected) {
    return next;
  }

  const cleared = options.clearedSessionKeys;
  const liveByKey = new Map<string, LiveSessionSample>();
  for (const sample of liveSamples) {
    if (cleared?.has(sample.sessionKey)) {
      continue;
    }
    liveByKey.set(sample.sessionKey, sample);
  }

  for (const [key, sample] of liveByKey.entries()) {
    const prior = prev.get(key);
    next.set(key, {
      sessionKey: key,
      label: sample.label,
      color: sample.color,
      actionLabel: sample.actionLabel,
      phase: 'active',
      lastActiveAt: options.now,
      endedAt: null,
      seenWithLiveTab:
        Boolean(prior?.seenWithLiveTab) || options.liveTabSessionKeys.has(key),
    });
  }

  for (const [key, existing] of prev.entries()) {
    if (next.has(key) || cleared?.has(key)) {
      continue;
    }
    const hasLiveTab = options.liveTabSessionKeys.has(key);
    const endedAt = existing.endedAt ?? options.now;
    const elapsed = Math.max(0, options.now - endedAt);

    // If the session previously owned a live tab and now owns none, drop immediately
    // (the user closed or unshared the group). If it has never been observed with a
    // tab yet (e.g., `browser_open_tab` just finished before `GET_STATUS` returns),
    // grant the short settle window before pruning.
    if (!hasLiveTab) {
      if (existing.seenWithLiveTab || elapsed >= LIVE_CAPSULE_SETTLE_MS) {
        continue;
      }
    }

    if (elapsed >= LIVE_CAPSULE_HOLD_MS) {
      continue;
    }
    next.set(key, {
      ...existing,
      endedAt,
      phase: elapsed >= LIVE_CAPSULE_SETTLE_MS ? 'holding' : 'active',
      seenWithLiveTab: existing.seenWithLiveTab || hasLiveTab,
    });
  }

  return next;
}

export function computeNextHoldWakeupMs(
  held: ReadonlyMap<string, HeldSessionEntry>,
  now: number
): number | null {
  let minDelay: number | null = null;
  for (const entry of held.values()) {
    if (entry.endedAt === null) {
      continue;
    }
    const elapsed = Math.max(0, now - entry.endedAt);
    const targetMs =
      elapsed < LIVE_CAPSULE_SETTLE_MS
        ? LIVE_CAPSULE_SETTLE_MS - elapsed
        : LIVE_CAPSULE_HOLD_MS - elapsed;
    const clamped = Math.max(16, targetMs);
    if (minDelay === null || clamped < minDelay) {
      minDelay = clamped;
    }
  }
  return minDelay;
}

function formatEntryCapsuleLabel(
  entry: HeldSessionEntry,
  holdingFallbackLabel: string
): string {
  const actionText =
    entry.phase === 'holding' ? holdingFallbackLabel : entry.actionLabel;
  return entry.label ? `${entry.label} · ${actionText}` : actionText;
}

export function resolveGroupLiveCapsule(
  held: ReadonlyMap<string, HeldSessionEntry>,
  options: ResolveGroupLiveCapsuleOptions
): LiveCapsuleResolution {
  if (options.isStreaming) {
    return {
      visible: false,
      label: null,
      color: 'blue',
      targetSessionKey: null,
      activeCount: held.size,
      isHolding: false,
    };
  }

  if (options.scopedSessionKey) {
    const scoped = held.get(options.scopedSessionKey);
    if (!scoped) {
      return {
        visible: false,
        label: null,
        color: 'blue',
        targetSessionKey: null,
        activeCount: held.size,
        isHolding: false,
      };
    }
    return {
      visible: true,
      label: formatEntryCapsuleLabel(scoped, options.holdingFallbackLabel),
      color: scoped.color,
      targetSessionKey: scoped.sessionKey,
      activeCount: held.size,
      isHolding: scoped.phase === 'holding',
    };
  }

  if (held.size === 0) {
    if (options.fallbackToolLabel) {
      return {
        visible: true,
        label: options.fallbackToolLabel,
        color: 'blue',
        targetSessionKey: null,
        activeCount: 1,
        isHolding: false,
      };
    }
    return {
      visible: false,
      label: null,
      color: 'blue',
      targetSessionKey: null,
      activeCount: 0,
      isHolding: false,
    };
  }

  if (held.size === 1) {
    const [only] = held.values();
    return {
      visible: true,
      label: formatEntryCapsuleLabel(only, options.holdingFallbackLabel),
      color: only.color,
      targetSessionKey: only.sessionKey,
      activeCount: 1,
      isHolding: only.phase === 'holding',
    };
  }

  const allHolding = [...held.values()].every((e) => e.phase === 'holding');
  return {
    visible: true,
    label: options.formatMultiAgentsLabel(held.size),
    color: 'blue',
    targetSessionKey: null,
    activeCount: held.size,
    isHolding: allHolding,
  };
}
