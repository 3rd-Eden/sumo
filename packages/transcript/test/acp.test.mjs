import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { normalizeAcp } from 'sumo/transcript';
import { callsFromEvents, decodeTranscript, modelFromConfigOptions, modelFromSessionResult } from 'sumo/transcript/acp';

const discovery = readFileSync(new URL('./fixtures/acp/cursor-grok-discovery.jsonl', import.meta.url), 'utf8');
const frames = (...records) => decodeTranscript(records.map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n')).events;

test('the public ACP reader recovers five completed Cursor tool calls and the reported model', () => {
  const { events, truncated } = decodeTranscript(discovery);
  assert.equal(truncated, false);
  assert.equal(events.length, 97);
  const calls = callsFromEvents(events);
  assert.deepEqual(calls.map(({ line, lines, kind, paths, status }) => ({ line, lines, kind, paths, status })), [
    { line: 30, lines: [30, 31, 32], kind: 'read', paths: ['/workspace/.agents/skills/summarize/SKILL.md'], status: 'completed' },
    { line: 33, lines: [33, 34, 35, 39], kind: 'search', paths: [], status: 'completed' },
    { line: 36, lines: [36, 37, 38, 40], kind: 'search', paths: [], status: 'completed' },
    { line: 41, lines: [41, 42, 43], kind: 'read', paths: ['/workspace/input.csv'], status: 'completed' },
    { line: 66, lines: [66, 67, 68, 69], kind: 'edit', paths: ['/workspace/summary.txt'], status: 'completed' }
  ]);
  assert.equal(calls[0].id, events[29].value.params.update.toolCallId);
  assert.equal(calls[0].sessionId, events[29].value.params.sessionId);
  assert.equal(calls[0].output, '[scrubbed]');
  assert.deepEqual(calls[4].output, events[68].value.params.update.content);
  assert.equal(modelFromSessionResult(events[3].value.result), 'grok-4.7[context=256k,reasoning_effort=high,fast=true]');
});

test('decodeTranscript distinguishes a final partial write from invalid evidence', () => {
  const response = '{"jsonrpc":"2.0","id":0,"result":null,"_vendor":"kept"}';
  const text = `\r\n${response}\r\n\r\n{"jsonrpc":"2.0",`;
  assert.throws(() => decodeTranscript(text), /at line 4/);
  const { events, truncated } = decodeTranscript(text, { allowTruncatedTail: true });
  assert.equal(truncated, true);
  assert.deepEqual(events, [{ line: 2, value: JSON.parse(response) }]);
  assert.throws(() => decodeTranscript(`${text}\n${response}`, { allowTruncatedTail: true }), /at line 4/);
  for (const invalid of ['{"id":0}', 'null', '[]', '{}', '{"jsonrpc":"2.0","method":""}',
    '{"jsonrpc":"2.0","method":"x","id":false}', '{"jsonrpc":"2.0","method":"x","id":1e9999}',
    '{"jsonrpc":"2.0","method":"x","params":null}', '{"jsonrpc":"2.0","method":"x","result":null}',
    '{"jsonrpc":"2.0","result":null}', '{"jsonrpc":"2.0","id":1,"result":null,"error":{}}',
    '{"jsonrpc":"2.0","id":1,"error":"bad"}', '{"jsonrpc":"2.0","id":1,"error":{"code":-1.5,"message":"invalid"}}',
    '{"jsonrpc":"2.0","id":1,"error":{"code":-1}}']) {
    assert.throws(() => decodeTranscript(invalid, { allowTruncatedTail: true }), /invalid JSON-RPC envelope at line 1/);
  }
  assert.deepEqual(decodeTranscript('\n '), { events: [], truncated: false });
  for (const prefix of ['{', '{"a":1,', '{"a"', '{"a":"\\u2']) {
    assert.equal(decodeTranscript(response + '\n' + prefix, { allowTruncatedTail: true }).truncated, true);
  }
  assert.deepEqual(decodeTranscript(response, { allowTruncatedTail: true }), {
    events: [{ line: 1, value: JSON.parse(response) }], truncated: false
  });
});

test('filesystem replies preserve JSON-RPC id type, reuse, and unresolved requests', () => {
  const read = { method: 'fs/read_text_file', params: { sessionId: 'native', path: '/workspace/a' } };
  const write = { method: 'fs/write_text_file', params: { sessionId: 'native', path: '/workspace/b' } };
  const calls = callsFromEvents(frames(
    { ...read, id: 8 },
    { ...write, id: '8' },
    { id: '8', error: { code: -32000, message: 'denied' } },
    { id: 8, result: { content: 'ok' } },
    { ...write, id: 8 },
    { id: 8, result: {} },
    { ...read, id: 9 },
    { method: 'session/prompt', id: 9 },
    { id: 9, result: {} },
    { id: 9, result: { content: 'ambiguous' } },
    { ...read, id: 9 },
    { id: 9, result: { content: 'ok' } },
    { ...read, id: 10 }
  ));
  assert.deepEqual(calls.map(({ id, lines, paths, status }) => [id, lines, paths, status]), [
    [8, [1, 4], ['/workspace/a'], 'completed'],
    ['8', [2, 3], ['/workspace/b'], 'failed'],
    [8, [5, 6], ['/workspace/b'], 'completed'],
    [9, [7], ['/workspace/a'], 'pending'],
    [9, [11, 12], ['/workspace/a'], 'completed'],
    [10, [13], ['/workspace/a'], 'pending']
  ]);
  assert.deepEqual(calls.map(({ output }) => output), [
    { content: 'ok' }, { code: -32000, message: 'denied' }, {}, undefined, { content: 'ok' }, undefined
  ]);
});

test('ACP tool ids are scoped to a native session and report new paths additively', () => {
  const call = (sessionId, update) => ({ method: 'session/update', params: { sessionId, update } });
  const calls = callsFromEvents(frames(
    call('a', { sessionUpdate: 'tool_call', toolCallId: 'same', rawInput: { file_path: '/workspace/a' } }),
    call('b', { sessionUpdate: 'tool_call', toolCallId: 'same', status: 'failed' }),
    call('a', { sessionUpdate: 'tool_call_update', toolCallId: 'same', locations: [{ path: '/workspace/b' }, null], status: 'completed', rawOutput: '', content: [{ type: 'text', text: 'fallback' }] }),
    call('a', { sessionUpdate: 'tool_call_update', status: 'completed' }),
    call('a', { sessionUpdate: '_extension', toolCallId: 'same', status: 'pending' }),
    call('c', null)
  ));
  assert.deepEqual(calls.map(({ sessionId, lines, paths, status }) => [sessionId, lines, paths, status]), [
    ['a', [1, 3], ['/workspace/a', '/workspace/b'], 'completed'],
    ['b', [2], [], 'failed']
  ]);
  assert.equal(calls[0].output, '');
});

test('model selection prefers standardized config options, with legacy fallback', () => {
  const select = (currentValue, fields) => ({ type: 'select', currentValue, ...fields });
  const options = [
    null, select('ignored', { category: 'mode' }), select(' ', { id: 'model', category: 'model' }),
    select('legacy', { id: 'model' }), select('categorized', { id: 'other', category: 'model' }),
    select('canonical', { id: 'model', category: 'model' }), select('later', { id: 'model' })
  ];
  assert.equal(modelFromConfigOptions(options), 'canonical');
  assert.equal(modelFromConfigOptions(options.slice(0, 5)), 'categorized');
  assert.equal(modelFromSessionResult({ configOptions: options, models: { currentModelId: 'old' } }), 'canonical');
  assert.equal(modelFromSessionResult({ models: { currentModelId: 'old' } }), 'old');
  assert.equal(modelFromSessionResult({ models: { currentModelId: ' ' } }), null);
  assert.equal(modelFromSessionResult(null), null);
});

test('normalization preserves raw ACP envelopes and emits final tool observations', () => {
  const events = normalizeAcp(discovery, { harness: 'cursor', capture: 'capture-id' });
  assert.equal(events.length, 102);
  const first = events.find((event) => event.type === 'session.tool');
  assert.equal(first.sessionId, 'fbc11d9e-e91c-42bd-9cc8-01e3575ee96f');
  assert.deepEqual(first.ext.lines, [30, 31, 32]);
  assert.equal(first.payload.tool.status, 'completed');
  assert.equal(first.payload.tool.input.path, '/workspace/.agents/skills/summarize/SKILL.md');
  const native = decodeTranscript(discovery).events;
  const rawEvents = events.filter((event) => event.type.startsWith('session.raw:'));
  assert.deepEqual(rawEvents.map((event) => ({ line: event.ext.line, value: event.ext.native })), native);
  assert.throws(() => normalizeAcp(discovery + '{', { harness: 'cursor', capture: 'broken' }), /at line 98/);
});

test('normalization retains unknown methods and distinguishes repeated filesystem request ids', () => {
  const lines = [
    { method: '_vendor/extension with spaces', params: { unknown: true } },
    { method: '_vendor/positionals', params: [1, 'kept'] },
    { method: 'fs/read_text_file', id: 1, params: { sessionId: 'native', path: '/workspace/a' } },
    { id: 1, result: { content: 'ok' } },
    { method: 'fs/read_text_file', id: 1, params: { sessionId: 'native', path: '/workspace/b' } },
    { id: 1, error: { code: -32000, message: 'denied' } },
    { method: 'fs/write_text_file', id: 1, params: { sessionId: 'native', path: '/workspace/b' } },
    { id: 1, result: null },
    { method: 'fs/write_text_file', id: 1, params: { sessionId: 'native', path: '/workspace/b' } },
    { method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'orphan' } } }
  ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n');
  const events = normalizeAcp(lines, { harness: 'cursor', capture: 'test-id' });
  assert.equal(events[0].type, 'session.raw:_vendor.extension-with-spaces');
  assert.deepEqual(events[0].ext.native.params, { unknown: true });
  const calls = events.filter((event) => event.type === 'session.tool');
  assert.deepEqual(calls.map((event) => event.payload.tool.status), ['completed', 'failed', 'completed']);
  assert.deepEqual(calls.map((event) => event.payload.tool.output), [
    { content: 'ok' }, { code: -32000, message: 'denied' }, null
  ]);
  assert.notEqual(calls[0].id, calls[1].id);
  assert.equal(events.at(-1).ext.native.params.update.toolCallId, 'orphan');
});
