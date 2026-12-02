// Standardised EXIF names: canonical forms, aliases, and loose-name resolution against a real SQLite database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/sqlite.mjs';
import { addAlias, ensureStandardNames, listStandardNames, searchAssets, syncOwner } from '../src/index-db.mjs';
import { aliasKeys, canonicalCamera, canonicalLens, foldKey } from '../src/standard-names.mjs';

test('lens spellings of the same lens collapse to one canonical name', () => {
  assert.equal(canonicalLens('Canon RF24-105mm F2.8 L IS USM Z').canonical, 'RF24-105mm F2.8 L IS USM Z');
  assert.equal(canonicalLens('Canon EF16-35mm f/4L IS USM').canonical, 'EF16-35mm f/4L IS USM');
  assert.equal(canonicalLens('Canon EF 70-300mm f/4-5.6L IS USM').canonical, 'EF70-300mm f/4-5.6L IS USM');
  assert.equal(
    canonicalLens('iPhone 15 Pro back triple camera 6.765mm f/1.78').canonical,
    canonicalLens('iPhone 15 Pro back camera 6.765mm f/1.78').canonical,
  );
});

test('focal-length-only and junk lens values are merged and flagged, not trusted', () => {
  for (const raw of [' 24.0-105.0mm', '24-105mm']) assert.deepEqual(canonicalLens(raw), { canonical: '24-105mm (no lens name)', status: 'flagged' });
  assert.equal(canonicalLens('150.0-500.0 mm').canonical, canonicalLens('150-500mm').canonical);
  assert.equal(canonicalLens('20.7 mm').canonical, '20.7mm (no lens name)');
  assert.equal(canonicalLens('1-65535mm').status, 'flagged');
  assert.equal(canonicalLens('----').status, 'flagged');
  assert.equal(canonicalLens('RF45mm F1.2 STM').status, 'auto');
});

test('camera names show the brand once, in a consistent form', () => {
  assert.equal(canonicalCamera('Canon', 'Canon EOS R8').canonical, 'Canon EOS R8');
  assert.equal(canonicalCamera('SONY', 'ILCE-7M4').canonical, 'Sony A7 IV (ILCE-7M4)');
  assert.equal(canonicalCamera('DJI', 'FC3682').canonical, 'DJI FC3682'); // code only until its name is known
  assert.equal(canonicalCamera('ONEPLUS', 'A6003').canonical, 'OnePlus 6 (A6003)');
  assert.equal(canonicalCamera('NIKON CORPORATION', 'NIKON Z 6').canonical, 'Nikon Z 6');
  assert.equal(canonicalCamera('Apple', 'iPhone 15 Pro').canonical, 'Apple iPhone 15 Pro');
  assert.equal(canonicalCamera('FUJI PHOTO FILM CO., LTD.', 'SP-3000').canonical, 'Fujifilm SP-3000');
  assert.equal(canonicalCamera('Canon', 'Canon EOS M50m2').canonical, 'Canon EOS M50 Mark II (EOS M50m2)');
});

test('aliases: how people type lenses and cameras', () => {
  const lens = aliasKeys('lens', 'RF45mm F1.2 STM');
  for (const typed of ['Canon 45mm f1.2', '45mm f/1.2', 'RF 45mm f1.2', 'canon rf 45mm f1.2']) assert.ok(lens.has(foldKey(typed)), typed);
  const cam = aliasKeys('model', 'Canon EOS R6 Mark III');
  for (const typed of ['R6 III', 'R6 mk3', 'Canon EOS R6 Mark III']) assert.ok(cam.has(foldKey(typed)), typed);
  // A mapped body is found by its friendly name AND by the raw code, with or without the brand.
  const sony = aliasKeys('model', 'Sony A7 IV (ILCE-7M4)');
  for (const typed of ['a7 IV', 'Sony A7 IV', 'ILCE-7M4', 'SONY ILCE-7M4', 'Sony ILCE-7M4', 'alpha 7 iv']) assert.ok(sony.has(foldKey(typed)), typed);
  const dji = aliasKeys('model', 'DJI FC3682');
  for (const typed of ['FC3682', 'DJI FC3682', 'dji fc-3682']) assert.ok(dji.has(foldKey(typed)), typed);
  assert.ok(aliasKeys('model', 'Canon EOS M50 Mark II (EOS M50m2)').has(foldKey('Canon EOS M50m2')));
  assert.ok(aliasKeys('city', 'Munich').has(foldKey('München')));
});

let db;
before(async () => {
  db = await openDatabase(':memory:');
});
after(() => db?.close());
beforeEach(async () => {
  for (const t of ['assets', 'facets', 'sync_state', 'standard_names', 'name_aliases']) await db.prepare(`DELETE FROM ${t}`).run();
});

const lensAsset = (id, lens, { make = 'Canon', model = 'Canon EOS R8', city = 'Seremban', country = 'Malaysia' } = {}) => ({
  id,
  updated: '2022-01-01T00:00:00Z',
  payload: {
    captureDate: '2022-01-14T07:22:53.00+08:00',
    xmp: { tiff: { Make: make, Model: model }, exif: { ISOSpeedRatings: 100, FocalLength: [50, 1], FNumber: [12, 10], ExposureTime: [1, 125] }, aux: { Lens: lens } },
    importSource: { fileName: `${id}.CR3` },
    location: { country, city },
  },
});

