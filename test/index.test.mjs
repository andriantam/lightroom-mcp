// Tests for the library index (src/index-db.mjs) against a real SQLite database (node:sqlite).
// Adobe is replaced by an in-memory fake client, so no network or Adobe account is needed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/sqlite.mjs';
import { deleteOwner, indexStatus, searchAssets, summarizeIndex, syncOwner, toRow } from '../src/index-db.mjs';


let db;
before(async () => {
  db = await openDatabase(':memory:');
});
after(() => db?.close());
beforeEach(async () => {
  await db.batch([db.prepare('DELETE FROM assets'), db.prepare('DELETE FROM facets'), db.prepare('DELETE FROM sync_state'), db.prepare('DELETE FROM standard_names'), db.prepare('DELETE FROM name_aliases')]);
});

// An Adobe-shaped asset record.
function asset(id, { lens = 'RF24-105mm F4 L IS USM', model = 'Canon EOS R5', iso = 100, focal = 50, f = 4, shutter = [1, 125], date, updated, country = 'Malaysia', city = 'Seremban' } = {}) {
  return {
    id,
    updated: updated ?? '2022-01-01T00:00:00Z',
    payload: {
      captureDate: date ?? '2022-01-14T07:22:53.00+08:00',
      xmp: { tiff: { Make: 'Canon', Model: model }, exif: { ISOSpeedRatings: iso, FocalLength: [focal, 1], FNumber: [f * 10, 10], ExposureTime: shutter }, aux: { Lens: lens } },
      importSource: { fileName: `${id}.CR3`, originalWidth: 6000, originalHeight: 4000 },
      location: { country, city },
    },
  };
}

// Fake Lightroom client: pages of `pageSize`, honours updatedSince, records every call.
function fakeClient(initial, { pageSize = 2 } = {}) {
  const state = { assets: [...initial], calls: [], failNext: 0 };
  return {
    state,
    async listAssetsPage(_catalogId, { nextUrl, updatedSince } = {}) {
      state.calls.push({ nextUrl, updatedSince });
      if (state.failNext > 0) {
        state.failNext -= 1;
        const err = new Error('Lightroom API returned HTTP 500');
        err.status = 500;
        throw err;
      }
      const all = updatedSince ? state.assets.filter((a) => a.updated > updatedSince) : state.assets;
      const start = nextUrl ? Number(nextUrl.split(':')[1]) : 0;
      const resources = all.slice(start, start + pageSize);
      const more = start + pageSize < all.length;
      return { count: resources.length, resources, next: more ? `cursor:${start + pageSize}` : null };
    },
  };
}

const lensList = (res) => res.assets.map((a) => a.asset_id).sort();

test('initial sync indexes every page and search finds a lens by loose name', async () => {
  const c = fakeClient([
    asset('a1'),
    asset('a2', { lens: 'RF45mm F1.2 STM', focal: 45, f: 1.2, iso: 800 }),
    asset('a3', { lens: 'EF50mm f/1.2L USM', focal: 50, f: 1.2 }),
    asset('a4', { lens: 'RF45mm F1.2 STM', focal: 45, f: 1.2, date: '2023-05-01T10:00:00Z' }),
    asset('a5', { lens: 'EF70-300mm f/4-5.6L IS USM', focal: 200 }),
  ]);
  const r = await syncOwner(db, c, 'owner-A');
  assert.equal(r.complete, true);
  assert.equal(r.indexed, 5);

  const found = await searchAssets(db, 'owner-A', { lens: 'RF 45mm f/1.2' });
  assert.deepEqual(lensList(found), ['a2', 'a4']);
  assert.equal(found.total_matches, 2);
  assert.equal(found.assets[0].asset_id, 'a4', 'newest first by default');
  assert.equal(found.assets[0].shutter, '1/125');

  assert.equal((await searchAssets(db, 'owner-A', { lens: 'no such lens' })).total_matches, 0);
});

