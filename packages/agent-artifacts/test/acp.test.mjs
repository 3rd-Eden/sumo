import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { AcpArtifacts } from 'sumo/agent-artifacts';
import { decodeTranscript } from 'sumo/transcript/acp';

import { allEvents, openTempDb } from './_daemon.mjs';

const capture = readFileSync(new URL('../../transcript/test/fixtures/acp/cursor-grok-discovery.jsonl', import.meta.url), 'utf8');

test('explicit Cursor ACP import persists five tools and every source envelope through the daemon', async (t) => {
  const { db, cleanup } = await openTempDb();
  t.after(cleanup);
  const artifacts = new AcpArtifacts('cursor');
  const sessionId = 'ses_acp_discovery';
  const opts = { db, sessionId };
  const bad = await artifacts.import(capture + '{', opts);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'SUMO_INVALID_TRANSCRIPT');
  assert.deepEqual(await allEvents(db), []);

  const result = await artifacts.import(capture, opts);
  assert.deepEqual(result, { ok: true, value: { harness: 'cursor', sessionId, count: 102, transcriptComplete: false } });
  const events = await allEvents(db);
  assert.ok(events.every((event) => event.adapter === 'cursor' && event.source === 'transcript' && event.sessionId === sessionId));
  const tools = events.filter((event) => event.type === 'session.tool').sort((left, right) => left.ext.line - right.ext.line);
  assert.deepEqual(tools.map((event) => [event.ext.line, event.ext.kind, event.payload.tool.status]), [
    [30, 'read', 'completed'], [33, 'search', 'completed'], [36, 'search', 'completed'],
    [41, 'read', 'completed'], [66, 'edit', 'completed']
  ]);
  assert.equal(tools[0].payload.tool.input.path, '/workspace/.agents/skills/summarize/SKILL.md');
  assert.deepEqual(tools[0].ext.lines, [30, 31, 32]);

  const frames = events.filter((event) => event.type.startsWith('session.raw:'));
  assert.equal(frames.length, 97);
  const native = decodeTranscript(capture).events;
  assert.deepEqual(tools[4].payload.tool.output, native[68].value.params.update.content);
  const sourceLine = frames.find((event) => event.ext.line === 30);
  assert.equal(sourceLine.ext.capture, tools[0].ext.capture);
  assert.equal(tools[0].ext.nativeSessionId, native[29].value.params.sessionId);
  assert.equal(tools[0].ext.toolCallId, native[29].value.params.update.toolCallId);
  assert.ok(frames.every((event) => event.rawRef && event.ext.native === undefined));
  await Promise.all(frames.map(async (event) => {
    assert.deepEqual(await db.get(event.rawRef), native[event.ext.line - 1].value);
  }));

  await artifacts.import(capture, opts);
  assert.deepEqual((await allEvents(db)).map((event) => event.dedupe), events.map((event) => event.dedupe));
});

test('importing a capture with unfinished tool calls preserves the raw updates and allows later completion', async (t) => {
  const { db, cleanup } = await openTempDb();
  t.after(cleanup);
  const artifacts = new AcpArtifacts('cursor');
  const opts = { db, sessionId: 'ses_acp_growing' };
  const editInProgress = capture.split('\n').slice(0, 68).join('\n');
  assert.equal((await artifacts.import(editInProgress, opts)).ok, true);
  const interimEvents = await allEvents(db);
  assert.equal(interimEvents.filter((event) => event.type === 'session.tool').length, 4);
  const editUpdate = interimEvents.find((event) => event.ext.line === 68);
  assert.equal(editUpdate.type, 'session.raw:session.update');
  const raw = await db.get(editUpdate.rawRef);
  assert.equal(raw.params.update.status, 'in_progress');

  assert.equal((await artifacts.import(capture, opts)).ok, true);
  const tools = (await allEvents(db)).filter((event) => event.type === 'session.tool');
  assert.equal(tools.length, 5);
  const edit = tools.find((event) => event.ext.toolCallId === raw.params.update.toolCallId);
  assert.equal(edit.payload.tool.status, 'completed');
  assert.deepEqual(edit.payload.tool.output, decodeTranscript(capture).events[68].value.params.update.content);
});

test('the ACP artifact importer requires harness identity and declares its tail capability', () => {
  assert.throws(() => new AcpArtifacts(' '), { code: 'SUMO_ACP_HARNESS_REQUIRED' });
  assert.equal(new AcpArtifacts('cursor').tail('/workspace/capture.jsonl').code, 'SUMO_CAP_UNSUPPORTED');
});
