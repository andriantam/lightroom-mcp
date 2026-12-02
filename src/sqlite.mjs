// The library index lives in a local SQLite file, using Node's built-in `node:sqlite` (Node 22.13+).
// This wraps it in the small part of the Cloudflare D1 API that index-db.mjs uses
// (prepare().bind().first()/all()/run(), and batch() as one transaction), so the index code is the
// same as in the hosted version.
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PACKAGE_ROOT } from './config.mjs';

let DatabaseSync;
async function loadSqlite() {
  if (DatabaseSync) return DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    throw new Error(`The library index needs Node.js 22.13 or newer (built-in SQLite). This is Node ${process.versions.node}.`);
  }
  return DatabaseSync;
}

class Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new Statement(this.db, this.sql, params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v)));
  }
  _exec(kind) {
    const stmt = this.db._stmt(this.sql);
    if (kind === 'first') return stmt.get(...this.params) ?? null;
    if (kind === 'all') return { results: stmt.all(...this.params), success: true };
    const r = stmt.run(...this.params);
    return { success: true, meta: { changes: Number(r.changes) } };
  }
  async first() {
    return this._exec('first');
  }
  async all() {
    return this._exec('all');
  }
  async run() {
    return this._exec('run');
  }
}

export class LocalD1 {
  constructor(raw) {
    this.raw = raw;
    this.cache = new Map();
  }
  _stmt(sql) {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      if (this.cache.size > 200) this.cache.clear();
      this.cache.set(sql, s);
    }
    return s;
  }
  prepare(sql) {
    return new Statement(this, sql);
  }
  // Like D1: all statements succeed together or none do.
  async batch(statements) {
    this.raw.exec('BEGIN');
    try {
      const out = statements.map((s) => s._exec('run'));
      this.raw.exec('COMMIT');
      return out;
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    }
  }
  close() {
    this.raw.close();
  }
}

// Applies each migrations/*.sql file once, in order, recording what has run.
export function migrate(raw, dir = join(PACKAGE_ROOT, 'migrations')) {
  raw.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const done = new Set(raw.prepare('SELECT name FROM _migrations').all().map((r) => r.name));
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue;
    raw.exec('BEGIN');
    try {
      raw.exec(readFileSync(join(dir, file), 'utf8'));
      raw.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
      raw.exec('COMMIT');
    } catch (err) {
      raw.exec('ROLLBACK');
      throw new Error(`Could not apply migration ${file}: ${err.message}`);
    }
  }
}

// Opens (creating if needed) the index database. Pass ':memory:' for tests.
export async function openDatabase(file) {
  const Sqlite = await loadSqlite();
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const raw = new Sqlite(file);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  migrate(raw);
  return new LocalD1(raw);
}
