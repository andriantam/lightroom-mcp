// Library structure: folders vs albums, app-made vs API-made, nesting, and paging across subtypes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildStructure, drawTree, findNodes, loadAllAlbums, summarize, toNode } from '../src/structure.mjs';

const rec = (id, subtype, name, parent, extra = {}) => ({
  id,
  type: 'album',
  subtype,
  created: '2026-01-01T00:00:00Z',
  links: subtype.endsWith('_set') ? { self: { href: `albums/${id}` } } : { self: { href: `albums/${id}` }, '/rels/album_assets': { href: `albums/${id}/assets` } },
  payload: { name, ...(parent ? { parent: { id: parent } } : {}) },
  ...extra,
});

const records = [
  rec('f1', 'collection_set', '01. Autoshow'),
  rec('f2', 'collection_set', '2025', 'f1'),
  rec('a1', 'collection', 'KL Motor Show', 'f2'),
  rec('a2', 'collection', 'Loose album'),
  rec('p1', 'project_set', 'Automation', null, { serviceId: 'key1' }),
  rec('p2', 'project_set', '45mm shortlist', 'p1', { serviceId: 'key1' }),
  rec('p3', 'project', 'Best 30', 'p2', { serviceId: 'key1' }),
  rec('a3', 'collection', 'Orphan', 'gone'),
];

test('folders and albums are told apart by subtype, and API-made by project*', () => {
  assert.equal(toNode(records[0]).kind, 'folder');
  assert.equal(toNode(records[2]).kind, 'album');
  assert.equal(toNode(records[4]).made_by, 'api');
  assert.equal(toNode(records[4]).service_id, 'key1');
  assert.equal(toNode(records[0]).made_by, 'app');
  assert.equal(toNode(records[0]).has_album_assets_link, false);
  assert.equal(toNode(records[2]).has_album_assets_link, true);
});

test('the Automation folder is found with its full path and parent', () => {
  const s = buildStructure(records);
  const [m] = findNodes(s, 'automation');
  assert.equal(m.kind, 'folder');
  assert.equal(m.subtype, 'project_set');
  assert.equal(m.parent_id, null);
  assert.equal(m.path, 'Automation');
  assert.equal(findNodes(s, 'best 30')[0].path, 'Automation / 45mm shortlist / Best 30');
});

test('the tree nests folders, counts contents, and flags a missing parent', () => {
  const s = buildStructure(records);
  const lines = drawTree(s, { includeAlbums: true });
  assert.ok(lines.some((l) => l.startsWith('[F] 01. Autoshow (1 albums, 1 sub-folders)')));
  assert.ok(lines.some((l) => l.startsWith('  [F] 2025 (1 albums, 0 sub-folders)')));
  assert.ok(lines.some((l) => l.startsWith('    [A] KL Motor Show')));
  assert.ok(lines.some((l) => l.startsWith('[F] api Automation')));
  assert.ok(lines.some((l) => l.includes('[A] Orphan') && l.includes('!parent missing')));
  assert.equal(drawTree(s).some((l) => l.includes('[A]')), false, 'folders only by default');
  assert.ok(drawTree(s, { rootId: 'p1', includeAlbums: true }).every((l) => !l.includes('Autoshow')));
  assert.throws(() => drawTree(s, { rootId: 'nope' }), /No folder/);
});

test('summary counts by subtype', () => {
  assert.deepEqual(summarize(buildStructure(records)), {
    folders: 4,
    albums: 4,
    by_subtype: { collection_set: 2, collection: 3, project_set: 2, project: 1 },
    top_level: 4,
    orphans: 1,
  });
});

test('loadAllAlbums asks for all four subtypes and reports one that fails', async () => {
  const asked = [];
  const client = {
    async listAlbumsOfSubtype(_c, s) {
      asked.push(s);
      if (s === 'project') throw new Error('HTTP 403');
      return records.filter((r) => r.subtype === s);
    },
  };
  const r = await loadAllAlbums(client, 'cat');
  assert.deepEqual(asked.sort(), ['collection', 'collection_set', 'project', 'project_set']);
  assert.equal(r.fetched.project, 'failed: HTTP 403');
  assert.equal(r.fetched.collection_set, 2);
  assert.equal(r.records.length, 7);
});
