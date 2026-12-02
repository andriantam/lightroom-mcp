// Preview tool: returns pictures with labels, never stores anything, and fails per image.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/sqlite.mjs';
import { previewContent } from '../src/preview.mjs';

let db;
before(async () => {
  db = await openDatabase(':memory:');
  await db.prepare("INSERT INTO assets (owner_id, asset_id, file_name, captured_at, lens, model, aperture, iso, seen_run) VALUES ('o1', ?, 'IMG_1.JPG', '2026-01-01T00:00:00Z', 'RF45mm F1.2 STM', 'Canon EOS R6', 1.2, 800, 'r')").bind('a'.repeat(32)).run();
});
after(() => db?.close());

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const client = (impl) => ({ downloadRendition: impl });

test('returns a label then the picture as base64 image content', async () => {
  const seen = [];
  const out = await previewContent(db, client(async (owner, id, size) => { seen.push([owner, id, size]); return { contentType: 'image/jpeg; charset=x', bytes: Buffer.from([255, 216, 255, 0]) }; }), 'o1', [A], '640');
  assert.deepEqual(seen, [['o1', A, '640']]);
  assert.equal(out.length, 2);
  assert.match(out[0].text, /IMG_1\.JPG .*RF45mm F1\.2 STM .*f\/1\.2 .*ISO 800/);
  assert.deepEqual(out[1], { type: 'image', data: Buffer.from([255, 216, 255, 0]).toString('base64'), mimeType: 'image/jpeg' });
});

test('one failing or oversized image does not spoil the others', async () => {
  const out = await previewContent(db, client(async (_o, id) => {
    if (id === B) throw new Error('HTTP 404');
    return { contentType: 'image/jpeg', bytes: Buffer.from([1, 2, 3]) };
  }), 'o1', [A, B]);
  assert.equal(out.filter((c) => c.type === 'image').length, 1);
  assert.ok(out.some((c) => c.type === 'text' && /Could not fetch the preview from Adobe: HTTP 404/.test(c.text)));

  const big = await previewContent(db, client(async () => ({ contentType: 'image/jpeg', bytes: Buffer.alloc(3_000_000) })), 'o1', [A]);
  assert.equal(big.filter((c) => c.type === 'image').length, 0);
  assert.match(big[0].text, /Too large/);
});

test('bad input is rejected before anything is fetched', async () => {
  let calls = 0;
  const c = client(async () => { calls += 1; return { contentType: 'image/jpeg', bytes: Buffer.from([1]) }; });
  await assert.rejects(() => previewContent(db, c, 'o1', []), /asset_ids/);
  await assert.rejects(() => previewContent(db, c, 'o1', ['x'.repeat(5)]), /Not valid asset ids/);
  await assert.rejects(() => previewContent(db, c, 'o1', [A], '9999'), /size must be/);
  await assert.rejects(() => previewContent(db, c, 'o1', Array.from({ length: 5 }, (_, i) => String(i).repeat(32))), /At most 4/);
  assert.equal(calls, 0);
});
