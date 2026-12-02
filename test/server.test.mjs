// End-to-end: the real CLI (bin/lightroom-mcp.mjs) over stdio, with Adobe IMS and the Lightroom API
// replaced by a local mock server. Covers sign-in through the local page, tool calls, the SQLite
// index, and a token refresh after a 401. No Adobe account or network needed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, request } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'lightroom-mcp.mjs');

const ims = [];
const mock = { valid: new Set(['access-1']), issued: 1 };
const asset = (id, lens) => ({
  id,
  updated: '2022-01-01T00:00:00Z',
  payload: { captureDate: '2022-01-14T07:22:53.00+08:00', xmp: { tiff: { Make: 'Canon', Model: 'Canon EOS R5' }, aux: { Lens: lens } }, importSource: { fileName: `${id}.CR3` } },
});

let adobe;
let base;
let home;
let loginPort;
let proc;
let replies;

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

before(async () => {
  adobe = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://mock');
    const json = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (u.pathname === '/ims/token/v3') {
      let body = '';
      for await (const c of req) body += c;
      const form = Object.fromEntries(new URLSearchParams(body));
      ims.push(form);
      if (form.grant_type === 'authorization_code' && form.code !== 'good-code') return json(400, { error: 'invalid_grant' });
      if (form.grant_type === 'refresh_token' && form.refresh_token !== 'refresh-1') return json(400, { error: 'invalid_grant' });
      mock.issued += form.grant_type === 'refresh_token' ? 1 : 0;
      const token = `access-${mock.issued}`;
      mock.valid.add(token);
      return json(200, { access_token: token, refresh_token: 'refresh-1', expires_in: 3600 });
    }
    // Lightroom API: Adobe prefixes JSON with while(1){}
    if (!mock.valid.has(String(req.headers.authorization).replace('Bearer ', '')) || req.headers['x-api-key'] !== 'cid') {
      return res.writeHead(401).end();
    }
    const lr = (body) => res.writeHead(200, { 'content-type': 'application/json' }).end(`while (1) {}\n${JSON.stringify(body)}`);
    if (u.pathname === '/v2/catalog') return lr({ base: `${base}/v2/`, id: 'cat1', type: 'catalog' });
    if (u.pathname === '/v2/catalogs/cat1/assets') return lr({ base: `${base}/v2/catalogs/cat1/`, resources: [asset('img1', 'RF45mm F1.2 STM'), asset('img2', 'RF16mm F2.8 STM')] });
    return res.writeHead(404).end();
  });
  await new Promise((r) => adobe.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${adobe.address().port}`;
  home = mkdtempSync(join(tmpdir(), 'lightroom-mcp-test-'));
  loginPort = await freePort();

  proc = spawn(process.execPath, [BIN], {
    cwd: home,
    env: {
      ...process.env,
      ADOBE_CLIENT_ID: 'cid',
      ADOBE_CLIENT_SECRET: 'csecret',
      ADOBE_REDIRECT_URI: `http://localhost:${loginPort}/callback`,
      IMS_BASE_URL: base,
      LR_BASE_URL: base,
      LIGHTROOM_MCP_HOME: home,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  replies = new Map();
  createInterface({ input: proc.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    replies.get(msg.id)?.(msg);
  });
});

after(async () => {
  proc?.kill();
  await new Promise((r) => adobe.close(r));
  rmSync(home, { recursive: true, force: true });
});

let nextId = 1;
const rpc = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`no reply to ${method}`)), 10_000);
    replies.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
const call = async (name, args = {}) => {
  const { result } = await rpc('tools/call', { name, arguments: args });
  return { error: Boolean(result.isError), text: result.content[0].text, data: result.isError ? null : JSON.parse(result.content[0].text) };
};

test('handshake, tool list, and a clear message before sign-in', async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'lightroom-mcp');
  assert.match(init.result.instructions, /lightroom_connect/);
  proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const names = (await rpc('tools/list')).result.tools.map((t) => t.name);
  for (const n of ['lightroom_connect', 'lightroom_search_assets', 'lightroom_preview', 'lightroom_create_album']) assert.ok(names.includes(n), n);

  const before = await call('lightroom_list_catalogs');
  assert.equal(before.error, true);
  assert.match(before.text, /lightroom_connect/);
});

