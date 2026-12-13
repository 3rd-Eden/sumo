import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { normalizeAcp } from 'sumo/transcript';
import {
  callsFromEvents,
  decodeTranscript,
  modelFromConfigOptions,
  modelFromSessionResult,
  readAcpTranscript,
  readAcpTranscriptChunks
} from 'sumo/transcript/acp';

const discovery = readFileSync(new URL('./fixtures/acp/cursor-grok-discovery.jsonl', import.meta.url), 'utf8');
const frames = (...records) => decodeTranscript(records.map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n')).events;

test('the public ACP reader recovers five completed Cursor tool calls and the reported model', () => {
  const capture = readAcpTranscript(discovery);
  assert.equal(capture.events.length, 97);
  assert.equal(capture.calls.filter(({ status }) => status === 'completed').length, 5);
  assert.equal(capture.turns[0].model, 'grok-4.7[context=256k,reasoning_effort=high,fast=true]');
  assert.equal(capture.calls[0].status, 'completed');
  assert.deepEqual(capture.calls[0].lines, [30, 31, 32]);
  assert.deepEqual(capture.calls[0].paths, ['/workspace/.agents/skills/summarize/SKILL.md']);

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

test('saved and streamed reads preserve the fixture and its evidence', async () => {
  const fixture = readAcpTranscript(discovery);
  assert.equal(fixture.events.length, 97);
  assert.equal(fixture.calls.filter(({ status }) => status === 'completed').length, 5);
  assert.equal(fixture.calls[0].status, 'completed');
  assert.deepEqual(fixture.calls[0].lines, [30, 31, 32]);
  assert.deepEqual(fixture.calls[0].paths, ['/workspace/.agents/skills/summarize/SKILL.md']);
  assert.equal(fixture.turns[0].model, 'grok-4.7[context=256k,reasoning_effort=high,fast=true]');
  assert.deepEqual(fixture.diagnostics, []);
  assert.deepEqual(fixture.usage, []);

  const sessionId = 'fbc11d9e-e91c-42bd-9cc8-01e3575ee96f';
  const extraRecords = [
    {
      method: 'session/update',
      params: { sessionId, update: {
        sessionUpdate: 'usage_update', used: 41, size: 1000,
        _meta: { usage: { input_tokens: 17, cached_read_tokens: 0 } },
        usage: { output_tokens: 4 }
      } }
    },
    { method: 'terminal/create', id: 900, params: { sessionId, title: 'café' } }
  ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record }));
  const text = `${discovery.trimEnd()}\n${extraRecords.join('\n')}`;
  const expected = readAcpTranscript(text, { complete: false });
  const bytes = new TextEncoder().encode(text);
  const accent = new TextEncoder().encode(text.slice(0, text.indexOf('é') + 1)).length - 1;
  const cuts = [...new Set([2, 13, accent, accent + 1, bytes.length - 2])].sort((a, b) => a - b);
  const chunks = [];
  let start = 0;
  for (const cut of cuts) {
    chunks.push(bytes.slice(start, cut));
    start = cut;
  }
  chunks.push(bytes.slice(start));

  const oneBlock = await readAcpTranscriptChunks([bytes], { complete: false });
  const chunked = await readAcpTranscriptChunks(chunks, { complete: false });
  assert.deepEqual(oneBlock, expected);
  assert.deepEqual(chunked, expected);
  assert.equal(chunked.events.length, 99);
  assert.equal(chunked.calls.filter(({ status }) => status === 'completed').length, 5);
  assert.deepEqual(chunked.calls[0].lines, [30, 31, 32]);
  assert.equal(chunked.turns[0].model, fixture.turns[0].model);
  assert.deepEqual(chunked.usage.map(({ source, line }) => [source, line]), [
    ['session/update.params.update', 98],
    ['session/update.params.update._meta.usage', 98],
    ['session/update.params.update.usage', 98]
  ]);
  assert.deepEqual(chunked.diagnostics.map(({ code }) => code), ['PENDING_EXCHANGE', 'INCOMPLETE_CAPTURE']);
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
  assert.equal(decodeTranscript(`${response}\n{\n\n`, { allowTruncatedTail: true }).truncated, true);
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
    [9, [7], ['/workspace/a'], 'ambiguous'],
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

test('one reader reports exchanges, prompt turns, model and usage observations', () => {
  const usageUpdate = {
    sessionUpdate: 'usage_update', used: 41, size: 1000,
    cost: { amount: 0, currency: 'EUR' },
    costs: { USD: 1.25, GBP: 0.4 },
    costUsd: 1.5,
    costAmount: 0.25,
    costCurrency: 'CAD',
    _meta: { usage: {
      inputTokens: 17, outputTokens: 4, cachedReadTokens: 0, total_tokens: -1,
      model_usage: { 'fixture-model': { input_tokens: 17, output_tokens: 4 } },
      tool_uses: { exec: 2, read: -1 }
    } },
    usage: { output_tokens: 4, cached_read_tokens: 0 }
  };
  const text = [
    { method: 'initialize', id: 1, params: { protocolVersion: 1 } },
    { id: 1, result: { protocolVersion: 1, agentInfo: { name: 'fixture' } } },
    { method: 'session/new', id: 2, params: { cwd: '/workspace', mcpServers: [] } },
    { id: 2, result: { sessionId: 's', models: { currentModelId: 'fixture' } } },
    { method: 'session/prompt', id: 3, params: { sessionId: 's', prompt: [{ type: 'text', text: 'read the file' }] } },
    { method: 'session/update', params: { sessionId: 's', update: usageUpdate } },
    { method: 'session/update', params: { sessionId: 's', update: usageUpdate } },
    { id: 3, result: {
      stopReason: 'end_turn',
      usage: { input_tokens: 17, output_tokens: 4, cached_read_tokens: 0, cost: 2, currency: 'USD' },
      _meta: { usage: { outputTokens: 3, toolUses: -1 } }
    } },
    { method: 'session/prompt', id: 4, params: { sessionId: 's', prompt: [{ type: 'text', text: 'continue' }] } },
    { id: 4, error: { code: -32000, message: 'prompt failed' } }
  ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n');
  const capture = readAcpTranscript(text);

  assert.equal(capture.complete, true);
  assert.equal(capture.events.length, 10);
  assert.equal(capture.handshake.protocolVersion, 1);
  assert.equal(capture.handshake.status, 'completed');
  assert.deepEqual(capture.turns.map(({ status, model, stopReason, error }) => ({ status, model, stopReason, error })), [
    { status: 'completed', model: 'fixture', stopReason: 'end_turn', error: null },
    { status: 'failed', model: 'fixture', stopReason: null, error: { code: -32000, message: 'prompt failed' } }
  ]);
  const updateUsage = capture.usage.find(({ source }) => source === 'session/update.params.update._meta.usage');
  assert.equal(updateUsage.line, 6);
  assert.equal(updateUsage.counters.inputTokens.value, 17);
  assert.equal(updateUsage.counters.outputTokens.value, 4);
  assert.deepEqual(updateUsage.counters.cachedReadTokens, { state: 'valid', value: 0, field: 'cachedReadTokens' });
  assert.deepEqual(updateUsage.counters.totalTokens, { state: 'invalid', value: -1, field: 'total_tokens' });
  assert.deepEqual(updateUsage.counters.reasoningTokens, { state: 'missing' });
  assert.equal(updateUsage.models.value['fixture-model'].inputTokens.value, 17);
  assert.deepEqual(updateUsage.tools.value.read, { state: 'invalid', value: -1 });
  const context = capture.usage.find(({ source }) => source === 'session/update.params.update');
  assert.equal(context.cumulative, 'cumulative');
  const repeatedReports = capture.usage.filter(({ source }) => source === 'session/update.params.update');
  assert.deepEqual(repeatedReports.map(({ line, cumulative, context: sample }) => [line, cumulative, sample.used]), [
    [6, 'cumulative', { state: 'valid', value: 41, field: 'used' }],
    [7, 'cumulative', { state: 'valid', value: 41, field: 'used' }]
  ]);
  assert.deepEqual(context.context, {
    used: { state: 'valid', value: 41, field: 'used' },
    size: { state: 'valid', value: 1000, field: 'size' }
  });
  assert.deepEqual(context.costs.items.map(({ currency, amount }) => [currency, amount.value]), [
    ['EUR', 0], ['USD', 1.25], ['GBP', 0.4], ['USD', 1.5], ['CAD', 0.25]
  ]);
  const nestedUpdateUsage = capture.usage.find(({ source }) => source === 'session/update.params.update.usage');
  assert.equal(nestedUpdateUsage.line, 6);
  assert.equal(nestedUpdateUsage.counters.outputTokens.value, 4);
  const promptUsage = capture.turns[0].usage.find(({ source }) => source === 'session/prompt.result.usage');
  assert.equal(promptUsage.line, 8);
  assert.equal(promptUsage.cumulative, 'delta');
  assert.equal(promptUsage.counters.inputTokens.value, 17);
  assert.deepEqual(promptUsage.counters.cachedReadTokens, { state: 'valid', value: 0, field: 'cached_read_tokens' });
  const promptMetaUsage = capture.turns[0].usage.find(({ source }) => source === 'session/prompt.result._meta.usage');
  assert.equal(promptMetaUsage.counters.outputTokens.value, 3);
  assert.equal(promptMetaUsage.tools.state, 'invalid');
  assert.deepEqual(promptUsage.costs.items, [{
    currency: 'USD', amount: { state: 'valid', value: 2, field: 'cost' }
  }]);
  assert.equal(capture.turns[1].usage.length, 0);
});

test('usage observations retain alternate counters, markers, and invalid cost shapes', () => {
  const records = [
    { method: 'session/update', params: { update: {
      sessionUpdate: 'usage_update', cumulative: false, input_tokens: 0,
      modelUsage: 'not-an-object', toolUses: 2,
      cost: { amount: -1, currency: ' ' }, costUsd: -2,
      costAmount: 'bad', costCurrency: '   ',
      cost_usd: 0.25, cost_amount: 0.75, cost_currency: 'JPY',
      _meta: { usage: {
        delta: true, output_tokens: Number.MAX_SAFE_INTEGER + 1,
        model_usage: { nested: { input_tokens: 3 } },
        tool_use_count: { shell: 0, read: 'one' },
        costs: { CAD: 0.1, empty: null }
      } }
    }, _meta: { usage: { isCumulative: false, context_window_used_tokens: 4 } } } },
    { method: 'session/update', params: { update: {
      sessionUpdate: 'usage_update', delta: false,
      tool_use_count: 'unknown', costs: 'not-an-object',
      model_usage: null, cost_amount: 0.5, currency: 'CHF'
    } } }
  ];
  const capture = readAcpTranscript(records.map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'));

  assert.deepEqual(capture.usage.map(({ source, cumulative, sessionId }) => [source, cumulative, sessionId]), [
    ['session/update.params.update', 'delta', null],
    ['session/update.params.update._meta.usage', 'delta', null],
    ['session/update.params._meta.usage', 'delta', null],
    ['session/update.params.update', 'cumulative', null]
  ]);
  const [base, nested, paramsMeta, second] = capture.usage;
  assert.deepEqual(base.counters.inputTokens, { state: 'valid', value: 0, field: 'input_tokens' });
  assert.deepEqual(base.models, { state: 'invalid', value: 'not-an-object', field: 'modelUsage' });
  assert.deepEqual(base.tools, { state: 'valid', value: 2, field: 'toolUses' });
  assert.deepEqual(base.costs.items.map(({ currency, amount }) => [currency, amount]), [
    [{ state: 'invalid', value: ' ' }, { state: 'invalid', value: -1, field: 'cost' }],
    ['USD', { state: 'invalid', value: -2, field: 'costUsd' }],
    ['USD', { state: 'valid', value: 0.25, field: 'cost_usd' }],
    [{ state: 'invalid', value: '   ' }, { state: 'invalid', value: 'bad', field: 'costAmount' }],
    [{ state: 'invalid', value: '   ' }, { state: 'valid', value: 0.75, field: 'cost_amount' }]
  ]);
  assert.deepEqual(nested.models.value.nested.inputTokens, { state: 'valid', value: 3, field: 'input_tokens' });
  assert.deepEqual(nested.tools.value, {
    shell: { state: 'valid', value: 0 }, read: { state: 'invalid', value: 'one' }
  });
  assert.deepEqual(nested.costs.items.map(({ currency, amount }) => [currency, amount]), [
    ['CAD', { state: 'valid', value: 0.1, field: 'costs' }],
    ['empty', { state: 'invalid', value: null, field: 'costs' }]
  ]);
  assert.deepEqual(paramsMeta.context.used, { state: 'valid', value: 4, field: 'context_window_used_tokens' });
  assert.deepEqual(second.models, { state: 'invalid', value: null, field: 'model_usage' });
  assert.deepEqual(second.tools, { state: 'invalid', value: 'unknown', field: 'tool_use_count' });
  assert.deepEqual(second.costs.items, [
    ['CHF', { state: 'invalid', value: 'not-an-object', field: 'costs' }],
    ['CHF', { state: 'valid', value: 0.5, field: 'cost_amount' }]
  ].map(([currency, amount]) => ({ currency, amount })));
});

test('text and byte chunks produce the same facts, including split UTF-8 and JSON tokens', async () => {
  const text = [
    { method: 'session/new', id: 1, params: { cwd: '/workspace' } },
    { id: 1, result: { sessionId: 's', models: { currentModelId: 'fixture' } } },
    { method: 'session/prompt', id: 2, params: { sessionId: 's', prompt: [{ type: 'text', text: 'café' }] } },
    { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'usage_update', used: 1, size: 8 } } },
    { id: 2, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 0 } } }
  ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n');
  const bytes = new TextEncoder().encode(text);
  const accent = new TextEncoder().encode(text.slice(0, text.indexOf('é') + 1)).length - 1;
  const cuts = [...new Set([2, 13, accent, accent + 1, bytes.length - 2])].sort((a, b) => a - b);
  const chunks = [];
  let start = 0;
  for (const cut of cuts) {
    chunks.push(bytes.slice(start, cut));
    start = cut;
  }
  chunks.push(bytes.slice(start));
  async function* byteStream() {
    yield* chunks;
  }
  const expected = readAcpTranscript(text);
  assert.deepEqual(await readAcpTranscriptChunks(byteStream()), expected);
  assert.deepEqual(await readAcpTranscriptChunks([text.slice(0, 7), text.slice(7, 23), text.slice(23)]), expected);
});

test('strict reads report incomplete captures and reject malformed complete evidence', async () => {
  const valid = '{"jsonrpc":"2.0","id":1,"result":null}';
  const lastWithoutNewline = readAcpTranscript(valid);
  assert.equal(lastWithoutNewline.events.length, 1);
  assert.equal(lastWithoutNewline.complete, true);
  assert.throws(() => readAcpTranscript(`${valid}\n{\n${valid}`), /at line 2/);
  assert.throws(() => readAcpTranscript(`${valid}\n{`), /at line 2/);
  assert.throws(() => readAcpTranscript(`${valid}\n{"jsonrpc":"2.0","method":"x","id":false}`), /invalid JSON-RPC envelope at line 2/);

  const disconnected = await readAcpTranscriptChunks([`${valid}\n{"jsonrpc":"2.0",`], { complete: false });
  assert.equal(disconnected.complete, false);
  assert.equal(disconnected.truncated, true);
  assert.equal(disconnected.events.length, 1);
  assert.ok(disconnected.diagnostics.some(({ code }) => code === 'INCOMPLETE_CAPTURE'));
  assert.ok(disconnected.diagnostics.some(({ code }) => code === 'TRUNCATED_TAIL'));
  assert.deepEqual(readAcpTranscript(`${valid}\n{"jsonrpc":"2.0",`, { complete: false }), disconnected);
  const utf8Tail = await readAcpTranscriptChunks([new Uint8Array([0x7b, 0x22, 0xc3])], { complete: false });
  assert.ok(utf8Tail.diagnostics.some(({ code }) => code === 'TRUNCATED_UTF8_TAIL'));
  await assert.rejects(readAcpTranscriptChunks([new Uint8Array([0x7b, 0x22, 0xc3])]), /invalid UTF-8/);
  await assert.rejects(readAcpTranscriptChunks([new Uint8Array([0xc3]), new Uint8Array([0x20])]), /invalid UTF-8/);
  await assert.rejects(readAcpTranscriptChunks([new Uint8Array([0x7b, 0x22, 0xc3]), 'tail']), /invalid UTF-8/);
  await assert.rejects(readAcpTranscriptChunks([null]), /chunks must be strings or Uint8Array/);
});

test('same-id replies stay ambiguous, direction can resolve them, and later ids can be reused', () => {
  const makeCapture = (reversed = false) => {
    const replies = [
      { id: 2, result: { stopReason: 'end_turn', usage: { inputTokens: 17 } } },
      { id: 2, error: { code: -32000, message: 'read failed' } }
    ];
    if (reversed) replies.reverse();
    return [
      { method: 'session/new', id: 1, params: {} },
      { id: 1, result: { sessionId: 's' } },
      { method: 'session/prompt', id: 2, params: { sessionId: 's', prompt: [] } },
      { method: 'fs/read_text_file', id: 2, params: { sessionId: 's', path: '/workspace/SKILL.md' } },
      ...replies,
      { method: 'fs/write_text_file', id: 2, params: { sessionId: 's', path: '/workspace/later' } },
      { id: 2, result: { ok: true } },
      { method: 'fs/read_text_file', id: '2', params: { sessionId: 's', path: '/workspace/string-id' } },
      { id: '2', result: { content: 'ok' } },
      { method: 'terminal/create', id: 9, params: { sessionId: 's' } },
      { id: 9, error: { code: -32001, message: 'terminal failed' } }
    ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n');
  };

  for (const reversed of [false, true]) {
    const capture = readAcpTranscript(makeCapture(reversed));
    const prompt = capture.exchanges.find(({ method }) => method === 'session/prompt');
    const read = capture.exchanges.find(({ method, requestLine }) => method === 'fs/read_text_file' && requestLine === 4);
    const laterWrite = capture.exchanges.find(({ method, requestLine }) => method === 'fs/write_text_file' && requestLine > 4);
    const stringId = capture.exchanges.find(({ id, requestLine }) => id === '2' && requestLine);
    const terminal = capture.exchanges.find(({ method }) => method === 'terminal/create');
    assert.equal(prompt.status, 'ambiguous');
    assert.equal(capture.turns[0].status, 'ambiguous');
    assert.equal(read.status, 'ambiguous');
    assert.deepEqual(laterWrite.status, 'completed');
    assert.equal(stringId.status, 'completed');
    assert.equal(terminal.status, 'failed');
    assert.ok(capture.diagnostics.some(({ code }) => code === 'AMBIGUOUS_EXCHANGE'));
    assert.deepEqual(capture.exchanges.filter(({ method, status }) => method === null && status === 'ambiguous')
      .map(({ responseLine }) => responseLine), [5, 6]);
    assert.equal(capture.diagnostics.some(({ code }) => code === 'MISSING_REQUEST'), false);
    assert.equal(capture.usage.length, 0);
  }

  const directional = readAcpTranscript([
    { method: 'fs/read_text_file', id: 2, direction: 'client', params: { sessionId: 's', path: '/a' } },
    { method: 'session/prompt', id: 2, direction: 'agent', params: { sessionId: 's', prompt: [] } },
    { id: 2, direction: 'agent', result: { content: 'ok' } },
    { id: 2, direction: 'client', result: { stopReason: 'end_turn' } },
    { method: 'terminal/create', id: 3, direction: 'custom', params: { sessionId: 's' } },
    { id: 3, direction: 'custom', result: { terminalId: 't' } }
  ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'));
  assert.equal(directional.calls[0].status, 'completed');
  assert.equal(directional.turns[0].status, 'completed');
  assert.equal(directional.turns[0].stopReason, 'end_turn');
  assert.equal(directional.exchanges.find(({ method }) => method === 'terminal/create').status, 'completed');
});

test('ambiguous reply slots block reused ids and retire their prompt scope', () => {
  const capture = readAcpTranscript([
    { method: 'session/prompt', id: 7, params: { sessionId: 's', prompt: [] } },
    { method: 'fs/read_text_file', id: 7, params: { sessionId: 's', path: '/first' } },
    { id: 7, error: { code: -32000, message: 'ambiguous error' } },
    { method: 'fs/read_text_file', id: 7, params: { sessionId: 's', path: '/reused-before-replies-end' } },
    { id: 7, result: { stopReason: 'end_turn', usage: { inputTokens: 10 } } },
    { id: 7, result: { content: 'ambiguous read' } },
    { method: 'fs/read_text_file', id: 7, params: { sessionId: 's', path: '/reused-after-replies-end' } },
    { id: 7, result: { content: 'reused safely' } },
    { method: 'session/prompt', id: 8, params: { sessionId: 's', prompt: [] } },
    { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'usage_update', inputTokens: 4 } } },
    { id: 8, result: { stopReason: 'end_turn' } }
  ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'));

  const ambiguousReplies = capture.exchanges.filter(({ method, status }) => method === null && status === 'ambiguous');
  assert.deepEqual(ambiguousReplies.map(({ responseLine, candidateRequestLines, ambiguityComplete }) => [
    responseLine, candidateRequestLines, ambiguityComplete
  ]), [
    [3, [1, 2], false],
    [5, [1, 2, 4], false],
    [6, [1, 2, 4], true]
  ]);
  assert.deepEqual(ambiguousReplies[0].response.error, { code: -32000, message: 'ambiguous error' });
  assert.equal(ambiguousReplies[1].response.result.stopReason, 'end_turn');

  const firstTurn = capture.turns[0];
  const secondTurn = capture.turns[1];
  assert.equal(firstTurn.status, 'ambiguous');
  assert.equal(firstTurn.response, null);
  assert.equal(firstTurn.result, null);
  assert.equal(firstTurn.error, null);
  assert.equal(secondTurn.status, 'completed');
  assert.deepEqual(capture.usage.map(({ line, turnId, ambiguousTurn }) => [line, turnId, ambiguousTurn]), [
    [10, secondTurn.id, false]
  ]);
  assert.equal(capture.diagnostics.some(({ code }) => code === 'AMBIGUOUS_TURN_SCOPE'), false);
  assert.deepEqual(capture.calls.map(({ line, status }) => [line, status]), [
    [2, 'ambiguous'],
    [4, 'ambiguous'],
    [7, 'completed']
  ]);
});

test('direction metadata from supported locations resolves known directions', () => {
  const exchanges = [
    [1, { _meta: { direction: 'client' } }, { meta: { direction: 'agent' } }],
    [2, { params: { _meta: { direction: 'incoming' } } }, { params: { meta: { direction: 'outgoing' } } }],
    [3, { params: { meta: { direction: 'incoming' } } }, { params: { _meta: { direction: 'agent' } } }],
    [4, { params: { direction: 'client' } }, { params: { direction: 'agent' } }]
  ].flatMap(([id, requestMeta, responseMeta]) => [
    { method: 'terminal/create', id, params: {}, ...requestMeta },
    { id, result: { terminalId: `t${id}` }, ...responseMeta }
  ]);
  const capture = readAcpTranscript(exchanges.map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'));

  assert.deepEqual(capture.exchanges.map(({ status }) => status), ['completed', 'completed', 'completed', 'completed']);
});

test('turns keep session scope and tool calls keep their start prompt when ids are reused', () => {
  const records = [
    { method: 'session/new', id: 1, params: {} },
    { id: 1, result: { sessionId: 'a', models: { currentModelId: 'old' } } },
    { method: 'session/new', id: 2, params: {} },
    { id: 2, result: { sessionId: 'b', models: { currentModelId: 'other' } } },
    { method: 'session/update', params: { sessionId: 'a', update: { sessionUpdate: 'tool_call', toolCallId: 'same', status: 'in_progress' } } },
    { method: 'session/prompt', id: 3, params: { sessionId: 'a', prompt: [] } },
    { method: 'session/prompt', id: 4, params: { sessionId: 'b', prompt: [] } },
    { method: 'session/update', params: { sessionId: 'a', update: { sessionUpdate: 'tool_call_update', toolCallId: 'same', status: 'completed' } } },
    { method: 'session/update', params: { sessionId: 'b', update: { sessionUpdate: 'tool_call', toolCallId: 'same', status: 'completed' } } },
    { id: 4, result: { stopReason: 'end_turn' } },
    { id: 3, result: { stopReason: 'end_turn' } },
    { method: 'session/prompt', id: 5, params: { sessionId: 'a', prompt: [] } },
    { method: 'session/update', params: { sessionId: 'a', update: { sessionUpdate: 'tool_call', toolCallId: 'same', status: 'in_progress' } } },
    { method: 'session/update', params: { sessionId: 'a', update: { sessionUpdate: 'tool_call_update', toolCallId: 'same', status: 'completed' } } },
    { id: 5, result: { stopReason: 'end_turn' } },
    { method: 'session/prompt', id: 6, params: { sessionId: 'a', prompt: [] } }
  ];
  const capture = readAcpTranscript(records.map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'));

  assert.deepEqual(capture.turns.map(({ sessionId, status, model }) => [sessionId, status, model]), [
    ['a', 'completed', 'old'], ['b', 'completed', 'other'], ['a', 'completed', 'old'], ['a', 'pending', 'old']
  ]);
  assert.equal(capture.calls.length, 3);
  assert.deepEqual(capture.calls.map(({ sessionId, turnId, status, lines }) => [sessionId, turnId, status, lines]), [
    ['a', null, 'completed', [5, 8]],
    ['b', capture.turns[1].id, 'completed', [9]],
    ['a', capture.turns[2].id, 'completed', [13, 14]]
  ]);
  assert.deepEqual(capture.turns.map(({ calls }) => calls.map(({ sessionId }) => sessionId)), [[], ['b'], ['a'], []]);
});

test('updates with overlapping prompts do not belong to either turn', () => {
  const capture = readAcpTranscript([
    { method: 'session/new', id: 1, params: {} },
    { id: 1, result: { sessionId: 's' } },
    { method: 'session/prompt', id: 2, params: { sessionId: 's', prompt: [] } },
    { method: 'session/prompt', id: 3, params: { sessionId: 's', prompt: [] } },
    { method: 'fs/read_text_file', id: 4, params: { sessionId: 's', path: '/workspace/shared.txt' } },
    { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'usage_update', used: 1, size: 8 } } },
    { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'ambiguous', status: 'in_progress' } } },
    { id: 4, result: { content: 'shared' } },
    { id: 2, result: { stopReason: 'end_turn' } },
    { id: 3, result: { stopReason: 'end_turn' } }
  ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'));

  assert.equal(capture.turns[0].usage.length, 0);
  assert.equal(capture.turns[1].usage.length, 0);
  assert.equal(capture.usage[0].turnId, null);
  assert.equal(capture.usage[0].ambiguousTurn, true);
  const toolCall = capture.calls.find(({ source }) => source === 'tool_call');
  const fileCall = capture.calls.find(({ source }) => source === 'fs/read_text_file');
  assert.equal(toolCall.turnId, null);
  assert.equal(toolCall.ambiguousTurn, true);
  assert.equal(capture.diagnostics.filter(({ code }) => code === 'AMBIGUOUS_TURN_SCOPE').length, 3);
  assert.equal(fileCall.turnId, null);
  assert.equal(fileCall.ambiguousTurn, true);
});

test('notification turns and incomplete optional usage stay explicit', () => {
  const records = [
    { method: 'initialize', id: 1, params: {} },
    { id: 1, error: { code: -32000, message: 'handshake rejected' } },
    { method: 'session/new', id: 2, params: { modelId: 'request-model' } },
    { id: 2, result: { sessionId: 's' } },
    { method: 'session/prompt', params: { prompt: [] } },
    { method: 'fs/read_text_file', id: 3, params: { path: '/workspace/no-session.txt' } },
    { id: 3, result: null },
    { method: 'session/set_config_option', id: 4, params: { sessionId: 's', configId: 'model', value: '' } },
    { id: 4, result: {} },
    { method: 'session/prompt', id: 5, params: { sessionId: 's', prompt: [] } },
    { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'usage_update', cumulative: true } } },
    { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'usage_update', isCumulative: true } } },
    { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'usage_update', delta: true } } },
    { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'usage_update', usage: null, _meta: { usage: null } } } },
    { id: 5, result: { stopReason: 'end_turn', usage: null } },
    { method: 'session/set_config_option', id: 6, params: { sessionId: 's', configId: 'mode', value: 'fast' } },
    { id: 6, result: {} },
    { method: 'session/prompt', id: 7, params: { sessionId: 's', prompt: [] } },
    { id: 7, result: { stopReason: 'end_turn' } },
    { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'config_option_update', modelId: 'update-model' } } },
    { method: 'session/prompt', id: 11, params: { sessionId: 's', prompt: [] } },
    { id: 11, result: { stopReason: 'end_turn' } },
    { method: 'session/set_model', id: 8, params: { modelId: 'unscoped-model' } },
    { id: 8, result: { modelId: 'unscoped-model' } },
    { method: 'session/prompt', id: 9, params: { prompt: [] } },
    { id: 9, result: { stopReason: 'end_turn' } },
    { method: 'terminal/create', id: 10, direction: 'incoming', params: {} },
    { id: 10, direction: 'incoming', result: {} },
    { method: 'terminal/create', id: 12, direction: 'outgoing', params: {} },
    { id: 12, direction: 'incoming', result: {} }
  ];
  const capture = readAcpTranscript(records.map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'));

  assert.deepEqual(capture.handshake, {
    status: 'failed', requestLine: 1, responseLine: 2, protocolVersion: null,
    request: capture.events[0].value, response: capture.events[1].value,
    error: { code: -32000, message: 'handshake rejected' }
  });
  assert.equal(capture.turns[0].status, 'notification');
  assert.equal(capture.turns[0].promptId, null);
  assert.deepEqual(capture.turns.map(({ model }) => model), [null, 'request-model', 'request-model', 'update-model', null]);
  assert.equal(capture.calls[0].sessionId, undefined);
  assert.equal(capture.calls[0].output, null);
  assert.deepEqual(capture.usage.slice(0, 3).map(({ cumulative }) => cumulative), [
    'cumulative', 'cumulative', 'delta'
  ]);
  const emptyNested = capture.usage.find(({ source }) => source === 'session/update.params.update.usage');
  assert.equal(emptyNested.raw, null);
  assert.equal(emptyNested.models.state, 'missing');
  assert.equal(emptyNested.tools.state, 'missing');
  assert.equal(emptyNested.costs.state, 'missing');
  assert.equal(capture.exchanges.find(({ id, method }) => id === 10 && method === null).status, 'missing');
  assert.equal(capture.exchanges.find(({ id }) => id === 12).status, 'completed');
  assert.ok(capture.diagnostics.some(({ code }) => code === 'MISSING_REQUEST'));
});