const client = (assets) => ({
  async listAssetsPage() {
    return { count: assets.length, resources: assets, next: null };
  },
});

async function seed() {
  await syncOwner(db, client([
    lensAsset('a', 'RF45mm F1.2 STM'),
    lensAsset('b', 'RF45mm F1.2 STM'),
    lensAsset('c', 'Canon RF24-105mm F2.8 L IS USM Z'),
    lensAsset('d', 'RF24-105mm F2.8 L IS USM Z'),
    lensAsset('e', 'EF50mm f/1.2L USM'),
    lensAsset('f', 'RF50mm F1.2 L USM'),
    lensAsset('g', ' 24.0-105.0mm'),
    lensAsset('i', 'RF16mm F2.8 STM', { make: 'DJI', model: 'FC3682' }),
    lensAsset('h', 'RF70-200mm F2.8 L IS USM', { make: 'SONY', model: 'ILCE-7M4', city: 'Munich', country: "People's Republic of China" }),
  ]), 'o1');
}

test('syncing builds the standardised list, and merged spellings are searched together', async () => {
  await seed();
  const lenses = await listStandardNames(db, 'o1', 'lens');
  const merged = lenses.find((l) => l.canonical === 'RF24-105mm F2.8 L IS USM Z');
  assert.equal(merged.images, 2);
  assert.deepEqual(merged.stored_as.sort(), ['Canon RF24-105mm F2.8 L IS USM Z', 'RF24-105mm F2.8 L IS USM Z']);
  assert.equal(lenses.find((l) => l.canonical === '24-105mm (no lens name)').status, 'flagged');

  const res = await searchAssets(db, 'o1', { lens: 'RF24-105mm F2.8 L IS USM Z' });
  assert.equal(res.total_matches, 2);
  assert.equal(res.resolved[0].match, 'exact');
});

test('"Canon 45mm f1.2" resolves exactly to the one 45mm lens', async () => {
  await seed();
  const res = await searchAssets(db, 'o1', { lens: 'Canon 45mm f1.2' });
  assert.equal(res.total_matches, 2);
  assert.deepEqual(res.resolved[0].names, ['RF45mm F1.2 STM']);
  assert.equal(res.resolved[0].match, 'exact');
});

test('an ambiguous name searches every candidate and reports all of them', async () => {
  await seed();
  const res = await searchAssets(db, 'o1', { lens: '50mm f1.2' });
  assert.equal(res.total_matches, 2);
  assert.deepEqual(res.resolved[0].names.sort(), ['EF50mm f/1.2L USM', 'RF50mm F1.2 L USM']);
});

test('a partial name that also hits an unnamed lens says so', async () => {
  await seed();
  const res = await searchAssets(db, 'o1', { lens: '24-105' });
  assert.equal(res.total_matches, 3);
  assert.equal(res.resolved[0].match, 'partial');
  assert.deepEqual(res.resolved[0].unnamed_or_flagged, ['24-105mm (no lens name)']);
});

test('a lens that does not exist returns nothing and suggests the closest real names', async () => {
  await seed();
  const res = await searchAssets(db, 'o1', { lens: 'Canon 45mm f1.4' });
  assert.equal(res.total_matches, 0);
  assert.equal(res.resolved[0].match, 'none');
  assert.ok(res.resolved[0].did_you_mean.includes('RF45mm F1.2 STM'));
});

test('camera, country and city resolve through their aliases', async () => {
  await seed();
  for (const typed of ['Sony A7 IV', 'SONY ILCE-7M4', 'ILCE-7M4']) assert.equal((await searchAssets(db, 'o1', { camera: typed })).total_matches, 1, typed);
  for (const typed of ['DJI FC3682', 'FC3682']) assert.equal((await searchAssets(db, 'o1', { camera: typed })).total_matches, 1, typed);
  assert.equal((await searchAssets(db, 'o1', { country: 'China' })).total_matches, 1);
  assert.equal((await searchAssets(db, 'o1', { city: 'München' })).total_matches, 1);
});

test('a taught alias works, a confirmed name is never overwritten, and names are rebuilt when missing', async () => {
  await seed();
  await addAlias(db, 'o1', 'lens', 'nifty forty-five', 'RF45mm F1.2 STM');
  assert.equal((await searchAssets(db, 'o1', { lens: 'nifty forty five' })).total_matches, 2);
  await assert.rejects(() => addAlias(db, 'o1', 'lens', 'x', 'No Such Lens'), /No standardised lens/);

  await db.prepare("UPDATE standard_names SET canonical = 'My 45', status = 'confirmed' WHERE owner_id = 'o1' AND raw_value = 'RF45mm F1.2 STM'").run();
  await ensureStandardNames(db, 'o1');
  assert.equal((await db.prepare("SELECT canonical FROM standard_names WHERE owner_id = 'o1' AND raw_value = 'RF45mm F1.2 STM'").first()).canonical, 'My 45');

  await db.prepare('DELETE FROM standard_names').run();
  assert.equal((await searchAssets(db, 'o1', { lens: 'Canon 45mm f1.2' })).total_matches, 2);
});

test('standardised names are per owner', async () => {
  await seed();
  assert.equal((await searchAssets(db, 'someone-else', { lens: '45mm' })).total_matches, 0);
  assert.equal((await listStandardNames(db, 'someone-else', 'lens')).length, 0);
});
