import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureAutomation, isInside, resolveParent } from '../src/automation.mjs';
import { LightroomClient } from '../src/lightroom-client.mjs';

const mk = (impl) => new LightroomClient({ baseUrl: 'https://lr.test' }, { getAuth: async () => ({ clientId: 'key1', accessToken: 'tok' }), fetchImpl: impl });

test('createAlbum PUTs a project album with a dashless uuid and the api key as serviceId', async () => {
  const calls = [];
  const c = mk(async (url, init) => { calls.push([String(url), init]); return new Response('', { status: 201 }); });
  const r = await c.createAlbum('cat1', 'Shortlist');
  assert.match(r.album_id, /^[0-9a-f]{32}$/);
  const [url, init] = calls[0];
  assert.equal(url, `https://lr.test/v2/catalogs/cat1/albums/${r.album_id}`);
  assert.equal(init.method, 'PUT');
  assert.equal(init.headers['content-type'], 'application/json');
  const body = JSON.parse(init.body);
  assert.equal(body.subtype, 'project');
  assert.equal(body.serviceId, 'key1');
  assert.equal(body.payload.name, 'Shortlist');
  assert.equal(body.payload.publishInfo.version, 3);
});

test('addAssetsToAlbum batches by 50 and reports a failed batch without losing the rest', async () => {
  const ids = Array.from({ length: 120 }, (_, i) => i.toString(16).padStart(32, '0'));
  let n = 0;
  const c = mk(async (url, init) => {
    n += 1;
    assert.equal(init.method, 'PUT');
    return n === 2 ? new Response('dup', { status: 403 }) : new Response('', { status: 201 });
  });
  const r = await c.addAssetsToAlbum('cat1', 'a'.repeat(32), ids);
  assert.equal(n, 3);
  assert.equal(r.added.length, 70);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].asset_ids.length, 50);
  assert.equal(r.failed[0].status, 403);
});

test('folders are project_set and albums can name a parent', async () => {
  const bodies = [];
  const c = mk(async (_u, init) => { bodies.push(JSON.parse(init.body)); return new Response('', { status: 201 }); });
  const f = await c.createAlbum('cat1', 'Folder', { folder: true });
  await c.createAlbum('cat1', 'Album', { parentId: f.album_id });
  assert.equal(bodies[0].subtype, 'project_set');
  assert.equal(bodies[1].subtype, 'project');
  assert.equal(bodies[1].payload.parent.id, f.album_id);
});

const F = (id, name, parent) => ({ id, payload: { name, ...(parent ? { parent: { id: parent } } : {}) } });
const fake = (folders) => ({ created: [], listAlbumsOfSubtype: async () => folders, createAlbum: async function (_c, name, o) { this.created.push([name, o]); return { album_id: 'n'.repeat(32) }; } });

test('Automation is reused when present, created when missing, and only top-level counts', async () => {
  const have = fake([F('x', 'Automation', 'other'), F('r', 'Automation')]);
  assert.equal((await ensureAutomation(have, 'c')).id, 'r');
  assert.equal(have.created.length, 0);
  const none = fake([]);
  const r = await ensureAutomation(none, 'c');
  assert.equal(r.created, true);
  assert.deepEqual(none.created[0], ['Automation', { folder: true }]);
});

test('resolveParent defaults to Automation and refuses folders outside it', async () => {
  const c = fake([F('r', 'Automation'), F('p', 'Proj', 'r'), F('mine', 'Holidays')]);
  assert.equal((await resolveParent(c, 'c', null)).parentId, 'r');
  assert.equal((await resolveParent(c, 'c', 'p')).parentId, 'p');
  await assert.rejects(resolveParent(c, 'c', 'mine'), /not inside the "Automation"/);
  assert.equal(isInside('r', 'a1', [F('r', 'Automation'), F('p', 'P', 'r'), F('a1', 'Alb', 'p')]), true);
});
