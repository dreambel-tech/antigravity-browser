import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const ts = require(path.join(repoRoot, 'extension', 'node_modules', 'typescript'));

async function loadLiveCapsuleHold() {
  const targetPath = path.join(
    repoRoot,
    'extension',
    'src',
    'sidepanel',
    'SidePanelApp',
    'liveCapsuleHold.ts'
  );
  const source = await fs.readFile(targetPath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const dataUrl = `data:text/javascript;base64,${Buffer.from(outputText, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

test('liveCapsuleHold keeps capsule steady across inter-tool gaps and expires cleanly after hold window', async () => {
  const {
    LIVE_CAPSULE_SETTLE_MS,
    LIVE_CAPSULE_HOLD_MS,
    reconcileHeldSessions,
    computeNextHoldWakeupMs,
    resolveGroupLiveCapsule,
  } = await loadLiveCapsuleHold();

  const liveTabs = new Set(['conv:prospection']);
  let held = new Map();

  // T=0: First tool call starts -> instant active state.
  held = reconcileHeldSessions(
    held,
    [
      {
        sessionKey: 'conv:prospection',
        label: 'Prospection',
        color: 'purple',
        actionLabel: 'Clicking button…',
      },
    ],
    { now: 1000, isConnected: true, liveTabSessionKeys: liveTabs }
  );
  assert.equal(computeNextHoldWakeupMs(held, 1000), null);

  let capsule = resolveGroupLiveCapsule(held, {
    scopedSessionKey: 'conv:prospection',
    isStreaming: false,
    holdingFallbackLabel: 'Agent active in tab',
    formatMultiAgentsLabel: (n) => `${n} agents active`,
  });
  assert.deepEqual(capsule, {
    visible: true,
    label: 'Prospection · Clicking button…',
    color: 'purple',
    targetSessionKey: 'conv:prospection',
    activeCount: 1,
    isHolding: false,
  });

  // T=1300: Tool returns -> enters grace window, keeps specific verb during settle window.
  held = reconcileHeldSessions(held, [], {
    now: 1300,
    isConnected: true,
    liveTabSessionKeys: liveTabs,
  });
  assert.equal(computeNextHoldWakeupMs(held, 1300), LIVE_CAPSULE_SETTLE_MS);
  capsule = resolveGroupLiveCapsule(held, {
    scopedSessionKey: 'conv:prospection',
    isStreaming: false,
    holdingFallbackLabel: 'Agent active in tab',
    formatMultiAgentsLabel: (n) => `${n} agents active`,
  });
  assert.equal(capsule.visible, true);
  assert.equal(capsule.label, 'Prospection · Clicking button…');
  assert.equal(capsule.isHolding, false);

  // T=1300 + SETTLE_MS: Transitions to calm holding state while staying stably mounted.
  const settledAt = 1300 + LIVE_CAPSULE_SETTLE_MS;
  held = reconcileHeldSessions(held, [], {
    now: settledAt,
    isConnected: true,
    liveTabSessionKeys: liveTabs,
  });
  assert.equal(
    computeNextHoldWakeupMs(held, settledAt),
    LIVE_CAPSULE_HOLD_MS - LIVE_CAPSULE_SETTLE_MS
  );
  capsule = resolveGroupLiveCapsule(held, {
    scopedSessionKey: 'conv:prospection',
    isStreaming: false,
    holdingFallbackLabel: 'Agent active in tab',
    formatMultiAgentsLabel: (n) => `${n} agents active`,
  });
  assert.equal(capsule.visible, true);
  assert.equal(capsule.label, 'Prospection · Agent active in tab');
  assert.equal(capsule.isHolding, true);

  // T=3800: Next tool call arrives before hold expires -> resets smoothly with zero unmount.
  held = reconcileHeldSessions(
    held,
    [
      {
        sessionKey: 'conv:prospection',
        label: 'Prospection',
        color: 'purple',
        actionLabel: 'Scrolling page…',
      },
    ],
    { now: 3800, isConnected: true, liveTabSessionKeys: liveTabs }
  );
  capsule = resolveGroupLiveCapsule(held, {
    scopedSessionKey: 'conv:prospection',
    isStreaming: false,
    holdingFallbackLabel: 'Agent active in tab',
    formatMultiAgentsLabel: (n) => `${n} agents active`,
  });
  assert.equal(capsule.visible, true);
  assert.equal(capsule.label, 'Prospection · Scrolling page…');
  assert.equal(capsule.isHolding, false);

  // T=4000 -> tool ends, T=4000 + HOLD_MS -> expires cleanly.
  held = reconcileHeldSessions(held, [], {
    now: 4000,
    isConnected: true,
    liveTabSessionKeys: liveTabs,
  });
  assert.equal(held.size, 1);

  held = reconcileHeldSessions(held, [], {
    now: 4000 + LIVE_CAPSULE_HOLD_MS,
    isConnected: true,
    liveTabSessionKeys: liveTabs,
  });
  assert.equal(held.size, 0);
  capsule = resolveGroupLiveCapsule(held, {
    scopedSessionKey: 'conv:prospection',
    isStreaming: false,
    holdingFallbackLabel: 'Agent active in tab',
    formatMultiAgentsLabel: (n) => `${n} agents active`,
  });
  assert.equal(capsule.visible, false);
});

test('liveCapsuleHold isolates per-group visibility and clears immediately on stop, tab close, or disconnect', async () => {
  const {
    LIVE_CAPSULE_SETTLE_MS,
    reconcileHeldSessions,
    resolveGroupLiveCapsule,
  } = await loadLiveCapsuleHold();

  const liveTabs = new Set(['conv:blue', 'conv:purple']);
  let held = reconcileHeldSessions(
    new Map(),
    [
      {
        sessionKey: 'conv:purple',
        label: 'Design System',
        color: 'purple',
        actionLabel: 'Capturing snapshot…',
      },
    ],
    { now: 1000, isConnected: true, liveTabSessionKeys: liveTabs }
  );

  // Viewing idle blue group -> purple activity must NOT pop or shake blue view.
  const blueView = resolveGroupLiveCapsule(held, {
    scopedSessionKey: 'conv:blue',
    isStreaming: false,
    holdingFallbackLabel: 'Agent active in tab',
    formatMultiAgentsLabel: (n) => `${n} agents active`,
  });
  assert.equal(blueView.visible, false);

  // Switching to purple group -> immediately shows purple capsule in purple color.
  const purpleView = resolveGroupLiveCapsule(held, {
    scopedSessionKey: 'conv:purple',
    isStreaming: false,
    holdingFallbackLabel: 'Agent active in tab',
    formatMultiAgentsLabel: (n) => `${n} agents active`,
  });
  assert.equal(purpleView.visible, true);
  assert.equal(purpleView.color, 'purple');
  assert.equal(purpleView.label, 'Design System · Capturing snapshot…');

  // Unscoped view (outside any group) with 2 running sessions -> aggregated count.
  held = reconcileHeldSessions(
    held,
    [
      {
        sessionKey: 'conv:blue',
        label: 'Instagram',
        color: 'blue',
        actionLabel: 'Scrolling…',
      },
      {
        sessionKey: 'conv:purple',
        label: 'Design System',
        color: 'purple',
        actionLabel: 'Capturing snapshot…',
      },
    ],
    { now: 1200, isConnected: true, liveTabSessionKeys: liveTabs }
  );
  const unscoped = resolveGroupLiveCapsule(held, {
    scopedSessionKey: null,
    isStreaming: false,
    holdingFallbackLabel: 'Agent active in tab',
    formatMultiAgentsLabel: (n) => `${n} agents active`,
  });
  assert.equal(unscoped.visible, true);
  assert.equal(unscoped.label, '2 agents active');
  assert.equal(unscoped.targetSessionKey, null);

  // Closing purple's tabs drops purple immediately while blue stays held.
  held = reconcileHeldSessions(held, [], {
    now: 1400,
    isConnected: true,
    liveTabSessionKeys: new Set(['conv:blue']),
  });
  assert.equal(held.has('conv:purple'), false);
  assert.equal(held.has('conv:blue'), true);

  // Explicit stop clears immediately.
  held = reconcileHeldSessions(held, [], {
    now: 1500,
    isConnected: true,
    liveTabSessionKeys: new Set(['conv:blue']),
    clearedSessionKeys: new Set(['conv:blue']),
  });
  assert.equal(held.size, 0);

  // Brand-new tab race: session starts without a live tab yet, survives < SETTLE_MS, prunes >= SETTLE_MS if still no tab.
  let fresh = reconcileHeldSessions(
    new Map(),
    [
      {
        sessionKey: 'conv:fresh',
        label: 'Fresh',
        color: 'cyan',
        actionLabel: 'Opening tab…',
      },
    ],
    { now: 2000, isConnected: true, liveTabSessionKeys: new Set() }
  );
  fresh = reconcileHeldSessions(fresh, [], {
    now: 2200,
    isConnected: true,
    liveTabSessionKeys: new Set(),
  });
  assert.equal(fresh.has('conv:fresh'), true);
  fresh = reconcileHeldSessions(fresh, [], {
    now: 2200 + LIVE_CAPSULE_SETTLE_MS,
    isConnected: true,
    liveTabSessionKeys: new Set(),
  });
  assert.equal(fresh.has('conv:fresh'), false);

  // Disconnect clears all held state immediately.
  const disconnected = reconcileHeldSessions(
    reconcileHeldSessions(
      new Map(),
      [
        {
          sessionKey: 'conv:blue',
          label: 'Instagram',
          color: 'blue',
          actionLabel: 'Clicking…',
        },
      ],
      { now: 3000, isConnected: true, liveTabSessionKeys: new Set(['conv:blue']) }
    ),
    [],
    { now: 3100, isConnected: false, liveTabSessionKeys: new Set(['conv:blue']) }
  );
  assert.equal(disconnected.size, 0);
});
