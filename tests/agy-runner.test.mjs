import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  AgySessionRunner,
  buildAgyArgs,
  parseModelsOutput,
} from '../scripts/agy-runner.mjs';

function waitForEvent(emitter, eventName, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for event "${eventName}"`));
    }, timeoutMs);
    emitter.once(eventName, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

test('AgySessionRunner streams NDJSON init, step_update, result and stays warm across turns', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-runner-'));
  const mockScript = path.join(tmpDir, 'mock-agy.mjs');
  fs.writeFileSync(
    mockScript,
    `
import readline from 'node:readline';

const args = process.argv.slice(2);
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 && args[convIdx + 1] ? args[convIdx + 1] : 'conv-mock-warm';

process.stdout.write(JSON.stringify({
  event: 'init',
  conversation_id: convId,
  init: { cwd: process.cwd(), tools: ['browser_snapshot'], permission_mode: 'default' }
}) + '\\n');

let turn = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  turn += 1;
  if (msg.message?.content === 'HANG_FOREVER') {
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_index: turn,
      state: 'ACTIVE',
      tool_name: 'browser_wait',
      tool_info: 'Waiting forever'
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_index: turn,
    state: 'ACTIVE',
    tool_name: 'browser_snapshot',
    tool_info: 'Snapshotting tab 1'
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_index: turn,
    state: 'ACTIVE',
    text_delta: 'Turn ' + turn + ': '
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_index: turn,
    state: 'DONE',
    text_delta: msg.message?.content ?? ''
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'result',
    conversation_id: convId,
    status: 'ok',
    response: 'Turn ' + turn + ': ' + (msg.message?.content ?? '') + ' (pid=' + process.pid + ')',
    num_turns: turn
  }) + '\\n');
});
`,
    'utf8'
  );

  const runner = new AgySessionRunner({
    agyBinary: process.execPath,
    extraArgs: [mockScript],
    cwd: tmpDir,
  });

  try {
    const initPromise = waitForEvent(runner, 'init');
    const result1Promise = waitForEvent(runner, 'result');
    const stepEvents = [];
    runner.on('step_update', (evt) => stepEvents.push(evt));

    await runner.sendTurn('Hello first turn');
    const initEvt = await initPromise;
    assert.equal(initEvt.conversationId, 'conv-mock-warm');
    assert.deepEqual(initEvt.tools, ['browser_snapshot']);

    const res1 = await result1Promise;
    assert.equal(res1.conversationId, 'conv-mock-warm');
    assert.match(res1.response, /^Turn 1: Hello first turn \(pid=\d+\)$/);
    assert.equal(runner.busy, false);
    assert.equal(runner.running, true);
    assert.ok(stepEvents.some((e) => e.toolName === 'browser_snapshot'));

    const firstPid = runner.child?.pid;
    assert.equal(typeof firstPid, 'number');

    // Second turn reuses the exact same warm process PID.
    const result2Promise = waitForEvent(runner, 'result');
    await runner.sendTurn('Second warm turn');
    const res2 = await result2Promise;
    assert.equal(runner.child?.pid, firstPid);
    assert.match(res2.response, /^Turn 2: Second warm turn/);

    // Abort an active hanging turn cleanly while preserving conversationId.
    const hangStep = waitForEvent(runner, 'step_update');
    await runner.sendTurn('HANG_FOREVER');
    await hangStep;
    assert.equal(runner.busy, true);

    await runner.abortTurn();
    assert.equal(runner.busy, false);
    assert.equal(runner.running, false);
    assert.equal(runner.conversationId, 'conv-mock-warm');
    assert.ok(runner.getSpawnArgs().includes('--conversation'));
    assert.ok(runner.getSpawnArgs().includes('conv-mock-warm'));
    assert.equal(
      runner.getSpawnArgs().includes('--dangerously-skip-permissions'),
      false
    );
  } finally {
    await runner.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AgySessionRunner emits process_error on ENOENT without crashing', async () => {
  const runner = new AgySessionRunner({
    agyBinary: 'nonexistent-agy-binary-xyz-12345',
  });

  const errorPromise = waitForEvent(runner, 'process_error');
  await runner.start();
  const errEvt = await errorPromise;
  assert.equal(errEvt.code, 'ENOENT');
  assert.equal(runner.running, false);
  assert.equal(runner.busy, false);
});

test('AgySessionRunner unwraps nested agy stream-json step_update, result, and error envelopes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-runner-nested-'));
  const mockScript = path.join(tmpDir, 'mock-nested-agy.mjs');
  fs.writeFileSync(
    mockScript,
    `
