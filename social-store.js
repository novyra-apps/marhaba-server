'use strict';
/**
 * Social storage: friendships, posts (photo), likes, comments, notifications,
 * direct messages, content reports, developer notices. SQLite via the shared
 * handle. Every function takes the CALLER's verified sub and enforces
 * visibility itself, so the HTTP layer cannot forget a check.
 * (Free Render disk is ephemeral: durable hosting needs an external DB, see
 * PROFILES-PLAN.md. Logic is storage-agnostic SQL.)
 */
const crypto = require('crypto');
const { handle: db } = require('./db');
const profiles = require('./profile-store');

db.exec(`
  CREATE TABLE IF NOT EXISTS friendships (
    low_sub TEXT NOT NULL, high_sub TEXT NOT NULL,
    requester TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','accepted')),
    at TEXT NOT NULL, PRIMARY KEY (low_sub, high_sub)
  );
  CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL,
    caption TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_posts_time ON posts (created_at);
  CREATE TABLE IF NOT EXISTS likes (post_id TEXT NOT NULL, sub TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (post_id, sub));
  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, post_id TEXT NOT NULL, sub TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sub TEXT NOT NULL, kind TEXT NOT NULL,
    actor_sub TEXT, post_id TEXT, at TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_notif ON notifications (sub, at);
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, from_sub TEXT NOT NULL, to_sub TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_msg_pair ON messages (from_sub, to_sub, id);
  CREATE TABLE IF NOT EXISTS content_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, reporter_sub TEXT NOT NULL, post_id TEXT NOT NULL, reason TEXT, at TEXT NOT NULL,
    UNIQUE (reporter_sub, post_id)
  );
  CREATE TABLE IF NOT EXISTS dev_notices (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT NOT NULL, at TEXT NOT NULL
  );
`);

const iso = () => new Date().toISOString();
const pair = (a, b) => (a < b ? [a, b] : [b, a]);
const rid = () => crypto.randomBytes(8).toString('hex');
// Report policy is PROPOSED, not decided: every knob is configurable and auto-hide is OFF unless enabled.
//  POST_AUTOHIDE_REPORTERS      distinct eligible reporters that hide a photo (0 = never hide automatically)
//  REPORT_MIN_ACCOUNT_AGE_HOURS reporters younger than this are recorded but not counted (anti mass-report by fresh accounts)
//  REPORTS_PER_DAY              max post reports one account can file per 24 h
const num = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v >= 0 ? v : d; };
const policy = () => ({ hideAfter: num('POST_AUTOHIDE_REPORTERS', 0), minAgeH: num('REPORT_MIN_ACCOUNT_AGE_HOURS', 24), perDay: num('REPORTS_PER_DAY', 10) });
const one = (sql, ...a) => db.prepare(sql).get(...a);
const all = (sql, ...a) => db.prepare(sql).all(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);

function blockedEitherWay(a, b) {
  return !!one('SELECT 1 x FROM blocks WHERE (owner_sub=? AND blocked_sub=?) OR (owner_sub=? AND blocked_sub=?)', a, b, b, a);
}
function friendship(a, b) {
  const [l, h] = pair(a, b);
  return one('SELECT * FROM friendships WHERE low_sub=? AND high_sub=?', l, h);
}
function notify(sub, kind, actor, postId) {
  if (sub === actor) return;
  run('INSERT INTO notifications (sub, kind, actor_sub, post_id, at) VALUES (?,?,?,?,?)', sub, kind, actor || null, postId || null, iso());
}
const subOf = (publicId) => { const p = profiles.getByPublicId(publicId); return p ? p.sub : null; };
const pubOf = (sub) => { const p = profiles.get(sub); return p ? p.publicId : null; };

function postVisibleTo(row, me) {
  if (!row) return false;
  if (row.hidden && row.owner_sub !== me) return false;
  if (row.owner_sub !== me && blockedEitherWay(me, row.owner_sub)) return false;
  return true;
}

