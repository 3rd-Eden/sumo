import { defined } from 'sumo/util';

import { callsFromEvents, decodeTranscript } from './acp.mjs';
import { raw } from './base/helpers.mjs';
import { EventSchema } from './base/schema.mjs';

/**
 * Map a completed ACP capture to one raw event per envelope and one final event per tool call.
 * @access public
 * @param {string} text - ACP capture in JSONL format.
 * @param {{ harness: string, capture: string }} context - Producing harness and content identity.
 * @returns {import('./base/schema.mjs').NormalizedEventInput[]} Events in source order.
 */
export function normalizeAcp(text, { harness, capture }) {
  const { events } = decodeTranscript(text);
  const callsByLastLine = new Map();
  for (const call of callsFromEvents(events)) {
    callsByLastLine.set(call.lines.at(-1), call);
  }

  const output = [];
  for (const { line, value } of events) {
    const id = JSON.stringify(['acp', harness, capture, line]);
    const nativeSessionId = Array.isArray(value.params) ? undefined : value.params?.sessionId;
    const sessionId = typeof nativeSessionId === 'string' ? nativeSessionId : undefined;
    const nativeType = (value.method ?? 'response').replace(/\s/g, '-');
    const event = raw('session', nativeType, value, { id, sessionId });
    output.push(EventSchema.parse({ ...event, ext: { ...event.ext, protocol: 'acp', capture, line } }));

    const call = callsByLastLine.get(line);
    if (!call) continue;
    // Filesystem JSON-RPC ids can be reused after a response. ACP tool ids are scoped to a native
    // session, so reimporting a session retains a single observation for each ACP tool call.
    const identity = call.source === 'tool_call'
      ? [call.sessionId ?? capture, call.id]
      : [capture, call.line];
    output.push(EventSchema.parse({
      id: JSON.stringify(['acp', harness, call.source, ...identity]),
      type: 'session.tool',
      sessionId: call.sessionId,
      payload: { tool: defined({ name: call.title ?? call.kind ?? call.source, input: call.input, output: call.output, status: call.status }) },
      ext: defined({ protocol: 'acp', capture, line: call.line, lines: call.lines, toolCallId: call.id, source: call.source, kind: call.kind, paths: call.paths })
    }));
  }
  return output;
}
