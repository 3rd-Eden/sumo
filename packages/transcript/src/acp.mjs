/**
 * Read finite Agent Client Protocol (ACP) captures. The protocol is shared across harnesses,
 * and these records carry no assumption about which harness produced them.
 *
 * @module sumo/transcript/acp
 */

/**
 * @typedef {string|number} RpcId
 * @typedef {{ jsonrpc: '2.0', method?: string, id?: RpcId|null, params?: Record<string, unknown>|unknown[], result?: unknown, error?: unknown } & Record<string, unknown>} Envelope
 * @typedef {{ line: number, value: Envelope }} AcpEvent
 * @typedef {object} ToolCall
 * @property {RpcId} id - Tool call id or filesystem JSON-RPC request id.
 * @property {number} line - First physical line reporting the call.
 * @property {number[]} lines - Every physical line contributing to the observation.
 * @property {string} [sessionId] - Native ACP session id, if carried by the request or update.
 * @property {'tool_call'|'fs/read_text_file'|'fs/write_text_file'} source - ACP record family.
 * @property {string[]} paths - Paths reported in locations or tool inputs.
 * @property {unknown} [input] - Native tool input or filesystem request parameters.
 * @property {unknown} [output] - Native tool output, if reported.
 * @property {string} [kind] - ACP tool kind.
 * @property {string} [status] - Last status reported by the harness or inferred from the filesystem response.
 * @property {string} [title] - Harness-provided title.
 */

/**
 * Check that a parsed value is a JSON object.
 * @access private
 * @param {unknown} value - Parsed value or nested protocol data.
 * @returns {value is Record<string, unknown>} Whether object fields can be read.
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Check that an id can be used to correlate protocol messages.
 * @access private
 * @param {unknown} value - JSON-RPC request or ACP tool id.
 * @returns {value is RpcId} Whether the id carries a usable string or number.
 */
function isId(value) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * Check only the JSON-RPC envelope, preserving unknown methods and fields.
 * @access private
 * @param {unknown} value - Decoded JSONL record.
 * @returns {value is Envelope} Whether the record is a JSON-RPC request, notification, or response.
 */
function isEnvelope(value) {
  if (!isObject(value) || value.jsonrpc !== '2.0') return false;
  const hasId = Object.hasOwn(value, 'id');
  if (hasId && value.id !== null && !isId(value.id)) return false;
  const hasResult = Object.hasOwn(value, 'result');
  const hasError = Object.hasOwn(value, 'error');
  if (Object.hasOwn(value, 'method')) {
    if (typeof value.method !== 'string' || !value.method || hasResult || hasError) return false;
    return !Object.hasOwn(value, 'params') || isObject(value.params) || Array.isArray(value.params);
  }
  if (!hasId || hasResult === hasError) return false;
  return !hasError || (isObject(value.error) && Number.isInteger(value.error.code) && typeof value.error.message === 'string');
}

/**
 * Decode a saved ACP JSONL transcript, preserving the original envelopes and physical line numbers.
 * @access public
 * @param {string} text - Capture containing one JSON-RPC message per nonblank line.
 * @param {{ allowTruncatedTail?: boolean }} [options] - Allow a final nonblank line that cannot be parsed as JSON.
 * @returns {{ events: AcpEvent[], truncated: boolean }} Decoded evidence and whether its final line was skipped.
 * @throws {SyntaxError} A malformed JSON line or invalid envelope, with its one-based line number.
 */
export function decodeTranscript(text, { allowTruncatedTail = false } = {}) {
  /** @type {AcpEvent[]} */
  const events = [];
  const lines = text.split('\n');
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;

  for (let index = 0; index < end; index++) {
    if (!lines[index].trim()) continue;
    const line = index + 1;
    /** @type {unknown} */
    let value;
    try {
      value = JSON.parse(lines[index]);
    } catch (error) {
      // Only a syntax error at the end can be the interrupted write of a partial capture.
      if (allowTruncatedTail && line === end) {
        return { events, truncated: true };
      }
      throw new SyntaxError(`invalid events.jsonl at line ${line}`, { cause: error });
    }
    if (!isEnvelope(value)) throw new SyntaxError(`invalid JSON-RPC envelope at line ${line}`);
    events.push({ line, value });
  }
  return { events, truncated: false };
}

/**
 * Combine ACP tool notifications and filesystem exchanges into one observation per call.
 * In mixed-direction captures an overlapping request id with no direction metadata is ambiguous.
 * @access public
 * @param {Iterable<AcpEvent>} events - Numbered messages in capture order.
 * @returns {ToolCall[]} Observations ordered by their first source line, including unresolved calls.
 */
