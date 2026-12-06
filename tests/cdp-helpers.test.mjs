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

async function loadCdpHelpers() {
  const helperPath = path.join(
    repoRoot,
    'extension',
    'src',
    'background',
    'cdp-helpers.ts'
  );
  const source = await fs.readFile(helperPath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const dataUrl = `data:text/javascript;base64,${Buffer.from(outputText, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

test('formatAxSnapshot skips noisy text boxes, deduplicates StaticText, and prints ARIA states', async () => {
  const { formatAxSnapshot } = await loadCdpHelpers();

  const nodes = [
    {
      nodeId: '1',
      role: { value: 'RootWebArea' },
      name: { value: 'Example Profile' },
      childIds: ['2', '3', '4', '5'],
    },
    {
      nodeId: '2',
      role: { value: 'button' },
      name: { value: 'Message' },
      description: { value: 'Send direct message' },
      backendDOMNodeId: 101,
      properties: [
        { name: 'focusable', value: { value: true } },
        { name: 'expanded', value: { value: false } },
      ],
      childIds: ['2a', '2b'],
    },
    {
      nodeId: '2a',
      role: { value: 'StaticText' },
      name: { value: 'Message' },
      backendDOMNodeId: 102,
      childIds: ['2b'],
    },
    {
      nodeId: '2b',
      role: { value: 'InlineTextBox' },
      name: { value: 'Message' },
      backendDOMNodeId: 103,
    },
    {
      nodeId: '3',
      role: { value: 'generic' },
      backendDOMNodeId: 200,
      properties: [{ name: 'editable', value: { value: 'richtext' } }],
    },
    {
      nodeId: '4',
      role: { value: 'generic' },
      backendDOMNodeId: 201,
    },
    {
      nodeId: '5',
      role: { value: 'paragraph' },
      name: { value: 'Bio text about design engineering' },
      backendDOMNodeId: 202,
    },
  ];

  const full = formatAxSnapshot(nodes, { maxNodes: 50, interactiveOnly: false });
  assert.ok(full.text.includes('button "Message" desc="Send direct message" (expanded=false)'));
  assert.equal(full.text.includes('InlineTextBox'), false);
  assert.equal(full.text.includes('StaticText "Message"'), false);
  assert.ok(full.text.includes('generic (editable)'));
  assert.equal(full.refMap.has('e2'), true);
  assert.equal(
    Array.from(full.refMap.values()).includes(201),
    false,
    'non-editable non-focusable generic wrapper should be skipped'
  );
  assert.ok(full.text.includes('paragraph "Bio text about design engineering"'));

  const interactive = formatAxSnapshot(nodes, { maxNodes: 50, interactiveOnly: true });
  assert.ok(interactive.text.includes('button "Message"'));
  assert.ok(interactive.text.includes('generic (editable)'));
  assert.equal(interactive.text.includes('Bio text about design engineering'), false);
});

test('quadToCenter and pickBestQuadCenter compute rounded center and skip empty quads', async () => {
  const { quadToCenter, pickBestQuadCenter } = await loadCdpHelpers();

  assert.equal(quadToCenter([0, 0, 0, 0, 0, 0, 0, 0]), null);
  assert.deepEqual(quadToCenter([10, 20, 110, 20, 110, 60, 10, 60]), {
    x: 60,
    y: 40,
    width: 100,
    height: 40,
  });

  const best = pickBestQuadCenter([
    [5, 5, 5, 5, 5, 5, 5, 5],
    [100, 200, 140, 200, 140, 220, 100, 220],
  ]);
  assert.deepEqual(best, { x: 120, y: 210, width: 40, height: 20 });
});

test('resolveKeySpec populates CDP key codes, text, and native editing commands', async () => {
  const { resolveKeySpec, toModifierBitmask } = await loadCdpHelpers();

  const enter = resolveKeySpec('Enter', 0);
  assert.equal(enter.code, 'Enter');
  assert.equal(enter.windowsVirtualKeyCode, 13);
  assert.equal(enter.text, '\r');
  assert.equal(enter.useKeyDown, true);

  const shiftEnter = resolveKeySpec('Enter', toModifierBitmask(['Shift']));
  assert.equal(shiftEnter.windowsVirtualKeyCode, 13);
  assert.equal(shiftEnter.text, '\r');
  assert.equal(shiftEnter.useKeyDown, true);

  const ctrlA = resolveKeySpec('a', toModifierBitmask(['Control']));
  assert.equal(ctrlA.code, 'KeyA');
  assert.equal(ctrlA.windowsVirtualKeyCode, 65);
  assert.deepEqual(ctrlA.commands, ['selectAll']);
  assert.equal(ctrlA.text, undefined);
  assert.equal(ctrlA.useKeyDown, false);

  const backspace = resolveKeySpec('Backspace', 0);
  assert.equal(backspace.code, 'Backspace');
  assert.equal(backspace.windowsVirtualKeyCode, 8);
  assert.deepEqual(backspace.commands, ['deleteBackward']);

  const f5 = resolveKeySpec('F5', 0);
  assert.equal(f5.code, 'F5');
  assert.equal(f5.windowsVirtualKeyCode, 116);
});

test('splitTextForTyping and isHashOnlyNavigation handle line endings and hash transitions', async () => {
  const { splitTextForTyping, isHashOnlyNavigation } = await loadCdpHelpers();

  assert.deepEqual(splitTextForTyping('Hello\r\nWorld\nLine 3\rLine 4'), [
    'Hello',
    'World',
    'Line 3',
    'Line 4',
  ]);

  assert.equal(
    isHashOnlyNavigation('https://example.com/page?a=1', 'https://example.com/page?a=1#section'),
    true
  );
  assert.equal(
    isHashOnlyNavigation('https://example.com/page#a', 'https://example.com/page#a'),
    false
  );
  assert.equal(
    isHashOnlyNavigation('https://example.com/a', 'https://example.com/b'),
    false
  );
});

test('planOrganicTypingSteps preserves UTF-16 emojis and caps duration on long text', async () => {
  const { planOrganicTypingSteps } = await loadCdpHelpers();

  const shortMsg = 'Bonjour comment ça va ? 🚀';
  const shortSteps = planOrganicTypingSteps(shortMsg);
  assert.equal(shortSteps.map((s) => s.text).join(''), shortMsg);
  assert.equal(shortSteps.at(-1).text, '🚀');
  assert.ok(shortSteps.length === Array.from(shortMsg).length);

  const longMsg = 'a'.repeat(300);
  const longSteps = planOrganicTypingSteps(longMsg);
  assert.equal(longSteps.map((s) => s.text).join(''), longMsg);
  const totalDelay = longSteps.reduce((acc, s) => acc + s.delayMs, 0);
  assert.ok(totalDelay < 2500, `Expected brisk long-text typing, got ${totalDelay}ms`);
});

test('planSmoothScrollSteps generates exact-sum ease-in-out inertia steps and respects reducedMotion', async () => {
  const { planSmoothScrollSteps } = await loadCdpHelpers();

  assert.deepEqual(planSmoothScrollSteps(0, 0), []);

  const standardSteps = planSmoothScrollSteps(0, 480);
  assert.ok(standardSteps.length >= 12 && standardSteps.length <= 42);
  assert.equal(
    standardSteps.reduce((sum, s) => sum + s.deltaY, 0),
    480
  );
  assert.equal(
    standardSteps.reduce((sum, s) => sum + s.deltaX, 0),
    0
  );
  const totalDuration = standardSteps.reduce((sum, s) => sum + s.delayMs, 0);
  assert.ok(
    totalDuration >= 250 && totalDuration <= 800,
    `Expected bounded smooth scroll duration, got ${totalDuration}ms`
  );
  // Acceleration + inertia: middle step moves faster than first and last steps.
  const midIdx = Math.floor(standardSteps.length / 2);
  assert.ok(standardSteps[midIdx].deltaY > standardSteps[0].deltaY);
  assert.ok(standardSteps[midIdx].deltaY > standardSteps.at(-1).deltaY);

  // Negative & diagonal scroll preserves exact signed sums.
  const diagonalSteps = planSmoothScrollSteps(-315, 1400);
  assert.equal(
    diagonalSteps.reduce((sum, s) => sum + s.deltaX, 0),
    -315
  );
  assert.equal(
    diagonalSteps.reduce((sum, s) => sum + s.deltaY, 0),
    1400
  );
  const diagonalDuration = diagonalSteps.reduce((sum, s) => sum + s.delayMs, 0);
  assert.ok(diagonalDuration <= 800);

  // Reduced motion collapses to a single instant step.
  assert.deepEqual(planSmoothScrollSteps(0, 600, { reducedMotion: true }), [
    { deltaX: 0, deltaY: 600, delayMs: 0 },
  ]);
});

test('formatAxSnapshot reduces dense feed/CRM noise and marks scrollable containers', async () => {
  const { formatAxSnapshot } = await loadCdpHelpers();

  const nodes = [
    {
      nodeId: '1',
      role: { value: 'RootWebArea' },
      name: { value: 'CRM   Pipeline' },
      childIds: ['2', '3', '4', '5', '6', '7'],
    },
    {
      nodeId: '2',
      role: { value: 'link' },
      name: { value: 'Jane Doe · Staff Engineer · 2h' },
      backendDOMNodeId: 301,
      properties: [{ name: 'focusable', value: { value: true } }],
      childIds: ['2a', '2b', '2c', '2d'],
    },
    {
      nodeId: '2a',
      role: { value: 'StaticText' },
      name: { value: 'Jane Doe' },
      backendDOMNodeId: 302,
    },
    {
      nodeId: '2b',
      role: { value: 'StaticText' },
      name: { value: '·' },
      backendDOMNodeId: 303,
    },
    {
      nodeId: '2c',
      role: { value: 'StaticText' },
      name: { value: '   ' },
      backendDOMNodeId: 304,
    },
    {
      nodeId: '2d',
      role: { value: 'SvgRoot' },
      name: { value: '' },
      backendDOMNodeId: 305,
    },
    {
      nodeId: '3',
      role: { value: 'Section' },
      name: { value: '' },
      backendDOMNodeId: 306,
      childIds: ['3a', '3b'],
    },
    {
      nodeId: '3a',
      role: { value: 'ListMarker' },
      name: { value: '• ' },
      backendDOMNodeId: 307,
    },
    {
      nodeId: '3b',
      role: { value: 'generic' },
      name: { value: '' },
      backendDOMNodeId: 308,
      properties: [{ name: 'scrollable', value: { value: true } }],
      childIds: ['3c'],
    },
    {
      nodeId: '3c',
      role: { value: 'button' },
      name: { value: 'Load   more\nleads' },
      backendDOMNodeId: 309,
      properties: [{ name: 'focusable', value: { value: true } }],
    },
    {
      nodeId: '4',
      role: { value: 'image' },
      name: { value: '' },
      backendDOMNodeId: 310,
    },
    {
      nodeId: '5',
      role: { value: 'textbox' },
      name: { value: 'Search leads' },
      value: { value: 'Search leads' },
      backendDOMNodeId: 311,
      properties: [{ name: 'editable', value: { value: 'plaintext' } }],
    },
    {
      nodeId: '6',
      role: { value: 'ListMarker' },
      name: { value: '1. ' },
      backendDOMNodeId: 312,
    },
    {
      nodeId: '7',
      role: { value: 'dialog' },
      name: { value: 'Comments' },
      backendDOMNodeId: 313,
      properties: [{ name: 'scrollable', value: { value: true } }],
    },
  ];

  const full = formatAxSnapshot(nodes, { maxNodes: 100, interactiveOnly: false });
  assert.ok(full.text.includes('link "Jane Doe · Staff Engineer · 2h"'));
  assert.equal(full.text.includes('StaticText "Jane Doe"'), false);
  assert.equal(full.text.includes('StaticText "·"'), false);
  assert.equal(full.text.includes('SvgRoot'), false);
  assert.equal(full.text.includes('Section'), false);
  assert.equal(full.text.includes('ListMarker "•"'), false);
  assert.equal(full.text.includes('image'), false);
  assert.ok(full.text.includes('generic (scrollable)'));
  assert.ok(full.text.includes('button "Load more leads"'));
  assert.equal(full.text.includes('value="Search leads"'), false);
  assert.ok(full.text.includes('ListMarker "1."'));
  assert.ok(full.text.includes('dialog "Comments" (scrollable)'));

  const interactive = formatAxSnapshot(nodes, { maxNodes: 100, interactiveOnly: true });
  assert.ok(interactive.text.includes('generic (scrollable)'));
  assert.ok(interactive.text.includes('dialog "Comments" (scrollable)'));
  assert.equal(interactive.text.includes('ListMarker "1."'), false);
});

test('clampPointToViewportRect, canScrollContainerInDirection, and summarizeScrollState handle internal scroll containers', async () => {
  const {
    clampPointToViewportRect,
    canScrollContainerInDirection,
    summarizeScrollState,
  } = await loadCdpHelpers();

  assert.equal(
    clampPointToViewportRect(
      { left: 100, top: -400, right: 500, bottom: -10, width: 400, height: 390 },
      { width: 1280, height: 720 }
    ),
    null
  );

  // Tall side panel overflowing bottom of viewport clamps cleanly inside visible slice and avoids scrollbar.
  const panelPoint = clampPointToViewportRect(
    { left: 900, top: 80, right: 1280, bottom: 1600, width: 380, height: 1520 },
    { width: 1280, height: 720 }
  );
  assert.ok(panelPoint !== null);
  assert.ok(panelPoint.x >= 900 && panelPoint.x <= 1262);
  assert.equal(panelPoint.y, Math.round((80 + 720) / 2));

  // Narrow container keeps exact center.
  assert.deepEqual(
    clampPointToViewportRect(
      { left: 10, top: 20, right: 30, bottom: 120, width: 20, height: 100 },
      { width: 800, height: 600 }
    ),
    { x: 20, y: 70 }
  );

  const midMetrics = {
    scrollLeft: 40,
    scrollTop: 200,
    scrollWidth: 600,
    scrollHeight: 1200,
    clientWidth: 300,
    clientHeight: 500,
  };
  assert.equal(canScrollContainerInDirection(midMetrics, 'down'), true);
  assert.equal(canScrollContainerInDirection(midMetrics, 'up'), true);
  assert.equal(canScrollContainerInDirection(midMetrics, 'right'), true);
  assert.equal(canScrollContainerInDirection(midMetrics, 'left'), true);

  const bottomMetrics = {
    scrollLeft: 0,
    scrollTop: 700,
    scrollWidth: 300,
    scrollHeight: 1200,
    clientWidth: 300,
    clientHeight: 500,
  };
  assert.equal(canScrollContainerInDirection(bottomMetrics, 'down'), false);
  assert.equal(canScrollContainerInDirection(bottomMetrics, 'up'), true);
  assert.deepEqual(summarizeScrollState(bottomMetrics), {
    scrollLeft: 0,
    scrollTop: 700,
    scrollWidth: 300,
    scrollHeight: 1200,
    clientWidth: 300,
    clientHeight: 500,
    atTop: false,
    atBottom: true,
    atLeft: true,
    atRight: true,
  });
});
