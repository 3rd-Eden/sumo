/** Integration coverage for transcript discovery through the real daemon and acquirer. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { adapters, watcher } from '../src/index.mjs';
import { allEvents, openTempDb, waitUntil } from './_daemon.mjs';

const fixture = path.resolve('packages/transcript/test/fixtures/claude-code/file/turn.jsonl');

/** Read the real session registry from the daemon. */
async function sessions(db) {
  const docs = [];
  for await (const [, doc] of db.scan('ses:')) docs.push(doc);
  return docs;
}

test('watcher ingests a scoped foreign transcript and ends it after the tail goes idle', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sumo-ingest-foreign-'));
  const file = path.join(root, 'session.jsonl');
  const transcript = fs.readFileSync(fixture, 'utf8');
  fs.writeFileSync(file, transcript);
  fs.writeFileSync(path.join(root, 'notes.txt'), 'not a transcript');
  const { db, cleanup } = await openTempDb();
  const logs = [];
  const service = watcher({
    db,
    adapters: [new adapters['claude-code'](), new adapters.opencode()],
    resolveRoot: () => root,
    fromStart: true,
    debounceMs: 10,
    idleEndMs: 80,
    log: (line) => logs.push(line)
  });

  try {
    await service.ready;
    await waitUntil(async () => (await sessions(db)).some((doc) => doc.ext?.foreign === true));
    const doc = (await sessions(db)).find((candidate) => candidate.ext?.foreign === true);
    assert.equal(doc.harness, 'claude-code');
    assert.equal(doc.harnessSessionId, 'b06f2b01-de75-4950-b7c7-8011e0d74fc9');
    assert.equal(doc.transcriptPath, file);

    await waitUntil(async () => (await allEvents(db)).some((event) => event.sessionId === doc.id && event.type === 'session.message'));
    await waitUntil(async () => (await db.get(`ses:${doc.id}`))?.state === 'ended');
    const events = (await allEvents(db)).filter((event) => event.sessionId === doc.id);
    assert.equal(events.length, 2);
    assert.ok(events.every((event) => event.source === 'transcript'));
    assert.deepEqual(await db.get(`tailmark:claude-code:${file}`), { offset: Buffer.byteLength(transcript) });
    assert.ok(logs.some((line) => line.includes('idle 80ms → ended')));
  } finally {
    await service.stop();
    await cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watcher skips a live event-stream session and ignores non-JSON files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sumo-ingest-live-'));
  const file = path.join(root, 'session.jsonl');
  fs.copyFileSync(fixture, file);
  fs.writeFileSync(path.join(root, 'notes.txt'), 'not a transcript');
  const { db, cleanup } = await openTempDb();
  await db.put('ses:ses_live', {
    id: 'ses_live', harness: 'claude-code', harnessSessionId: 'b06f2b01-de75-4950-b7c7-8011e0d74fc9',
    transcriptPath: file, observationSource: 'event-stream', state: 'running', createdAt: 1, updatedAt: 1
  });
  const logs = [];
  const service = watcher({
    db,
    adapters: [new adapters['claude-code']()],
    resolveRoot: () => root,
    fromStart: true,
    debounceMs: 10,
    log: (line) => logs.push(line)
  });

  try {
    await service.ready;
    await waitUntil(() => logs.some((line) => line.includes('actively live-streamed session ses_live')));
    assert.deepEqual(await allEvents(db), []);
    assert.equal((await db.get('ses:ses_live')).state, 'running');
  } finally {
    await service.stop();
    await cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watcher skips a scoped transcript when project scope rejects its cwd', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sumo-ingest-outside-'));
  const file = path.join(root, 'session.jsonl');
  fs.copyFileSync(fixture, file);
  const { db, cleanup } = await openTempDb();
  const logs = [];
  const service = watcher({
    db,
    adapters: [new adapters['claude-code']()],
    resolveRoot: () => root,
    isInScope: () => false,
    fromStart: true,
    debounceMs: 10,
    log: (line) => logs.push(line)
  });

  try {
    await service.ready;
    await waitUntil(async () => logs.some((line) => line.includes('outside any Sumo-managed project')));
    assert.deepEqual(await sessions(db), []);
    assert.deepEqual(await allEvents(db), []);
  } finally {
    await service.stop();
    await cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watcher skips a foreign Cursor transcript when its project slug has no cwd', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sumo-ingest-cursor-'));
  const dir = path.join(root, 'empty-window', 'agent-transcripts', 'native-cursor');
  const file = path.join(dir, 'native-cursor.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.resolve('packages/transcript/test/fixtures/cursor/file/turn.jsonl'), file);
  const { db, cleanup } = await openTempDb();
  const logs = [];
  const service = watcher({
    db,
    adapters: [new adapters.cursor()],
    resolveRoot: () => root,
    fromStart: true,
    debounceMs: 10,
    log: (line) => logs.push(line)
  });

  try {
    await service.ready;
    await waitUntil(() => logs.some((line) => line.includes('foreign session with no cwd signal')));
    assert.deepEqual(await sessions(db), []);
    assert.deepEqual(await allEvents(db), []);
  } finally {
    await service.stop();
    await cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watcher ignores an old transcript already in the archive when it starts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sumo-ingest-archive-'));
  const file = path.join(root, 'session.jsonl');
  fs.copyFileSync(fixture, file);
  fs.utimesSync(file, new Date(0), new Date(0));
  const { db, cleanup } = await openTempDb();
  const service = watcher({
    db,
    adapters: [new adapters['claude-code']()],
    resolveRoot: () => root,
    debounceMs: 10
  });

  try {
    await service.ready;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(await sessions(db), []);
    assert.deepEqual(await allEvents(db), []);
  } finally {
    await service.stop();
    await cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
