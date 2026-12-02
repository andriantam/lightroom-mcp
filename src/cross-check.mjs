// Cross-check: compares what the local index says against what Adobe says right now.
//
// Two checks, both against live Adobe data:
//  1. Spot-check: a few of the returned images are fetched from Adobe and compared field by field
//     (camera, lens, settings, place, capture time). It also catches images deleted in Lightroom.
//  2. Freshness: asks Adobe for anything changed since the index last looked, and reports how many
//     changes the index has not absorbed yet.
// Adobe's API has no "how many images do I have" call, so a total is not compared here. A full sync
// (lightroom_sync full=true) re-reads everything and is the way to reconcile totals.

import { toRow } from './index-db.mjs';

const FIELDS = ['captured_at', 'make', 'model', 'lens', 'focal_mm', 'aperture', 'shutter_s', 'iso', 'country', 'city'];
// Positions of those fields in the row toRow() returns.
const COLS = ['owner_id', 'asset_id', 'captured_at', 'updated_at', 'file_name', 'make', 'model', 'lens', 'focal_mm', 'aperture', 'shutter_s', 'iso', 'width', 'height', 'country', 'city', 'seen_run'];

const same = (a, b) => {
  if (a == null && b == null) return true;
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(a));
  return a === b;
};

// Evenly spread picks (first, middle, last, ...) so the sample is not just the newest few images.
export function spreadSample(ids, n) {
  if (ids.length <= n) return [...ids];
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(ids[Math.round((i * (ids.length - 1)) / (n - 1 || 1))]);
  return [...new Set(out)];
}

async function spotCheck(db, client, ownerId, ids) {
  return Promise.all(
    ids.map(async (id) => {
      const mine = await db.prepare('SELECT * FROM assets WHERE owner_id = ? AND asset_id = ?').bind(ownerId, id).first();
      let adobe;
      try {
        adobe = await client.getAsset(ownerId, id);
      } catch (err) {
        if (err.status === 404 || err.status === 410) return { asset_id: id, result: 'missing_in_adobe' };
        return { asset_id: id, result: 'could_not_check', reason: err.message };
      }
      const theirs = Object.fromEntries(toRow(ownerId, { id, ...adobe }, '').map((v, i) => [COLS[i], v]));
      const diffs = FIELDS.filter((f) => !same(mine?.[f], theirs[f])).map((f) => ({ field: f, index: mine?.[f] ?? null, adobe: theirs[f] ?? null }));
      return diffs.length ? { asset_id: id, result: 'differs', differences: diffs } : { asset_id: id, result: 'match' };
    }),
  );
}

async function freshness(db, client, ownerId) {
  const st = await db.prepare('SELECT status, high_water, last_checked_at FROM sync_state WHERE owner_id = ?').bind(ownerId).first();
  if (!st) return { checked: false, reason: 'The index has not started syncing.' };
  if (!st.high_water) return { checked: false, reason: 'The first sync is not finished, so there is no baseline to compare with.' };
  try {
    const page = await client.listAssetsPage(ownerId, { limit: 500, updatedSince: st.high_water });
    return {
      checked: true,
      index_last_checked_at: st.last_checked_at,
      adobe_changes_not_yet_indexed: page.count,
      more_than_that: Boolean(page.next),
    };
  } catch (err) {
    return { checked: false, reason: err.message };
  }
}

export async function crossCheck(db, client, ownerId, assetIds, { sample = 3 } = {}) {
  const ids = spreadSample(assetIds, Math.max(1, Math.min(sample, 10)));
  const [spots, fresh] = await Promise.all([ids.length ? spotCheck(db, client, ownerId, ids) : [], freshness(db, client, ownerId)]);

  const bad = spots.filter((s) => s.result === 'differs' || s.result === 'missing_in_adobe');
  const unchecked = spots.filter((s) => s.result === 'could_not_check');
  const stale = fresh.checked && fresh.adobe_changes_not_yet_indexed > 0;
  const status = bad.length || stale ? 'disagree' : unchecked.length || !fresh.checked ? 'partly_checked' : 'agree';

  return {
    status,
    summary:
      status === 'agree'
        ? `Checked ${spots.length} of the returned images against Adobe and they match. Adobe reports no changes the index has missed.`
        : status === 'disagree'
          ? `${bad.length} of ${spots.length} checked images disagree with Adobe${stale ? `, and Adobe has ${fresh.adobe_changes_not_yet_indexed}${fresh.more_than_that ? '+' : ''} changes the index has not picked up yet` : ''}. Trust Adobe for those, and run lightroom_sync (full=true if images were deleted).`
          : 'Only part of the cross-check could run. See details.',
    scope: 'Spot-check of a sample of the returned images, not every match. Adobe gives no library total to compare.',
    spot_check: spots,
    freshness: fresh,
  };
}
