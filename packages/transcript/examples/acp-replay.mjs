import { readFile } from 'node:fs/promises';

import { readAcpTranscript } from 'sumo/transcript/acp';

const path = process.argv[2];
if (!path) throw new Error('Pass a capture file path');

const capture = readAcpTranscript(await readFile(path, 'utf8'));
console.log(JSON.stringify({
  complete: capture.complete,
  turns: capture.turns.map(({ model, stopReason, status }) => ({ model, stopReason, status })),
  calls: capture.calls.map(({ title, kind, status, paths }) => ({ title, kind, status, paths })),
  usage: capture.usage.map(({ source, line, counters }) => ({ source, line, counters }))
}, null, 2));