export function callsFromEvents(events) {
  /** @type {Map<string, ToolCall>} */
  const updates = new Map();
  /** @type {ToolCall[]} */
  const fileCalls = [];
  /** @type {Map<RpcId, { count: number, call?: ToolCall }>} */
  const pending = new Map();

  for (const { line, value } of events) {
    const params = isObject(value.params) ? value.params : undefined;
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : undefined;
    const update = params?.update;
    if (value.method === 'session/update' && isObject(update)
      && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
      && isId(update.toolCallId)) {
      const key = JSON.stringify([sessionId, update.toolCallId]);
      const call = updates.get(key) ?? {
        id: update.toolCallId, line, lines: [], sessionId, paths: [], source: /** @type {const} */ ('tool_call')
      };
      call.lines.push(line);
      if (typeof update.kind === 'string') call.kind = update.kind;
      if (typeof update.title === 'string') call.title = update.title;
      if (typeof update.status === 'string') call.status = update.status;
      if (update.rawInput !== undefined) call.input = update.rawInput;
      if (update.rawOutput !== undefined) call.output = update.rawOutput;
      const locations = Array.isArray(update.locations) ? update.locations : [];
      for (const location of locations) {
        if (isObject(location)) addPath(call, location.path);
      }
      if (isObject(update.rawInput)) {
        addPath(call, update.rawInput.path);
        addPath(call, update.rawInput.file_path);
      }
      updates.set(key, call);
    } else if (isId(value.id)) {
      const exchange = pending.get(value.id);
      if (value.method === undefined) {
        if (!exchange) continue;
        if (exchange.call) {
          exchange.call.status = Object.hasOwn(value, 'error') ? 'failed' : 'completed';
          exchange.call.lines.push(line);
        }
        if (--exchange.count === 0) pending.delete(value.id);
      } else {
        const method = value.method;
        /** @type {ToolCall|undefined} */
        let call;
        if (method === 'fs/read_text_file' || method === 'fs/write_text_file') {
          call = {
            id: value.id, line, lines: [line], paths: [], input: params, sessionId, source: method,
            kind: method === 'fs/read_text_file' ? 'read' : 'edit', status: 'pending'
          };
          addPath(call, params?.path);
          fileCalls.push(call);
        }
        // A directionless capture cannot distinguish replies to two simultaneous requests with
        // the same id. Retire both request slots without attributing either response to a tool.
        if (exchange) {
          exchange.count++;
          delete exchange.call;
        } else {
          pending.set(value.id, { count: 1, call });
        }
      }
    }
  }

  return [...updates.values(), ...fileCalls].sort(
    /**
     * Compare observations by their first appearance.
     * @access private
     * @param {ToolCall} left - First observation to compare.
     * @param {ToolCall} right - Second observation to compare.
     * @returns {number} Line-number difference.
     */
    (left, right) => left.line - right.line
  );
}

/**
 * Accumulate distinct paths reported across incremental updates.
 * @access private
 * @param {ToolCall} call - Tool observation being assembled.
 * @param {unknown} path - Native path candidate.
 * @returns {void} Adds string paths to the observation in report order.
 */
function addPath(call, path) {
  if (typeof path === 'string' && !call.paths.includes(path)) call.paths.push(path);
}

/**
 * Find the selected model in ACP's configuration option list.
 * @access public
 * @param {unknown} configOptions - The value of the session response's configOptions property.
 * @returns {string|null} Model selection, preferring the standardized model category.
 */
export function modelFromConfigOptions(configOptions) {
  if (!Array.isArray(configOptions)) return null;
  let selected = null;
  let priority = -1;
  for (const option of configOptions) {
    if (option?.type !== 'select' || !nonempty(option.currentValue)) continue;
    if (option.category !== 'model' && option.id !== 'model') continue;
    const rank = option.category === 'model' ? (option.id === 'model' ? 2 : 1) : 0;
    if (rank > priority) {
      selected = option.currentValue;
      priority = rank;
    }
  }
  return selected;
}

/**
 * Read the current model from modern or legacy ACP session results.
 * @access public
 * @param {unknown} result - A decoded session response's result.
 * @returns {string|null} Reported current model, or null if absent.
 */
export function modelFromSessionResult(result) {
  if (!isObject(result)) return null;
  const currentModelId = isObject(result.models) ? result.models.currentModelId : undefined;
  return modelFromConfigOptions(result.configOptions) ?? (nonempty(currentModelId) ? currentModelId : null);
}

/**
 * Distinguish a reported identifier from a blank field.
 * @access private
 * @param {unknown} value - Candidate identifier.
 * @returns {value is string} Whether the value contains a non-whitespace character.
 */
function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}