import readline from 'node:readline';

process.stdout.write(JSON.stringify({
  event: 'init',
  init: {
    conversation_id: 'conv-nested-999',
    cwd: process.cwd(),
    tools: ['browser_status'],
    permission_mode: 'default'
  }
}) + '\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.message?.content === 'TRIGGER_ERR') {
    process.stdout.write(JSON.stringify({
      event: 'error',
      error: { message: 'Nested boom' }
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-nested-999',
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'tool_call',
      tool_name: 'browser_status',
      tool_info: 'Checking bridge'
    }
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-nested-999',
      step_index: 3,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: 'Bonjour !'
    }
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv-nested-999',
      status: 'SUCCESS',
      response: 'Bonjour !\\n',
      duration_seconds: 1.25,
      num_turns: 1
    }
  }) + '\\n');
});
`,
    'utf8'
  );

  const runner = new AgySessionRunner({
    agyBinary: process.execPath,
    extraArgs: [mockScript],
    cwd: tmpDir,
  });

  try {
    const steps = [];
    runner.on('step_update', (evt) => steps.push(evt));
    const initPromise = waitForEvent(runner, 'init');
    const resultPromise = waitForEvent(runner, 'result');

    await runner.sendTurn('Coucou');
    const initEvt = await initPromise;
    assert.equal(initEvt.conversationId, 'conv-nested-999');

    const resEvt = await resultPromise;
    assert.equal(resEvt.conversationId, 'conv-nested-999');
    assert.equal(resEvt.status, 'SUCCESS');
    assert.equal(resEvt.response, 'Bonjour !\n');
    assert.equal(resEvt.durationSeconds, 1.25);
    assert.equal(resEvt.numTurns, 1);

    assert.equal(steps[0].stepIndex, 2);
    assert.equal(steps[0].stepType, 'tool_call');
    assert.equal(steps[0].toolName, 'browser_status');
    assert.equal(steps[0].toolInfo, 'Checking bridge');
    assert.equal(steps[1].textDelta, 'Bonjour !');
    assert.equal(steps[1].state, 'DONE');

    const errPromise = waitForEvent(runner, 'error_event');
    await runner.sendTurn('TRIGGER_ERR');
    const errEvt = await errPromise;
    assert.equal(errEvt.message, 'Nested boom');
  } finally {
    await runner.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseModelsOutput and buildAgyArgs handle model options safely', () => {
  const sampleStdout = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    'bad model id\tShould Ignore',
    'gemini-4-neon-high\tDuplicate Ignored',
  ].join('\n');

  const parsed = parseModelsOutput(sampleStdout);
  assert.deepEqual(parsed, [
    { id: 'auto', label: 'Auto' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  ]);

  assert.deepEqual(buildAgyArgs({ model: 'auto' }), [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ]);
  assert.deepEqual(buildAgyArgs({ model: 'bad model!' }), [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ]);
  assert.deepEqual(
    buildAgyArgs({ conversationId: 'conv-42', model: 'claude-opus-5-5-medium' }),
    [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--conversation',
      'conv-42',
      '--model',
      'claude-opus-5-5-medium',
    ]
  );

  const runnerWithModel = new AgySessionRunner({
    conversationId: 'conv-42',
    model: 'gemini-4-neon-high',
  });
  assert.equal(runnerWithModel.model, 'gemini-4-neon-high');
  assert.ok(runnerWithModel.getSpawnArgs().includes('--model'));
  assert.ok(runnerWithModel.getSpawnArgs().includes('gemini-4-neon-high'));
});
