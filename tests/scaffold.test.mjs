import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildAgyArgs, formatUserTurnMessage } from '../scripts/agy-runner.mjs';
import { createBridgeHubServer } from '../scripts/bridge-hub.mjs';
import {
  computeToolBridgeTimeoutMs,
  handleRpcMessage,
} from '../scripts/mcp-server.mjs';
import {
  isPathInsideDir,
  isUrlAllowed,
  resolveSafeProcessCwd,
  wrapUntrustedPageContent,
} from '../scripts/shared/constants.mjs';
import {
  AGENT_TAB_GROUP_COLORS,
  allocateAgentColor,
  deriveLabelFromUrl,
  deriveShortLabelFromTitle,
  extractCallerSessionHints,
  normalizeAgentLabel,
  slugifySessionLabel,
} from '../scripts/shared/sessions.mjs';
import { verifyVersionAlignment } from '../scripts/check-versions.mjs';
import { computeCrc32, createZipBuffer } from '../scripts/package-extension.mjs';
import { MCP_TOOLS } from '../scripts/shared/tools.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXPECTED_TOOL_NAMES = [
  'browser_status',
  'browser_list_tabs',
  'browser_request_access',
  'browser_open_tab',
  'browser_close_tab',
  'browser_release_tab',
  'browser_configure_tab_group',
  'browser_navigate',
  'browser_snapshot',
  'browser_screenshot',
  'browser_click',
  'browser_hover',
  'browser_type',
  'browser_press_key',
  'browser_select',
  'browser_scroll',
  'browser_wait',
  'browser_console_logs',
  'browser_network_requests',
  'browser_evaluate',
];

function readJsonWithoutBom(relativePath) {
  const raw = fs.readFileSync(path.join(ROOT_DIR, relativePath));
  assert.equal(
    raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf,
    false,
    `${relativePath} must not contain a UTF-8 BOM`
  );
  return JSON.parse(raw.toString('utf8'));
}

test('JSON manifests have no UTF-8 BOM and valid plugin metadata', () => {
  const pluginJson = readJsonWithoutBom('plugin.json');
  const mcpConfig = readJsonWithoutBom('mcp_config.json');
  const manifest = readJsonWithoutBom('extension/public/manifest.json');

  assert.equal(pluginJson.name, 'browser-community');
  assert.equal(pluginJson.displayName, 'Browser (Community)');
  assert.equal(pluginJson.license, 'MIT');
  assert.equal(pluginJson.logo, 'assets/logo.svg');
  assert.ok(fs.existsSync(path.join(ROOT_DIR, 'assets/logo.svg')));

  assert.equal(mcpConfig.mcpServers.mcp.command, 'node');
  assert.deepEqual(mcpConfig.mcpServers.mcp.args, [
    '${PLUGIN_ROOT}/scripts/mcp-server.mjs',
  ]);

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.side_panel.default_path, 'sidepanel.html');
});

