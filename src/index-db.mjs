// Library index: sync from Adobe, and search/summary over the synced rows. Written against the
// Cloudflare D1 API; locally that API is provided over node:sqlite by src/sqlite.mjs.
//
// Rules this file keeps:
//  - Every query is scoped by `ownerId`, which the caller takes from the signed-in user's own Adobe
//    catalog (never from a tool argument). One owner can never read another owner's rows.
//  - Rows and the sync cursor are written in ONE D1 batch, so an interrupted sync never loses its
//    place or leaves a cursor ahead of the data.
//  - Syncs are resumable and idempotent (upserts), so a retried or repeated page is harmless.
//  - Only metadata is stored. No photos, previews or develop settings.

import { aliasKeys, canonicalName, foldKey, similarity } from './standard-names.mjs';

const ROWS_PER_STATEMENT = 5; // 17 bound values per row, D1 allows 100 per statement
const OVERLAP_MS = 120_000; // re-read the last two minutes on each incremental pass so no change is missed
const FULL_RECONCILE_MS = 7 * 24 * 3600 * 1000; // Adobe does not report deletions, so re-walk weekly
const DEFAULT_PAGE_BUDGET = 6; // pages (500 assets each) per call; keeps one request within limits
const DEFAULT_TIME_BUDGET_MS = 20_000;
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

const isoSeconds = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- asset -> compact row ----------

const ratio = (v) => (Array.isArray(v) && v.length === 2 && v[1] ? v[0] / v[1] : typeof v === 'number' ? v : null);
const num = (v) => (Number.isFinite(v) ? v : null);

function toUtc(s) {
  const t = Date.parse(s ?? '');
  return Number.isNaN(t) ? null : isoSeconds(t);
}

export function toRow(ownerId, asset, runId) {
  const p = asset.payload ?? {};
  const xmp = p.xmp ?? {};
  const exif = xmp.exif ?? {};
  const iso = Array.isArray(exif.ISOSpeedRatings) ? exif.ISOSpeedRatings[0] : exif.ISOSpeedRatings;
  return [
    ownerId,
    asset.id,
    toUtc(p.captureDate ?? exif.DateTimeOriginal),
    asset.updated ?? null,
    p.importSource?.fileName ?? null,
    xmp.tiff?.Make ?? null,
    xmp.tiff?.Model ?? null,
    xmp.aux?.Lens ?? null,
    num(ratio(exif.FocalLength)),
    num(ratio(exif.FNumber)),
    num(ratio(exif.ExposureTime)),
    num(typeof iso === 'number' ? iso : null),
    num(p.importSource?.originalWidth ?? null),
    num(p.importSource?.originalHeight ?? null),
    p.location?.country ?? null,
    p.location?.city ?? null,
    runId,
  ];
}

const COLS =
  'owner_id, asset_id, captured_at, updated_at, file_name, make, model, lens, focal_mm, aperture, shutter_s, iso, width, height, country, city, seen_run';
const UPDATE_SET = COLS.split(', ')
  .filter((c) => c !== 'owner_id' && c !== 'asset_id')
  .map((c) => `${c}=excluded.${c}`)
  .join(', ');
const ROW_PLACEHOLDERS = `(${new Array(17).fill('?').join(',')})`;

function upsertStatements(db, rows) {
  const out = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
    const chunk = rows.slice(i, i + ROWS_PER_STATEMENT);
    out.push(
      db
        .prepare(
          `INSERT INTO assets (${COLS}) VALUES ${chunk.map(() => ROW_PLACEHOLDERS).join(',')} ON CONFLICT(owner_id, asset_id) DO UPDATE SET ${UPDATE_SET}`,
        )
        .bind(...chunk.flat()),
    );
  }
  return out;
}

