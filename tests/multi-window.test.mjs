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

function transpileToDataUrl(source) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
  return `data:text/javascript;base64,${Buffer.from(outputText, 'utf8').toString('base64')}`;
}

async function loadTabGroupModule() {
  const filePath = path.join(
    repoRoot,
    'extension',
    'src',
    'background',
    'tab-group.ts'
  );
  const source = await fs.readFile(filePath, 'utf8');
  return import(transpileToDataUrl(source));
}

async function loadWindowSelectionModule() {
  const urlGuardPath = path.join(
    repoRoot,
    'extension',
    'src',
    'shared',
    'url-guard.ts'
  );
  const selectionPath = path.join(
    repoRoot,
    'extension',
    'src',
    'background',
    'window-selection.ts'
  );
  const [urlGuardSource, selectionSource] = await Promise.all([
    fs.readFile(urlGuardPath, 'utf8'),
    fs.readFile(selectionPath, 'utf8'),
  ]);
  const urlGuardUrl = transpileToDataUrl(urlGuardSource);
  const rewritten = selectionSource.replace(
    /['"]\.\.\/shared\/url-guard['"]/g,
    JSON.stringify(urlGuardUrl)
  );
  return import(transpileToDataUrl(rewritten));
}

test('findAntigravityGroups and getAntigravitySharedTabs aggregate tabs across multiple windows', async () => {
  const prevChrome = globalThis.chrome;
  const ungroupedCalls = [];

  const mockGroups = [
    { id: 10, title: 'Antigravity', windowId: 1 },
    { id: 20, title: 'Antigravity', windowId: 2 },
    { id: 30, title: 'Other', windowId: 2 },
  ];
  const mockTabs = [
    { id: 101, windowId: 1, groupId: 10, title: 'Docs', url: 'https://docs.example.com', active: true },
    { id: 102, windowId: 1, groupId: 10, title: 'API', url: 'https://api.example.com', active: false },
    { id: 201, windowId: 2, groupId: 20, title: 'Dashboard', url: 'https://app.example.com', active: true },
    { id: 202, windowId: 2, groupId: 30, title: 'Private', url: 'https://private.example.com', active: false },
  ];

  globalThis.chrome = {
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      async query(info) {
        return mockGroups.filter((g) => {
          if (info.title !== undefined && g.title !== info.title) return false;
          if (info.windowId !== undefined && g.windowId !== info.windowId) return false;
          return true;
        });
      },
    },
    tabs: {
      async query(info) {
        return mockTabs.filter((t) => {
          if (info.groupId !== undefined && t.groupId !== info.groupId) return false;
          return true;
        });
      },
      async ungroup(tabIds) {
        ungroupedCalls.push(tabIds);
      },
    },
  };

  try {
    const {
      findAntigravityGroups,
      findAntigravityGroup,
      getAntigravitySharedTabs,
      unshareAllTabs,
    } = await loadTabGroupModule();

    const allGroups = await findAntigravityGroups();
    assert.deepEqual(
      allGroups.map((g) => ({ id: g.id, windowId: g.windowId })),
      [
        { id: 10, windowId: 1 },
        { id: 20, windowId: 2 },
      ]
    );

    const win2Group = await findAntigravityGroup(2);
    assert.equal(win2Group?.id, 20);

    const { groups, tabs } = await getAntigravitySharedTabs();
    assert.deepEqual(groups.map((g) => g.id), [10, 20]);
    assert.deepEqual(
      tabs.map((t) => ({ id: t.id, windowId: t.windowId, groupId: t.groupId })),
      [
        { id: 101, windowId: 1, groupId: 10 },
        { id: 102, windowId: 1, groupId: 10 },
        { id: 201, windowId: 2, groupId: 20 },
      ]
    );

    const unsharedIds = await unshareAllTabs();
    assert.deepEqual(unsharedIds, [101, 102, 201]);
    assert.deepEqual(ungroupedCalls, [[101, 102, 201]]);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('window-selection decides open_tab and request_access strategies across single and multiple windows', async () => {
  const {
    buildWindowCandidateSummaries,
    decideOpenTabWindowStrategy,
    decideAccessRequestWindowStrategy,
  } = await loadWindowSelectionModule();

  const twoWindowsNoGroups = buildWindowCandidateSummaries(
    [
      {
        id: 2,
        type: 'normal',
        focused: false,
        tabs: [
          { id: 21, windowId: 2, active: true, groupId: -1, title: 'Settings', url: 'chrome://settings' },
        ],
      },
      {
        id: 1,
        type: 'normal',
        focused: true,
        tabs: [
          { id: 11, windowId: 1, active: true, groupId: -1, title: 'GitHub', url: 'https://github.com/dreambel-tech' },
        ],
      },
      {
        id: 99,
        type: 'popup',
        focused: false,
        tabs: [
          { id: 991, windowId: 99, active: true, groupId: -1, title: 'Popup', url: 'https://example.com' },
        ],
      },
    ],
    []
  );

  // Popup windows are ignored; focused window is sorted first.
  assert.deepEqual(twoWindowsNoGroups.map((w) => w.windowId), [1, 2]);
  assert.equal(twoWindowsNoGroups[0].activeTabShareable, true);
  assert.equal(twoWindowsNoGroups[0].activeTabOrigin, 'https://github.com');
  assert.equal(twoWindowsNoGroups[1].activeTabShareable, false);
  assert.equal(twoWindowsNoGroups[1].activeTabOrigin, null);

  // browser_open_tab with 2 windows and 0 groups -> confirm across both windows.
  const openNoGroup = decideOpenTabWindowStrategy(twoWindowsNoGroups);
  assert.equal(openNoGroup.kind, 'confirm');
  assert.deepEqual(openNoGroup.candidates.map((w) => w.windowId), [1, 2]);

  // Explicit requestedWindowId overrides confirmation.
  const openExplicit = decideOpenTabWindowStrategy(twoWindowsNoGroups, 2);
  assert.deepEqual(openExplicit, { kind: 'use', windowId: 2 });

  // browser_open_tab with 1 existing Antigravity group -> reuses that window directly.
  const twoWindowsOneGroup = buildWindowCandidateSummaries(
    [
      {
        id: 1,
        type: 'normal',
        focused: true,
        tabs: [{ id: 11, windowId: 1, active: true, groupId: -1, title: 'Docs', url: 'https://docs.example.com' }],
      },
      {
        id: 2,
        type: 'normal',
        focused: false,
        tabs: [{ id: 21, windowId: 2, active: true, groupId: 50, title: 'App', url: 'https://app.example.com' }],
      },
    ],
    [{ id: 50, title: 'Antigravity', windowId: 2 }]
  );
  assert.deepEqual(decideOpenTabWindowStrategy(twoWindowsOneGroup), {
    kind: 'use',
    windowId: 2,
  });

  // browser_open_tab with 2 existing Antigravity groups -> confirm across both windows.
  const twoWindowsTwoGroups = buildWindowCandidateSummaries(
    [
      {
        id: 1,
        type: 'normal',
        focused: false,
        tabs: [{ id: 11, windowId: 1, active: true, groupId: 40, title: 'Docs', url: 'https://docs.example.com' }],
      },
      {
        id: 2,
        type: 'normal',
        focused: true,
        tabs: [{ id: 21, windowId: 2, active: true, groupId: 50, title: 'App', url: 'https://app.example.com' }],
      },
    ],
    [
      { id: 40, title: 'Antigravity', windowId: 1 },
      { id: 50, title: 'Antigravity', windowId: 2 },
    ]
  );
  const openTwoGroups = decideOpenTabWindowStrategy(twoWindowsTwoGroups);
  assert.equal(openTwoGroups.kind, 'confirm');
  assert.deepEqual(openTwoGroups.candidates.map((w) => w.windowId), [2, 1]);

  // browser_request_access with 1 window -> single-window overlay flow.
  const singleAccess = decideAccessRequestWindowStrategy([twoWindowsNoGroups[0]]);
  assert.equal(singleAccess.kind, 'single');
  assert.equal(singleAccess.candidate.windowId, 1);

  // browser_request_access with 2 windows and at least one shareable active tab -> confirm.
  const multiAccess = decideAccessRequestWindowStrategy(twoWindowsNoGroups);
  assert.equal(multiAccess.kind, 'confirm');
  assert.deepEqual(multiAccess.candidates.map((w) => w.windowId), [1, 2]);

  // browser_request_access with 2 windows both on internal/protected pages -> none_shareable.
  const unshareableWindows = buildWindowCandidateSummaries(
    [
      {
        id: 1,
        type: 'normal',
        focused: true,
        tabs: [{ id: 11, windowId: 1, active: true, groupId: -1, title: 'New Tab', url: 'chrome://newtab' }],
      },
      {
        id: 2,
        type: 'normal',
        focused: false,
        tabs: [{ id: 21, windowId: 2, active: true, groupId: -1, title: 'Vault', url: 'https://vault.bitwarden.com' }],
      },
    ],
    []
  );
  assert.deepEqual(decideAccessRequestWindowStrategy(unshareableWindows), {
    kind: 'none_shareable',
  });
});

test('multi-agent tab group formatting, session isolation, and syncManagedGroupsWithSessions promotion', async () => {
  const prevChrome = globalThis.chrome;
  let nextGroupId = 100;
  const mockGroups = [];
  const mockTabs = [
    { id: 10, windowId: 1, groupId: -1, title: 'Lead Tab', url: 'https://lead.example.com' },
    { id: 20, windowId: 1, groupId: -1, title: 'Research Tab', url: 'https://research.example.com' },
    { id: 30, windowId: 1, groupId: -1, title: 'QA Tab', url: 'https://qa.example.com' },
  ];
  const storageLocal = {};

  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => (key in storageLocal ? { [key]: storageLocal[key] } : {}),
        set: async (obj) => {
          Object.assign(storageLocal, obj);
        },
      },
      session: {
        get: async () => ({}),
        set: async () => {},
      },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      query: async (filter = {}) =>
        mockGroups.filter(
          (g) => filter.windowId === undefined || g.windowId === filter.windowId
        ),
      update: async (groupId, props) => {
        const grp = mockGroups.find((g) => g.id === groupId);
        if (!grp) throw new Error(`Missing group ${groupId}`);
        if (props.title !== undefined) grp.title = props.title;
        if (props.color !== undefined) grp.color = props.color;
        return { ...grp };
      },
    },
    tabs: {
      get: async (tabId) => {
        const tab = mockTabs.find((t) => t.id === tabId);
        if (!tab) throw new Error(`Missing tab ${tabId}`);
        return { ...tab };
      },
      query: async (filter = {}) =>
        mockTabs.filter(
          (t) => filter.windowId === undefined || t.windowId === filter.windowId
        ),
      group: async ({ tabIds, groupId, createProperties }) => {
        let gid = groupId;
        if (gid === undefined) {
          gid = nextGroupId++;
          mockGroups.push({
            id: gid,
            windowId: createProperties?.windowId ?? 1,
            title: '',
            color: 'grey',
          });
        }
        for (const tid of tabIds) {
          const t = mockTabs.find((x) => x.id === tid);
          if (t) t.groupId = gid;
        }
        return gid;
      },
    },
  };

  try {
    const tabGroup = await loadTabGroupModule();

    // Title formatting & recognition across all three formats
    assert.equal(tabGroup.formatAgentTabGroupTitle(null, 'antigravity_dot'), 'Antigravity');
    assert.equal(
      tabGroup.formatAgentTabGroupTitle('Research', 'antigravity_dot'),
      'Antigravity • Research'
    );
    assert.equal(tabGroup.formatAgentTabGroupTitle('Research', 'agy_dot'), 'AGY • Research');
    assert.equal(tabGroup.formatAgentTabGroupTitle('Research', 'label_agy'), 'Research (AGY)');
    assert.equal(tabGroup.isManagedTabGroupTitle('Antigravity'), true);
    assert.equal(tabGroup.isManagedTabGroupTitle('Antigravity • Research'), true);
    assert.equal(tabGroup.isManagedTabGroupTitle('AGY • Research'), true);
    assert.equal(tabGroup.isManagedTabGroupTitle('Research (AGY)'), true);
    assert.equal(tabGroup.isManagedTabGroupTitle('Personal Tabs'), false);

    // 1. Solo default places tab into blue `Antigravity` group
    const soloSession = {
      sessionKey: 'default',
      label: 'Antigravity',
      color: 'blue',
      colorHex: '#6ea8fe',
      isSoloDefault: true,
    };
    const soloGroupId = await tabGroup.ensureAntigravityTabGroup(10, soloSession, {
      assignOwner: true,
    });
    assert.equal(mockGroups.find((g) => g.id === soloGroupId).title, 'Antigravity');
    assert.equal(mockGroups.find((g) => g.id === soloGroupId).color, 'blue');

    // 2. Named session in the same window creates a distinct colored group
    const researchSession = {
      sessionKey: 'label:research',
      label: 'Research',
      color: 'purple',
      colorHex: '#c084fc',
      isSoloDefault: false,
    };
    const researchGroupId = await tabGroup.ensureAntigravityTabGroup(20, researchSession, {
      assignOwner: true,
    });
    assert.notEqual(researchGroupId, soloGroupId);
    assert.equal(
      mockGroups.find((g) => g.id === researchGroupId).title,
      'Antigravity • Research'
    );
    assert.equal(mockGroups.find((g) => g.id === researchGroupId).color, 'purple');

    // 3. Another named session gets its own group and scopes findAntigravityGroups
    const qaSession = {
      sessionKey: 'label:qa',
      label: 'QA',
      color: 'cyan',
      colorHex: '#38bdf8',
      isSoloDefault: false,
    };
    const qaGroupId = await tabGroup.ensureAntigravityTabGroup(30, qaSession, {
      assignOwner: true,
    });
    assert.notEqual(qaGroupId, researchGroupId);
    assert.equal(tabGroup.getTabOwner(20)?.sessionKey, 'label:research');
    assert.equal(tabGroup.getTabOwner(30)?.sessionKey, 'label:qa');

    const onlyResearch = await tabGroup.findAntigravityGroups(1, 'label:research');
    assert.deepEqual(
      onlyResearch.map((g) => g.id),
      [researchGroupId]
    );

    // 4. Solo->Multi promotion updates solo `Antigravity` title via syncManagedGroupsWithSessions
    await tabGroup.syncManagedGroupsWithSessions(
      [
        {
          sessionKey: 'default',
          label: 'Lead Agent',
          color: 'blue',
          isSoloDefault: true,
          tabIds: [10],
        },
        {
          sessionKey: 'label:research',
          label: 'Research',
          color: 'purple',
          isSoloDefault: false,
          tabIds: [20],
        },
      ],
      true
    );
    assert.equal(
      mockGroups.find((g) => g.id === soloGroupId).title,
      'Antigravity • Lead Agent'
    );

    // 5. Changing Tab Group format re-titles existing managed groups cleanly
    await tabGroup.setTabGroupFormat('agy_dot');
    assert.equal(mockGroups.find((g) => g.id === soloGroupId).title, 'AGY • Lead Agent');
    assert.equal(mockGroups.find((g) => g.id === researchGroupId).title, 'AGY • Research');
    assert.equal(mockGroups.find((g) => g.id === qaGroupId).title, 'AGY • QA');
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('pickDistinctGroupColor and ensureAntigravityTabGroup avoid duplicate colors across manual and agent groups', async () => {
  const prevChrome = globalThis.chrome;
  const mockTabs = [
    { id: 10, windowId: 1, groupId: -1, title: 'Docs', url: 'https://docs.example.com' },
    { id: 20, windowId: 1, groupId: -1, title: 'App', url: 'https://app.example.com' },
    { id: 30, windowId: 1, groupId: -1, title: 'Second Manual', url: 'https://example.org' },
  ];
  const mockGroups = [];
  let nextGroupId = 500;

  globalThis.chrome = {
    storage: {
      local: { async get() { return {}; }, async set() {} },
      session: { async get() { return {}; }, async set() {} },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      async query(info) {
        return mockGroups.filter((g) => info.windowId === undefined || g.windowId === info.windowId);
      },
      async get(gid) {
        const g = mockGroups.find((x) => x.id === gid);
        if (!g) throw new Error('Missing group');
        return g;
      },
      async update(gid, props) {
        const g = mockGroups.find((x) => x.id === gid);
        if (props.title !== undefined) g.title = props.title;
        if (props.color !== undefined) g.color = props.color;
        return g;
      },
    },
    tabs: {
      async get(tid) {
        return mockTabs.find((x) => x.id === tid);
      },
      async group({ tabIds, groupId, createProperties }) {
        let gid = groupId;
        if (gid === undefined) {
          gid = nextGroupId++;
          mockGroups.push({
            id: gid,
            windowId: createProperties?.windowId ?? 1,
            title: '',
            color: 'grey',
          });
        }
        for (const tid of tabIds) {
          const t = mockTabs.find((x) => x.id === tid);
          if (t) t.groupId = gid;
        }
        return gid;
      },
    },
  };

  try {
    const tabGroup = await loadTabGroupModule();

    // Helper checks: skips used preferred color, falls back to least-used once all 8 are taken.
    assert.equal(tabGroup.pickDistinctGroupColor('blue', ['blue']), 'purple');
    assert.equal(tabGroup.pickDistinctGroupColor('green', ['blue', 'purple']), 'green');
    assert.equal(
      tabGroup.pickDistinctGroupColor('blue', [
        'blue',
        'purple',
        'cyan',
        'green',
        'orange',
        'pink',
        'yellow',
        'red',
        'blue',
      ]),
      'purple'
    );

    // 1. Named MCP agent arrives first and takes 'blue' `Antigravity • Docs`.
    const docsGroupId = await tabGroup.ensureAntigravityTabGroup(
      10,
      {
        sessionKey: 'session:docs',
        label: 'Docs',
        color: 'blue',
        colorHex: '#6ea8fe',
        isSoloDefault: false,
      },
      { assignOwner: true }
    );
    assert.equal(mockGroups.find((g) => g.id === docsGroupId).color, 'blue');

    // 2. User manually shares a tab (no session) -> must pick 'purple' instead of colliding on 'blue'.
    const manualGroupId = await tabGroup.ensureAntigravityTabGroup(20);
    assert.notEqual(manualGroupId, docsGroupId);
    assert.equal(mockGroups.find((g) => g.id === manualGroupId).color, 'purple');

    // 3. Sharing another tab manually into that same group preserves its 'purple' color.
    const manualGroupIdAgain = await tabGroup.ensureAntigravityTabGroup(30);
    assert.equal(manualGroupIdAgain, manualGroupId);
    assert.equal(mockGroups.find((g) => g.id === manualGroupId).color, 'purple');

    const snapshot = await tabGroup.getManagedGroupsSnapshot();
    assert.deepEqual(snapshot, [
      { groupId: docsGroupId, sessionKey: 'session:docs', color: 'blue' },
      { groupId: manualGroupId, sessionKey: 'default', color: 'purple' },
    ]);
  } finally {
    globalThis.chrome = prevChrome;
  }
});
