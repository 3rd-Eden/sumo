/**
 * Opportunist detector tests.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { detectText, fingerprint, verificationId } from '../detect.mjs';

test('detects plain dismissive language', () => {
  const findings = detectText({
    text: 'The failure is pre-existing.',
    source: 'reasoning',
    sessionId: 'ses_A',
    now: 1
  });

  assert.equal(findings.length, 1);
  assert.equal(findings[0].phrase, 'pre-existing');
  assert.equal(findings[0].kind, 'dismissive');
  assert.equal(findings[0].sessionId, 'ses_A');
  assert.match(findings[0].snippet, /pre-existing/);
});

test('produces stable ids for identical findings', () => {
  const input = {
    text: 'This is a separate concern that I should not handle in this patch.',
    source: 'message',
    sessionId: 'ses_A',
    now: 1
  };

  assert.equal(detectText(input)[0].id, detectText({ ...input, now: 2 })[0].id);
});

test('produces different ids for different snippets', () => {
  const first = detectText({
    text: 'Auth is a separate concern that I should not handle in this patch.',
    source: 'message',
    sessionId: 'ses_A',
    now: 1
  })[0];
  const second = detectText({
    text: 'Storage is a separate concern that I should not handle in this patch.',
    source: 'message',
    sessionId: 'ses_A',
    now: 1
  })[0];

  assert.notEqual(first.id, second.id);
});

test('filters code fences, inline code, direct quotes, and opportunist meta-discussion', () => {
  const samples = [
    '```text\nThe bug is out of scope.\n```',
    'The literal phrase `out of scope` is in inline code.',
    'The example sentence says "not part of this".',
    'The opportunist detector should flag "not related to my change" phrases carefully.'
  ];

  for (const text of samples) {
    assert.deepEqual(detectText({ text, source: 'reasoning', sessionId: 'ses_A', now: 1 }), []);
  }
});

test('collapses overlapping phrases and keeps findings from analytical paragraphs out', () => {
  const findings = detectText({
    text: 'This is not related to my change.\n\nThe detector flagged a separate issue as a false positive.',
    source: 'message',
    now: 12
  });

  assert.equal(findings.length, 1);
  assert.equal(findings[0].phrase, 'not related to my');
  assert.equal(findings[0].sessionId, undefined);
  assert.equal(findings[0].sourceEventSeq, undefined);
  assert.equal(findings[0].createdAt, 12);
});

test('fingerprints verification and dismissive findings with their own stable fields', () => {
  const verification = { kind: 'verification', sessionId: 'ses_A', command: 'pnpm test' };
  assert.equal(verificationId(verification), fingerprint(verification));
  assert.equal(
    fingerprint({ kind: 'dismissive', sessionId: 'ses_A', source: 'reasoning', phrase: 'known failure', snippet: '  KNOWN   FAILURE ' }),
    fingerprint({ kind: 'dismissive', sessionId: 'ses_A', source: 'reasoning', phrase: 'known failure', snippet: 'known failure' })
  );
  assert.notEqual(verificationId({ sessionId: 'ses_A', command: 'pnpm test' }), verificationId({ command: 'pnpm test' }));
  assert.notEqual(fingerprint({ kind: 'verification', sessionId: 'ses_A' }), fingerprint({ kind: 'verification' }));
  assert.equal(fingerprint({}), fingerprint({ kind: 'dismissive', sessionId: '', source: '', phrase: '', snippet: '' }));
});

test('findings keep bounded snippets and match phrases at token boundaries', () => {
  const text = `${'before '.repeat(30)}out of scope${' after'.repeat(30)}`;
  const findings = detectText({ text, source: 'reasoning', sessionId: 'ses_A', sourceEventSeq: 8, now: 9 });

  assert.equal(findings.length, 1);
  assert.equal(findings[0].sourceEventSeq, 8);
  assert.ok(findings[0].snippet.length < text.length);
  assert.match(findings[0].snippet, /out of scope/);
  assert.deepEqual(detectText({ text: 'scopeout of scope_scope', source: 'message', sessionId: 'ses_A' }), []);
});
