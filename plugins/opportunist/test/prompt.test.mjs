/**
 * Opportunist prompt template tests.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseResultBlock, parseTriageBlock, repairPrompt, triagePrompt } from '../prompt.mjs';

test('triage prompt points the child at Sumo event-log context', () => {
  const prompt = triagePrompt({
    findings: [{
      id: 'find_A',
      kind: 'verification',
      sessionId: 'ses_PARENT',
      command: 'npm test',
      snippet: 'Verification command failed: npm test'
    }],
    recentEvents: [
      { seq: 10, type: 'session.tool', payload: { tool: { name: 'commandExecution', input: { command: 'npm test' }, output: '41 !== 42', exitCode: 1, status: 'failed' } } }
    ],
    cwd: '/tmp/project',
    config: { harness: 'codex', tier: 'fast' }
  });

  assert.match(prompt, /node .+packages\/cli\/src\/cli\.mjs events --session ses_PARENT --json/);
  assert.match(prompt, /--type session\.message/);
  assert.match(prompt, /--type session\.tool/);
  assert.match(prompt, /--type session\.reasoning/);
  assert.match(prompt, /node .+packages\/cli\/src\/cli\.mjs opportunist-findings --sessionId ses_PARENT/);
  assert.match(prompt, /Findings JSON/);
  assert.match(prompt, /command:npm test/);
  assert.match(prompt, /41 !== 42/);
});

test('repair prompt includes triage instructions and result contract', () => {
  const prompt = repairPrompt({
    finding: {
      id: 'find_A',
      kind: 'verification',
      sessionId: 'ses_PARENT',
      command: 'npm test',
      snippet: 'Verification command failed: npm test'
    },
    recentEvents: [],
    cwd: '/tmp/project',
    triageInstruction: 'Fix src/legacy.mjs so the failing arithmetic test passes.'
  });

  assert.match(prompt, /Fix src\/legacy\.mjs/);
  assert.match(prompt, /OPPORTUNIST_RESULT/);
  assert.match(prompt, /status: fixed \| triaged \| false-positive \| bypassed/);
});

test('parseTriageBlock accepts strict JSON decisions and rejects invalid repair decisions', () => {
  const parsed = parseTriageBlock([
    'OPPORTUNIST_TRIAGE',
    '{"decisions":[{"id":"find_A","action":"repair","reason":"test is still red","prompt":"Fix the failing test."}]}',
    'END_OPPORTUNIST_TRIAGE'
  ].join('\n'));

  assert.deepEqual(parsed, {
    decisions: [{ id: 'find_A', action: 'repair', reason: 'test is still red', prompt: 'Fix the failing test.' }]
  });

  assert.equal(parseTriageBlock([
    'OPPORTUNIST_TRIAGE',
    '{"decisions":[{"id":"find_A","action":"repair","reason":"test is still red"}]}',
    'END_OPPORTUNIST_TRIAGE'
  ].join('\n')), null);
});

test('triage parsing rejects malformed blocks and accepts every supported action', () => {
  /**
   * Wrap one body in the triage markers.
   *
   * @access private
   * @param {string} body - JSON text in the triage block.
   * @returns {string} Text with the triage markers.
   */
  const wrap = (body) => ['OPPORTUNIST_TRIAGE', body, 'END_OPPORTUNIST_TRIAGE'].join('\n');
  const invalid = [
    'no decision block',
    wrap('{'),
    wrap('null'),
    wrap('{}'),
    wrap('{"decisions":[null]}'),
    wrap('{"decisions":[{}]}'),
    wrap('{"decisions":[{"id":"f","action":"ignore","reason":"r"}]}'),
    wrap('{"decisions":[{"id":"f","action":"triaged","reason":""}]}'),
    wrap('{"decisions":[{"id":"f","action":"repair","reason":"r","prompt":""}]}')
  ];
  for (const text of invalid) assert.equal(parseTriageBlock(text), null, text);

  assert.deepEqual(parseTriageBlock(wrap(JSON.stringify({ decisions: [
    { id: 'a', action: 'repair', reason: 'needs a fix', prompt: 'Fix it.' },
    { id: 'b', action: 'triaged', reason: 'already handled', prompt: 7 },
    { id: 'c', action: 'false-positive', reason: 'quoted evidence' },
    { id: 'd', action: 'bypassed', reason: 'outside work' }
  ] }))), {
    decisions: [
      { id: 'a', action: 'repair', reason: 'needs a fix', prompt: 'Fix it.' },
      { id: 'b', action: 'triaged', reason: 'already handled' },
      { id: 'c', action: 'false-positive', reason: 'quoted evidence' },
      { id: 'd', action: 'bypassed', reason: 'outside work' }
    ]
  });
});

test('result parsing checks markers, required fields, and supported closure states', () => {
  assert.equal(parseResultBlock('no result block'), null);
  assert.equal(parseResultBlock('OPPORTUNIST_RESULT\nstatus: fixed\nEND_OPPORTUNIST_RESULT'), null);
  assert.equal(parseResultBlock('OPPORTUNIST_RESULT\nevidence: ran tests\nEND_OPPORTUNIST_RESULT'), null);
  assert.equal(parseResultBlock('OPPORTUNIST_RESULT\nstatus: unknown\nevidence: ran tests\nEND_OPPORTUNIST_RESULT'), null);
  for (const status of ['fixed', 'triaged', 'false-positive', 'bypassed']) {
    assert.deepEqual(parseResultBlock(`OPPORTUNIST_RESULT\nstatus: ${status}\nevidence: reviewed the failing check\nEND_OPPORTUNIST_RESULT`), {
      status, evidence: 'reviewed the failing check'
    });
  }
});

test('prompts support relative templates, empty summaries, and varied event records', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sumo-opportunist-template-'));
  const templatePath = path.join(dir, 'template.md');
  fs.writeFileSync(templatePath, '{cwd}|{findingsSummary}|{recentTrace}');
  try {
    const relative = path.relative(process.cwd(), templatePath);
    const prompt = triagePrompt({
      findings: [],
      recentEvents: [
        { seq: 1, type: 'session.message', payload: { text: 'a short message' } },
        { seq: 2, type: 'session.tool', payload: { tool: { name: 'shell', input: { command: 'pnpm test' }, output: 'ok', exitCode: 0, status: 'done' } } },
        { payload: { tool: { name: 7, input: [], output: {} } } },
        { seq: 4, type: 'session.raw', payload: null }
      ],
      templatePath: relative
    });
    assert.match(prompt, /^\|\(no findings\)\|/);
    assert.match(prompt, /#1 session\.message a short message/);
    assert.match(prompt, /tool:shell command:pnpm test status:done exitCode:0 output:ok/);
    assert.match(prompt, /#\? event/);
    const absolutePrompt = triagePrompt({
      findings: [{ phrase: 'outside this task', snippet: 'outside this task' }],
      recentEvents: [],
      templatePath
    });
    assert.match(absolutePrompt, /phrase:outside this task/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