test('callsFromEvents keeps an unscoped update that has no start', () => {
  const events = decodeTranscript(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update', params: {
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'orphan', content: 'done' }
    }
  })).events;
  const calls = callsFromEvents(events);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].missingStart, true);
  assert.equal(calls[0].sessionId, undefined);
  assert.equal(calls[0].output, 'done');

  const started = callsFromEvents(decodeTranscript(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update', params: {
      update: { sessionUpdate: 'tool_call', toolCallId: 'start', status: 'in_progress' }
    }
  })).events);
  assert.equal(started[0].sessionId, undefined);
  assert.equal(started[0].missingStart, undefined);

  const promptScope = readAcpTranscript([
    { method: 'session/prompt', id: 2, params: { sessionId: 's', prompt: [] } },
    { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'scoped-orphan', status: 'completed' } } }
  ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'));
  assert.equal(promptScope.calls[0].turnId, promptScope.turns[0].id);
});

test('normalized ACP filesystem calls retain their input and output', () => {
  const events = normalizeAcp([
    { method: 'fs/read_text_file', id: 1, params: { path: '/workspace/SKILL.md' } },
    { id: 1, result: { content: 'instructions' } }
  ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'), { harness: 'cursor', capture: 'filesystem' });
  const tool = events.find(({ type }) => type === 'session.tool');
  assert.equal(tool.payload.tool.name, 'read');
  assert.equal(tool.payload.tool.input.path, '/workspace/SKILL.md');
  assert.deepEqual(tool.payload.tool.output, { content: 'instructions' });
});

test('duplicate active tool ids stay ambiguous across their updates', () => {
  const toolUpdate = (sessionUpdate, status) => ({
    method: 'session/update',
    params: { sessionId: 's', update: { sessionUpdate, toolCallId: 'same', status } }
  });
  const capture = readAcpTranscript([
    toolUpdate('tool_call', 'in_progress'),
    toolUpdate('tool_call', 'in_progress'),
    toolUpdate('tool_call_update', 'completed')
  ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'));

  assert.deepEqual(capture.calls.map(({ status, ambiguousLines }) => [status, ambiguousLines]), [
    ['ambiguous', [2, 3]], ['ambiguous', [2, 3]]
  ]);
  assert.equal(capture.diagnostics.filter(({ code }) => code === 'AMBIGUOUS_TOOL_CALL').length, 2);
});

test('an unmatched response with a session id does not complete the prompt', () => {
  const capture = readAcpTranscript([
    { method: 'session/prompt', id: 2, params: { sessionId: 's', prompt: [] } },
    { id: 99, params: { sessionId: 's' }, result: { stopReason: 'end_turn', usage: { inputTokens: 17 } } }
  ].map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'));

  assert.equal(capture.exchanges[1].status, 'missing');
  assert.equal(capture.turns[0].status, 'pending');
  assert.equal(capture.turns[0].events.some(({ line }) => line === 2), true);
  assert.equal(capture.turns[0].usage.length, 0);
});

test('model changes apply only after successful replies and config updates', () => {
  const select = (currentValue) => [{ id: 'model', category: 'model', type: 'select', currentValue }];
  const records = [
    { method: 'session/new', id: 1, params: { configOptions: select('request-model') } },
    { id: 1, result: { sessionId: 's', configOptions: select('first') } },
    { method: 'session/set_model', id: 2, params: { sessionId: 's', modelId: 'failed' } },
    { id: 2, error: { code: -1, message: 'no' } },
    { method: 'session/prompt', id: 3, params: { sessionId: 's', prompt: [] } },
    { id: 3, result: { stopReason: 'end_turn' } },
    { method: 'session/set_model', id: 4, params: { sessionId: 's', modelId: 'second' } },
    { id: 4, result: {} },
    { method: 'session/prompt', id: 5, params: { sessionId: 's', prompt: [] } },
    { id: 5, result: { stopReason: 'end_turn' } },
    { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'config_option_update', configOptions: select('third') } } },
    { method: 'session/set_model', id: 6, params: { sessionId: 's', modelId: 'pending' } },
    { method: 'session/prompt', id: 7, params: { sessionId: 's', prompt: [] } },
    { id: 7, result: { stopReason: 'end_turn' } },
    { method: 'session/new', id: 8, params: { configOptions: select('request-options') } },
    { id: 8, result: { sessionId: 'other' } },
    { method: 'session/prompt', id: 9, params: { sessionId: 'other', prompt: [] } },
    { id: 9, result: { stopReason: 'end_turn' } },
    { method: 'session/load', id: 10, params: { sessionId: 'loaded' } },
    { id: 10, result: { sessionId: 'loaded', models: { currentModelId: 'loaded-model' } } },
    { method: 'session/prompt', id: 11, params: { sessionId: 'loaded', prompt: [] } },
    { id: 11, result: { stopReason: 'end_turn' } },
    { method: 'session/set_config_option', id: 12, params: { sessionId: 's', configId: 'model', value: 'configured-model' } },
    { id: 12, result: {} },
    { method: 'session/prompt', id: 13, params: { sessionId: 's', prompt: [] } },
    { id: 13, result: { stopReason: 'end_turn' } },
    { method: 'session/set_model', id: 14, params: { sessionId: 's', modelId: '' } },
    { id: 14, result: null },
    { method: 'session/prompt', id: 15, params: { prompt: [] } },
    { id: 15, result: { stopReason: 'end_turn' } }
  ];
  const capture = readAcpTranscript(records.map((record) => JSON.stringify({ jsonrpc: '2.0', ...record })).join('\n'));
  assert.deepEqual(capture.turns.map(({ model, modelSource }) => [model, modelSource?.type ?? null]), [
    ['first', 'session/new'], ['second', 'session/set_model'], ['third', 'config_option_update'],
    ['request-options', 'session/new'], ['loaded-model', 'session/load'], ['configured-model', 'session/set_config_option'], [null, null]
  ]);
  assert.equal(capture.exchanges.find(({ id }) => id === 6).status, 'pending');
});
