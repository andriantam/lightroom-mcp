// Cross-check: the index compared with live Adobe data.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/sqlite.mjs';
import { syncOwner } from '../src/index-db.mjs';
import { crossCheck, spreadSample } from '../src/cross-check.mjs';

let db;
before(async () => {
  db = await openDatabase(':memory:');
});
after(() => db?.close());
beforeEach(async () => {
  for (const t of ['assets', 'facets', 'sync_state', 'standard_names', 'name_aliases']) await db.prepare(`DELETE FROM ${t}`).run();
});

const asset = (id, lens = 'RF45mm F1.2 STM') => ({
  id,
  updated: '2022-01-01T00:00:00Z',
  payload: {
    captureDate: '2022-01-14T07:22:53.00+08:00',
    xmp: { tiff: { Make: 'Canon', Model: 'Canon EOS R8' }, exif: { ISOSpeedRatings: 100, FocalLength: [45, 1], FNumber: [12, 10], ExposureTime: [1, 125] }, aux: { Lens: lens } },
    importSource: { fileName: `${id}.CR3` },
    location: { country: 'Malaysia', city: 'Seremban' },
  },
});

// Fake Adobe: `live` is what Adobe says right now, `changed` is what it reports as updated since the baseline.
function adobe(live, { changed = [] } = {}) {
  return {
    async listAssetsPage(_id, opts = {}) {
      const resources = opts.updatedSince ? changed : live;
      return { count: resources.length, resources, next: null };
    },
    async getAsset(_cat, id) {
      const a = live.find((x) => x.id === id);
      if (!a) throw Object.assign(new Error('HTTP 404'), { status: 404 });
      return a;
    },
  };
}

const ids = ['a', 'b', 'c', 'd'];
const library = () => ids.map((i) => asset(i));
async function synced() {
  await syncOwner(db, adobe(library()), 'o1');
}

test('spreadSample picks first, middle and last, not just the newest', () => {
  assert.deepEqual(spreadSample(['1', '2', '3', '4', '5'], 3), ['1', '3', '5']);
  assert.deepEqual(spreadSample(['1', '2'], 5), ['1', '2']);
  assert.deepEqual(spreadSample([], 3), []);
});

test('index and Adobe agree', async () => {
  await synced();
  const r = await crossCheck(db, adobe(library()), 'o1', ids, { sample: 3 });
  assert.equal(r.status, 'agree');
  assert.ok(r.spot_check.every((s) => s.result === 'match'));
  assert.equal(r.freshness.adobe_changes_not_yet_indexed, 0);
});

test('a field that changed in Adobe is reported with both values', async () => {
  await synced();
  const live = library();
  live[0] = asset('a', 'RF50mm F1.8 STM');
  const r = await crossCheck(db, adobe(live), 'o1', ['a'], { sample: 1 });
  assert.equal(r.status, 'disagree');
  assert.deepEqual(r.spot_check[0].differences, [{ field: 'lens', index: 'RF45mm F1.2 STM', adobe: 'RF50mm F1.8 STM' }]);
});

test('an image deleted in Lightroom is reported as missing in Adobe', async () => {
  await synced();
  const r = await crossCheck(db, adobe(library().filter((a) => a.id !== 'b')), 'o1', ['b'], { sample: 1 });
  assert.equal(r.status, 'disagree');
  assert.equal(r.spot_check[0].result, 'missing_in_adobe');
});

test('changes in Adobe the index has not picked up are counted', async () => {
  await synced();
  const r = await crossCheck(db, adobe(library(), { changed: [asset('x'), asset('y')] }), 'o1', ids, { sample: 2 });
  assert.equal(r.status, 'disagree');
  assert.equal(r.freshness.adobe_changes_not_yet_indexed, 2);
});

test('before the first sync finishes the freshness check says it cannot run', async () => {
  const r = await crossCheck(db, adobe(library()), 'o1', [], { sample: 3 });
  assert.equal(r.status, 'partly_checked');
  assert.equal(r.freshness.checked, false);
});

test('an Adobe failure during the spot-check is reported, not hidden', async () => {
  await synced();
  const broken = { ...adobe(library()), async getAsset() { throw Object.assign(new Error('HTTP 500'), { status: 500 }); } };
  const r = await crossCheck(db, broken, 'o1', ['a'], { sample: 1 });
  assert.equal(r.status, 'partly_checked');
  assert.equal(r.spot_check[0].result, 'could_not_check');
});
