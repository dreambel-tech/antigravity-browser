import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  cleanAppUserContent,
  getSidePanelConversation,
  listAllConversations,
  listAppConversations,
  loadSidePanelConversations,
  readAppTranscript,
  saveSidePanelConversation,
} from '../scripts/shared/conversations.mjs';

test('Side Panel conversations persist in stateDir with sanitization and ordering', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-conv-state-'));
  try {
    saveSidePanelConversation(stateDir, {
      id: 'cli-older',
      updatedAt: '2026-12-03T10:00:00Z',
      messages: [
        {
          id: 'u1',
          role: 'user',
          content: 'Check page title',
          timestamp: '2026-12-03T10:00:00Z',
        },
        {
          id: 'a1',
          role: 'assistant',
          content: 'The title is Example Domain.',
          timestamp: '2026-12-03T10:00:02Z',
        },
      ],
    });

    saveSidePanelConversation(stateDir, {
      id: 'cli-newer',
      updatedAt: '2026-12-04T02:00:00Z',
      messages: [
        {
          id: 'u2',
          role: 'user',
          content: 'Inspect console errors on active tab',
          timestamp: '2026-12-04T02:00:00Z',
        },
      ],
    });

    const loaded = loadSidePanelConversations(stateDir);
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].id, 'cli-newer');
    assert.equal(loaded[0].source, 'cli');
    assert.equal(loaded[0].readOnly, false);

    const single = getSidePanelConversation(stateDir, 'cli-older');
    assert.ok(single);
    assert.equal(single.messages.length, 2);
    assert.equal(single.title, 'Check page title');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('App conversations are listed and read safely as read-only without path traversal', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-app-brain-'));
  const stateDir = path.join(tmpDir, 'state');
  const appBrainDir = path.join(tmpDir, 'brain');
  const validConvId = 'app-conv-123456';
  const logsDir = path.join(appBrainDir, validConvId, '.system_generated', 'logs');

  try {
    fs.mkdirSync(logsDir, { recursive: true });
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-04T01:00:00Z',
        content:
          '<USER_REQUEST>\nSummarize open tabs\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time: 2026-12-04\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-04T01:00:01Z',
        content: 'Internal hidden system prompt',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T01:00:02Z',
        tool_calls: [{ name: 'browser_list_tabs' }],
        content: 'You have two tabs open in the Antigravity group.',
      }),
    ];
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), `${lines.join('\n')}\n`, 'utf8');

    // Internal subagent trajectory without USER_INPUT must be excluded
    const subagentLogsDir = path.join(appBrainDir, 'subagent-only-9999', '.system_generated', 'logs');
    fs.mkdirSync(subagentLogsDir, { recursive: true });
    fs.writeFileSync(
      path.join(subagentLogsDir, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', content: 'Subagent task' })}\n`,
      'utf8'
    );

    assert.equal(
      cleanAppUserContent(
        '<USER_REQUEST>\nHello world\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>'
      ),
      'Hello world'
    );

    const listed = listAppConversations({ appBrainDir });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, validConvId);
    assert.equal(listed[0].source, 'app');
    assert.equal(listed[0].readOnly, true);
    assert.equal(listed[0].title, 'Summarize open tabs');

    const transcript = readAppTranscript(validConvId, { appBrainDir });
    assert.ok(transcript);
    assert.equal(transcript.length, 2);
    assert.equal(transcript[0].role, 'user');
    assert.equal(transcript[0].content, 'Summarize open tabs');
    assert.equal(transcript[1].role, 'assistant');
    assert.equal(transcript[1].tools?.[0]?.name, 'browser_list_tabs');

    // Traversal & malformed IDs must fail closed.
    assert.equal(readAppTranscript('../state', { appBrainDir }), null);
    assert.equal(readAppTranscript('bad/id', { appBrainDir }), null);

    // Merge interactive + read-only lists cleanly.
    saveSidePanelConversation(stateDir, {
      id: 'cli-sidepanel-1',
      updatedAt: new Date(Date.now() + 60_000).toISOString(),
      messages: [
        { id: 'u1', role: 'user', content: 'Side panel prompt', timestamp: new Date().toISOString() },
      ],
    });
    const merged = listAllConversations({ stateDir, appBrainDir });
    assert.equal(merged.length, 2);
    assert.equal(merged[0].source, 'cli');
    assert.equal(merged[1].source, 'app');
    assert.equal(merged[1].readOnly, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
