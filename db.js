'use strict';

/**
 * Liqa durable storage: one SQLite file via node:sqlite (built into Node,
 * no native modules, works on Windows/macOS/Linux without compilers).
 *
 * Node 22: run with `node --experimental-sqlite index.js`.
 * Node 23+: `node index.js` works without the flag.
 *
 * Tables:
 *   users    - one row per verified Google account that said hello
 *   reports  - every accepted report (who, whom, room, reason, when)
 *   bans     - 'suspended' (with `until`) or 'banned' (human decision)
 *   blocks   - per-user block lists honored by the matcher
 */

const fs = require('fs');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  console.error(
    'node:sqlite is unavailable. On Node 22 run: node --experimental-sqlite index.js\n' +
      'On Node 23+ plain `node index.js` works.'
  );
  process.exit(1);
}

const DB_PATH = process.env.DB_PATH || __dirname + '/liqa.db';

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    sub TEXT PRIMARY KEY,
    email TEXT,
    name TEXT,
    gender TEXT,
    region TEXT,
    created_at TEXT NOT NULL,
    last_seen TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    room TEXT NOT NULL,
    reason TEXT,
    reporter_sub TEXT NOT NULL,
    reporter_name TEXT,
    reported_sub TEXT NOT NULL,
    reported_name TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_reports_reported ON reports (reported_sub, at);
  CREATE INDEX IF NOT EXISTS idx_reports_reporter ON reports (reporter_sub, at);
  CREATE TABLE IF NOT EXISTS bans (
    sub TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('banned', 'suspended')),
    reason TEXT,
    until TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS blocks (
    owner_sub TEXT NOT NULL,
    blocked_sub TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (owner_sub, blocked_sub)
  );
`);

const stmts = {
  upsertUser: db.prepare(`
    INSERT INTO users (sub, email, name, gender, region, created_at, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sub) DO UPDATE SET
      email = excluded.email,
      name = excluded.name,
      gender = excluded.gender,
      region = excluded.region,
      last_seen = excluded.last_seen
  `),
  addReport: db.prepare(`
    INSERT INTO reports (at, room, reason, reporter_sub, reporter_name, reported_sub, reported_name)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `),
  reportsByReporterSince: db.prepare(
    'SELECT room, reported_sub FROM reports WHERE reporter_sub = ? AND at > ?'
  ),
  distinctReportersSince: db.prepare(
    'SELECT COUNT(DISTINCT reporter_sub) AS n FROM reports WHERE reported_sub = ? AND at > ?'
  ),
  getBan: db.prepare('SELECT kind, until FROM bans WHERE sub = ?'),
  setBan: db.prepare(
    'INSERT INTO bans (sub, kind, reason, until, created_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(sub) DO UPDATE SET kind = excluded.kind, reason = excluded.reason, until = excluded.until'
  ),
  deleteBan: db.prepare('DELETE FROM bans WHERE sub = ?'),
  addBlock: db.prepare(
    'INSERT OR IGNORE INTO blocks (owner_sub, blocked_sub, at) VALUES (?, ?, ?)'
  ),
  listBlocks: db.prepare('SELECT blocked_sub FROM blocks WHERE owner_sub = ?'),
};

function iso(ms) {
  return new Date(ms).toISOString();
}

const api = {
  upsertUser(u) {
    const now = iso(Date.now());
    stmts.upsertUser.run(u.sub, u.email || '', u.name || '', u.gender || 'other', u.region || 'world', now, now);
  },
  addReport(r) {
    stmts.addReport.run(iso(r.at), r.room, r.reason, r.reporterSub, r.reporterName, r.reportedSub, r.reportedName);
  },
  /** Reports filed by this reporter in the last hour (for rate limits). */
  recentReportsBy(reporterSub, sinceMs) {
    return stmts.reportsByReporterSince.all(reporterSub, iso(sinceMs));
  },
  distinctReporters(reportedSub, sinceMs) {
    return stmts.distinctReportersSince.get(reportedSub, iso(sinceMs)).n;
  },
  /** 'banned' | 'suspended' | null; expired suspensions are pruned. */
  banKind(sub) {
    const row = stmts.getBan.get(sub);
    if (!row) return null;
    if (row.kind === 'banned') return 'banned';
    if (row.until && Date.parse(row.until) > Date.now()) return 'suspended';
    stmts.deleteBan.run(sub);
    return null;
  },
  suspend(sub, hours, reason) {
    stmts.setBan.run(sub, 'suspended', reason || '', iso(Date.now() + hours * 3600 * 1000), iso(Date.now()));
  },
  ban(sub, reason) {
    stmts.setBan.run(sub, 'banned', reason || '', null, iso(Date.now()));
  },
  addBlock(ownerSub, blockedSub) {
    stmts.addBlock.run(ownerSub, blockedSub, iso(Date.now()));
  },
  listBlocks(ownerSub) {
    return stmts.listBlocks.all(ownerSub).map((r) => r.blocked_sub);
  },
};

/* One-time import of the old JSON file storage, if the DB is fresh. */
function migrateLegacy() {
  const hasRows = db.prepare('SELECT (SELECT COUNT(*) FROM bans) + (SELECT COUNT(*) FROM blocks) + (SELECT COUNT(*) FROM reports) AS n').get().n > 0;
  if (hasRows) return;
  let imported = 0;
  try {
    const bans = JSON.parse(fs.readFileSync(__dirname + '/bans.json', 'utf8'));
    for (const sub of bans.banned || []) {
      stmts.setBan.run(sub, 'banned', 'imported from bans.json', null, iso(Date.now()));
      imported++;
    }
    for (const [sub, until] of Object.entries(bans.suspended || {})) {
      if (Date.parse(until) > Date.now()) {
        stmts.setBan.run(sub, 'suspended', 'imported from bans.json', until, iso(Date.now()));
        imported++;
      }
    }
  } catch { /* no legacy file */ }
  try {
    const blocks = JSON.parse(fs.readFileSync(__dirname + '/blocks.json', 'utf8'));
    for (const [owner, list] of Object.entries(blocks)) {
      for (const blocked of list || []) {
        stmts.addBlock.run(owner, blocked, iso(Date.now()));
        imported++;
      }
    }
  } catch { /* no legacy file */ }
  try {
    const lines = fs.readFileSync(__dirname + '/reports.log', 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        const [reporterName, reporterSub] = String(e.reporter || '/?').split('/');
        const [reportedName, reportedSub] = String(e.reported || '/?').split('/');
        stmts.addReport.run(e.at || iso(Date.now()), e.room || '', e.reason || '', reporterSub || '?', reporterName || '', reportedSub || '?', reportedName || '');
        imported++;
      } catch { /* skip bad line */ }
    }
  } catch { /* no legacy file */ }
  if (imported) console.log(`migrated ${imported} legacy rows into liqa.db`);
}
migrateLegacy();

api.handle = db; // shared handle for profile-store.js
module.exports = api;