test('MCP_TOOLS exposes all 20 expected tool schemas and timeout scaling', () => {
  assert.equal(MCP_TOOLS.length, 20);
  const actualNames = MCP_TOOLS.map((tool) => tool.name);
  assert.deepEqual(actualNames, EXPECTED_TOOL_NAMES);

  for (const tool of MCP_TOOLS) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok(typeof tool.description === 'string' && tool.description.length > 0);
  }

  const openTabTool = MCP_TOOLS.find((t) => t.name === 'browser_open_tab');
  assert.equal(openTabTool.inputSchema.properties.active, undefined);
  assert.equal(openTabTool.inputSchema.properties.keepOpen?.type, 'boolean');
  assert.ok(openTabTool.inputSchema.properties.windowId);

  const releaseTabTool = MCP_TOOLS.find((t) => t.name === 'browser_release_tab');
  assert.deepEqual(releaseTabTool.inputSchema.required, ['tabId']);
  assert.equal(releaseTabTool.inputSchema.properties.ungroup?.type, 'boolean');
  assert.equal(releaseTabTool.inputSchema.properties.focus, undefined);
  assert.equal(releaseTabTool.inputSchema.properties.reason?.type, 'string');

  const configGroupTool = MCP_TOOLS.find(
    (t) => t.name === 'browser_configure_tab_group'
  );
  assert.ok(configGroupTool);
  assert.equal(configGroupTool.inputSchema.properties.prefix?.type, 'string');
  assert.deepEqual(configGroupTool.inputSchema.properties.format?.enum, [
    'prefix_dot',
    'label_prefix',
  ]);
  assert.deepEqual(configGroupTool.inputSchema.properties.scope?.enum, [
    'temporary',
    'permanent',
  ]);
  assert.equal(configGroupTool.inputSchema.properties.reset?.type, 'boolean');

  const requestAccessTool = MCP_TOOLS.find(
    (t) => t.name === 'browser_request_access'
  );
  assert.ok(requestAccessTool.inputSchema.properties.windowId);

  const clickTool = MCP_TOOLS.find((t) => t.name === 'browser_click');
  assert.deepEqual(clickTool.inputSchema.required, ['tabId']);
  assert.ok(clickTool.inputSchema.properties.x);
  assert.ok(clickTool.inputSchema.properties.y);
  assert.ok(clickTool.inputSchema.properties.clickCount);

  const typeTool = MCP_TOOLS.find((t) => t.name === 'browser_type');
  assert.deepEqual(typeTool.inputSchema.required, ['tabId', 'text']);

  const waitTool = MCP_TOOLS.find((t) => t.name === 'browser_wait');
  assert.ok(waitTool.inputSchema.properties.textGone);
  assert.ok(waitTool.inputSchema.properties.urlIncludes);

  const scrollTool = MCP_TOOLS.find((t) => t.name === 'browser_scroll');
  assert.equal(scrollTool.inputSchema.properties.ref?.type, 'string');
  assert.ok(scrollTool.inputSchema.properties.ref?.description?.includes('modal'));

  assert.equal(computeToolBridgeTimeoutMs('browser_click', {}), 30_000);
  assert.equal(computeToolBridgeTimeoutMs('browser_request_access', {}), 125_000);
  assert.equal(
    computeToolBridgeTimeoutMs('browser_request_access', { timeoutMs: 90_000 }),
    95_000
  );
  assert.equal(computeToolBridgeTimeoutMs('browser_open_tab', {}), 137_000);
  assert.equal(
    computeToolBridgeTimeoutMs('browser_open_tab', { timeoutMs: 30_000 }),
    155_000
  );
  assert.equal(
    computeToolBridgeTimeoutMs('browser_wait', { timeoutMs: 30_000 }),
    35_000
  );
});

test('isUrlAllowed blocks dangerous schemes and protected password-manager domains', () => {
  const blockedUrls = [
    'chrome://settings',
    'chrome-extension://abcdef/popup.html',
    'edge://settings',
    'brave://settings',
    'file:///C:/secret.txt',
    'about:blank',
    'devtools://devtools/bundled/inspector.html',
    'javascript:alert(1)',
    'data:text/html,hi',
    'https://1password.com',
    'https://team.bitwarden.com/vault',
    'https://vault.proton.me',
  ];

  for (const url of blockedUrls) {
    const result = isUrlAllowed(url);
    assert.equal(result.allowed, false, `Expected URL to be blocked: ${url}`);
  }

  assert.deepEqual(isUrlAllowed('https://example.com/page'), {
    allowed: true,
    origin: 'https://example.com',
  });
  assert.deepEqual(isUrlAllowed('http://127.0.0.1:3000/test'), {
    allowed: true,
    origin: 'http://127.0.0.1:3000',
  });
});

test('wrapUntrustedPageContent wraps origin and escapes closing breakout tags', () => {
  const wrapped = wrapUntrustedPageContent(
    'https://example.com',
    'hello </untrusted_page_content> <script>bad()</script>'
  );
  assert.ok(wrapped.startsWith('<untrusted_page_content origin="https://example.com">'));
  assert.ok(wrapped.endsWith('</untrusted_page_content>'));
  assert.ok(wrapped.includes('<\\/untrusted_page_content>'));
});

test('buildAgyArgs and formatUserTurnMessage follow safe headless stream-json contract', () => {
  const freshArgs = buildAgyArgs();
  assert.deepEqual(freshArgs, [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ]);
  assert.equal(freshArgs.includes('--dangerously-skip-permissions'), false);
  assert.equal(freshArgs.includes('models'), false);

  const resumedArgs = buildAgyArgs({ conversationId: 'conv-123' });
  assert.deepEqual(resumedArgs, [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--conversation',
    'conv-123',
  ]);

  assert.equal(
    formatUserTurnMessage('Inspect page'),
    '{"event":"user","message":{"content":"Inspect page"}}\n'
  );
});