const api = {
  subOf, pubOf,
  /* ---------------- friends ---------------- */
  requestFriend(me, otherPublicId) {
    const other = subOf(otherPublicId);
    if (!other) return { error: 'not_found' };
    if (other === me) return { error: 'self' };
    if (blockedEitherWay(me, other)) return { error: 'not_found' }; // do not reveal a block
    const f = friendship(me, other);
    const [l, h] = pair(me, other);
    if (!f) {
      run('INSERT INTO friendships (low_sub, high_sub, requester, status, at) VALUES (?,?,?,?,?)', l, h, me, 'pending', iso());
      notify(other, 'friend_request', me);
      return { status: 'pending' };
    }
    if (f.status === 'accepted') return { status: 'accepted' };
    if (f.requester === me) return { status: 'pending' };
    run("UPDATE friendships SET status='accepted', at=? WHERE low_sub=? AND high_sub=?", iso(), l, h); // mutual request
    notify(other, 'friend_accepted', me);
    return { status: 'accepted' };
  },
  acceptFriend(me, otherPublicId) {
    const other = subOf(otherPublicId);
    const f = other && friendship(me, other);
    if (!f || f.status !== 'pending' || f.requester === me || blockedEitherWay(me, other)) return { error: 'not_found' };
    const [l, h] = pair(me, other);
    run("UPDATE friendships SET status='accepted', at=? WHERE low_sub=? AND high_sub=?", iso(), l, h);
    notify(other, 'friend_accepted', me);
    return { status: 'accepted' };
  },
  removeFriend(me, otherPublicId) {
    const other = subOf(otherPublicId);
    if (!other) return { error: 'not_found' };
    const [l, h] = pair(me, other);
    run('DELETE FROM friendships WHERE low_sub=? AND high_sub=?', l, h);
    return { removed: true };
  },
  listFriends(me) {
    const rows = all('SELECT * FROM friendships WHERE low_sub=? OR high_sub=?', me, me);
    const out = { friends: [], incoming: [], outgoing: [] };
    for (const r of rows) {
      const other = r.low_sub === me ? r.high_sub : r.low_sub;
      if (blockedEitherWay(me, other)) continue;
      const p = profiles.get(other); if (!p) continue;
      if (r.status === 'accepted') out.friends.push(p);
      else if (r.requester === me) out.outgoing.push(p); else out.incoming.push(p);
    }
    return out;
  },
  areFriends(a, b) { const f = friendship(a, b); return !!f && f.status === 'accepted'; },
  /* ---------------- blocks ---------------- */
  block(me, otherPublicId) {
    const other = subOf(otherPublicId);
    if (!other || other === me) return { error: 'not_found' };
    run('INSERT OR IGNORE INTO blocks (owner_sub, blocked_sub, at) VALUES (?,?,?)', me, other, iso());
    const [l, h] = pair(me, other);
    run('DELETE FROM friendships WHERE low_sub=? AND high_sub=?', l, h);
    return { blocked: true };
  },
  /* ---------------- posts ---------------- */
  createPost(me, mime, bytes, caption) {
    const id = rid();
    run('INSERT INTO posts (id, owner_sub, mime, bytes, caption, created_at) VALUES (?,?,?,?,?,?)', id, me, mime, bytes, caption, iso());
    return id;
  },
  deletePost(me, id) {
    const r = one('SELECT owner_sub FROM posts WHERE id=?', id);
    if (!r || r.owner_sub !== me) return { error: 'not_found' };
    run('DELETE FROM likes WHERE post_id=?', id); run('DELETE FROM comments WHERE post_id=?', id);
    run('DELETE FROM content_reports WHERE post_id=?', id); run('DELETE FROM notifications WHERE post_id=?', id);
    run('DELETE FROM posts WHERE id=?', id);
    return { deleted: true };
  },
  /** Newest first. `before` is a created_at cursor. Blocked / hidden posts are filtered here. */
  feed(me, before, limit) {
    const rows = all('SELECT id, owner_sub, caption, created_at, hidden FROM posts WHERE created_at < ? ORDER BY created_at DESC LIMIT ?', before || '9999', Math.min(limit || 20, 50) * 3);
    const out = [];
    for (const r of rows) {
      if (!postVisibleTo(r, me)) continue;
      out.push(api._shape(me, r));
      if (out.length >= (limit || 20)) break;
    }
    return out;
  },
  _shape(me, r) {
    return {
      id: r.id, owner: pubOf(r.owner_sub), caption: r.caption, createdAt: r.created_at,
      likes: one('SELECT COUNT(*) n FROM likes WHERE post_id=?', r.id).n,
      likedByMe: !!one('SELECT 1 x FROM likes WHERE post_id=? AND sub=?', r.id, me),
      comments: one('SELECT COUNT(*) n FROM comments WHERE post_id=?', r.id).n,
      mine: r.owner_sub === me,
    };
  },
  postPhoto(me, id) {
    const r = one('SELECT id, owner_sub, hidden, mime, bytes FROM posts WHERE id=?', id);
    if (!postVisibleTo(r, me)) return null;
    return { mime: r.mime, bytes: Buffer.from(r.bytes) };
  },
  ownerOfPost(me, id) {
    const r = one('SELECT id, owner_sub, hidden FROM posts WHERE id=?', id);
    return postVisibleTo(r, me) ? r.owner_sub : null;
  },
  like(me, id, on) {
    const owner = api.ownerOfPost(me, id);
    if (!owner) return { error: 'not_found' };
    if (on) {
      const r = run('INSERT OR IGNORE INTO likes (post_id, sub, at) VALUES (?,?,?)', id, me, iso());
      if (r.changes) notify(owner, 'like', me, id);
    } else run('DELETE FROM likes WHERE post_id=? AND sub=?', id, me);
    return { likes: one('SELECT COUNT(*) n FROM likes WHERE post_id=?', id).n };
  },
  comment(me, id, text) {
    const owner = api.ownerOfPost(me, id);
    if (!owner) return { error: 'not_found' };
    run('INSERT INTO comments (post_id, sub, text, at) VALUES (?,?,?,?)', id, me, text, iso());
    notify(owner, 'comment', me, id);
    return { ok: true };
  },
  comments(me, id) {
    if (!api.ownerOfPost(me, id)) return null;
    return all('SELECT sub, text, at FROM comments WHERE post_id=? ORDER BY id LIMIT 200', id)
      .filter((c) => !blockedEitherWay(me, c.sub))
      .map((c) => ({ author: pubOf(c.sub), text: c.text, at: c.at }));
  },
  /**
   * Report a post. Always recorded. A photo is hidden automatically only when POST_AUTOHIDE_REPORTERS > 0 and that many
   * DISTINCT reporters with accounts older than REPORT_MIN_ACCOUNT_AGE_HOURS have reported it. A reporter is capped per day.
   * No human review exists: reports in content_reports are only readable by whoever runs the database.
   */
  reportPost(me, id, reason) {
    const owner = api.ownerOfPost(me, id);
    if (!owner || owner === me) return { error: 'not_found' };
    const pol = policy();
    const since = new Date(Date.now() - 24 * 3600e3).toISOString();
    if (one('SELECT COUNT(*) n FROM content_reports WHERE reporter_sub=? AND at > ?', me, since).n >= pol.perDay) return { error: 'rate_limited' };
    run('INSERT OR IGNORE INTO content_reports (reporter_sub, post_id, reason, at) VALUES (?,?,?,?)', me, id, reason || '', iso());
    if (pol.hideAfter > 0) {
      const cutoff = new Date(Date.now() - pol.minAgeH * 3600e3).toISOString();
      const n = one(`SELECT COUNT(DISTINCT r.reporter_sub) n FROM content_reports r JOIN profiles p ON p.sub = r.reporter_sub
                     WHERE r.post_id=? AND p.created_at <= ?`, id, cutoff).n;
      if (n >= pol.hideAfter) run('UPDATE posts SET hidden=1 WHERE id=?', id);
    }
    return { reported: true };
  },
  /* ---------------- messages ---------------- */
  sendMessage(me, otherPublicId, text) {
    const other = subOf(otherPublicId);
    if (!other || blockedEitherWay(me, other) || !api.areFriends(me, other)) return { error: 'not_friends' };
    run('INSERT INTO messages (from_sub, to_sub, text, at) VALUES (?,?,?,?)', me, other, text, iso());
    return { ok: true };
  },
  thread(me, otherPublicId, afterId) {
    const other = subOf(otherPublicId);
    if (!other || blockedEitherWay(me, other) || !api.areFriends(me, other)) return null;
    return all('SELECT id, from_sub, text, at FROM messages WHERE ((from_sub=? AND to_sub=?) OR (from_sub=? AND to_sub=?)) AND id > ? ORDER BY id LIMIT 200', me, other, other, me, afterId || 0)
      .map((m) => ({ id: m.id, mine: m.from_sub === me, text: m.text, at: m.at }));
  },
  chats(me) {
    const out = [];
    for (const f of api.listFriends(me).friends) {
      const last = one('SELECT text, at FROM messages WHERE (from_sub=? AND to_sub=?) OR (from_sub=? AND to_sub=?) ORDER BY id DESC LIMIT 1', me, f.sub, f.sub, me);
      if (last) out.push({ with: f.publicId, last: last.text, at: last.at });
    }
    return out.sort((a, b) => (a.at < b.at ? 1 : -1));
  },
  /* ---------------- notifications ---------------- */
  notifications(me) {
    return all('SELECT id, kind, actor_sub, post_id, at, read FROM notifications WHERE sub=? ORDER BY id DESC LIMIT 100', me)
      .filter((n) => !n.actor_sub || !blockedEitherWay(me, n.actor_sub))
      .map((n) => ({ id: n.id, kind: n.kind, actor: n.actor_sub ? pubOf(n.actor_sub) : null, postId: n.post_id, at: n.at, read: !!n.read }));
  },
  markNotificationsRead(me) { run('UPDATE notifications SET read=1 WHERE sub=?', me); },
  devNotices() { return all('SELECT id, title, body, at FROM dev_notices ORDER BY id DESC LIMIT 50'); },
  addDevNotice(title, body) { run('INSERT INTO dev_notices (title, body, at) VALUES (?,?,?)', title, body, iso()); },
  /** Erase everything this user created or holds (safety records in reports/bans are kept). */
  deleteAll(me) {
    for (const p of all('SELECT id FROM posts WHERE owner_sub=?', me)) api.deletePost(me, p.id);
    run('DELETE FROM likes WHERE sub=?', me); run('DELETE FROM comments WHERE sub=?', me);
    run('DELETE FROM friendships WHERE low_sub=? OR high_sub=?', me, me);
    run('DELETE FROM messages WHERE from_sub=? OR to_sub=?', me, me);
    run('DELETE FROM notifications WHERE sub=? OR actor_sub=?', me, me);
    run('DELETE FROM content_reports WHERE reporter_sub=?', me);
  },
};
module.exports = api;
