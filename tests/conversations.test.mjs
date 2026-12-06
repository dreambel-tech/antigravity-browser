import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildAppContinuationPreamble,
  cleanAppUserContent,
  deleteSidePanelConversations,
  filterAndPaginateConversations,
  getSidePanelConversation,
  isValidConversationId,
  listAllConversations,
  listAllConversationsAsync,
  listAppConversations,
  loadAppTitlesCache,
  loadSidePanelConversations,
  normalizeConversationFilter,
  queryConversationsAsync,
  readAppTranscript,
  saveAppTitlesCache,
  saveSidePanelConversation,
} from '../scripts/shared/conversations.mjs';
import { syncAppTitles } from '../scripts/sync-app-titles.mjs';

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

test('buildAppContinuationPreamble formats bounded chronological context', () => {
  assert.equal(buildAppContinuationPreamble([]), '');

  const sample = [
    { role: 'user', content: 'First question about auth' },
    { role: 'assistant', content: 'First answer' },
    { role: 'user', content: 'Second question about tabs' },
    { role: 'assistant', content: 'Second answer' },
  ];

  const full = buildAppContinuationPreamble(sample);
  assert.match(full, /\[Context from a previous Antigravity App conversation/);
  assert.match(full, /User: First question about auth\nAssistant: First answer/);
  assert.match(full, /User: Second question about tabs\nAssistant: Second answer/);
  assert.match(full, /\[End of previous context\]$/);

  const cappedCount = buildAppContinuationPreamble(sample, { maxMessages: 2 });
  assert.doesNotMatch(cappedCount, /First question/);
  assert.match(cappedCount, /User: Second question about tabs/);

  const cappedChars = buildAppContinuationPreamble(sample, { maxChars: 40 });
  assert.doesNotMatch(cappedChars, /First question/);
  assert.match(cappedChars, /Assistant: Second answer/);
});

test('listAllConversationsAsync resolves real ConversationService titles and falls back cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ls-titles-'));
  const stateDir = path.join(tmpDir, 'state');
  const appBrainDir = path.join(tmpDir, 'brain');
  const activeId = 'app-titled-1111';
  const archivedId = 'app-archived-2222';

  try {
    for (const [id, userText] of [
      [activeId, '<USER_REQUEST>\nVery raw first prompt text\n</USER_REQUEST>'],
      [archivedId, '<USER_REQUEST>\nArchived prompt text\n</USER_REQUEST>'],
    ]) {
      const logsDir = path.join(appBrainDir, id, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript.jsonl'),
        `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: userText })}\n`,
        'utf8'
      );
    }

    const mockFetch = async () => ({
      ok: true,
      json: async () => ({
        conversations: [
          {
            id: activeId,
            annotations: { title: 'Checkout Debugging Session', archived: false },
            state: {
              summary: 'Investigating 404 API calls',
              updateTime: '2026-12-05T01:00:00Z',
            },
          },
          {
            id: archivedId,
            annotations: { title: 'Archived Conversation', archived: true },
            state: { updateTime: '2026-12-05T02:00:00Z' },
          },
        ],
      }),
    });

    const withLs = await listAllConversationsAsync({
      stateDir,
      appBrainDir,
      lsAddress: '127.0.0.1:49999',
      csrfToken: 'csrf-test',
      fetchImpl: mockFetch,
    });
    assert.equal(withLs.length, 1);
    assert.equal(withLs[0].id, activeId);
    assert.equal(withLs[0].title, 'Checkout Debugging Session');
    assert.equal(withLs[0].preview, 'Investigating 404 API calls');

    const fallbackRejected = await listAllConversationsAsync({
      stateDir,
      appBrainDir,
      lsAddress: '127.0.0.1:49999',
      csrfToken: 'csrf-test',
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    assert.equal(fallbackRejected.length, 2);
    assert.equal(
      fallbackRejected.find((c) => c.id === activeId)?.title,
      'Very raw first prompt text'
    );

    const fallbackMissingEnv = await listAllConversationsAsync({
      stateDir,
      appBrainDir,
      lsAddress: null,
      csrfToken: null,
    });
    assert.equal(fallbackMissingEnv.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('app-titles cache supplies real titles, hides archived entries, and syncAppTitles debounces cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-title-cache-'));
  const stateDir = path.join(tmpDir, 'state');
  const appBrainDir = path.join(tmpDir, 'brain');

  try {
    for (const [id, prompt] of [
      ['app-cached-1111', '<USER_REQUEST>\nRaw prompt one\n</USER_REQUEST>'],
      ['app-archived-2222', '<USER_REQUEST>\nRaw prompt archived\n</USER_REQUEST>'],
      ['app-uncached-3333', '<USER_REQUEST>\nFallback prompt three\n</USER_REQUEST>'],
    ]) {
      const logsDir = path.join(appBrainDir, id, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript.jsonl'),
        `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: prompt })}\n`,
        'utf8'
      );
    }

    const noEnvRes = await syncAppTitles({
      stateDir,
      lsAddress: null,
      csrfToken: null,
    });
    assert.deepEqual(noEnvRes, { synced: false });

    const syncRes = await syncAppTitles({
      stateDir,
      lsAddress: '127.0.0.1:49998',
      csrfToken: 'csrf-secret',
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          conversations: [
            {
              id: 'app-cached-1111',
              annotations: { title: 'Clean Cached Title', archived: false },
              state: { summary: 'Cached summary', updateTime: '2026-12-05T02:00:00Z' },
            },
            {
              id: 'app-archived-2222',
              annotations: { title: 'Hidden Archived Chat', archived: true },
              state: { updateTime: '2026-12-05T03:00:00Z' },
            },
          ],
        }),
      }),
    });
    assert.deepEqual(syncRes, { synced: true, count: 2 });

    const loadedCache = loadAppTitlesCache(stateDir);
    assert.equal(loadedCache['app-cached-1111']?.title, 'Clean Cached Title');
    assert.equal(loadedCache['app-archived-2222']?.archived, true);

    const skippedRes = await syncAppTitles({
      stateDir,
      lsAddress: '127.0.0.1:49998',
      csrfToken: 'csrf-secret',
      minIntervalMs: 60_000,
      fetchImpl: async () => {
        throw new Error('Should not fetch when debounced');
      },
    });
    assert.deepEqual(skippedRes, { synced: false, skipped: true });

    const listed = listAppConversations({ appBrainDir, stateDir });
    assert.equal(listed.length, 2);
    assert.equal(listed.some((c) => c.id === 'app-archived-2222'), false);
    const cachedEntry = listed.find((c) => c.id === 'app-cached-1111');
    const uncachedEntry = listed.find((c) => c.id === 'app-uncached-3333');
    assert.equal(cachedEntry?.title, 'Clean Cached Title');
    assert.equal(cachedEntry?.preview, 'Cached summary');
    assert.equal(uncachedEntry?.title, 'Fallback prompt three');

    saveAppTitlesCache(stateDir, { 'app-cached-1111': { title: 'Overwritten Title' } });
    assert.equal(loadAppTitlesCache(stateDir)['app-cached-1111']?.title, 'Overwritten Title');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('deleteSidePanelConversations supports single and bulk delete, rejects invalid IDs, and leaves App transcripts intact', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-conv-del-'));
  const stateDir = path.join(tmpDir, 'state');
  const appBrainDir = path.join(tmpDir, 'brain');
  const appConvId = 'app-readonly-9999';

  try {
    const appLogsDir = path.join(appBrainDir, appConvId, '.system_generated', 'logs');
    fs.mkdirSync(appLogsDir, { recursive: true });
    fs.writeFileSync(
      path.join(appLogsDir, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nApp chat\n</USER_REQUEST>' })}\n`,
      'utf8'
    );

    for (const [id, ts] of [
      ['cli-chat-1', '2026-12-05T01:00:00Z'],
      ['cli-chat-2', '2026-12-05T02:00:00Z'],
      ['cli-chat-3', '2026-12-05T03:00:00Z'],
      ['cli-chat-4', '2026-12-05T04:00:00Z'],
    ]) {
      saveSidePanelConversation(stateDir, {
        id,
        updatedAt: ts,
        messages: [{ id: `u-${id}`, role: 'user', content: `Prompt ${id}`, timestamp: ts }],
      });
    }

    assert.equal(isValidConversationId('cli-chat-1'), true);
    assert.equal(isValidConversationId('../evil'), false);
    assert.equal(isValidConversationId('bad/id'), false);
    assert.equal(isValidConversationId('ab'), false);

    // Invalid, empty, missing, and App IDs are rejected / ignored without touching disk
    assert.deepEqual(deleteSidePanelConversations(stateDir, []), []);
    assert.deepEqual(
      deleteSidePanelConversations(stateDir, ['../evil', 'bad/id', 'x', '', null, appConvId, 'non-existent-id']),
      []
    );
    assert.equal(loadSidePanelConversations(stateDir).length, 4);

    // Single deletion
    const singleDeleted = deleteSidePanelConversations(stateDir, ['cli-chat-2']);
    assert.deepEqual(singleDeleted, ['cli-chat-2']);
    assert.equal(getSidePanelConversation(stateDir, 'cli-chat-2'), null);
    assert.equal(loadSidePanelConversations(stateDir).length, 3);

    // Bulk deletion (with duplicates and mixed invalid/unknown IDs)
    const bulkDeleted = deleteSidePanelConversations(stateDir, [
      'cli-chat-1',
      'cli-chat-4',
      'cli-chat-1',
      '../traversal',
      appConvId,
    ]);
    assert.deepEqual(bulkDeleted.sort(), ['cli-chat-1', 'cli-chat-4']);

    const remaining = loadSidePanelConversations(stateDir);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, 'cli-chat-3');

    // App transcript must remain completely untouched
    const appTranscript = readAppTranscript(appConvId, { appBrainDir });
    assert.ok(appTranscript && appTranscript.length === 1);
    assert.equal(fs.existsSync(path.join(stateDir, 'conversations.json.tmp')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('filterAndPaginateConversations and queryConversationsAsync support source filters, accent-insensitive search, and pagination', async () => {
  assert.equal(normalizeConversationFilter('all'), 'all');
  assert.equal(normalizeConversationFilter('panel'), 'cli');
  assert.equal(normalizeConversationFilter('cli'), 'cli');
  assert.equal(normalizeConversationFilter('app'), 'app');
  assert.equal(normalizeConversationFilter('unknown'), 'all');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-conv-query-'));
  const stateDir = path.join(tmpDir, 'state');
  const appBrainDir = path.join(tmpDir, 'brain');

  try {
    saveSidePanelConversation(stateDir, {
      id: 'cli-panel-1',
      title: 'Résumé des onglets ouverts',
      preview: 'Deux onglets ouverts',
      updatedAt: '2026-12-06T05:00:00Z',
      messages: [{ id: 'u1', role: 'user', content: 'Résumé des onglets', timestamp: '2026-12-06T05:00:00Z' }],
    });
    saveSidePanelConversation(stateDir, {
      id: 'cli-panel-2',
      title: 'Checkout CSS audit',
      preview: 'Fixed broken pill spacing',
      updatedAt: '2026-12-06T03:00:00Z',
      messages: [{ id: 'u2', role: 'user', content: 'Checkout CSS audit', timestamp: '2026-12-06T03:00:00Z' }],
    });

    for (const [id, prompt, ts] of [
      ['app-conv-alpha', 'Investigate auth redirect loop', '2026-12-06T04:00:00Z'],
      ['app-conv-beta', 'Checkout webhook retry test', '2026-12-06T02:00:00Z'],
      ['app-conv-gamma', 'Build plugin release checklist', '2026-12-06T01:00:00Z'],
    ]) {
      const logsDir = path.join(appBrainDir, id, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript.jsonl'),
        `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: ts, content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` })}\n`,
        'utf8'
      );
      const tMs = Date.parse(ts) / 1000;
      fs.utimesSync(path.join(logsDir, 'transcript.jsonl'), tMs, tMs);
    }

    // 1. Unified chronological page 1 + page 2
    const page1 = await queryConversationsAsync({
      stateDir,
      appBrainDir,
      source: 'all',
      offset: 0,
      limit: 2,
    });
    assert.equal(page1.total, 5);
    assert.equal(page1.hasMore, true);
    assert.deepEqual(
      page1.conversations.map((c) => c.id),
      ['cli-panel-1', 'app-conv-alpha']
    );

    const page2 = await queryConversationsAsync({
      stateDir,
      appBrainDir,
      source: 'all',
      offset: 2,
      limit: 2,
    });
    assert.equal(page2.total, 5);
    assert.equal(page2.hasMore, true);
    assert.deepEqual(
      page2.conversations.map((c) => c.id),
      ['cli-panel-2', 'app-conv-beta']
    );

    const page3 = await queryConversationsAsync({
      stateDir,
      appBrainDir,
      source: 'all',
      offset: 4,
      limit: 2,
    });
    assert.equal(page3.hasMore, false);
    assert.deepEqual(
      page3.conversations.map((c) => c.id),
      ['app-conv-gamma']
    );

    // 2. Source filtering: panel (`cli`) vs `app`
    const panelOnly = await queryConversationsAsync({
      stateDir,
      appBrainDir,
      source: 'cli',
      limit: 10,
    });
    assert.equal(panelOnly.total, 2);
    assert.equal(panelOnly.hasMore, false);
    assert.ok(panelOnly.conversations.every((c) => c.source === 'cli'));

    const appOnly = await queryConversationsAsync({
      stateDir,
      appBrainDir,
      source: 'app',
      limit: 10,
    });
    assert.equal(appOnly.total, 3);
    assert.ok(appOnly.conversations.every((c) => c.source === 'app'));

    // 3. Accent-insensitive, case-insensitive, multi-token search across title & preview
    const accentMatch = await queryConversationsAsync({
      stateDir,
      appBrainDir,
      source: 'all',
      query: 'resume onglets',
    });
    assert.equal(accentMatch.total, 1);
    assert.equal(accentMatch.conversations[0].id, 'cli-panel-1');

    const crossSourceSearch = await queryConversationsAsync({
      stateDir,
      appBrainDir,
      source: 'all',
      query: 'checkout',
    });
    assert.deepEqual(
      crossSourceSearch.conversations.map((c) => c.id),
      ['cli-panel-2', 'app-conv-beta']
    );

    const combinedFilterAndSearch = filterAndPaginateConversations(
      crossSourceSearch.conversations,
      { source: 'app', query: 'checkout' }
    );
    assert.deepEqual(
      combinedFilterAndSearch.conversations.map((c) => c.id),
      ['app-conv-beta']
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
