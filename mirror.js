'use strict';
/**
 * Durable mirror: SQLite stays the fast working store, Postgres (Supabase free
 * project) is the copy that survives restarts of the free Render host.
 *
 *  - On boot, every mirrored table is loaded from Postgres into the (empty) SQLite file.
 *  - SQLite triggers record which rows changed; a flusher copies the CURRENT state of
 *    those rows to Postgres (upsert, or delete when the row is gone), so
 *    "delete my data" really removes rows from Postgres too.
 *  - On SIGTERM/SIGINT the server flushes before exiting. A hard crash can lose up to
 *    FLUSH_MS of the newest changes (not the older data).
 *  - Table shapes are read from SQLite (PRAGMA table_info), so SQLite and Postgres cannot drift apart.
 *  - Single server instance only (free Render has one). Two instances would overwrite each other.
 *  - `users` (contains the Google email) is deliberately NOT mirrored.
 *
 * `pg` is any object with `query(sql, params) -> {rows}` (node-pg Pool, or PGlite in tests).
 */
const TABLES = ['profiles', 'profile_interests', 'avatars', 'friendships', 'posts', 'likes', 'comments',
  'notifications', 'messages', 'content_reports', 'dev_notices', 'blocks', 'bans', 'reports'];
const PGTYPE = { TEXT: 'text', INTEGER: 'bigint', BLOB: 'bytea' };
const qi = (s) => '"' + String(s).replace(/"/g, '""') + '"';

function makeMirror({ sqlite, pg, flushMs = 1000, log = console.log }) {
  const meta = {};
  let timer = null, flushing = false, lastError = null, lastFlushAt = null, started = false, restored = 0, selfCheck = 'not run', lastOk = true;

  for (const t of TABLES) {
    const cols = sqlite.prepare(`PRAGMA table_info(${qi(t)})`).all();
    if (!cols.length) throw new Error('mirror: table missing in SQLite: ' + t);
    meta[t] = { cols: cols.map((c) => ({ name: c.name, type: PGTYPE[String(c.type).toUpperCase()] || 'text' })), pk: cols.filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name) };
    if (!meta[t].pk.length) throw new Error('mirror: no primary key on ' + t);
  }
  const toPg = (v) => (v instanceof Uint8Array ? Buffer.from(v) : v);
  const fromPg = (v, type) => (type === 'bigint' && v != null ? Number(v) : v);

  async function ensureSchema() {
    for (const t of TABLES) {
      const m = meta[t];
      const defs = m.cols.map((c) => `${qi(c.name)} ${c.type}`).join(', ');
      await pg.query(`CREATE TABLE IF NOT EXISTS ${qi(t)} (${defs}, PRIMARY KEY (${m.pk.map(qi).join(', ')}))`);
      // Defense in depth: nothing but our server's database role should read these tables.
      await pg.query(`ALTER TABLE ${qi(t)} ENABLE ROW LEVEL SECURITY`);
    }
  }

  async function hydrate() {
    let n = 0;
    for (const t of TABLES) {
      const m = meta[t];
      const res = await pg.query(`SELECT ${m.cols.map((c) => qi(c.name)).join(', ')} FROM ${qi(t)}`);
      const ins = sqlite.prepare(`INSERT OR REPLACE INTO ${qi(t)} (${m.cols.map((c) => qi(c.name)).join(', ')}) VALUES (${m.cols.map(() => '?').join(', ')})`);
      for (const r of res.rows) { ins.run(...m.cols.map((c) => { return fromPg(r[c.name], c.type); })); n++; }
    }
    return n;
  }

  /** Real write/read/delete round trip on the real database, so the logs prove the connection works before we accept traffic. */
  async function runSelfCheck() {
    const id = require('crypto').randomBytes(8).toString('hex');
    await pg.query('CREATE TABLE IF NOT EXISTS _liqa_selfcheck (id text PRIMARY KEY, at text NOT NULL)');
    await pg.query('INSERT INTO _liqa_selfcheck (id, at) VALUES ($1, $2)', [id, new Date().toISOString()]);
    const r = await pg.query('SELECT id FROM _liqa_selfcheck WHERE id = $1', [id]);
    await pg.query('DELETE FROM _liqa_selfcheck WHERE id = $1', [id]);
    if (!r.rows.length) throw new Error('self-check: row written but not read back');
    selfCheck = 'ok ' + new Date().toISOString();
  }

  function installTriggers() {
    sqlite.exec('CREATE TABLE IF NOT EXISTS _dirty (seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, pk TEXT NOT NULL)');
    for (const t of TABLES) {
      const m = meta[t];
      const arr = (r) => 'json_array(' + m.pk.map((c) => `${r}.${qi(c)}`).join(', ') + ')';
      for (const [ev, r] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD']]) {
        sqlite.exec(`DROP TRIGGER IF EXISTS _mir_${t}_${ev}`);
        sqlite.exec(`CREATE TRIGGER _mir_${t}_${ev} AFTER ${ev} ON ${qi(t)} BEGIN INSERT INTO _dirty (tbl, pk) VALUES ('${t}', ${arr(r)}); END`);
      }
    }
  }

  let chain = Promise.resolve();
  /** Flushes never overlap; a call made while one is running waits for it, then flushes again, so it covers writes made before the call. */
  function flush() { chain = chain.then(doFlush, doFlush); return chain; }
  async function doFlush() {
    flushing = true;
    try {
      const max = sqlite.prepare('SELECT MAX(seq) m FROM _dirty').get().m;
      if (max == null) { if (!lastOk) { await pg.query('SELECT 1'); lastOk = true; lastError = null; } return; }
      const keys = new Map();
      for (const r of sqlite.prepare('SELECT tbl, pk FROM _dirty WHERE seq <= ?').all(max)) keys.set(r.tbl + '|' + r.pk, r);
      const c = pg.connect ? await pg.connect() : pg;
      try {
      await c.query('BEGIN');
      try {
        for (const { tbl, pk } of keys.values()) {
          const m = meta[tbl];
          const pkv = JSON.parse(pk);
          const where = m.pk.map((c) => `${qi(c)} = ?`).join(' AND ');
          const row = sqlite.prepare(`SELECT * FROM ${qi(tbl)} WHERE ${where}`).get(...pkv);
          const pgWhere = m.pk.map((c, i) => `${qi(c)} = $${i + 1}`).join(' AND ');
          if (!row) { await c.query(`DELETE FROM ${qi(tbl)} WHERE ${pgWhere}`, pkv); continue; }
          const names = m.cols.map((c) => qi(c.name));
          const sets = m.cols.filter((c) => !m.pk.includes(c.name)).map((c) => `${qi(c.name)} = EXCLUDED.${qi(c.name)}`);
          const conflict = sets.length ? `DO UPDATE SET ${sets.join(', ')}` : 'DO NOTHING';
          await c.query(`INSERT INTO ${qi(tbl)} (${names.join(', ')}) VALUES (${m.cols.map((_, i) => '$' + (i + 1)).join(', ')}) ON CONFLICT (${m.pk.map(qi).join(', ')}) ${conflict}`,
            m.cols.map((c) => toPg(row[c.name])));
        }
        await c.query('COMMIT');
      } catch (e) { try { await c.query('ROLLBACK'); } catch {} throw e; }
      } finally { if (c !== pg && c.release) c.release(); }
      sqlite.prepare('DELETE FROM _dirty WHERE seq <= ?').run(max);
      lastError = null; lastOk = true; lastFlushAt = new Date().toISOString();
    } catch (e) {
      lastError = String(e && e.message || e).slice(0, 200); lastOk = false;
      log('[mirror] flush failed, will retry:', lastError);
    } finally { flushing = false; }
  }

  return {
    TABLES,
    async start() {
      await ensureSchema();
      await runSelfCheck();
      const n = await hydrate(); restored = n;
      installTriggers();
      started = true;
      timer = setInterval(flush, flushMs); if (timer.unref) timer.unref();
      log(`[mirror] durable store ready, restored ${n} rows`);
      return n;
    },
    flush,
    /** Flush until nothing is pending (or give up after a few tries). */
    async drain() { for (let i = 0; i < 3; i++) { await flush(); if (!sqlite.prepare('SELECT 1 x FROM _dirty LIMIT 1').get()) return true; } return false; },
    async stop() { if (timer) clearInterval(timer); return started ? this.drain() : true; },
    status() {
      return { durable: started && lastOk, pending: started ? sqlite.prepare('SELECT COUNT(*) n FROM _dirty').get().n : null, restoredRows: restored, selfCheck, lastFlushAt, lastError: lastError ? 'flush failing, see server log' : null };
    },
  };
}

/**
 * Build a node-pg pool from env (PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE or DATABASE_URL).
 * TLS is VERIFIED: the certificate chain must end at Supabase's root CA (certs/supabase-root-2021-ca.crt, public)
 * and the certificate must match the host name. There is no fallback to unverified TLS.
 */
function poolFromEnv(env = process.env) {
  if (!(env.DATABASE_URL || env.PGHOST)) return null;
  const { Pool } = require('pg');
  const ca = require('fs').readFileSync(env.PG_CA_FILE || require('path').join(__dirname, 'certs', 'supabase-root-2021-ca.crt'), 'utf8');
  // The only way to turn TLS off: explicit PG_SSL=off AND a loopback host (local tests against a throwaway database).
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(env.PGHOST);
  const ssl = env.PG_SSL === 'off' && loopback ? false : { ca, rejectUnauthorized: true };
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 3, ssl, connectionTimeoutMillis: 15000, idleTimeoutMillis: 30000 });
  // An idle connection dropped by the database must not crash the server; the next query opens a new one.
  pool.on('error', (e) => console.error('[mirror] idle database connection error:', String(e && e.message).slice(0, 120)));
  return pool;
}
module.exports = { makeMirror, poolFromEnv, TABLES };
