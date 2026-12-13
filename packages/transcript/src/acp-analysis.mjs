/**
 * Shared ACP exchange, turn, model, tool, and usage analysis.
 *
 * @module sumo/transcript/acp-analysis
 */

import { isPlainObject } from 'sumo/util';

/** @typedef {string|number} RpcId */
/** @typedef {{ jsonrpc: '2.0', method?: string, id?: RpcId|null, params?: Record<string, unknown>|unknown[], result?: unknown, error?: unknown } & Record<string, unknown>} Envelope */
/** @typedef {{ line: number, value: Envelope }} AcpEvent */
/** @typedef {{ value: string, source: Record<string, unknown> }} ModelState */
/**
 * @typedef {object} AcpExchange
 * @property {RpcId|null} id
 * @property {string|null} method
 * @property {number|null} requestLine
 * @property {number|null} responseLine
 * @property {number|null} completionLine
 * @property {number[]} lines
 * @property {string|null} [sessionId]
 * @property {Envelope} [request]
 * @property {Envelope} [response]
 * @property {string|null} [direction]
 * @property {unknown} [result]
 * @property {unknown} [error]
 * @property {string} status
 * @property {number[]} [candidateResponseLines]
 * @property {number[]} [candidateRequestLines]
 * @property {boolean} [ambiguityComplete]
 * @property {string|null} [turnId]
 * @property {Record<string, unknown>[]} [candidateResponses]
 */
/**
 * @typedef {object} ToolCall
 * @property {RpcId} id
 * @property {number} line
 * @property {number[]} lines
 * @property {string} [sessionId]
 * @property {'tool_call'|'fs/read_text_file'|'fs/write_text_file'} source
 * @property {string[]} paths
 * @property {unknown} [input]
 * @property {unknown} [output]
 * @property {string} [kind]
 * @property {string} status
 * @property {string} [title]
 * @property {string|null} [turnId]
 * @property {number[]} [ambiguousLines]
 * @property {boolean} [ambiguousTurn]
 * @property {boolean} [missingStart]
 * @property {AcpExchange} [exchange]
 */
/**
 * @typedef {object} AcpTurn
 * @property {string} id
 * @property {string|null} [sessionId]
 * @property {RpcId|null} promptId
 * @property {number} line
 * @property {Envelope} request
 * @property {Envelope|null} response
 * @property {unknown} result
 * @property {unknown} error
 * @property {string} status
 * @property {string|null} stopReason
 * @property {string|null} model
 * @property {Record<string, unknown>|null} modelSource
 * @property {AcpExchange|null} exchange
 * @property {AcpEvent[]} events
 * @property {ToolCall[]} calls
 * @property {Record<string, unknown>[]} usage
 */
/**
 * @typedef {object} AcpAnalysis
 * @property {AcpEvent[]} events
 * @property {AcpExchange[]} exchanges
 * @property {ToolCall[]} calls
 * @property {AcpTurn[]} turns
 * @property {Record<string, unknown>[]} usage
 * @property {Record<string, unknown>|null} handshake
 * @property {boolean} complete
 * @property {boolean} truncated
 * @property {Record<string, unknown>[]} diagnostics
 */

const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed']);
const FILE_METHODS = new Set(['fs/read_text_file', 'fs/write_text_file']);
/** @type {Record<string, string[]>} */
const COUNTERS = {
  inputTokens: ['inputTokens', 'input_tokens', 'prompt_tokens'],
  outputTokens: ['outputTokens', 'output_tokens', 'completion_tokens'],
  cachedReadTokens: ['cachedReadTokens', 'cached_read_tokens', 'cacheReadInputTokens', 'cache_read_input_tokens'],
  cachedWriteTokens: ['cachedWriteTokens', 'cached_write_tokens', 'cacheCreationInputTokens', 'cache_creation_input_tokens'],
  reasoningTokens: ['reasoningTokens', 'reasoning_tokens', 'thoughtTokens', 'thought_tokens'],
  totalTokens: ['totalTokens', 'total_tokens']
};

/**
 * Return the selected model in an ACP configuration option list.
 *
 * @access public
 * @param {unknown} configOptions - The value of the `configOptions` field.
 * @returns {string|null} The selected model, or `null` when the capture does not report one.
 */
