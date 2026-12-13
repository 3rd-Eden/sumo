/** Tests the public MCP configuration reconciliation contract. */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { inspect, reconcile } from 'sumo/mcp-config';

const server = {
  name: 'ux-guardrails',
  entry: { type: 'http', url: 'https://guardrails.example/mcp' },
  matches(entry) {
    return entry?.url === 'https://guardrails.example/mcp';
  }
};

/** Creates an isolated config path for one reconciliation scenario. */
function config(name) {
  return join(mkdtempSync(join(tmpdir(), 'sumo-mcp-config-')), name);
}

test('reconciles recognized aliases without changing foreign JSON servers', /** Validates a reversible, idempotent JSON repair. */ () => {
  const path = config('.mcp.json');
  writeFileSync(path, JSON.stringify({ mcpServers: { old: server.entry, foreign: { command: 'other' } } }));

  const repaired = reconcile({ path, root: 'mcpServers', server });
  const parsed = JSON.parse(readFileSync(path, 'utf8'));

  assert.equal(repaired.changed, true);
  assert.equal(inspect({ path, root: 'mcpServers', server }).status, 'healthy');
  assert.deepEqual(parsed.mcpServers.foreign, { command: 'other' });
  assert.equal(reconcile({ path, root: 'mcpServers', server }).changed, false);
  assert.ok(repaired.backup);
});

test('refuses collisions and malformed configuration without overwriting either', /** Preserves user-managed unsafe configs. */ () => {
  const collision = config('.mcp.json');
  writeFileSync(collision, JSON.stringify({ mcpServers: { 'ux-guardrails': { command: 'unrelated' } } }));
  assert.equal(reconcile({ path: collision, root: 'mcpServers', server }).status, 'collision');

  const malformed = config('.mcp.json');
  writeFileSync(malformed, '{');
  assert.equal(reconcile({ path: malformed, root: 'mcpServers', server }).ok, false);
  assert.equal(readFileSync(malformed, 'utf8'), '{');

  const unreadable = config('directory.json');
  mkdirSync(unreadable);
  const unreadableResult = inspect({ path: unreadable, root: 'mcpServers', server });
  assert.equal(unreadableResult.code, 'SUMO_CONFIG_READ');
  assert.match(unreadableResult.reason, /could not read .*directory/);
});

test('reconciles TOML MCP configuration through its declared root', /** Verifies Codex-style TOML support. */ () => {
  const path = config('config.toml');
  const repaired = reconcile({ path, root: 'mcp_servers', server });
  assert.equal(repaired.status, 'healthy');
  assert.match(readFileSync(path, 'utf8'), /\[mcp_servers\.ux-guardrails\]/);
});

test('inspection distinguishes missing, drifted, duplicate, and key-order-only entries', () => {
  const missing = config('.mcp.json');
  assert.equal(inspect({ path: missing, root: 'mcpServers', server }).status, 'missing');
  const created = reconcile({ path: missing, root: 'mcpServers', server, backup: false });
  assert.equal(created.changed, true);
  assert.equal(created.backup, undefined);

  const reordered = config('.mcp.json');
  writeFileSync(reordered, JSON.stringify({ mcpServers: { 'ux-guardrails': { url: server.entry.url, type: 'http' } } }));
  assert.equal(inspect({ path: reordered, root: 'mcpServers', server }).status, 'healthy');

  const drift = config('.mcp.json');
  writeFileSync(drift, JSON.stringify({ mcpServers: { legacy: server.entry } }));
  assert.equal(inspect({ path: drift, root: 'mcpServers', server }).status, 'drift');
  const repaired = reconcile({ path: drift, root: 'mcpServers', server, backup: false });
  assert.equal(repaired.changed, true);
  assert.deepEqual(JSON.parse(readFileSync(drift, 'utf8')).mcpServers, { 'ux-guardrails': server.entry });

  const duplicate = config('.mcp.json');
  writeFileSync(duplicate, JSON.stringify({ mcpServers: { 'ux-guardrails': server.entry, legacy: server.entry } }));
  assert.equal(inspect({ path: duplicate, root: 'mcpServers', server }).status, 'duplicate');
  const collapsed = reconcile({ path: duplicate, root: 'mcpServers', server });
  assert.equal(collapsed.status, 'healthy');
  assert.ok(collapsed.backup);
});

test('inspection reports invalid roots, scalar files, and empty JSON or TOML files', () => {
  const invalidRoot = config('.mcp.json');
  writeFileSync(invalidRoot, JSON.stringify({ mcpServers: [] }));
  assert.equal(inspect({ path: invalidRoot, root: 'mcpServers', server }).code, 'SUMO_CONFIG_INVALID');

  const scalar = config('scalar.json');
  writeFileSync(scalar, '[]');
  assert.equal(inspect({ path: scalar, root: 'mcpServers', server }).code, 'SUMO_CONFIG_INVALID');

  const emptyJson = config('empty.json');
  writeFileSync(emptyJson, ' \n ');
  assert.equal(inspect({ path: emptyJson, root: 'mcpServers', server }).status, 'missing');

  const emptyToml = config('empty.toml');
  writeFileSync(emptyToml, ' \n ');
  assert.equal(inspect({ path: emptyToml, root: 'mcp_servers', server }).status, 'missing');
});