test('a big first sync resumes across calls and reports partial results honestly', async () => {
  const c = fakeClient(Array.from({ length: 5 }, (_, i) => asset(`r${i}`)), { pageSize: 2 });
  const one = await syncOwner(db, c, 'owner-A', { maxPages: 1 });
  assert.equal(one.complete, false);
  assert.equal(one.indexed, 2);
  assert.match(one.message, /Results are partial/);

  const two = await syncOwner(db, c, 'owner-A', { maxPages: 1 });
  assert.equal(two.complete, false);
  assert.equal(two.indexed, 4);
  assert.equal(c.state.calls[1].nextUrl, 'cursor:2', 'second call continues from the saved cursor');

  const three = await syncOwner(db, c, 'owner-A', { maxPages: 1 });
  assert.equal(three.complete, true);
  assert.equal(three.indexed, 5);
});

test('after the first sync every call picks up new and changed images (freshness)', async () => {
  const c = fakeClient([asset('f1'), asset('f2')]);
  await syncOwner(db, c, 'owner-A');

  const recent = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  c.state.assets.push(asset('f3', { lens: 'RF45mm F1.2 STM', updated: recent }));
  c.state.assets[0] = asset('f1', { lens: 'RF16mm F2.8 STM', updated: recent }); // edited in Lightroom

  const before = c.state.calls.length;
  const r = await syncOwner(db, c, 'owner-A');
  assert.equal(r.mode, 'incremental');
  assert.equal(r.assets_written, 2, 'only the two changed images are re-read');
  assert.ok(c.state.calls[before].updatedSince, 'asks Adobe only for changes since the high-water mark');

  assert.equal((await searchAssets(db, 'owner-A', { lens: '45mm' })).total_matches, 1);
  assert.equal((await searchAssets(db, 'owner-A', { lens: '16mm' })).total_matches, 1);
  assert.equal((await indexStatus(db, 'owner-A')).indexed, 3);
});

test('incremental passes never delete; a full pass removes images deleted in Lightroom', async () => {
  const c = fakeClient([asset('d1'), asset('d2'), asset('d3')]);
  await syncOwner(db, c, 'owner-A');
  c.state.assets = c.state.assets.filter((a) => a.id !== 'd2'); // deleted in Lightroom

  await syncOwner(db, c, 'owner-A');
  assert.equal((await indexStatus(db, 'owner-A')).indexed, 3, 'incremental cannot see deletions');

  const full = await syncOwner(db, c, 'owner-A', { full: true });
  assert.equal(full.mode, 'full');
  assert.equal(full.complete, true);
  assert.equal(full.indexed, 2);
  assert.deepEqual(lensList(await searchAssets(db, 'owner-A', {})), ['d1', 'd3']);
});

test('an Adobe failure keeps the cursor, keeps the data, and the next call recovers', async () => {
  const c = fakeClient(Array.from({ length: 4 }, (_, i) => asset(`e${i}`)), { pageSize: 2 });
  await syncOwner(db, c, 'owner-A', { maxPages: 1 });

  c.state.failNext = 1;
  const bad = await syncOwner(db, c, 'owner-A', { maxPages: 1 });
  assert.match(bad.warning, /Sync paused/);
  assert.equal(bad.indexed, 2, 'rows already saved are untouched');
  assert.match((await indexStatus(db, 'owner-A')).last_error, /HTTP 500/);

  const ok = await syncOwner(db, c, 'owner-A', { maxPages: 1 });
  assert.equal(ok.complete, true);
  assert.equal(ok.indexed, 4);
  assert.equal((await indexStatus(db, 'owner-A')).last_error, null);
});

