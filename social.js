'use strict';
/** HTTP routes for friends, posts, likes, comments, messages, notifications, blocks. */
const social = require('./social-store');
const profiles = require('./profile-store');
const { publicView, sniffImage } = require('./profiles');

const MAX_POST_BYTES = 1024 * 1024;
const MAX_TEXT = 500;
const MAX_CAPTION = 200;
const clean = (t, max) => String(t == null ? '' : t).normalize('NFC').trim().slice(0, max);

function makeSocial() {
  const person = (publicId, now) => { const p = profiles.getByPublicId(publicId); return p ? publicView(p, now) : null; };
  return async function extra(c) {
    const { sub, req, res, path, url, now, json, readBody, limited } = c;
    const me = sub;
    if (!path.startsWith('/api/')) return false;
    const needProfile = () => { if (!profiles.get(me)) { json(res, 409, { error: 'no_profile' }); return true; } return false; };
    const bodyJson = async () => { try { const o = JSON.parse((await readBody(req, 8 * 1024)).toString('utf8')); return o && typeof o === 'object' ? o : null; } catch { return null; } };
    const m = (re) => path.match(re);
    let r;

    // ---- friends
    if (path === '/api/friends' && req.method === 'GET') {
      const f = social.listFriends(me); const v = (a) => a.map((p) => publicView(p, now));
      return json(res, 200, { friends: v(f.friends), incoming: v(f.incoming), outgoing: v(f.outgoing) }), true;
    }
    if ((r = m(/^\/api\/friends\/([0-9a-f]{16})(\/accept)?$/))) {
      if (needProfile()) return true;
      let out;
      if (req.method === 'POST' && r[2]) out = social.acceptFriend(me, r[1]);
      else if (req.method === 'POST') { if (limited(me)) return json(res, 429, { error: 'rate_limited' }), true; out = social.requestFriend(me, r[1]); }
      else if (req.method === 'DELETE' && !r[2]) out = social.removeFriend(me, r[1]);
      else return false;
      return json(res, out.error ? (out.error === 'self' ? 400 : 404) : 200, out), true;
    }
    if ((r = m(/^\/api\/blocks\/([0-9a-f]{16})$/)) && req.method === 'POST') {
      const out = social.block(me, r[1]);
      return json(res, out.error ? 404 : 200, out), true;
    }
    // ---- posts
    if (path === '/api/posts' && req.method === 'GET') {
      const posts = social.feed(me, url.searchParams.get('before'), 20).map((p) => ({ ...p, owner: person(p.owner, now) }));
      return json(res, 200, { posts }), true;
    }
    if (path === '/api/posts' && req.method === 'POST') {
      if (needProfile()) return true;
      if (limited(me)) return json(res, 429, { error: 'rate_limited' }), true;
      let buf; try { buf = await readBody(req, MAX_POST_BYTES); } catch { return json(res, 413, { error: 'too_large' }), true; }
      const mime = sniffImage(buf);
      if (!mime) return json(res, 415, { error: 'unsupported_image' }), true;
      let caption = ''; try { caption = clean(decodeURIComponent(String(req.headers['x-caption'] || '')), MAX_CAPTION); } catch {}
      return json(res, 200, { id: social.createPost(me, mime, buf, caption) }), true;
    }
    if ((r = m(/^\/api\/posts\/([0-9a-f]{16})(?:\/(photo|like|comments|report))?$/))) {
      const id = r[1], sub2 = r[2];
      if (!sub2 && req.method === 'DELETE') { const o = social.deletePost(me, id); return json(res, o.error ? 404 : 200, o), true; }
      if (sub2 === 'photo' && req.method === 'GET') {
        const a = social.postPhoto(me, id);
        if (!a) return json(res, 404, { error: 'not_found' }), true;
        res.writeHead(200, { 'content-type': a.mime, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
        return res.end(a.bytes), true;
      }
      if (sub2 === 'like' && (req.method === 'POST' || req.method === 'DELETE')) {
        if (needProfile()) return true;
        const o = social.like(me, id, req.method === 'POST'); return json(res, o.error ? 404 : 200, o), true;
      }
      if (sub2 === 'comments' && req.method === 'GET') {
        const l = social.comments(me, id); if (!l) return json(res, 404, { error: 'not_found' }), true;
        return json(res, 200, { comments: l.map((x) => ({ ...x, author: person(x.author, now) })) }), true;
      }
      if (sub2 === 'comments' && req.method === 'POST') {
        if (needProfile()) return true;
        if (limited(me)) return json(res, 429, { error: 'rate_limited' }), true;
        const b = await bodyJson(); const t = b && clean(b.text, MAX_TEXT);
        if (!t) return json(res, 400, { error: 'empty' }), true;
        const o = social.comment(me, id, t); return json(res, o.error ? 404 : 200, o), true;
      }
      if (sub2 === 'report' && req.method === 'POST') {
        const b = await bodyJson();
        const o = social.reportPost(me, id, clean(b && b.reason, 200)); return json(res, o.error === 'rate_limited' ? 429 : o.error ? 404 : 200, o), true;
      }
      return false;
    }
    // ---- messages
    if (path === '/api/chats' && req.method === 'GET') {
      return json(res, 200, { chats: social.chats(me).map((x) => ({ ...x, with: person(x.with, now) })) }), true;
    }
    if ((r = m(/^\/api\/chats\/([0-9a-f]{16})\/messages$/))) {
      if (req.method === 'GET') {
        const t = social.thread(me, r[1], Number(url.searchParams.get('after')) || 0);
        return json(res, t ? 200 : 403, t ? { messages: t } : { error: 'not_friends' }), true;
      }
      if (req.method === 'POST') {
        if (limited(me)) return json(res, 429, { error: 'rate_limited' }), true;
        const b = await bodyJson(); const t = b && clean(b.text, MAX_TEXT);
        if (!t) return json(res, 400, { error: 'empty' }), true;
        const o = social.sendMessage(me, r[1], t); return json(res, o.error ? 403 : 200, o), true;
      }
    }
    // ---- notifications / developer notices
    if (path === '/api/notifications' && req.method === 'GET') {
      const list = social.notifications(me).map((n) => ({ ...n, actor: n.actor ? person(n.actor, now) : null }));
      return json(res, 200, { notifications: list, developerNotices: social.devNotices() }), true;
    }
    if (path === '/api/notifications/read' && req.method === 'POST') { social.markNotificationsRead(me); return json(res, 200, { ok: true }), true; }
    return false;
  };
}
module.exports = { makeSocial, MAX_POST_BYTES };
