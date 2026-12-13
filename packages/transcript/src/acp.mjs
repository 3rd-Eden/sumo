/**
 * Read finite and streamed Agent Client Protocol (ACP) captures.
 *
 * @module sumo/transcript/acp
 */

import { isPlainObject } from 'sumo/util';

import { analyzeAcpEvents } from './acp-analysis.mjs';

export { callsFromEvents, exchangesFromEvents, modelFromConfigOptions, modelFromSessionResult } from './acp-analysis.mjs';

/**
 * @typedef {string|number} RpcId
 * @typedef {{ jsonrpc: '2.0', method?: string, id?: RpcId|null, params?: Record<string, unknown>|unknown[], result?: unknown, error?: unknown } & Record<string, unknown>} Envelope
 * @typedef {{ line: number, value: Envelope }} AcpEvent
 * @typedef {import('./acp-analysis.mjs').AcpAnalysis} AcpAnalysis
 */

/**
 * Check whether a JSON-RPC id can be used for correlation.
 *
 * @access private
 * @param {unknown} value - A decoded JSON-RPC id.
 * @returns {value is RpcId} Whether the id is a string or finite number.
 */
function isId(value) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * Check the JSON-RPC envelope and keep unknown fields.
 *
 * @access private
 * @param {unknown} value - A decoded JSONL record.
 * @returns {value is Envelope} Whether the record is a valid request, notification, or response.
 */
function isEnvelope(value) {
  if (!isPlainObject(value) || value.jsonrpc !== '2.0') return false;
  const hasId = Object.hasOwn(value, 'id');
  if (hasId && value.id !== null && !isId(value.id)) return false;
  const hasResult = Object.hasOwn(value, 'result');
  const hasError = Object.hasOwn(value, 'error');
  if (Object.hasOwn(value, 'method')) {
    if (typeof value.method !== 'string' || !value.method || hasResult || hasError) return false;
    return !Object.hasOwn(value, 'params') || isPlainObject(value.params) || Array.isArray(value.params);
  }
  if (!hasId || hasResult === hasError) return false;
  return !hasError || (isPlainObject(value.error) && Number.isInteger(value.error.code) && typeof value.error.message === 'string');
}

/**
 * Collect and validate complete JSONL records from one capture.
 *
 * @class
 * @access private
 */
class JsonlCollector {
  /**
   * Start with an empty buffer and line count.
   *
   * @access private
   */
  constructor() {
    this.buffer = '';
    this.line = 0;
    /** @type {AcpEvent[]} */
    this.events = [];
    this.truncated = false;
    /** @type {{ line: number, error: unknown }|null} */
    this.tailError = null;
  }

  /**
   * Add text to the buffer and parse each line that ends in a newline.
   *
   * @access private
   * @param {string} text - New text from the saved file or stream.
   * @param {boolean} allowTruncatedTail - Whether to wait before rejecting a bad final line.
   * @returns {void} Stores complete records and keeps the remaining text for the next chunk.
   */
  push(text, allowTruncatedTail = false) {
    this.buffer += text;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const lineText = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.line++;
      this.parseLine(lineText, this.line, allowTruncatedTail);
      newline = this.buffer.indexOf('\n');
    }
  }

  /**
   * Read the last unterminated line and mark an allowed bad tail as truncated.
   *
   * @access private
   * @param {boolean} allowTruncatedTail - Whether to skip one malformed final JSON line.
   * @returns {{ events: AcpEvent[], truncated: boolean }} The decoded envelopes.
   */
  finish(allowTruncatedTail) {
    if (this.buffer.trim() && this.tailError) this.throwTailError();
    if (this.tailError && !allowTruncatedTail) this.throwTailError();
    if (this.buffer.trim()) {
      const line = this.line + 1;
      this.line = line;
      this.parseLine(this.buffer, line, allowTruncatedTail);
    }
    if (this.tailError) this.truncated = true;
    this.buffer = '';
    return { events: this.events, truncated: this.truncated };
  }

  /**
   * Validate one JSONL record and keep its source line.
   *
   * @access private
   * @param {string} text - One physical JSONL record.
   * @param {number} line - The one-based physical line number.
   * @param {boolean} allowTruncatedTail - Whether a malformed record may be the final tail.
   * @returns {void} Adds valid envelopes with their original line number.
   */
  parseLine(text, line, allowTruncatedTail) {
    if (!text.trim()) return;
    if (this.tailError) this.throwTailError();
    /** @type {unknown} */
    let value;
    try {
      value = JSON.parse(text);
    } catch (error) {
      if (allowTruncatedTail) {
        this.tailError = { line, error };
        return;
      }
      throw new SyntaxError(`invalid events.jsonl at line ${line}`, { cause: error });
    }
    if (!isEnvelope(value)) throw new SyntaxError(`invalid JSON-RPC envelope at line ${line}`);
    this.events.push({ line, value });
  }

  /**
   * Throw the saved malformed-line error.
   *
   * @access private
   * @returns {never} This method always throws.
   */
  throwTailError() {
    const tailError = /** @type {{ line: number, error: unknown }} */ (this.tailError);
    throw new SyntaxError(`invalid events.jsonl at line ${tailError.line}`, { cause: tailError.error });
  }
}

