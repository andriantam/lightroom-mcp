// Settings: .env parsing, precedence (real environment wins), and the MCPB manifest staying in sync.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, loadEnvFiles, parseEnv } from '../src/config.mjs';
import { manifest } from '../scripts/sync-manifest.mjs';
import { TOOLS } from '../src/tools.mjs';

test('parseEnv handles quotes, comments, export and blank values', () => {
  const env = parseEnv('# comment\nA=1\nexport B="two words"\nC=\'x#y\'\nD=plain # trailing\nE=\nnot a line\n');
  assert.deepEqual(env, { A: '1', B: 'two words', C: 'x#y', D: 'plain', E: '' });
});

test('a .env file fills unset values but never overrides the real environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lrmcp-env-'));
  try {
    const file = join(dir, 'custom.env');
    writeFileSync(file, 'LRMCP_T_SET=from-file\nLRMCP_T_EMPTY=from-file\nLRMCP_T_NEW=from-file\n');
    const env = { LRMCP_T_SET: 'from-env', LRMCP_T_EMPTY: '' };
    const loaded = loadEnvFiles(env, { envFile: file, cwd: dir });
    assert.ok(loaded.includes(file));
    assert.deepEqual([env.LRMCP_T_SET, env.LRMCP_T_EMPTY, env.LRMCP_T_NEW], ['from-env', 'from-file', 'from-file']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config defaults: localhost redirect on 8787, data under LIGHTROOM_MCP_HOME', () => {
  const cfg = loadConfig({ ADOBE_CLIENT_ID: ' abc ', LIGHTROOM_MCP_HOME: '/tmp/lrmcp-x' });
  assert.equal(cfg.clientId, 'abc');
  assert.equal(cfg.clientSecret, null);
  assert.equal(cfg.redirectUri, 'http://localhost:8787/callback');
  assert.equal(cfg.loginPort, 8787);
  assert.equal(cfg.tokenFile, join(resolve('/tmp/lrmcp-x'), 'tokens.json'));
  assert.equal(cfg.dbFile, join(resolve('/tmp/lrmcp-x'), 'library.db'));
  assert.throws(() => loadConfig({ ADOBE_REDIRECT_URI: 'nope' }), /not a valid URL/);
});

test('manifest.json matches the code (run `npm run manifest` if this fails)', () => {
  const onDisk = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(onDisk, JSON.parse(JSON.stringify(manifest)));
  assert.deepEqual(onDisk.tools.map((t) => t.name), TOOLS.map((t) => t.name));
});
