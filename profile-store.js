'use strict';
/**
 * Per-user profile storage (SQLite via the shared handle from db.js).
 *
 * Tables (all keyed by the verified Google identity `sub`, never by anything
 * the client claims):
 *   profiles          one row per user: name, birth_year, gender, country,
 *                     language, how country/language were set, public_id
 *   profile_interests one row per interest (normalised, for matching queries)
 *   avatars           one small image per user (bytes + mime + version)
 *
 * The public_id is a random id shown to OTHER users instead of the Google sub.
 *
 * NOTE: the free Render web service has an ephemeral disk, so this file is
 * wiped on restart there. This store is tested for real persistence locally;
 * a hosted pilot needs an external database (see DB-SCHEMA.md section "Profiles").
 */
const crypto = require('crypto');
const { handle: db } = require('./db');

db.exec(`
  CREATE TABLE IF NOT EXISTS profiles (
    sub TEXT PRIMARY KEY,
    public_id TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    birth_date TEXT NOT NULL,
    gender TEXT NOT NULL CHECK (gender IN ('male','female','other')),
    country TEXT,
    country_source TEXT NOT NULL DEFAULT 'auto' CHECK (country_source IN ('auto','user')),
    language TEXT,
    language_source TEXT NOT NULL DEFAULT 'auto' CHECK (language_source IN ('auto','user')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS profile_interests (
    sub TEXT NOT NULL,
    interest TEXT NOT NULL,
    PRIMARY KEY (sub, interest)
  );
  CREATE INDEX IF NOT EXISTS idx_interest ON profile_interests (interest);
  CREATE TABLE IF NOT EXISTS avatars (
    sub TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    bytes BLOB NOT NULL,
    version INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

const q = {
  get: db.prepare('SELECT * FROM profiles WHERE sub = ?'),
  getByPublic: db.prepare('SELECT * FROM profiles WHERE public_id = ?'),
  insert: db.prepare(`INSERT INTO profiles (sub, public_id, display_name, birth_date, gender, country, country_source, language, language_source, created_at, updated_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  update: db.prepare(`UPDATE profiles SET display_name=?, birth_date=?, gender=?, country=?, country_source=?, language=?, language_source=?, updated_at=? WHERE sub=?`),
  interests: db.prepare('SELECT interest FROM profile_interests WHERE sub = ? ORDER BY interest'),
  delInterests: db.prepare('DELETE FROM profile_interests WHERE sub = ?'),
  addInterest: db.prepare('INSERT OR IGNORE INTO profile_interests (sub, interest) VALUES (?, ?)'),
  avatar: db.prepare('SELECT mime, bytes, version FROM avatars WHERE sub = ?'),
  avatarVersion: db.prepare('SELECT version FROM avatars WHERE sub = ?'),
  setAvatar: db.prepare(`INSERT INTO avatars (sub, mime, bytes, version, updated_at) VALUES (?, ?, ?, 1, ?)
                         ON CONFLICT(sub) DO UPDATE SET mime=excluded.mime, bytes=excluded.bytes, version=avatars.version+1, updated_at=excluded.updated_at`),
  delAvatar: db.prepare('DELETE FROM avatars WHERE sub = ?'),
  delProfile: db.prepare('DELETE FROM profiles WHERE sub = ?'),
  delBlocksOwned: db.prepare('DELETE FROM blocks WHERE owner_sub = ?'),
};

const iso = () => new Date().toISOString();

function row(sub) {
  const p = q.get.get(sub);
  if (!p) return null;
  return {
    sub: p.sub,
    publicId: p.public_id,
    displayName: p.display_name,
    birthDate: p.birth_date,
    gender: p.gender,
    country: p.country,
    countrySource: p.country_source,
    language: p.language,
    languageSource: p.language_source,
    interests: q.interests.all(sub).map((r) => r.interest),
    avatarVersion: (q.avatarVersion.get(sub) || { version: 0 }).version,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

module.exports = {
  get: row,
  getByPublicId(publicId) {
    const p = q.getByPublic.get(publicId);
    return p ? row(p.sub) : null;
  },
  /** Insert or replace the whole profile row + interests in one transaction. */
  save(sub, p) {
    db.exec('BEGIN');
    try {
      const existing = q.get.get(sub);
      const now = iso();
      if (existing) {
        q.update.run(p.displayName, p.birthDate, p.gender, p.country, p.countrySource, p.language, p.languageSource, now, sub);
      } else {
        const publicId = crypto.randomBytes(8).toString('hex');
        q.insert.run(sub, publicId, p.displayName, p.birthDate, p.gender, p.country, p.countrySource, p.language, p.languageSource, now, now);
      }
      q.delInterests.run(sub);
      for (const i of p.interests) q.addInterest.run(sub, i);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return row(sub);
  },
  getAvatar(sub) {
    const a = q.avatar.get(sub);
    return a ? { mime: a.mime, bytes: Buffer.from(a.bytes), version: a.version } : null;
  },
  setAvatar(sub, mime, bytes) {
    q.setAvatar.run(sub, mime, bytes, iso());
    return q.avatarVersion.get(sub).version;
  },
  deleteAvatar(sub) { q.delAvatar.run(sub); },
  /**
   * Erase everything this module stores for the user, plus the block list they
   * own. Reports and suspensions about them are NOT deleted here: they are
   * safety records and are retained (disclosed in the privacy text).
   */
  deleteAll(sub) {
    db.exec('BEGIN');
    try {
      q.delInterests.run(sub); q.delAvatar.run(sub); q.delProfile.run(sub); q.delBlocksOwned.run(sub);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  },
};
