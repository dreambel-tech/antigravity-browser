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

test('ensureAntigravityTabGroup preserves solo sessionKey and serializes parallel tabs into one group', async () => {
  const prevChrome = globalThis.chrome;
  const mockTabs = [
    { id: 101, windowId: 1, groupId: -1, title: 'Instagram', url: 'https://www.instagram.com/' },
    { id: 102, windowId: 1, groupId: -1, title: 'TikTok', url: 'https://www.tiktok.com/' },
    { id: 103, windowId: 1, groupId: -1, title: 'YouTube', url: 'https://www.youtube.com/' },
    { id: 201, windowId: 1, groupId: -1, title: 'Alpha', url: 'https://alpha.example.com/' },
    { id: 202, windowId: 1, groupId: -1, title: 'Beta', url: 'https://beta.example.com/' },
  ];
  const mockGroups = [];
  let nextGroupId = 700;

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
        if (!g) throw new Error(`Missing group ${gid}`);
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
        const t = mockTabs.find((x) => x.id === tid);
        if (!t) throw new Error(`Missing tab ${tid}`);
        return { ...t };
      },
      async group({ tabIds, groupId, createProperties }) {
        await new Promise((r) => setTimeout(r, 15));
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
    await tabGroup.setTabGroupFormat('antigravity_dot');

    // 1. Solo session preserves conv:b8ec093e key while keeping blue 'Antigravity' appearance
    const soloCtx = {
      sessionKey: 'conv:b8ec093e',
      label: null,
      color: 'blue',
      isSoloDefault: true,
    };
    const [g1, g2, g3] = await Promise.all([
      tabGroup.ensureAntigravityTabGroup(101, soloCtx, { assignOwner: true }),
      tabGroup.ensureAntigravityTabGroup(102, soloCtx, { assignOwner: true }),
      tabGroup.ensureAntigravityTabGroup(103, soloCtx, { assignOwner: true }),
    ]);

    assert.equal(g1, g2);
    assert.equal(g2, g3);
    assert.equal(mockGroups.length, 1);
    assert.equal(mockGroups[0].title, 'Antigravity');
    assert.equal(mockGroups[0].color, 'blue');

    const snapshot = await tabGroup.getManagedGroupsSnapshot();
    assert.deepEqual(snapshot, [
      { groupId: g1, sessionKey: 'conv:b8ec093e', color: 'blue' },
    ]);

    // 2. Subsequent call promoted to isSoloDefault: false still reuses the exact same group
    const promotedCtx = {
      sessionKey: 'conv:b8ec093e',
      label: 'Creator Stats',
      color: 'blue',
      isSoloDefault: false,
    };
    const gReused = await tabGroup.ensureAntigravityTabGroup(102, promotedCtx, {
      assignOwner: true,
    });
    assert.equal(gReused, g1);
    assert.equal(mockGroups.length, 1);
    assert.equal(mockGroups[0].title, 'Antigravity • Creator Stats');

    // 3. Two parallel calls for different sessions in the same window get distinct colors
    const [alphaGroupId, betaGroupId] = await Promise.all([
      tabGroup.ensureAntigravityTabGroup(
        201,
        { sessionKey: 'session:alpha', label: 'Alpha', color: 'blue', isSoloDefault: false },
        { assignOwner: true }
      ),
      tabGroup.ensureAntigravityTabGroup(
        202,
        { sessionKey: 'session:beta', label: 'Beta', color: 'blue', isSoloDefault: false },
        { assignOwner: true }
      ),
    ]);
    assert.notEqual(alphaGroupId, betaGroupId);
    const alphaColor = mockGroups.find((g) => g.id === alphaGroupId).color;
    const betaColor = mockGroups.find((g) => g.id === betaGroupId).color;
    assert.notEqual(alphaColor, betaColor);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('auto-mute policy mutes Antigravity group tabs by default, preserves user manual mutes, and toggles cleanly', async () => {
  const prevChrome = globalThis.chrome;
  const storageLocal = {};
  const mockGroups = [];
  let nextGroupId = 900;
  const mockTabs = [
    {
      id: 1,
      windowId: 1,
      groupId: -1,
      title: 'TikTok',
      url: 'https://www.tiktok.com/',
      mutedInfo: { muted: false },
    },
    {
      id: 2,
      windowId: 1,
      groupId: -1,
      title: 'Already Muted By User',
      url: 'https://www.youtube.com/',
      mutedInfo: { muted: true, reason: 'user' },
    },
    {
      id: 3,
      windowId: 1,
      groupId: -1,
      title: 'Instagram',
      url: 'https://www.instagram.com/',
      mutedInfo: { muted: false },
    },
  ];

  globalThis.chrome = {
    runtime: { id: 'test-ext-id' },
    storage: {
      local: {
        async get(keys) {
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) {
              if (k in storageLocal) out[k] = storageLocal[k];
            }
            return out;
          }
          if (typeof keys === 'string') {
            return keys in storageLocal ? { [keys]: storageLocal[keys] } : {};
          }
          return { ...storageLocal };
        },
        async set(obj) {
          Object.assign(storageLocal, obj);
        },
      },
      session: { async get() { return {}; }, async set() {} },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      async query(info) {
        return mockGroups.filter((g) => info.windowId === undefined || g.windowId === info.windowId);
      },
      async get(gid) {
        const g = mockGroups.find((x) => x.id === gid);
        if (!g) throw new Error(`Missing group ${gid}`);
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
        const t = mockTabs.find((x) => x.id === tid);
        if (!t) throw new Error(`Missing tab ${tid}`);
        return { ...t, mutedInfo: { ...t.mutedInfo } };
      },
      async query(info) {
        return mockTabs.filter((t) => info.groupId === undefined || t.groupId === info.groupId);
      },
      async update(tid, props) {
        const t = mockTabs.find((x) => x.id === tid);
        if (!t) throw new Error(`Missing tab ${tid}`);
        if (typeof props.muted === 'boolean') {
          t.mutedInfo = props.muted
            ? { muted: true, reason: 'extension', extensionId: 'test-ext-id' }
            : { muted: false, reason: 'extension', extensionId: 'test-ext-id' };
        }
        return { ...t, mutedInfo: { ...t.mutedInfo } };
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
      async ungroup(tabIds) {
        const list = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const tid of list) {
          const t = mockTabs.find((x) => x.id === tid);
          if (t) t.groupId = -1;
        }
      },
    },
  };

  try {
    const tabGroup = await loadTabGroupModule();
    await tabGroup.setMuteGroupTabs(true);
    assert.equal(await tabGroup.getMuteGroupTabs(), true);

    const ctx = {
      sessionKey: 'conv:mute-test',
      label: null,
      color: 'blue',
      isSoloDefault: true,
    };

    // 1. Adding tab 1 mutes it (reason: 'extension'); tab 2 keeps user's manual mute
    await tabGroup.ensureAntigravityTabGroup(1, ctx, { assignOwner: true });
    await tabGroup.ensureAntigravityTabGroup(2, ctx, { assignOwner: true });
    assert.deepEqual(mockTabs[0].mutedInfo, {
      muted: true,
      reason: 'extension',
      extensionId: 'test-ext-id',
    });
    assert.deepEqual(mockTabs[1].mutedInfo, {
      muted: true,
      reason: 'user',
    });

    // 2. Unsharing tab 1 restores audio; unsharing tab 2 preserves user's manual mute
    await tabGroup.unshareTab(1);
    await tabGroup.unshareTab(2);
    assert.equal(mockTabs[0].mutedInfo.muted, false);
    assert.equal(mockTabs[1].mutedInfo.muted, true);
    assert.equal(mockTabs[1].mutedInfo.reason, 'user');

    // Re-add tab 1 and tab 2 to group
    await tabGroup.ensureAntigravityTabGroup(1, ctx, { assignOwner: true });
    await tabGroup.ensureAntigravityTabGroup(2, ctx, { assignOwner: true });
    assert.equal(mockTabs[0].mutedInfo.muted, true);

    // 3. Disabling setting persists false, unmutes extension-muted tab 1, leaves user-muted tab 2 muted, and does not mute new tab 3
    assert.equal(await tabGroup.setMuteGroupTabs(false), false);
    assert.equal(storageLocal.antigravityMuteGroupTabs, false);
    assert.equal(mockTabs[0].mutedInfo.muted, false);
    assert.equal(mockTabs[1].mutedInfo.muted, true);

    await tabGroup.ensureAntigravityTabGroup(3, ctx, { assignOwner: true });
    assert.equal(mockTabs[2].mutedInfo.muted, false);

    // 4. Re-enabling setting persists true and immediately mutes grouped tabs 1 and 3
    assert.equal(await tabGroup.setMuteGroupTabs(true), true);
    assert.equal(storageLocal.antigravityMuteGroupTabs, true);
    assert.equal(mockTabs[0].mutedInfo.muted, true);
    assert.equal(mockTabs[1].mutedInfo.muted, true);
    assert.equal(mockTabs[2].mutedInfo.muted, true);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('collapse-new-groups policy collapses new agent groups by default, preserves user expansion, never collapses active tabs, and toggles cleanly', async () => {
  const prevChrome = globalThis.chrome;
  const storageLocal = {};
  const mockGroups = [];
  let nextGroupId = 1100;
  const mockTabs = [
    { id: 1, windowId: 1, groupId: -1, active: false, title: 'Agent Bg 1', url: 'https://a.example/' },
    { id: 2, windowId: 1, groupId: -1, active: false, title: 'Agent Bg 2', url: 'https://b.example/' },
    { id: 3, windowId: 1, groupId: -1, active: false, title: 'Agent Bg 3', url: 'https://c.example/' },
    { id: 4, windowId: 1, groupId: -1, active: true, title: 'User Active Tab', url: 'https://d.example/' },
    { id: 5, windowId: 1, groupId: -1, active: false, title: 'Expanded Agent Tab', url: 'https://e.example/' },
    { id: 6, windowId: 1, groupId: -1, active: false, title: 'Collapsed Again Tab', url: 'https://f.example/' },
  ];

  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) {
              if (k in storageLocal) out[k] = storageLocal[k];
            }
            return out;
          }
          if (typeof keys === 'string') {
            return keys in storageLocal ? { [keys]: storageLocal[keys] } : {};
          }
          return { ...storageLocal };
        },
        async set(obj) {
          Object.assign(storageLocal, obj);
        },
      },
      session: { async get() { return {}; }, async set() {} },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      async query(info) {
        return mockGroups
          .filter((g) => info.windowId === undefined || g.windowId === info.windowId)
          .map((g) => ({ ...g }));
      },
      async get(gid) {
        const g = mockGroups.find((x) => x.id === gid);
        if (!g) throw new Error(`Missing group ${gid}`);
        return { ...g };
      },
      async update(gid, props) {
        const g = mockGroups.find((x) => x.id === gid);
        if (props.title !== undefined) g.title = props.title;
        if (props.color !== undefined) g.color = props.color;
        if (props.collapsed !== undefined) g.collapsed = props.collapsed;
        return { ...g };
      },
    },
    tabs: {
      async get(tid) {
        const t = mockTabs.find((x) => x.id === tid);
        if (!t) throw new Error(`Missing tab ${tid}`);
        return { ...t };
      },
      async update() {},
      async group({ tabIds, groupId, createProperties }) {
        let gid = groupId;
        if (gid === undefined) {
          gid = nextGroupId++;
          mockGroups.push({
            id: gid,
            windowId: createProperties?.windowId ?? 1,
            title: '',
            color: 'grey',
            collapsed: false,
          });
        } else {
          // Simulate Chromium expanding a collapsed group when chrome.tabs.group adds a tab.
          const existing = mockGroups.find((x) => x.id === gid);
          if (existing) existing.collapsed = false;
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
    assert.equal(await tabGroup.getCollapseNewGroups(), true);

    const agentA = {
      sessionKey: 'session:agent-a',
      label: 'Research',
      color: 'blue',
      isSoloDefault: false,
    };

    // 1. New background agent group starts collapsed by default
    const groupAId = await tabGroup.ensureAntigravityTabGroup(1, agentA, {
      assignOwner: true,
      collapseIfNew: true,
    });
    const groupA = mockGroups.find((g) => g.id === groupAId);
    assert.equal(groupA.collapsed, true);

    // 2. Adding a second background tab into a collapsed group preserves collapsed state
    await tabGroup.ensureAntigravityTabGroup(2, agentA, {
      assignOwner: true,
      collapseIfNew: true,
    });
    assert.equal(groupA.collapsed, true);

    // 3. If the user manually expands the group, adding another background tab keeps it expanded
    groupA.collapsed = false;
    await tabGroup.ensureAntigravityTabGroup(3, agentA, {
      assignOwner: true,
      collapseIfNew: true,
    });
    assert.equal(groupA.collapsed, false);

    // 4. Active tabs (e.g. manual Share active tab or focused open_tab) never collapse their group
    const activeGroupId = await tabGroup.ensureAntigravityTabGroup(
      4,
      {
        sessionKey: 'session:active',
        label: 'Active',
        color: 'green',
        isSoloDefault: false,
      },
      { assignOwner: true, collapseIfNew: true }
    );
    assert.equal(mockGroups.find((g) => g.id === activeGroupId).collapsed, false);

    // 5. Disabling the setting persists false and creates new agent groups expanded
    assert.equal(await tabGroup.setCollapseNewGroups(false), false);
    assert.equal(storageLocal.antigravityCollapseNewGroups, false);
    const expandedGroupId = await tabGroup.ensureAntigravityTabGroup(
      5,
      {
        sessionKey: 'session:agent-b',
        label: 'Docs',
        color: 'purple',
        isSoloDefault: false,
      },
      { assignOwner: true, collapseIfNew: true }
    );
    assert.equal(mockGroups.find((g) => g.id === expandedGroupId).collapsed, false);

    // 6. Re-enabling the setting persists true and collapses newly created agent groups again
    assert.equal(await tabGroup.setCollapseNewGroups(true), true);
    assert.equal(storageLocal.antigravityCollapseNewGroups, true);
    const collapsedAgainId = await tabGroup.ensureAntigravityTabGroup(
      6,
      {
        sessionKey: 'session:agent-c',
        label: 'Review',
        color: 'orange',
        isSoloDefault: false,
      },
      { assignOwner: true, collapseIfNew: true }
    );
    assert.equal(mockGroups.find((g) => g.id === collapsedAgainId).collapsed, true);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('unshareAllTabs({ preserveOwnedTabs: true }) ungroups manually shared tabs without interrupting agent-owned tabs', async () => {
  const prevChrome = globalThis.chrome;
  const mockGroups = [];
  const mockTabs = [
    { id: 11, windowId: 1, active: false, groupId: -1, mutedInfo: { muted: false } },
    { id: 12, windowId: 1, active: true, groupId: -1, mutedInfo: { muted: false } },
  ];
  let nextGroupId = 900;
  const ungroupedCalls = [];

  globalThis.chrome = {
    runtime: { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {} },
    },
    tabs: {
      get: async (id) => mockTabs.find((t) => t.id === id),
      update: async (id, props) => {
        const tab = mockTabs.find((t) => t.id === id);
        if (tab && typeof props.muted === 'boolean') {
          tab.mutedInfo = { muted: props.muted, reason: 'extension', extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
        }
        return tab;
      },
      query: async (q) => mockTabs.filter((t) => (q.groupId !== undefined ? t.groupId === q.groupId : true)),
      group: async ({ tabIds, groupId, createProperties }) => {
        let gid = groupId;
        if (gid === undefined) {
          gid = nextGroupId++;
          mockGroups.push({
            id: gid,
            windowId: createProperties?.windowId ?? 1,
            title: '',
            color: 'blue',
            collapsed: false,
          });
        }
        for (const id of tabIds) {
          const tab = mockTabs.find((t) => t.id === id);
          if (tab) tab.groupId = gid;
        }
        return gid;
      },
      ungroup: async (tabIds) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        ungroupedCalls.push(ids);
        for (const id of ids) {
          const tab = mockTabs.find((t) => t.id === id);
          if (tab) tab.groupId = -1;
        }
      },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      query: async (q) =>
        mockGroups.filter((g) => (q.windowId !== undefined ? g.windowId === q.windowId : true)),
      get: async (id) => mockGroups.find((g) => g.id === id),
      update: async (id, props) => {
        const grp = mockGroups.find((g) => g.id === id);
        if (grp) Object.assign(grp, props);
        return grp;
      },
    },
  };

  try {
    const tabGroup = await loadTabGroupModule();
    // Tab 11 is owned by an active external IDE agent session
    await tabGroup.ensureAntigravityTabGroup(
      11,
      {
        sessionKey: 'conv:external-ide',
        label: 'Kuramoto',
        color: 'blue',
        isSoloDefault: false,
      },
      { assignOwner: true }
    );
    // Tab 12 was manually shared from the Side Panel (no owner)
    await tabGroup.ensureAntigravityTabGroup(12, null, { assignOwner: false });

    const passivelyUnshared = await tabGroup.unshareAllTabs({ preserveOwnedTabs: true });
    assert.deepEqual(passivelyUnshared, [12]);
    assert.equal(mockTabs.find((t) => t.id === 11).groupId > 0, true);
    assert.equal(mockTabs.find((t) => t.id === 12).groupId, -1);

    // Explicit unshareAllTabs() still unshares everything including owned tabs
    const allUnshared = await tabGroup.unshareAllTabs();
    assert.deepEqual(allUnshared, [11]);
    assert.equal(mockTabs.find((t) => t.id === 11).groupId, -1);
    assert.deepEqual(ungroupedCalls, [[12], [11]]);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('custom Tab Group prefixes, empty prefix, and agent prefix policy (off / temporary / permanent)', async () => {
  const prevChrome = globalThis.chrome;
  const localStore = {};
  const sessionStore = {};
  const mockTabs = [
    { id: 201, windowId: 1, groupId: -1, active: false, title: 'Docs', url: 'https://docs.example.com' },
    { id: 202, windowId: 1, groupId: -1, active: false, title: 'QA', url: 'https://qa.example.com' },
    { id: 203, windowId: 1, groupId: -1, active: false, title: 'Solo', url: 'https://solo.example.com' },
  ];
  const mockGroups = [
    // Unrelated user group that happens to share a custom prefix name ("Work")
    { id: 999, windowId: 1, title: 'Work', color: 'grey', collapsed: false },
  ];
  let nextGroupId = 800;

  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (k in localStore) out[k] = localStore[k];
          }
          return out;
        },
        set: async (obj) => {
          Object.assign(localStore, obj);
        },
      },
      session: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (k in sessionStore) out[k] = sessionStore[k];
          }
          return out;
        },
        set: async (obj) => {
          Object.assign(sessionStore, obj);
        },
      },
    },
    tabs: {
      get: async (id) => {
        const tab = mockTabs.find((t) => t.id === id);
        if (!tab) throw new Error('Missing tab');
        return tab;
      },
      query: async (filter) =>
        mockTabs.filter(
          (t) =>
            (filter.groupId === undefined || t.groupId === filter.groupId) &&
            (filter.windowId === undefined || t.windowId === filter.windowId)
        ),
      update: async () => {},
      group: async ({ tabIds, groupId, createProperties }) => {
        let gid = groupId;
        if (gid === undefined) {
          gid = nextGroupId++;
          mockGroups.push({
            id: gid,
            windowId: createProperties?.windowId ?? 1,
            title: '',
            color: 'blue',
            collapsed: false,
          });
        }
        for (const id of tabIds) {
          const tab = mockTabs.find((t) => t.id === id);
          if (tab) tab.groupId = gid;
        }
        return gid;
      },
      ungroup: async (tabIds) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const id of ids) {
          const tab = mockTabs.find((t) => t.id === id);
          if (tab) tab.groupId = -1;
        }
      },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      query: async (q) =>
        mockGroups.filter((g) => (q.windowId !== undefined ? g.windowId === q.windowId : true)),
      get: async (id) => mockGroups.find((g) => g.id === id),
      update: async (id, props) => {
        const grp = mockGroups.find((g) => g.id === id);
        if (grp) Object.assign(grp, props);
        return grp;
      },
    },
  };

  try {
    const tabGroup = await loadTabGroupModule();
    // Reset to defaults in case an earlier test mutated cached module state
    await tabGroup.setTabGroupPrefix('Antigravity');
    await tabGroup.setTabGroupFormat('prefix_dot');
    await tabGroup.setAgentTabGroupPrefixPolicy('temporary');
    tabGroup.clearSessionPrefixOverride(null);

    // 1. Normalization and formatting with custom & empty prefixes
    assert.equal(tabGroup.normalizeTabGroupPrefix('  Work\tSpace  '), 'Work Space');
    assert.equal(tabGroup.normalizeTabGroupPrefix('   '), '');
    assert.equal(tabGroup.normalizeTabGroupPrefix('12345678901234567890').length, 16);
    assert.equal(tabGroup.formatAgentTabGroupTitle('Research', 'prefix_dot', 'Work'), 'Work • Research');
    assert.equal(tabGroup.formatAgentTabGroupTitle('Research', 'label_prefix', 'Work'), 'Research (Work)');
    assert.equal(tabGroup.formatAgentTabGroupTitle('Research', 'prefix_dot', ''), 'Research');
    assert.equal(tabGroup.formatAgentTabGroupTitle('Research', 'label_prefix', ''), 'Research');
    assert.equal(tabGroup.formatAgentTabGroupTitle(null, 'prefix_dot', 'Work'), 'Work');
    assert.equal(tabGroup.formatAgentTabGroupTitle(null, 'prefix_dot', ''), '');

    // 2. Setting custom prefix "Work" retitles managed groups but NEVER claims unrelated user group #999
    const g1 = await tabGroup.ensureAntigravityTabGroup(
      201,
      { sessionKey: 'session:alpha', label: 'Docs', color: 'blue', isSoloDefault: false },
      { assignOwner: true }
    );
    const g2 = await tabGroup.ensureAntigravityTabGroup(
      202,
      { sessionKey: 'session:beta', label: 'QA', color: 'purple', isSoloDefault: false },
      { assignOwner: true }
    );
    await tabGroup.setTabGroupPrefix('Work');
    assert.equal(mockGroups.find((g) => g.id === g1).title, 'Work • Docs');
    assert.equal(mockGroups.find((g) => g.id === g2).title, 'Work • QA');
    const managed = await tabGroup.findAntigravityGroups();
    assert.equal(managed.some((g) => g.id === 999), false, 'Personal "Work" group must remain isolated');

    // 3. Policy "temporary" (default): agent can override its own session only; permanent is blocked
    const tempOk = await tabGroup.configureTabGroupFromAgent({
      prefix: 'AI',
      format: 'label_prefix',
      scope: 'temporary',
      sessionKey: 'session:alpha',
    });
    assert.equal(tempOk.ok, true);
    assert.equal(tempOk.data.action, 'updated');
    assert.equal(tempOk.data.scope, 'temporary');
    assert.equal(tempOk.data.updatedGroups, 1);
    assert.equal(mockGroups.find((g) => g.id === g1).title, 'Docs (AI)');
    assert.equal(mockGroups.find((g) => g.id === g2).title, 'Work • QA');
    assert.equal(await tabGroup.getTabGroupPrefix(), 'Work');

    const permBlocked = await tabGroup.configureTabGroupFromAgent({
      prefix: 'Perm',
      scope: 'permanent',
      sessionKey: 'session:alpha',
    });
    assert.equal(permBlocked.ok, false);
    assert.equal(permBlocked.code, 'AGENT_PREFIX_PERMANENT_DISABLED');

    // 4. Policy "off": blocks even temporary writes, while read-only inspection stays allowed
    await tabGroup.setAgentTabGroupPrefixPolicy('off');
    const tempBlocked = await tabGroup.configureTabGroupFromAgent({
      prefix: 'Nope',
      scope: 'temporary',
      sessionKey: 'session:beta',
    });
    assert.equal(tempBlocked.ok, false);
    assert.equal(tempBlocked.code, 'AGENT_PREFIX_DISABLED');

    const readOk = await tabGroup.configureTabGroupFromAgent({
      sessionKey: 'session:alpha',
    });
    assert.equal(readOk.ok, true);
    assert.equal(readOk.data.action, 'read');
    assert.equal(readOk.data.prefix, 'AI');
    assert.equal(readOk.data.defaultPrefix, 'Work');
    assert.equal(readOk.data.policy, 'off');

    // 5. Policy "permanent": allows updating saved defaults and clears caller's temporary override
    await tabGroup.setAgentTabGroupPrefixPolicy('permanent');
    const permOk = await tabGroup.configureTabGroupFromAgent({
      prefix: '',
      scope: 'permanent',
      sessionKey: 'session:alpha',
    });
    assert.equal(permOk.ok, true);
    assert.equal(permOk.data.scope, 'permanent');
    assert.equal(permOk.data.prefix, '');
    assert.equal(await tabGroup.getTabGroupPrefix(), '');
    assert.equal(mockGroups.find((g) => g.id === g1).title, 'Docs');
    assert.equal(mockGroups.find((g) => g.id === g2).title, 'QA');

    // 6. Temporary prefix set on solo 'default' migrates when upgraded to 'conv:xyz'
    const preTabTemp = await tabGroup.configureTabGroupFromAgent({
      prefix: 'Bot',
      scope: 'temporary',
      sessionKey: 'default',
    });
    assert.equal(preTabTemp.ok, true);
    const g3 = await tabGroup.ensureAntigravityTabGroup(
      203,
      { sessionKey: 'default', label: null, color: 'green', isSoloDefault: true },
      { assignOwner: true }
    );
    assert.equal(mockGroups.find((g) => g.id === g3).title, 'Bot');

    await tabGroup.syncManagedGroupsWithSessions(
      [
        {
          sessionKey: 'conv:xyz',
          previousSessionKey: 'default',
          label: 'Solo Task',
          color: 'green',
          isSoloDefault: false,
          tabIds: [203],
        },
      ],
      true
    );
    assert.equal(mockGroups.find((g) => g.id === g3).title, 'Bot • Solo Task');

    // Reset temporary override returns group to saved default (empty prefix -> label only)
    const tempReset = await tabGroup.configureTabGroupFromAgent({
      reset: true,
      scope: 'temporary',
      sessionKey: 'conv:xyz',
    });
    assert.equal(tempReset.ok, true);
    assert.equal(tempReset.data.action, 'reset');
    assert.equal(mockGroups.find((g) => g.id === g3).title, 'Solo Task');

    // Clean up defaults for subsequent tests
    await tabGroup.setTabGroupPrefix('Antigravity');
    await tabGroup.setTabGroupFormat('prefix_dot');
    await tabGroup.setAgentTabGroupPrefixPolicy('temporary');
    await tabGroup.unshareAllTabs();
  } finally {
    globalThis.chrome = prevChrome;
  }
});