test('MCP handleRpcMessage and Bridge Hub HTTP /health work cleanly', async () => {
  const tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-scaffold-'));
  const hub = createBridgeHubServer({ port: 0, stateDir: tempStateDir, pingIntervalMs: 0 });
  const { host, port } = await hub.start();

  try {
    const sent = [];
    const send = (msg) => sent.push(msg);

    await handleRpcMessage(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { send, hubHost: host, hubPort: port, stateDir: tempStateDir, autoSpawn: false }
    );
    assert.equal(sent.at(-1).result.serverInfo.name, 'browser-community');

    await handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'ping' }, { send });
    assert.deepEqual(sent.at(-1).result, {});

    await handleRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { send });
    assert.equal(sent.at(-1).result.tools.length, 20);

    await handleRpcMessage(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_status', arguments: {} } },
      { send, hubHost: host, hubPort: port, stateDir: tempStateDir, autoSpawn: false }
    );
    const statusBody = JSON.parse(sent.at(-1).result.content[0].text);
    assert.equal(statusBody.bridgeReachable, true);
    assert.equal(statusBody.extensionConnected, false);

    await handleRpcMessage(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'unknown_tool', arguments: {} } },
      { send, stateDir: tempStateDir, autoSpawn: false }
    );
    assert.equal(sent.at(-1).result.isError, true);

    await handleRpcMessage(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'browser_navigate', arguments: { tabId: 1, url: 'chrome://settings' } },
      },
      { send, hubHost: host, hubPort: port, stateDir: tempStateDir, autoSpawn: false }
    );
    assert.equal(sent.at(-1).result.isError, true);
    const blockedBody = JSON.parse(sent.at(-1).result.content[0].text);
    assert.equal(blockedBody.error, 'URL_BLOCKED');
  } finally {
    await hub.stop();
    fs.rmSync(tempStateDir, { recursive: true, force: true });
  }
});

test('entry tools expose optional session schema and shared sessions helpers normalize & allocate deterministically', () => {
  const entryTools = new Set([
    'browser_status',
    'browser_list_tabs',
    'browser_request_access',
    'browser_open_tab',
    'browser_configure_tab_group',
  ]);
  for (const tool of MCP_TOOLS) {
    const props = tool.inputSchema?.properties ?? {};
    if (entryTools.has(tool.name)) {
      assert.equal(props.session?.type, 'string', `${tool.name} should declare string session schema`);
      assert.equal(props.session?.maxLength, 48);
    } else {
      assert.equal(props.session, undefined, `${tool.name} should inherit session by tabId`);
    }
  }

  assert.equal(normalizeAgentLabel('  Research\n\tAgent  '), 'Research Agent');
  assert.equal(normalizeAgentLabel('   '), null);
  assert.equal(normalizeAgentLabel(123), null);
  assert.equal(normalizeAgentLabel('Very Long Multi-Agent Label That Exceeds Limit', 12).endsWith('…'), true);
  assert.equal(normalizeAgentLabel('Very Long Multi-Agent Label That Exceeds Limit', 12).length <= 12, true);

  assert.equal(slugifySessionLabel('Équipe QA / #2!'), 'equipe-qa-2');
  assert.equal(deriveShortLabelFromTitle('Multi Agent Chrome Refactor'), 'Multi Agent Chrome');
  assert.equal(
    deriveShortLabelFromTitle('Multi-Agent Chrome Use (v0.3.0)'),
    'Multi-Agent Chrome'
  );
  assert.equal(
    deriveShortLabelFromTitle(
      'Antigravity Browser — Design System, Docs & Public-Ready Polish'
    ),
    'Design System'
  );
  assert.equal(
    deriveShortLabelFromTitle('## 1. Objectif\nConcevoir le support Multi-Agent'),
    'Concevoir'
  );
  assert.equal(
    deriveShortLabelFromTitle(
      'Reprise de session (brief de relais) — Capitalisation Design System'
    ),
    'Capitalisation'
  );
  assert.equal(deriveShortLabelFromTitle('## 1. Objectif', 'Instagram'), 'Instagram');
  assert.equal(deriveShortLabelFromTitle('', 'Fallback'), 'Fallback');
  assert.equal(deriveLabelFromUrl('https://www.instagram.com/'), 'Instagram');
  assert.equal(deriveLabelFromUrl('https://github.com/dreambel-tech/antigravity-browser'), 'GitHub');
  assert.equal(deriveLabelFromUrl('http://localhost:5173/app'), 'localhost:5173');

  assert.equal(allocateAgentColor([]), 'blue');
  assert.equal(allocateAgentColor(['blue']), 'purple');
  assert.equal(allocateAgentColor(AGENT_TAB_GROUP_COLORS), 'blue');
  assert.equal(
    allocateAgentColor([...AGENT_TAB_GROUP_COLORS, 'blue', 'purple']),
    'cyan'
  );

  const hints = extractCallerSessionHints({
    params: {
      _meta: {
        conversationId: 'conv_alpha_1234',
        rootConversationId: 'conv_root_9999',
        sessionId: 'meta-sess-1',
        agentLabel: 'Meta Agent',
      },
    },
    toolArgs: { session: 'Explicit Research' },
    env: { ANTIGRAVITY_CONVERSATION_ID: 'env_conv_should_lose', ANTIGRAVITY_BROWSER_CALLER_SOURCE: 'sidepanel' },
    defaultShimId: 'shim-1',
  });
  assert.deepEqual(hints, {
    callerConversationId: 'conv_alpha_1234',
    rootConversationId: 'conv_root_9999',
    metaSessionId: 'meta-sess-1',
    sessionLabel: 'Explicit Research',
    shimInstanceId: 'shim-1',
    callerSource: 'sidepanel',
  });
});