export function modelFromConfigOptions(configOptions) {
  if (!Array.isArray(configOptions)) return null;
  /** @type {string|null} */
  let selected = null;
  let priority = -1;
  for (const option of configOptions) {
    if (!isPlainObject(option) || option.type !== 'select' || !nonempty(option.currentValue)) continue;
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
 * Return the selected model from a modern or legacy ACP session result.
 *
 * @access public
 * @param {unknown} result - A decoded session response result.
 * @returns {string|null} The selected model, or `null` when it is absent.
 */
export function modelFromSessionResult(result) {
  if (!isPlainObject(result)) return null;
  const currentModelId = isPlainObject(result.models) ? result.models.currentModelId : undefined;
  return modelFromConfigOptions(result.configOptions) ?? (nonempty(currentModelId) ? currentModelId : null);
}

/**
 * Build direction-aware JSON-RPC request and response observations.
 *
 * @access public
 * @param {Iterable<AcpEvent>} events - Validated envelopes in capture order.
 * @returns {AcpExchange[]} Exchanges, notifications, and unpaired responses.
 */
export function exchangesFromEvents(events) {
  /** @type {AcpExchange[]} */
  const exchanges = [];
  /** @type {Map<string, AcpExchange[]>} */
  const pending = new Map();
  /** @type {Map<string, { requests: AcpExchange[], remaining: number }[]>} */
  const ambiguous = new Map();

  for (const { line, value } of events) {
    if (typeof value.method === 'string') {
      const params = asObject(value.params);
      const hasId = isRpcId(value.id);
      const exchange = {
        id: hasId ? /** @type {RpcId} */ (value.id) : null,
        method: value.method,
        requestLine: line,
        responseLine: null,
        completionLine: null,
        lines: [line],
        sessionId: stringValue(params?.sessionId),
        direction: messageDirection(value),
        request: value,
        status: hasId ? 'pending' : 'notification',
        candidateResponseLines: [],
        candidateResponses: []
      };
      exchanges.push(exchange);
      if (!hasId) continue;
      const key = rpcIdKey(value.id);
      /** @type {AcpExchange[]} */
      const candidates = pending.get(key) ?? [];
      candidates.push(exchange);
      pending.set(key, candidates);
      continue;
    }

    const key = rpcIdKey(value.id);
    const responseDirection = messageDirection(value);
    const groups = ambiguous.get(key) ?? [];
    const matchingGroups = groups.filter((group) => group.requests.some((request) => directionsCanMatch(request.direction ?? null, responseDirection)));
    const candidates = pending.get(key) ?? [];
    const matches = candidates.filter((request) => directionsCanMatch(request.direction ?? null, responseDirection));

    if (matchingGroups.length > 0) {
      const requestGroups = groups.filter((group) => !matchingGroups.includes(group));
      const requests = matchingGroups.flatMap((group) => group.requests);
      const remaining = matchingGroups.reduce((count, group) => count + group.remaining, 0) + matches.length - 1;
      for (const exchange of matches) {
        removePending(pending, key, exchange);
        exchange.status = 'ambiguous';
        requests.push(exchange);
      }
      for (const exchange of requests) {
        if (!directionsCanMatch(exchange.direction ?? null, responseDirection)) continue;
        exchange.status = 'ambiguous';
        (exchange.candidateResponseLines ??= []).push(line);
        (exchange.candidateResponses ??= []).push({ line, value });
      }
      const ambiguityComplete = remaining === 0;
      if (!ambiguityComplete) requestGroups.push({ requests, remaining });
      if (requestGroups.length > 0) ambiguous.set(key, requestGroups);
      else ambiguous.delete(key);
      exchanges.push({
        id: isRpcId(value.id) ? value.id : null,
        method: null,
        requestLine: null,
        responseLine: line,
        completionLine: null,
        lines: [line],
        response: value,
        status: 'ambiguous',
        candidateRequestLines: requests.map((exchange) => /** @type {number} */ (exchange.requestLine)),
        ambiguityComplete
      });
      continue;
    }

    if (matches.length === 1) {
      const exchange = matches[0];
      removePending(pending, key, exchange);
      finishExchange(exchange, line, value);
    } else if (matches.length > 1) {
      for (const exchange of matches) {
        exchange.status = 'ambiguous';
        (exchange.candidateResponseLines ??= []).push(line);
        (exchange.candidateResponses ??= []).push({ line, value });
        removePending(pending, key, exchange);
      }
      const requestGroups = ambiguous.get(key) ?? [];
      requestGroups.push({ requests: matches, remaining: matches.length - 1 });
      ambiguous.set(key, requestGroups);
      exchanges.push({
        id: isRpcId(value.id) ? value.id : null,
        method: null,
        requestLine: null,
        responseLine: line,
        completionLine: null,
        lines: [line],
        response: value,
        status: 'ambiguous',
        candidateRequestLines: matches.map((exchange) => /** @type {number} */ (exchange.requestLine)),
        ambiguityComplete: false
      });
    } else {
      exchanges.push({
        id: isRpcId(value.id) ? value.id : null,
        method: null,
        requestLine: null,
        responseLine: line,
        completionLine: null,
        lines: [line],
        response: value,
        status: 'missing',
        sessionId: sessionIdFromResult(value.result)
      });
    }
  }

  return exchanges;
}

/**
 * Combine tool updates and filesystem exchanges into observations.
 *
 * @access public
 * @param {Iterable<AcpEvent>} events - Validated envelopes in capture order.
 * @returns {ToolCall[]} Full-trace tool observations, including unresolved calls.
 */
export function callsFromEvents(events) {
  const list = [...events];
  const exchanges = exchangesFromEvents(list);
  const builder = new ToolCallBuilder();
  const requests = new Map(exchanges
    .filter((exchange) => typeof exchange.method === 'string' && FILE_METHODS.has(exchange.method) && typeof exchange.requestLine === 'number')
    .map((exchange) => [exchange.requestLine, exchange]));

  for (const event of list) {
    const exchange = requests.get(event.line);
    if (exchange) builder.addFileExchange(exchange, null);
    builder.consumeUpdate(event, null);
  }
  return builder.calls.sort((left, right) => left.line - right.line);
}

/**
 * Read the complete facts that a validated ACP capture provides.
 *
 * @access private
 * @param {Iterable<AcpEvent>} events - Validated envelopes in capture order.
 * @param {{ complete?: boolean, truncated?: boolean, diagnostics?: Record<string, unknown>[] }} [options] - Capture state.
 * @returns {AcpAnalysis} Full-trace and per-turn observations.
 */
export function analyzeAcpEvents(events, { complete = true, truncated = false, diagnostics = [] } = {}) {
  const list = [...events];
  const exchanges = exchangesFromEvents(list);
  /** @type {Map<number, AcpExchange>} */
  const requestAt = new Map();
  /** @type {Map<number, AcpExchange>} */
  const responseAt = new Map();
  /** @type {Map<number, AcpExchange>} */
  const ambiguityCompletionAt = new Map();
  for (const exchange of exchanges) {
    if (typeof exchange.requestLine === 'number') requestAt.set(exchange.requestLine, exchange);
    if (typeof exchange.responseLine === 'number' && exchange.method !== null) responseAt.set(exchange.responseLine, exchange);
    if (exchange.ambiguityComplete && typeof exchange.responseLine === 'number') {
      ambiguityCompletionAt.set(exchange.responseLine, exchange);
    }
  }

  /** @type {AcpTurn[]} */
  const turns = [];
  /** @type {Map<string, AcpTurn>} */
  const turnById = new Map();
  /** @type {Map<string, AcpTurn[]>} */
  const activeBySession = new Map();
  /** @type {Record<string, unknown>[]} */
  const usage = [];
  /** @type {Map<string, ModelState>} */
  const modelState = new Map();
  /** @type {AcpExchange|null} */
  const handshake = exchanges.find((exchange) => exchange.method === 'initialize') ?? null;
  const builder = new ToolCallBuilder();
  /** @type {Record<string, unknown>[]} */
  const outDiagnostics = [...diagnostics];

  for (const event of list) {
    const { line, value } = event;
    const params = asObject(value.params);
    const sessionId = stringValue(params?.sessionId);
    const request = requestAt.get(line);

    const ambiguityCompletion = ambiguityCompletionAt.get(line);
    if (ambiguityCompletion) {
      for (const requestLine of ambiguityCompletion.candidateRequestLines ?? []) {
        const candidate = requestAt.get(requestLine);
        if (candidate?.method !== 'session/prompt' || typeof candidate.turnId !== 'string') continue;
        const turn = turnById.get(candidate.turnId);
        if (turn) removeActiveTurn(activeBySession, turn);
      }
    }

    if (value.method === 'session/prompt') {
      const exchange = request ?? null;
      const turnId = JSON.stringify(['acp-turn', sessionId ?? null, line]);
      /** @type {AcpTurn} */
      const turn = {
        id: turnId,
        sessionId,
        promptId: isRpcId(value.id) ? value.id : null,
        line,
        request: value,
        response: null,
        result: null,
        error: null,
        status: exchange?.status ?? 'missing',
        stopReason: null,
        model: currentModel(modelState, sessionId)?.value ?? null,
        modelSource: currentModel(modelState, sessionId)?.source ?? null,
        exchange,
        events: [event],
        calls: [],
        usage: []
      };
      turns.push(turn);
      turnById.set(turnId, turn);
      if (exchange) exchange.turnId = turnId;
      if (sessionId) {
        const active = activeBySession.get(sessionId) ?? [];
        active.push(turn);
        activeBySession.set(sessionId, active);
      }
      continue;
    }

    const matchedResponse = responseAt.get(line);
    if (matchedResponse) {
      applyModelReply(matchedResponse, modelState);
      const turn = typeof matchedResponse.turnId === 'string' ? turnById.get(matchedResponse.turnId) : null;
      if (turn) {
        turn.events.push(event);
        if (matchedResponse.method === 'session/prompt') {
          turn.response = value;
          turn.result = Object.hasOwn(value, 'result') ? value.result : null;
          turn.error = Object.hasOwn(value, 'error') ? value.error : null;
          turn.status = matchedResponse.status;
          turn.stopReason = stopReason(value.result);
          removeActiveTurn(activeBySession, turn);
          if (matchedResponse.status === 'completed') addPromptUsage(usage, turn, value, line);
        }
      }
    }

    const configUpdate = sessionUpdate(value);
    if (configUpdate?.sessionUpdate === 'config_option_update') {
      const selected = modelFromConfigOptions(configUpdate.configOptions);
      const candidate = selected ?? modelIdentifier(configUpdate);
      if (sessionId && candidate) modelState.set(sessionId, { value: candidate, source: { type: 'config_option_update', line } });
    }

    if (request && typeof request.method === 'string' && FILE_METHODS.has(request.method)) {
      const { turn, ambiguous } = scopeActiveTurn(activeBySession, request.sessionId ?? null, line, outDiagnostics);
      request.turnId = turn?.id ?? null;
      const call = builder.addFileExchange(request, turn?.id ?? null);
      if (ambiguous) call.ambiguousTurn = true;
      if (turn) {
        turn.events.push(event);
      }
      continue;
    }

    if (value.method === 'session/update') {
      const update = configUpdate;
      if (update?.sessionUpdate === 'usage_update') {
        const { turn, ambiguous } = scopeActiveTurn(activeBySession, sessionId, line, outDiagnostics);
        if (turn) turn.events.push(event);
        addUsageUpdate(usage, turn, params, update, sessionId, line, ambiguous);
        continue;
      }
      if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
        const owner = builder.consumeUpdate(event, () => scopeActiveTurn(activeBySession, sessionId, line, outDiagnostics));
        if (owner?.turnId) turnById.get(owner.turnId)?.events.push(event);
        continue;
      }
    }

    if (matchedResponse && typeof matchedResponse.turnId === 'string') {
      const turn = turnById.get(matchedResponse.turnId);
      if (turn && !turn.events.some((item) => item.line === line)) turn.events.push(event);
      if (matchedResponse.method === 'session/prompt' && turn) removeActiveTurn(activeBySession, turn);
      continue;
    }

    if (value.method !== undefined && sessionId) {
      const { turn } = scopeActiveTurn(activeBySession, sessionId, line, outDiagnostics);
      if (turn) {
        const exchange = requestAt.get(line);
        if (exchange) exchange.turnId = turn.id;
        turn.events.push(event);
      }
      continue;
    }

    if (value.method === undefined && sessionId) {
      const { turn } = scopeActiveTurn(activeBySession, sessionId, line, outDiagnostics);
      if (turn) turn.events.push(event);
    }
  }

  for (const call of builder.calls) {
    if (typeof call.turnId === 'string') turnById.get(call.turnId)?.calls.push(call);
    if (call.status === 'ambiguous') {
      outDiagnostics.push({ code: 'AMBIGUOUS_TOOL_CALL', line: call.line, sessionId: call.sessionId, toolCallId: call.id, lines: call.ambiguousLines ?? [] });
    }
  }

  for (const exchange of exchanges) {
    if (exchange.status === 'ambiguous') {
      outDiagnostics.push({
        code: 'AMBIGUOUS_EXCHANGE',
        id: exchange.id,
        method: exchange.method,
        requestLine: exchange.requestLine,
        candidateResponseLines: exchange.candidateResponseLines
      });
    } else if (exchange.status === 'pending') {
      outDiagnostics.push({ code: 'PENDING_EXCHANGE', id: exchange.id, method: exchange.method, requestLine: exchange.requestLine });
    } else if (exchange.status === 'missing') {
      outDiagnostics.push({ code: 'MISSING_REQUEST', id: exchange.id, responseLine: exchange.responseLine });
    }
  }
  if (truncated) outDiagnostics.push({ code: 'TRUNCATED_TAIL' });
  if (!complete) outDiagnostics.push({ code: 'INCOMPLETE_CAPTURE' });

  return {
    events: list,
    exchanges,
    calls: builder.calls.sort((left, right) => left.line - right.line),
    turns,
    usage,
    handshake: handshake ? {
      status: handshake.status,
      requestLine: handshake.requestLine,
      responseLine: handshake.responseLine,
      protocolVersion: asObject(handshake.response?.result)?.protocolVersion ?? null,
      request: handshake.request,
      response: handshake.response,
      error: handshake.error
    } : null,
    complete,
    truncated,
    diagnostics: outDiagnostics
  };
}

/**
 * Keep ACP tool updates and file exchanges in full-trace call records.
 *
 * @class
 * @access private
 */
class ToolCallBuilder {
  /**
   * Start an empty tool-call ledger.
   *
   * @access private
   */
  constructor() {
    /** @type {ToolCall[]} */
    this.calls = [];
    /** @type {Map<string, ToolCall[]>} */
    this.active = new Map();
    /** @type {Map<string, ToolCall>} */
    this.latest = new Map();
  }

  /**
   * Add one filesystem request observation.
   *
   * @access private
   * @param {AcpExchange} exchange - The matched or unresolved request.
   * @param {string|null} turnId - The prompt that owned the request.
   * @returns {ToolCall} The new observation.
   */
  addFileExchange(exchange, turnId) {
    const params = asObject(exchange.request?.params);
    /** @type {ToolCall} */
    const call = {
      id: /** @type {RpcId} */ (exchange.id),
      line: /** @type {number} */ (exchange.requestLine),
      lines: [...exchange.lines],
      sessionId: exchange.sessionId ?? undefined,
      source: /** @type {'fs/read_text_file'|'fs/write_text_file'} */ (exchange.method),
      paths: [],
      input: params,
      kind: exchange.method === 'fs/read_text_file' ? 'read' : 'edit',
      status: exchange.status,
      turnId,
      exchange
    };
    addPath(call, params?.path);
    if (Object.hasOwn(exchange, 'result')) call.output = exchange.result;
    else if (Object.hasOwn(exchange, 'error')) call.output = exchange.error;
    this.calls.push(call);
    return call;
  }

  /**
   * A call starts at its first update. Later lines add status, paths, and output to that call.
   *
   * @access private
   * @param {AcpEvent} event - The ACP envelope that contains a tool-call update.
   * @param {(() => { turn: AcpTurn|null, ambiguous: boolean })|null} getTurn - Resolve the active prompt.
   * @returns {{ call?: ToolCall, turnId: string|null, ambiguous: boolean }|null} The affected call scope.
   */
  consumeUpdate(event, getTurn) {
    const params = asObject(event.value.params);
    const update = asObject(params?.update);
    if (!update || typeof update.sessionUpdate !== 'string'
      || !['tool_call', 'tool_call_update'].includes(update.sessionUpdate) || !isRpcId(update.toolCallId)) return null;
    const sessionId = stringValue(params?.sessionId);
    const key = JSON.stringify([sessionId ?? null, rpcIdKey(update.toolCallId)]);
    const active = this.active.get(key) ?? [];

    if (update.sessionUpdate === 'tool_call') {
      const scope = getTurn?.() ?? { turn: null, ambiguous: false };
      /** @type {ToolCall} */
      const call = {
        id: update.toolCallId,
        line: event.line,
        lines: [event.line],
        sessionId: sessionId ?? undefined,
        source: 'tool_call',
        paths: [],
        status: 'pending',
        turnId: active.length === 0 ? (scope.turn?.id ?? null) : null,
        ambiguousTurn: scope.ambiguous,
        ambiguousLines: []
      };
      if (active.length > 0) {
        call.status = 'ambiguous';
        (call.ambiguousLines ??= []).push(event.line);
        for (const previous of active) {
          previous.status = 'ambiguous';
          (previous.ambiguousLines ??= []).push(event.line);
        }
      }
      applyToolUpdate(call, update, event.line);
      this.calls.push(call);
      this.latest.set(key, call);
      this.active.set(key, TERMINAL_TOOL_STATUSES.has(call.status) ? active : [...active, call]);
      return { call, turnId: call.turnId ?? null, ambiguous: active.length > 0 || Boolean(call.ambiguousTurn) };
    }

    if (active.length > 1) {
      for (const call of active) (call.ambiguousLines ??= []).push(event.line);
      return { turnId: null, ambiguous: true };
    }

    let call = active[0] ?? this.latest.get(key);
    if (!call) {
      const scope = getTurn?.() ?? { turn: null, ambiguous: false };
      /** @type {ToolCall} */
      call = {
        id: update.toolCallId,
        line: event.line,
        lines: [],
        sessionId: sessionId ?? undefined,
        source: 'tool_call',
        paths: [],
        status: 'pending',
        missingStart: true,
        turnId: scope.turn?.id ?? null,
        ambiguousTurn: scope.ambiguous,
        ambiguousLines: []
      };
      this.calls.push(call);
      this.latest.set(key, call);
      this.active.set(key, [call]);
    }
    applyToolUpdate(call, update, event.line);
    const nextActive = this.active.get(key) ?? [];
    if (TERMINAL_TOOL_STATUSES.has(call.status)) this.active.set(key, nextActive.filter((candidate) => candidate !== call));
    return { call, turnId: call.turnId ?? null, ambiguous: Boolean(call.ambiguousTurn) };
  }
}

/**
 * Keep each tool call's first line and add later status, path, input, and output fields.
 *
 * @access private
 * @param {ToolCall} call - The assembled tool observation.
 * @param {Record<string, unknown>} update - The native ACP update.
 * @param {number} line - The physical source line.
 * @returns {void} Updates the call with fields from this line.
 */
function applyToolUpdate(call, update, line) {
  if (!call.lines.includes(line)) call.lines.push(line);
  if (typeof update.kind === 'string') call.kind = update.kind;
  if (typeof update.title === 'string') call.title = update.title;
  if (typeof update.status === 'string' && call.status !== 'ambiguous') call.status = update.status;
  if (update.rawInput !== undefined) call.input = update.rawInput;
  if (update.rawOutput !== undefined) call.output = update.rawOutput;
  else if (update.content !== undefined) call.output = update.content;
  for (const location of Array.isArray(update.locations) ? update.locations : []) {
    if (isPlainObject(location)) addPath(call, location.path);
  }
  const input = asObject(update.rawInput);
  addPath(call, input?.path);
  addPath(call, input?.file_path);
}

/**
 * Store the context sample and each nested token report as separate observations.
 *
 * @access private
 * @param {Record<string, unknown>[]} output - Full-trace observations.
 * @param {AcpTurn|null} turn - The prompt that owns the report.
 * @param {Record<string, unknown>|null} params - The update parameters.
 * @param {Record<string, unknown>} update - The usage update body.
 * @param {string|null} sessionId - The native session id.
 * @param {number} line - The source line.
 * @param {boolean} ambiguousTurn - Whether multiple prompts could own this report.
 * @returns {void} Appends each report to the full trace and its owning turn.
 */
function addUsageUpdate(output, turn, params, update, sessionId, line, ambiguousTurn) {
  addUsageObservation(output, turn, update, {
    line, sessionId, source: 'session/update.params.update', kind: 'usage_update', cumulative: 'cumulative', ambiguousTurn
  });
  /** @type {[string, unknown][]} */
  const nested = [
    ['session/update.params.update._meta.usage', asObject(update._meta)?.usage],
    ['session/update.params.update.usage', update.usage],
    ['session/update.params._meta.usage', asObject(params?._meta)?.usage]
  ];
  for (const [source, value] of nested) {
    if (value !== undefined) addUsageObservation(output, turn, value, { line, sessionId, source, kind: 'usage_update', cumulative: 'unknown', ambiguousTurn });
  }
}

/**
 * Keep standard and metadata usage values from a successful prompt reply.
 *
 * @access private
 * @param {Record<string, unknown>[]} output - Full-trace observations.
 * @param {AcpTurn} turn - The completed prompt turn.
 * @param {Envelope} response - The prompt response envelope.
 * @param {number} line - The response line.
 * @returns {void} Appends the two usage sources as separate observations.
 */
function addPromptUsage(output, turn, response, line) {
  const result = asObject(response.result);
  /** @type {[string, unknown][]} */
  const sources = /** @type {[string, unknown][]} */ ([
    ['session/prompt.result.usage', result?.usage],
    ['session/prompt.result._meta.usage', asObject(result?._meta)?.usage]
  ]);
  for (const [source, value] of sources) {
    if (value !== undefined) addUsageObservation(output, turn, value, {
      line, sessionId: turn.sessionId ?? null, source, kind: 'prompt_result', cumulative: 'delta', ambiguousTurn: false
    });
  }
}

/**
 * Keep one usage report with its source line, source path, and reported values.
 *
 * @access private
 * @param {Record<string, unknown>[]} output - Full-trace observations.
 * @param {AcpTurn|null} turn - The prompt that owns the report.
 * @param {unknown} raw - The reported usage value.
 * @param {{ line: number, sessionId: string|null, source: string, kind: string, cumulative: 'cumulative'|'delta'|'unknown', ambiguousTurn: boolean }} details - Source details.
 * @returns {void} Stores the raw report beside its field states.
 */
function addUsageObservation(output, turn, raw, { line, sessionId, source, kind, cumulative, ambiguousTurn }) {
  const value = asObject(raw);
  const observation = {
    line,
    sessionId,
    turnId: turn?.id ?? null,
    ambiguousTurn,
    source,
    kind,
    cumulative: cumulativeValue(value, cumulative),
    raw,
    counters: Object.fromEntries(Object.entries(COUNTERS).map(([name, aliases]) => [name, numberField(value, aliases)])),
    context: {
      used: numberField(value, ['used', 'contextUsed', 'context_used', 'contextWindowUsedTokens', 'context_window_used_tokens']),
      size: numberField(value, ['size', 'contextSize', 'context_size', 'contextCapacity', 'context_capacity', 'contextWindowSize', 'context_window_size'])
    },
    models: modelUsageField(value),
    tools: toolUsageField(value),
    costs: costField(value)
  };
  output.push(observation);
  if (turn) turn.usage.push(observation);
}

/**
 * Read one nonnegative integer field without confusing zero with a missing value.
 *
 * @access private
 * @param {Record<string, unknown>|null} value - The reported object.
 * @param {string[]} aliases - Accepted names for the field.
 * @returns {Record<string, unknown>} The field state and its value when present.
 */
function numberField(value, aliases) {
  if (!value) return { state: 'missing' };
  const field = aliases.find((alias) => Object.hasOwn(value, alias));
  if (!field) return { state: 'missing' };
  const number = value[field];
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0
    ? { state: 'valid', value: number, field }
    : { state: 'invalid', value: number, field };
}

/**
 * Read per-model token counts.
 *
 * @access private
 * @param {Record<string, unknown>|null} value - The reported usage object.
 * @returns {Record<string, unknown>} Per-model field states.
 */
function modelUsageField(value) {
  if (!value) return { state: 'missing', value: {} };
  const field = ['modelUsage', 'model_usage'].find((name) => Object.hasOwn(value, name));
  if (!field) return { state: 'missing', value: {} };
  const source = value[field];
  if (!isPlainObject(source)) return { state: 'invalid', value: source, field };
  /** @type {Record<string, Record<string, unknown>>} */
  const models = {};
  for (const [model, usage] of Object.entries(source)) {
    models[model] = Object.fromEntries(Object.entries(COUNTERS).map(([name, aliases]) => [name, numberField(asObject(usage), aliases)]));
  }
  return { state: 'valid', value: models, field };
}

/**
 * Read reported tool counts.
 *
 * @access private
 * @param {Record<string, unknown>|null} value - The reported usage object.
 * @returns {Record<string, unknown>} Tool count field states.
 */
function toolUsageField(value) {
  if (!value) return { state: 'missing', value: {} };
  const field = ['toolUses', 'tool_uses', 'toolUseCount', 'tool_use_count'].find((name) => Object.hasOwn(value, name));
  if (!field) return { state: 'missing', value: {} };
  const source = value[field];
  if (typeof source === 'number' && Number.isSafeInteger(source) && source >= 0) return { state: 'valid', value: source, field };
  if (isPlainObject(source)) {
    return {
      state: 'valid', field,
      value: Object.fromEntries(Object.entries(source).map(([name, count]) => [name, numericStatus(count)]))
    };
  }
  return { state: 'invalid', value: source, field };
}

/**
 * Read reported costs without adding values or currencies.
 *
 * @access private
 * @param {Record<string, unknown>|null} value - The reported usage object.
 * @returns {Record<string, unknown>} Cost observations.
 */
function costField(value) {
  if (!value) return { state: 'missing', items: [] };
  /** @type {Record<string, unknown>[]} */
  const items = [];
  /** @type {string[]} */
  const direct = ['cost', 'costs', 'costUsd', 'cost_usd', 'costAmount', 'cost_amount'];
  for (const field of direct) {
    if (!Object.hasOwn(value, field)) continue;
    const raw = value[field];
    if (field === 'costs' && isPlainObject(raw)) {
      for (const [currency, amount] of Object.entries(raw)) items.push(costItem(amount, currency, field));
    } else if (field === 'costUsd' || field === 'cost_usd') {
      items.push(costItem(raw, 'USD', field));
    } else if (field === 'costAmount' || field === 'cost_amount') {
      items.push(costItem(raw, value.costCurrency ?? value.cost_currency ?? value.currency, field));
    } else if (isPlainObject(raw)) {
      items.push(costItem(raw.amount, raw.currency, field));
    } else {
      items.push(costItem(raw, value.costCurrency ?? value.cost_currency ?? value.currency, field));
    }
  }
  if (items.length === 0) return { state: 'missing', items };
  return { state: 'valid', items };
}

/**
 * Build one cost observation.
 *
 * @access private
 * @param {unknown} amount - The reported amount.
 * @param {unknown} currency - The reported currency.
 * @param {string} field - The source field name.
 * @returns {Record<string, unknown>} The amount and currency state.
 */
function costItem(amount, currency, field) {
  const validCurrency = typeof currency === 'string' && currency.trim().length > 0;
  return {
    currency: validCurrency ? currency : { state: 'invalid', value: currency },
    amount: typeof amount === 'number' && Number.isFinite(amount) && amount >= 0
      ? { state: 'valid', value: amount, field }
      : { state: 'invalid', value: amount, field }
  };
}

/**
 * Check one numeric usage value.
 *
 * @access private
 * @param {unknown} value - The reported value.
 * @returns {Record<string, unknown>} The value state.
 */
function numericStatus(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? { state: 'valid', value }
    : { state: 'invalid', value };
}

/**
 * Read an explicit cumulative or delta marker.
 *
 * @access private
 * @param {Record<string, unknown>|null} value - The reported usage object.
 * @param {'cumulative'|'delta'|'unknown'} fallback - Meaning from the protocol source.
 * @returns {'cumulative'|'delta'|'unknown'} The known usage meaning.
 */
function cumulativeValue(value, fallback) {
  if (!value) return fallback;
  if (typeof value.cumulative === 'boolean') return value.cumulative ? 'cumulative' : 'delta';
  if (typeof value.isCumulative === 'boolean') return value.isCumulative ? 'cumulative' : 'delta';
  if (typeof value.delta === 'boolean') return value.delta ? 'delta' : 'cumulative';
  return fallback;
}

/**
 * Only a successful session reply can change the model stored for that session.
 *
 * @access private
 * @param {AcpExchange} exchange - The completed request.
 * @param {Map<string, ModelState>} state - Current model state by session.
 * @returns {void} Updates the session model only when the reply succeeded.
 */
function applyModelReply(exchange, state) {
  if (exchange.status !== 'completed') return;
  const method = exchange.method;
  if (!method) return;
  const params = asObject(exchange.request?.params);
  const result = exchange.result;
  let model = null;
  let sourceType = method;
  if (['session/new', 'session/load', 'session/resume'].includes(method)) {
    model = modelFromSessionResult(result)
      ?? modelFromConfigOptions(params?.configOptions)
      ?? modelIdentifier(params);
  } else if (method === 'session/set_model') {
    model = modelIdentifier(result) ?? modelIdentifier(params);
  } else if (method === 'session/set_config_option') {
    model = modelFromSessionResult(result)
      ?? (params?.configId === 'model' ? nonempty(params.value) ? params.value : null : null);
  }
  if (model) {
    const sessionId = exchange.sessionId ?? stringValue(params?.sessionId);
    if (sessionId) state.set(sessionId, { value: model, source: { type: sourceType, line: exchange.responseLine } });
  }
}

/**
 * Find the one prompt that can own an observation.
 *
 * @access private
 * @param {Map<string, AcpTurn[]>} activeBySession - Active turns by session id.
 * @param {string|null} sessionId - The observation's session id.
 * @param {number} line - The observation's source line.
 * @param {Record<string, unknown>[]} diagnostics - Diagnostics to update.
 * @returns {{ turn: AcpTurn|null, ambiguous: boolean }} The prompt scope.
 */
function scopeActiveTurn(activeBySession, sessionId, line, diagnostics) {
  if (!sessionId) return { turn: null, ambiguous: false };
  const active = activeBySession.get(sessionId) ?? [];
  if (active.length === 1) return { turn: active[0], ambiguous: false };
  if (active.length > 1) {
    diagnostics.push({ code: 'AMBIGUOUS_TURN_SCOPE', line, sessionId });
    return { turn: null, ambiguous: true };
  }
  return { turn: null, ambiguous: false };
}

/**
 * Stop assigning later updates to a prompt after its response is matched.
 *
 * @access private
 * @param {Map<string, AcpTurn[]>} activeBySession - Active turns by session id.
 * @param {AcpTurn|null} turn - The completed turn.
 * @returns {void} Removes the turn from its session's active prompt list.
 */
function removeActiveTurn(activeBySession, turn) {
  if (!turn?.sessionId) return;
  const active = activeBySession.get(turn.sessionId) ?? [];
  const next = active.filter((candidate) => candidate !== turn);
  if (next.length > 0) activeBySession.set(turn.sessionId, next);
  else activeBySession.delete(turn.sessionId);
}

/**
 * Store a matched response and its result or error on the request.
 *
 * @access private
 * @param {AcpExchange} exchange - The request observation.
 * @param {number} line - The response line.
 * @param {Envelope} response - The response envelope.
 * @returns {void} Adds the response and completion line to the exchange.
 */
function finishExchange(exchange, line, response) {
  exchange.responseLine = line;
  exchange.completionLine = line;
  exchange.lines.push(line);
  exchange.response = response;
  exchange.status = Object.hasOwn(response, 'error') ? 'failed' : 'completed';
  if (Object.hasOwn(response, 'result')) exchange.result = response.result;
  if (Object.hasOwn(response, 'error')) exchange.error = response.error;
  exchange.sessionId ??= sessionIdFromResult(response.result);
}

/**
 * Keep the other requests with this id open for later matching.
 *
 * @access private
 * @param {Map<string, AcpExchange[]>} pending - Pending requests by typed id.
 * @param {string} key - The typed id key.
 * @param {AcpExchange} exchange - The request to remove.
 * @returns {void} Removes the request and deletes an empty id list.
 */
function removePending(pending, key, exchange) {
  const candidates = pending.get(key) ?? [];
  const remaining = candidates.filter((candidate) => candidate !== exchange);
  if (remaining.length > 0) pending.set(key, remaining);
  else pending.delete(key);
}

/**
 * Check whether two reported directions can describe one exchange.
 *
 * @access private
 * @param {string|null} requestDirection - Direction on the request.
 * @param {string|null} responseDirection - Direction on the response.
 * @returns {boolean} Whether the directions can match.
 */
function directionsCanMatch(requestDirection, responseDirection) {
  if (!requestDirection || !responseDirection) return true;
  const request = directionKind(requestDirection);
  const response = directionKind(responseDirection);
  if (!request || !response) return true;
  const requestIsFlow = request === 'in' || request === 'out';
  const responseIsFlow = response === 'in' || response === 'out';
  if (requestIsFlow && responseIsFlow) return (request === 'in' ? 'out' : 'in') === response;
  if (requestIsFlow || responseIsFlow) return true;
  return request !== response;
}

/**
 * Normalize a supported direction label.
 *
 * @access private
 * @param {string} value - A direction label from the capture.
 * @returns {'in'|'out'|'client'|'agent'|null} The normalized direction.
 */
function directionKind(value) {
  const direction = value.trim().toLowerCase().replaceAll('_', '-');
  if (['incoming', 'in', 'from-agent', 'from-server'].includes(direction)) return 'in';
  if (['outgoing', 'out', 'to-agent', 'to-server'].includes(direction)) return 'out';
  if (['client', 'from-client'].includes(direction)) return 'client';
  if (['agent', 'server', 'from-agent-peer'].includes(direction)) return 'agent';
  return null;
}

/**
 * Read direction metadata from a JSON-RPC envelope.
 *
 * @access private
 * @param {Envelope} value - The message envelope.
 * @returns {string|null} The reported direction.
 */
function messageDirection(value) {
  const params = asObject(value.params);
  const candidates = [
    value.direction,
    asObject(value._meta)?.direction,
    asObject(value.meta)?.direction,
    params?.direction,
    asObject(params?._meta)?.direction,
    asObject(params?.meta)?.direction
  ];
  const direction = candidates.find((candidate) => typeof candidate === 'string' && candidate.trim());
  return typeof direction === 'string' ? direction : null;
}

/**
 * Return the session update body when the message contains one.
 *
 * @access private
 * @param {Envelope} value - The JSON-RPC envelope.
 * @returns {Record<string, unknown>|null} The update body.
 */
function sessionUpdate(value) {
  const params = asObject(value.params);
  return asObject(params?.update);
}

/**
 * Read the current model for one session.
 *
 * @access private
 * @param {Map<string, ModelState>} state - Model state by session id.
 * @param {string|null} sessionId - The native session id.
 * @returns {ModelState|null} The current model and source.
 */
function currentModel(state, sessionId) {
  return sessionId ? state.get(sessionId) ?? null : null;
}

/**
 * Read a direct model id from an object.
 *
 * @access private
 * @param {unknown} value - A session result or request parameter object.
 * @returns {string|null} The reported model id.
 */
function modelIdentifier(value) {
  const object = asObject(value);
  if (!object) return null;
  const candidate = object.currentModelId ?? object.modelId ?? object.model;
  return nonempty(candidate) ? candidate : null;
}

/**
 * Read a prompt stop reason.
 *
 * @access private
 * @param {unknown} result - A prompt result.
 * @returns {string|null} The reported stop reason.
 */
function stopReason(result) {
  return stringValue(asObject(result)?.stopReason);
}

/**
 * Read a session id from a response result.
 *
 * @access private
 * @param {unknown} result - A JSON-RPC result.
 * @returns {string|null} The reported session id.
 */
function sessionIdFromResult(result) {
  return stringValue(asObject(result)?.sessionId);
}

/**
 * Make a key that keeps number and string ids separate.
 *
 * @access private
 * @param {unknown} value - A decoded JSON-RPC id.
 * @returns {string} The typed id key.
 */
function rpcIdKey(value) {
  return `${typeof value}:${JSON.stringify(value)}`;
}

/**
 * Check whether a value is a usable JSON-RPC id.
 *
 * @access private
 * @param {unknown} value - A decoded JSON-RPC id.
 * @returns {value is RpcId} Whether the id is a string or finite number.
 */
function isRpcId(value) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * Narrow a decoded value to a plain object.
 *
 * @access private
 * @param {unknown} value - A decoded value.
 * @returns {Record<string, unknown>|null} The object or `null`.
 */
function asObject(value) {
  return isPlainObject(value) ? value : null;
}

/**
 * Read a string value without coercion.
 *
 * @access private
 * @param {unknown} value - A decoded value.
 * @returns {string|null} The string or `null`.
 */
function stringValue(value) {
  return typeof value === 'string' ? value : null;
}

/**
 * Check for a nonblank string.
 *
 * @access private
 * @param {unknown} value - A decoded value.
 * @returns {value is string} Whether the value is a nonblank string.
 */
function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Keep each reported file path once and in the order the agent reports it.
 *
 * @access private
 * @param {ToolCall} call - The tool observation.
 * @param {unknown} path - A path candidate.
 * @returns {void} Adds a path when the call does not already contain it.
 */
function addPath(call, path) {
  if (typeof path === 'string' && !call.paths.includes(path)) call.paths.push(path);
}