test('sign in through the local page, then use the tools', async () => {
  const connect = await call('lightroom_connect');
  assert.equal(connect.data.connected, false);
  const page = connect.data.sign_in_url;
  assert.equal(page, `http://localhost:${loginPort}/`);

  // The page only answers requests addressed to localhost (DNS-rebinding guard).
  const local = `http://127.0.0.1:${loginPort}`;
  const spoofed = await new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: loginPort, path: '/', headers: { host: 'evil.example' } }, (res) => resolve(res.statusCode)).on('error', reject).end();
  });
  assert.equal(spoofed, 421);
  assert.match(await (await fetch(`${local}/`)).text(), /Sign in with Adobe/);

  // /login sends the browser to Adobe with our Client ID, redirect URI and a state.
  const go = await fetch(`${local}/login`, { redirect: 'manual' });
  assert.equal(go.status, 302);
  const to = new URL(go.headers.get('location'));
  assert.equal(to.origin + to.pathname, `${base}/ims/authorize/v2`);
  assert.equal(to.searchParams.get('client_id'), 'cid');
  assert.equal(to.searchParams.get('redirect_uri'), `http://localhost:${loginPort}/callback`);
  const state = to.searchParams.get('state');
  assert.ok(state.length >= 20);

  // A callback with the wrong state is refused and exchanges nothing.
  assert.equal((await fetch(`${local}/callback?code=good-code&state=wrong`)).status, 400);
  assert.equal(ims.length, 0);

  // The pasted-address fallback works too (used when an https redirect cannot reach this page).
  const pasted = await fetch(`${local}/paste`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ url: `https://localhost:${loginPort}/callback?code=good-code&state=${state}` }),
  });
  assert.equal(pasted.status, 200);
  assert.match(await pasted.text(), /Lightroom is connected/);
  const exchange = ims.find((f) => f.grant_type === 'authorization_code');
  assert.equal(exchange.client_secret, 'csecret');
  assert.equal(exchange.redirect_uri, `http://localhost:${loginPort}/callback`);

  const tokenFile = join(home, 'tokens.json');
  assert.ok(existsSync(tokenFile));
  if (process.platform !== 'win32') assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(tokenFile, 'utf8')).access_token, 'access-1');

  const status = await call('lightroom_connect');
  assert.deepEqual([status.data.connected, status.data.catalog_id], [true, 'cat1']);

  // First search syncs from Adobe into the local SQLite index.
  const found = await call('lightroom_search_assets', { lens: 'RF 45mm f/1.2', cross_check: false });
  assert.equal(found.error, false, found.text);
  assert.equal(found.data.index.complete, true);
  assert.equal(found.data.total_matches, 1);
  assert.equal(found.data.assets[0].asset_id, 'img1');
  assert.ok(existsSync(join(home, 'library.db')));
});

test('a rejected access token is refreshed once and saved', async () => {
  mock.valid.delete('access-1');
  const cats = await call('lightroom_list_catalogs');
  assert.equal(cats.error, false, cats.text);
  assert.equal(cats.data.id, 'cat1');
  assert.ok(ims.some((f) => f.grant_type === 'refresh_token' && f.client_secret === 'csecret'));
  assert.equal(JSON.parse(readFileSync(join(home, 'tokens.json'), 'utf8')).access_token, 'access-2');
});

test('the server exits when Claude closes the pipe', async () => {
  const exited = new Promise((r) => proc.once('exit', r));
  proc.stdin.end();
  assert.equal(await exited, 0);
});

test('CLI --help and --version', () => {
  const help = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /login\s+Sign in to Adobe/);
  const version = spawnSync(process.execPath, [BIN, '--version'], { encoding: 'utf8' });
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
});

test('CLI init creates a private .env once, and install-skill copies the skill', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lightroom-mcp-cli-'));
  try {
    const env = { ...process.env, LIGHTROOM_MCP_HOME: join(dir, 'home') };
    const first = spawnSync(process.execPath, [BIN, 'init'], { encoding: 'utf8', env, cwd: dir });
    assert.equal(first.status, 0, first.stderr);
    const envFile = join(dir, 'home', '.env');
    assert.match(readFileSync(envFile, 'utf8'), /^ADOBE_CLIENT_ID=$/m);
    if (process.platform !== 'win32') assert.equal(statSync(envFile).mode & 0o777, 0o600);
    const second = spawnSync(process.execPath, [BIN, 'init'], { encoding: 'utf8', env, cwd: dir });
    assert.match(second.stdout, /already exists/);

    const skill = spawnSync(process.execPath, [BIN, 'install-skill', '--dir', join(dir, 'skills')], { encoding: 'utf8', env, cwd: dir });
    assert.equal(skill.status, 0, skill.stderr);
    assert.match(readFileSync(join(dir, 'skills', 'lightroom-search', 'SKILL.md'), 'utf8'), /^name: lightroom-search$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