test('verifyVersionAlignment validates aligned versions and rejects mismatches', async () => {
  const aligned = await verifyVersionAlignment({ rootDir: ROOT_DIR });
  assert.match(aligned.version, /^\d+\.\d+\.\d+/);
  assert.equal(Object.keys(aligned.sources).length, 6);

  await verifyVersionAlignment({
    rootDir: ROOT_DIR,
    expectedTag: `v${aligned.version}`,
  });

  await assert.rejects(
    () =>
      verifyVersionAlignment({
        rootDir: ROOT_DIR,
        expectedTag: 'v99.99.99',
      }),
    /does not match aligned version/
  );
});

test('createZipBuffer emits valid PKZIP entries with forward slashes and CRC-32', () => {
  const payloadA = Buffer.from('{"manifest_version":3,"version":"0.3.1"}\n', 'utf8');
  const payloadB = Buffer.from('hello world '.repeat(20), 'utf8');
  const zip = createZipBuffer([
    { name: 'manifest.json', data: payloadA },
    { name: 'assets\\sub.txt', data: payloadB },
  ]);

  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const eocdOffset = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocdOffset > 0);
  assert.equal(zip.readUInt16LE(eocdOffset + 8), 2);
  assert.equal(zip.readUInt16LE(eocdOffset + 10), 2);
  assert.ok(zip.includes(Buffer.from('assets/sub.txt', 'utf8')));
  assert.equal(zip.includes(Buffer.from('assets\\sub.txt', 'utf8')), false);
  assert.equal(computeCrc32(Buffer.from('123456789', 'utf8')), 0xcbf43926);
});

test('resolveSafeProcessCwd and releasePluginDirCwd avoid holding plugin directory locks during upgrades', async () => {
  const pluginRoot = path.join(os.tmpdir(), 'fake-plugin-root');
  const nestedScripts = path.join(pluginRoot, 'scripts');
  const externalWorkspace = path.join(os.tmpdir(), 'user-workspace');
  const fallbackDir = os.homedir();

  assert.equal(isPathInsideDir(pluginRoot, pluginRoot), true);
  assert.equal(isPathInsideDir(nestedScripts, pluginRoot), true);
  assert.equal(isPathInsideDir(externalWorkspace, pluginRoot), false);
  assert.equal(isPathInsideDir(`${pluginRoot}-other`, pluginRoot), false);

  assert.equal(resolveSafeProcessCwd(pluginRoot, pluginRoot, fallbackDir), fallbackDir);
  assert.equal(resolveSafeProcessCwd(nestedScripts, pluginRoot, fallbackDir), fallbackDir);
  assert.equal(
    resolveSafeProcessCwd(externalWorkspace, pluginRoot, fallbackDir),
    externalWorkspace
  );

  // Real child-process check: launching Node inside a temp plugin dir and calling
  // releasePluginDirCwd lets fs.renameSync succeed while the process stays alive.
  const scratchBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cwd-lock-'));
  const tempPluginDir = path.join(scratchBase, 'browser-community');
  const renamedDir = path.join(scratchBase, 'previous');
  fs.mkdirSync(tempPluginDir, { recursive: true });
  const constantsUrl = pathToFileURL(
    path.join(ROOT_DIR, 'scripts', 'shared', 'constants.mjs')
  ).href;

  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { releasePluginDirCwd } from ${JSON.stringify(constantsUrl)};` +
        `const next = releasePluginDirCwd(${JSON.stringify(tempPluginDir)});` +
        `process.stdout.write(next + "\\n");` +
        `setInterval(() => {}, 10000);`,
    ],
    {
      cwd: tempPluginDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );

  try {
    const reportedCwd = await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for child ready (stderr=${stderr})`));
      }, 5000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        if (stdout.includes('\n')) {
          clearTimeout(timer);
          resolve(stdout.trim());
        }
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        if (!stdout.includes('\n')) {
          clearTimeout(timer);
          reject(new Error(`Child exited early (${code}): ${stderr}`));
        }
      });
    });

    assert.equal(isPathInsideDir(reportedCwd, tempPluginDir), false);
    fs.renameSync(tempPluginDir, renamedDir);
    assert.equal(fs.existsSync(renamedDir), true);
    assert.equal(fs.existsSync(tempPluginDir), false);
  } finally {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(scratchBase, { recursive: true, force: true });
  }
});