/**
 * Decode a saved ACP JSONL transcript and keep each physical line number.
 *
 * @access public
 * @param {string} text - One JSON-RPC envelope per nonblank line.
 * @param {{ allowTruncatedTail?: boolean }} [options] - Allow one malformed final JSON line.
 * @returns {{ events: AcpEvent[], truncated: boolean }} Decoded envelopes and tail status.
 * @throws {SyntaxError} A malformed JSON line or invalid envelope, with its one-based line number.
 */
export function decodeTranscript(text, { allowTruncatedTail = false } = {}) {
  const collector = new JsonlCollector();
  collector.push(text, allowTruncatedTail);
  return collector.finish(allowTruncatedTail);
}

/**
 * Analyze a saved ACP capture. Strict decoding is the default.
 *
 * @access public
 * @param {string} text - One JSON-RPC envelope per nonblank line.
 * @param {{ allowTruncatedTail?: boolean, complete?: boolean }} [options] - Decode and capture status options.
 * @returns {AcpAnalysis} Exchanges, turns, usage, calls, and diagnostics.
 * @throws {SyntaxError} A malformed JSON line or invalid envelope.
 */
export function readAcpTranscript(text, { allowTruncatedTail = false, complete = true } = {}) {
  const decoded = decodeTranscript(text, { allowTruncatedTail: allowTruncatedTail || !complete });
  return analyzeAcpEvents(decoded.events, {
    complete: complete && !decoded.truncated,
    truncated: decoded.truncated
  });
}

/**
 * Analyze a capture from text or UTF-8 byte chunks.
 *
 * @access public
 * @param {Iterable<string|Uint8Array>|AsyncIterable<string|Uint8Array>} chunks - Text or byte chunks in capture order.
 * @param {{ allowTruncatedTail?: boolean, complete?: boolean }} [options] - Capture status options.
 * @returns {Promise<AcpAnalysis>} The same facts as `readAcpTranscript`.
 * @throws {SyntaxError} A malformed interior line, invalid envelope, or invalid UTF-8 in a complete capture.
 */
export async function readAcpTranscriptChunks(chunks, { allowTruncatedTail = false, complete = true } = {}) {
  const collector = new JsonlCollector();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let invalidUtf8Tail = false;

  for await (const chunk of chunks) {
    if (typeof chunk === 'string') {
      try {
        collector.push(decoder.decode(), allowTruncatedTail || !complete);
      } catch (error) {
        throw new SyntaxError('invalid UTF-8 in ACP transcript', { cause: error });
      }
      collector.push(chunk, allowTruncatedTail || !complete);
    } else if (chunk instanceof Uint8Array) {
      try {
        collector.push(decoder.decode(chunk, { stream: true }), allowTruncatedTail || !complete);
      } catch (error) {
        throw new SyntaxError('invalid UTF-8 in ACP transcript', { cause: error });
      }
    } else {
      throw new TypeError('ACP transcript chunks must be strings or Uint8Array values');
    }
  }

  try {
    collector.push(decoder.decode(), allowTruncatedTail || !complete);
  } catch (error) {
    if (allowTruncatedTail || !complete) invalidUtf8Tail = true;
    else throw new SyntaxError('invalid UTF-8 in ACP transcript', { cause: error });
  }
  const decoded = collector.finish(allowTruncatedTail || !complete);
  const truncated = decoded.truncated || invalidUtf8Tail;
  const result = analyzeAcpEvents(decoded.events, {
    complete: complete && !truncated,
    truncated
  });
  if (invalidUtf8Tail) result.diagnostics.unshift({ code: 'TRUNCATED_UTF8_TAIL' });
  return result;
}
