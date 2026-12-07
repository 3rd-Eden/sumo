import { createHash } from 'node:crypto';

import { fail, SumoError } from 'sumo/error';
import { normalizeAcp } from 'sumo/transcript';

import { Artifacts } from './base/Artifacts.mjs';

/**
 * Explicit importer for completed ACP captures from any harness.
 * @access public
 * @class
 * @augments {Artifacts<string>}
 */
export class AcpArtifacts extends Artifacts {
  can = { tail: false, import: true };
  transcriptComplete = false;

  /**
   * Bind an importer to the harness that produced the ACP capture.
   * @access public
   * @param {string} harness - Harness identity supplied by the caller.
   */
  constructor(harness) {
    super();
    if (typeof harness !== 'string' || !harness.trim()) {
      throw new SumoError({ name: 'agent-artifacts', method: 'AcpArtifacts', code: 'SUMO_ACP_HARNESS_REQUIRED', message: 'ACP imports require the producing harness id' });
    }
    this.id = harness;
  }

  /**
   * Decode and persist a complete capture through the shared artifact import path.
   * @access public
   * @param {string} text - ACP JSON-RPC capture in JSONL format.
   * @param {import('./base/Artifacts.mjs').ImportContext} ctx - Daemon client and correlated Sumo session id.
   * @returns {Promise<import('./base/schema.mjs').Result>} Import summary or invalid capture diagnostic.
   */
  async import(text, ctx) {
    const capture = createHash('sha256').update(text).digest('hex');
    let events;
    try {
      events = normalizeAcp(text, { harness: this.id, capture });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return fail('SUMO_INVALID_TRANSCRIPT', error.message);
    }
    return this.importEvents(events, ctx, {
      id: JSON.stringify(['acp', this.id, capture]), ext: { protocol: 'acp', capture }
    });
  }
}