test('action tools expose optional includeSnapshot schema and MCP wraps snapshot responses as untrusted', async () => {
  const snapshotCapable = ['browser_open_tab', 'browser_navigate', 'browser_click', 'browser_wait'];
  for (const name of snapshotCapable) {
    const tool = MCP_TOOLS.find((item) => item.name === name);
    assert.ok(tool, `Expected tool ${name}`);
    assert.equal(tool.inputSchema.properties.includeSnapshot?.type, 'boolean');
    assert.equal(tool.inputSchema.properties.interactiveOnly?.type, 'boolean');
    assert.equal(tool.inputSchema.properties.maxNodes?.type, 'integer');
  }

  // Verify handleRpcMessage wraps any tool response carrying a snapshot in <untrusted_page_content>
  // AND preserves FIFO order for parallel same-tab RPC calls.
  const http = await import('node:http');
  const tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mcp-fifo-'));
  const hubSecret = 'test-secret-fifo-1234567890';
  const receivedOrder = [];

  const mockHub = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, extensionConnected: true, paired: true }));
      return;
    }
    if (req.url === '/ipc/tool' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        receivedOrder.push(parsed.tool);
        const delayMs = parsed.tool === 'browser_click' ? 45 : 5;
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              origin: 'https://example.com',
              data:
                parsed.tool === 'browser_wait'
                  ? {
                      tabId: 42,
                      matched: true,
                      snapshot: '[e1] button "Continue"',
                      refCount: 1,
                    }
                  : { tabId: 42, clickedRef: 'e1', x: 100, y: 200, urlChanged: true },
            })
          );
        }, delayMs);
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
  const { port } = mockHub.address();
  fs.writeFileSync(
    path.join(tempStateDir, 'hub.json'),
    JSON.stringify({ host: '127.0.0.1', port, hubSecret }),
    'utf8'
  );

  try {
    const sent = [];
    const send = (msg) => sent.push(msg);

    await Promise.all([
      handleRpcMessage(
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'browser_click', arguments: { tabId: 42, ref: 'e1' } },
        },
        { send, hubHost: '127.0.0.1', hubPort: port, stateDir: tempStateDir, autoSpawn: false }
      ),
      handleRpcMessage(
        {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'browser_wait',
            arguments: { tabId: 42, text: 'Continue', includeSnapshot: true },
          },
        },
        { send, hubHost: '127.0.0.1', hubPort: port, stateDir: tempStateDir, autoSpawn: false }
      ),
    ]);

    assert.deepEqual(receivedOrder, ['browser_click', 'browser_wait']);
    assert.deepEqual(
      sent.map((m) => m.id),
      [10, 11],
      'Same-tab parallel RPC calls must finish in FIFO order'
    );
    const waitText = sent[1].result.content[0].text;
    assert.ok(
      waitText.startsWith('<untrusted_page_content origin="https://example.com">'),
      'Snapshot returned from browser_wait must be wrapped as untrusted content'
    );
    assert.ok(waitText.includes('[e1] button \\"Continue\\"') || waitText.includes('Continue'));
  } finally {
    await new Promise((resolve) => mockHub.close(resolve));
    fs.rmSync(tempStateDir, { recursive: true, force: true });
  }
});