test('isolation: one owner never sees another owner\'s rows, even with the same asset id', async () => {
  await syncOwner(db, fakeClient([asset('same', { lens: 'Secret A lens' }), asset('only-a')]), 'owner-A');
  await syncOwner(db, fakeClient([asset('same', { lens: 'Lens of B' }), asset('only-b')]), 'owner-B');

  assert.deepEqual(lensList(await searchAssets(db, 'owner-A', {})), ['only-a', 'same']);
  assert.deepEqual(lensList(await searchAssets(db, 'owner-B', {})), ['only-b', 'same']);
  assert.equal((await searchAssets(db, 'owner-B', { lens: 'Secret A' })).total_matches, 0, 'text filters only resolve inside the owner');
  assert.equal((await searchAssets(db, 'owner-A', { lens: 'Lens of B' })).total_matches, 0);
  const bLenses = (await summarizeIndex(db, 'owner-B', { group: 'lens' })).groups.map((g) => g.value).sort();
  assert.deepEqual(bLenses, ['Lens of B', 'RF24-105mm F4 L IS USM'], 'summary counts only the owner\'s own rows');
  assert.ok(!bLenses.includes('Secret A lens'));
  assert.equal((await searchAssets(db, 'owner-A', { lens: 'Secret A' })).assets[0].lens, 'Secret A lens');

  await deleteOwner(db, 'owner-A');
  assert.equal((await indexStatus(db, 'owner-A')).indexed, 0);
  assert.equal((await indexStatus(db, 'owner-B')).indexed, 2, 'deleting one owner leaves the other intact');
});

test('filters: iso, focal length, aperture, dates, place, paging and order', async () => {
  const c = fakeClient([
    asset('p1', { iso: 100, focal: 24, f: 4, date: '2021-03-01T00:00:00Z', country: 'Japan', city: 'Tokyo' }),
    asset('p2', { iso: 1600, focal: 85, f: 1.8, date: '2022-06-15T00:00:00Z' }),
    asset('p3', { iso: 3200, focal: 105, f: 4, date: '2023-09-30T00:00:00Z' }),
  ]);
  await syncOwner(db, c, 'owner-A');
  const ids = async (f) => lensList(await searchAssets(db, 'owner-A', f));

  assert.deepEqual(await ids({ iso_min: 1000 }), ['p2', 'p3']);
  assert.deepEqual(await ids({ iso_max: 200 }), ['p1']);
  assert.deepEqual(await ids({ focal_min: 80, focal_max: 100 }), ['p2']);
  assert.deepEqual(await ids({ aperture_max: 2 }), ['p2']);
  assert.deepEqual(await ids({ captured_from: '2022-01-01', captured_to: '2022-12-31' }), ['p2']);
  assert.deepEqual(await ids({ city: 'tokyo' }), ['p1']);
  assert.deepEqual(await ids({ country: 'japan' }), ['p1']);
  assert.deepEqual(await ids({ file_name: 'p3' }), ['p3']);

  const page = await searchAssets(db, 'owner-A', { order: 'asc', limit: 1, offset: 1 });
  assert.equal(page.total_matches, 3);
  assert.equal(page.assets[0].asset_id, 'p2');
});

test('LIKE wildcards in a file name filter are treated literally', async () => {
  await syncOwner(db, fakeClient([asset('w1'), asset('w2')]), 'owner-A');
  assert.equal((await searchAssets(db, 'owner-A', { file_name: '%' })).total_matches, 0);
  assert.equal((await searchAssets(db, 'owner-A', { file_name: '_1' })).total_matches, 0);
});

test('summary counts by lens, camera and year', async () => {
  await syncOwner(db, fakeClient([
    asset('s1', { lens: 'RF45mm F1.2 STM' }), asset('s2', { lens: 'RF45mm F1.2 STM' }), asset('s3', { lens: 'RF16mm F2.8 STM', date: '2023-01-01T00:00:00Z' }),
  ]), 'owner-A');
  const lens = await summarizeIndex(db, 'owner-A', { group: 'lens' });
  assert.deepEqual(lens.groups[0], { value: 'RF45mm F1.2 STM', images: 2 });
  assert.equal((await summarizeIndex(db, 'owner-A', { group: 'camera' })).groups[0].value, 'Canon EOS R5');
  assert.deepEqual((await summarizeIndex(db, 'owner-A', { group: 'year' })).groups.map((g) => g.value).sort(), ['2022', '2023']);
  await assert.rejects(() => summarizeIndex(db, 'owner-A', { group: 'drop table' }), /group must be one of/);
});

test('toRow copes with sparse records', () => {
  const row = toRow('o', { id: 'x' }, 'run');
  assert.equal(row.length, 17);
  assert.equal(row[1], 'x');
  assert.equal(row[2], null);
  assert.equal(row[16], 'run');
});