function facetStatements(db, ownerId, rows) {
  const seen = new Set();
  const out = [];
  const kinds = [['lens', 7], ['model', 6], ['country', 14], ['city', 15]];
  for (const row of rows) {
    for (const [kind, idx] of kinds) {
      const value = row[idx];
      if (!value) continue;
      const key = `${kind}\u0000${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(db.prepare('INSERT OR IGNORE INTO facets (owner_id, kind, value) VALUES (?,?,?)').bind(ownerId, kind, value));
    }
  }
  return out;
}

// ---------- sync state ----------

async function getState(db, ownerId) {
  return db.prepare('SELECT * FROM sync_state WHERE owner_id = ?').bind(ownerId).first();
}

const stateStatement = (db, s) =>
  db
    .prepare(
      `INSERT INTO sync_state (owner_id, status, mode, next_url, since, run_id, run_started_at, high_water, rows_synced, last_full_at, last_checked_at, last_error, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(owner_id) DO UPDATE SET status=excluded.status, mode=excluded.mode, next_url=excluded.next_url, since=excluded.since,
         run_id=excluded.run_id, run_started_at=excluded.run_started_at, high_water=excluded.high_water, rows_synced=excluded.rows_synced,
         last_full_at=excluded.last_full_at, last_checked_at=excluded.last_checked_at, last_error=excluded.last_error, updated_at=excluded.updated_at`,
    )
    .bind(
      s.owner_id, s.status, s.mode, s.next_url ?? null, s.since ?? null, s.run_id, s.run_started_at, s.high_water ?? null,
      s.rows_synced ?? 0, s.last_full_at ?? null, s.last_checked_at ?? null, s.last_error ?? null, s.updated_at,
    );

async function countRows(db, ownerId) {
  return (await db.prepare('SELECT COUNT(*) AS n FROM assets WHERE owner_id = ?').bind(ownerId).first())?.n ?? 0;
}

// ---------- sync ----------

async function fetchPageWithRetry(client, ownerId, opts) {
  let wait = 1000;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await client.listAssetsPage(ownerId, opts);
    } catch (err) {
      if (attempt >= 2 || !RETRY_STATUSES.has(err.status)) throw err;
      await sleep(wait);
      wait *= 2;
    }
  }
}

// Advances the owner's index. Safe to call on every request:
//  - first ever call starts a full sync and resumes it on later calls until complete;
//  - once complete, each call does an incremental pass (assets updated since the high-water mark);
//  - a full re-walk happens weekly (or on `full: true`) to remove assets deleted in Lightroom.
export async function syncOwner(db, client, ownerId, opts = {}) {
  const maxPages = opts.maxPages ?? DEFAULT_PAGE_BUDGET;
  const deadline = Date.now() + (opts.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();

  let st = await getState(db, ownerId);
  const startFull = (prev) => ({
    owner_id: ownerId, status: 'syncing', mode: 'full', next_url: null, since: null, run_id: crypto.randomUUID(),
    run_started_at: now, high_water: prev?.high_water ?? null, rows_synced: 0, last_full_at: prev?.last_full_at ?? null,
    last_checked_at: prev?.last_checked_at ?? null, last_error: null, updated_at: now,
  });

  if (!st) {
    st = startFull(null);
  } else if (st.status === 'complete') {
    const fullDue = opts.full || !st.last_full_at || nowMs - Date.parse(st.last_full_at) > FULL_RECONCILE_MS;
    st = fullDue
      ? startFull(st)
      : { ...st, status: 'syncing', mode: 'incremental', next_url: null, since: st.high_water, run_id: crypto.randomUUID(), run_started_at: now, rows_synced: 0, last_error: null, updated_at: now };
  } else if (opts.full && st.mode !== 'full') {
    st = startFull(st);
  }

  let pages = 0;
  let upserted = 0;
  let warning = null;

  try {
    while (pages < maxPages && Date.now() < deadline) {
      const page = await fetchPageWithRetry(client, ownerId, {
        limit: 500,
        nextUrl: st.next_url,
        updatedSince: st.mode === 'incremental' && !st.next_url ? st.since : null,
      });
      const rows = page.resources.map((a) => toRow(ownerId, a, st.run_id));
      const finished = !page.next;
      const stamp = new Date().toISOString();
      const next = { ...st, rows_synced: (st.rows_synced ?? 0) + rows.length, last_checked_at: stamp, updated_at: stamp, last_error: null };
      const statements = [...upsertStatements(db, rows), ...facetStatements(db, ownerId, rows)];

      if (finished) {
        if (st.mode === 'full') {
          // Anything this full pass did not see no longer exists in Lightroom.
          statements.push(db.prepare('DELETE FROM assets WHERE owner_id = ? AND seen_run != ?').bind(ownerId, st.run_id));
          next.last_full_at = stamp;
        }
        next.status = 'complete';
        next.next_url = null;
        next.high_water = isoSeconds(Date.parse(st.run_started_at) - OVERLAP_MS);
      } else {
        next.next_url = page.next;
      }
      statements.push(stateStatement(db, next));
      await db.batch(statements);

      st = next;
      pages += 1;
      upserted += rows.length;
      if (finished) break;
    }
  } catch (err) {
    warning = `Sync paused: ${err.message}`;
    // Record the failure without moving the cursor, so the next call retries the same page.
    await stateStatement(db, { ...st, last_error: warning.slice(0, 300), updated_at: new Date().toISOString() }).run();
  }

  // Give any newly seen lens / camera / place its standardised name. A failure here never blocks the sync.
  try {
    await ensureStandardNames(db, ownerId);
  } catch {
    /* names are rebuilt on the next search or sync */
  }

  const indexed = await countRows(db, ownerId);
  return {
    complete: st.status === 'complete',
    mode: st.mode,
    indexed,
    pages_fetched: pages,
    assets_written: upserted,
    last_synced_at: st.status === 'complete' ? st.last_checked_at : null,
    ...(st.status !== 'complete' && !warning ? { message: `Initial sync in progress (${indexed} images indexed so far). Results are partial; call again to continue.` } : {}),
    ...(warning ? { warning } : {}),
  };
}

export async function indexStatus(db, ownerId) {
  const st = await getState(db, ownerId);
  return {
    indexed: await countRows(db, ownerId),
    status: st?.status ?? 'not_started',
    mode: st?.mode ?? null,
    last_checked_at: st?.last_checked_at ?? null,
    last_full_sync_at: st?.last_full_at ?? null,
    last_error: st?.last_error ?? null,
  };
}

// ---------- search ----------

const SQL_ESCAPE = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

// ---------- standardised names ----------

// Makes sure every distinct lens / camera / place value in the facets table has a canonical name.
// Rows a person already confirmed or edited are never overwritten (INSERT OR IGNORE).
export async function ensureStandardNames(db, ownerId) {
  const { results: facets } = await db.prepare('SELECT kind, value FROM facets WHERE owner_id = ?').bind(ownerId).all();
  const { results: have } = await db.prepare('SELECT kind, raw_value FROM standard_names WHERE owner_id = ?').bind(ownerId).all();
  const known = new Set(have.map((r) => `${r.kind}\u0000${r.raw_value}`));
  const statements = [];
  for (const f of facets) {
    if (known.has(`${f.kind}\u0000${f.value}`)) continue;
    const make =
      f.kind === 'model'
        ? (await db.prepare('SELECT make FROM assets WHERE owner_id = ? AND model = ? AND make IS NOT NULL LIMIT 1').bind(ownerId, f.value).first())?.make
        : undefined;
    const { canonical, status } = canonicalName(f.kind, f.value, { make });
    statements.push(
      db.prepare('INSERT OR IGNORE INTO standard_names (owner_id, kind, raw_value, canonical, status) VALUES (?,?,?,?,?)').bind(ownerId, f.kind, f.value, canonical, status),
    );
  }
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
  return statements.length;
}

// Teaches the system an extra name for a canonical value, e.g. "nifty fifty" -> "RF50mm F1.8 STM".
export async function addAlias(db, ownerId, kind, alias, canonical) {
  const key = foldKey(alias);
  if (!key) throw new Error('alias must contain letters or digits');
  const exists = await db.prepare('SELECT 1 AS x FROM standard_names WHERE owner_id = ? AND kind = ? AND canonical = ? LIMIT 1').bind(ownerId, kind, canonical).first();
  if (!exists) throw new Error(`No standardised ${kind} named "${canonical}". Check the list first.`);
  await db.prepare('INSERT OR IGNORE INTO name_aliases (owner_id, kind, alias_key, canonical) VALUES (?,?,?,?)').bind(ownerId, kind, key, canonical).run();
  return { kind, alias, canonical };
}

async function loadNameGroups(db, ownerId, kind) {
  await ensureStandardNames(db, ownerId);
  const { results: rows } = await db.prepare('SELECT raw_value, canonical, status FROM standard_names WHERE owner_id = ? AND kind = ?').bind(ownerId, kind).all();
  const { results: custom } = await db.prepare('SELECT alias_key, canonical FROM name_aliases WHERE owner_id = ? AND kind = ?').bind(ownerId, kind).all();
  const groups = new Map();
  for (const r of rows) {
    const g = groups.get(r.canonical) ?? { canonical: r.canonical, raws: [], keys: new Set(aliasKeys(kind, r.canonical)), status: 'auto' };
    g.raws.push(r.raw_value);
    g.keys.add(foldKey(r.raw_value));
    if (r.status === 'flagged' && g.status === 'auto') g.status = 'flagged';
    if (r.status === 'confirmed') g.status = 'confirmed';
    groups.set(r.canonical, g);
  }
  for (const c of custom) groups.get(c.canonical)?.keys.add(c.alias_key);
  return [...groups.values()];
}

// Turns a free-text filter into the exact stored values it matches.
//   exact   : the text equals a canonical name or one of its aliases
//   partial : the text is part of one or more names (all of them are searched, and all are reported)
//   none    : nothing matches, with the closest real names as suggestions
async function resolveNames(db, ownerId, kind, text) {
  const key = foldKey(text);
  const groups = await loadNameGroups(db, ownerId, kind);
  const out = (mode, hit) => ({ kind, input: String(text), mode, names: hit.map((g) => g.canonical), values: hit.flatMap((g) => g.raws), flagged: hit.filter((g) => g.status === 'flagged').map((g) => g.canonical) });
  if (!key) return { ...out('none', []), suggestions: [] };
  const exact = groups.filter((g) => g.keys.has(key));
  if (exact.length) return out('exact', exact);
  const partial = groups.filter((g) => [...g.keys].some((k) => k.includes(key)));
  if (partial.length) return out('partial', partial);
  const suggestions = groups
    .map((g) => ({ name: g.canonical, score: Math.max(...[...g.keys].map((k) => similarity(key, k))) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .filter((s) => s.score > 0.3)
    .map((s) => s.name);
  return { ...out('none', []), suggestions };
}

// Every standardised name with its stored spellings, aliases and image count, for review.
export async function listStandardNames(db, ownerId, kind) {
  const col = { lens: 'lens', model: 'model', country: 'country', city: 'city' }[kind];
  if (!col) throw new Error('kind must be one of: lens, model, country, city');
  const groups = await loadNameGroups(db, ownerId, kind);
  const { results } = await db.prepare(`SELECT ${col} AS value, COUNT(*) AS n FROM assets WHERE owner_id = ? AND ${col} IS NOT NULL GROUP BY ${col}`).bind(ownerId).all();
  const counts = new Map(results.map((r) => [r.value, r.n]));
  return groups
    .map((g) => ({
      canonical: g.canonical,
      status: g.status,
      images: g.raws.reduce((sum, r) => sum + (counts.get(r) ?? 0), 0),
      stored_as: g.raws.length > 1 || g.raws[0] !== g.canonical ? g.raws : undefined,
    }))
    .sort((a, b) => b.images - a.images);
}

// Lightroom's model usually already starts with the make ("Canon EOS R5"), so don't repeat it.
const cameraName = (make, model) =>
  model && make && !model.toLowerCase().startsWith(make.toLowerCase()) ? `${make} ${model}` : model || make || null;

const fmtShutter = (s) => (s == null ? null : s >= 1 ? `${+s.toFixed(1)}s` : `1/${Math.round(1 / s)}`);

function publicRow(r) {
  return {
    asset_id: r.asset_id,
    file_name: r.file_name,
    captured_at: r.captured_at,
    camera: cameraName(r.make, r.model),
    lens: r.lens,
    focal_mm: r.focal_mm,
    aperture: r.aperture,
    shutter: fmtShutter(r.shutter_s),
    iso: r.iso,
    width: r.width,
    height: r.height,
    city: r.city,
    country: r.country,
  };
}

function dateBound(v, end) {
  if (!v) return null;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return end ? `${s}T23:59:59Z` : `${s}T00:00:00Z`;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : isoSeconds(t);
}

// Builds a WHERE clause from whitelisted filters only. `none` is true when a text filter matches nothing.
// `resolved` says what each text filter was resolved to, so the answer can show it.
async function buildWhere(db, ownerId, f) {
  const where = ['owner_id = ?'];
  const args = [ownerId];
  const resolved = [];
  let none = false;
  for (const [kind, col, text] of [['lens', 'lens', f.lens], ['model', 'model', f.camera], ['country', 'country', f.country], ['city', 'city', f.city]]) {
    if (!text) continue;
    const r = await resolveNames(db, ownerId, kind, text);
    resolved.push({ filter: kind === 'model' ? 'camera' : kind, input: r.input, match: r.mode, names: r.names, ...(r.flagged.length ? { unnamed_or_flagged: r.flagged } : {}), ...(r.suggestions ? { did_you_mean: r.suggestions } : {}) });
    if (r.values.length === 0) { none = true; continue; }
    where.push(`${col} IN (${r.values.map(() => '?').join(',')})`);
    args.push(...r.values);
  }
  if (f.file_name) {
    where.push("file_name LIKE ? ESCAPE '\\'");
    args.push(`%${SQL_ESCAPE(String(f.file_name))}%`);
  }
  const from = dateBound(f.captured_from, false);
  const to = dateBound(f.captured_to, true);
  if (from) { where.push('captured_at >= ?'); args.push(from); }
  if (to) { where.push('captured_at <= ?'); args.push(to); }
  for (const [col, op, v] of [
    ['iso', '>=', f.iso_min], ['iso', '<=', f.iso_max],
    ['focal_mm', '>=', f.focal_min], ['focal_mm', '<=', f.focal_max],
    ['aperture', '>=', f.aperture_min], ['aperture', '<=', f.aperture_max],
  ]) {
    if (typeof v === 'number' && Number.isFinite(v)) { where.push(`${col} ${op} ?`); args.push(v); }
  }
  return { sql: where.join(' AND '), args, none, resolved };
}

export async function searchAssets(db, ownerId, f = {}) {
  const w = await buildWhere(db, ownerId, f);
  if (w.none) return { total_matches: 0, returned: 0, offset: 0, resolved: w.resolved, assets: [] };
  const limit = Math.min(Math.max(1, Math.trunc(f.limit ?? 50)), 200);
  const offset = Math.max(0, Math.trunc(f.offset ?? 0));
  const order = f.order === 'asc' ? 'ASC' : 'DESC';
  const total = (await db.prepare(`SELECT COUNT(*) AS n FROM assets WHERE ${w.sql}`).bind(...w.args).first()).n;
  const { results } = await db
    .prepare(`SELECT * FROM assets WHERE ${w.sql} ORDER BY captured_at ${order}, asset_id LIMIT ? OFFSET ?`)
    .bind(...w.args, limit, offset)
    .all();
  return { total_matches: total, returned: results.length, offset, ...(w.resolved.length ? { resolved: w.resolved } : {}), assets: results.map(publicRow) };
}

const GROUPS = {
  lens: 'lens',
  camera: "CASE WHEN model IS NOT NULL AND make IS NOT NULL AND lower(model) NOT LIKE lower(make) || '%' THEN make || ' ' || model ELSE COALESCE(model, make) END",
  year: "substr(captured_at, 1, 4)",
  country: 'country',
  city: 'city',
};

export async function summarizeIndex(db, ownerId, { group = 'lens', limit = 50 } = {}) {
  const expr = GROUPS[group];
  if (!expr) throw new Error(`group must be one of: ${Object.keys(GROUPS).join(', ')}`);
  const n = Math.min(Math.max(1, Math.trunc(limit)), 200);
  const { results } = await db
    .prepare(`SELECT ${expr} AS value, COUNT(*) AS images FROM assets WHERE owner_id = ? GROUP BY value ORDER BY images DESC LIMIT ?`)
    .bind(ownerId, n)
    .all();
  return { group, groups: results.map((r) => ({ value: r.value || '(unknown)', images: r.images })) };
}

// Removes everything stored for an owner (used when a user asks to delete their data).
export async function deleteOwner(db, ownerId) {
  await db.batch([
    db.prepare('DELETE FROM assets WHERE owner_id = ?').bind(ownerId),
    db.prepare('DELETE FROM facets WHERE owner_id = ?').bind(ownerId),
    db.prepare('DELETE FROM standard_names WHERE owner_id = ?').bind(ownerId),
    db.prepare('DELETE FROM name_aliases WHERE owner_id = ?').bind(ownerId),
    db.prepare('DELETE FROM sync_state WHERE owner_id = ?').bind(ownerId),
  ]);
}
