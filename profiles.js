'use strict';
/**
 * Profile rules: validation, privacy shaping and the HTTP API.
 * Pure functions are exported for unit tests; makeApi() wires them to HTTP.
 */
/** Exact age in whole years on `now` (a Date, UTC). Returns -1 for an invalid date. */
function ageOnDate(birthDate, now) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(birthDate));
  if (!m) return -1;
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return -1;
  let age = now.getUTCFullYear() - y;
  const nm = now.getUTCMonth() + 1, nd = now.getUTCDate();
  if (nm < mo || (nm === mo && nd < d)) age--;
  return age;
}

const MAX_AVATAR_BYTES = 256 * 1024;
const MAX_INTERESTS = 12;
const MIN_AGE = 18;

function nfc(s) { return String(s == null ? '' : s).normalize('NFC').trim(); }

/** Sniff the real image type from magic bytes. Returns mime or null. */
function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Validate an incoming profile change against the existing profile (or null).
 * Returns {ok:true, value} or {ok:false, error}.
 * Rules:
 *  - first save needs displayName, birthDate (YYYY-MM-DD) and gender;
 *  - age must be >= 18 (year-only, so the check is conservative);
 *  - country/language sent with source "auto" never overwrite a value the user
 *    set themselves (source "user"); the user can always change it.
 */
function validateProfile(input, existing, now) {
  const e = existing;
  const v = {
    displayName: e ? e.displayName : '',
    birthDate: e ? e.birthDate : '',
    gender: e ? e.gender : '',
    country: e ? e.country : null,
    countrySource: e ? e.countrySource : 'auto',
    language: e ? e.language : null,
    languageSource: e ? e.languageSource : 'auto',
    interests: e ? e.interests.slice() : [],
  };
  if (input.displayName !== undefined) {
    const n = nfc(input.displayName);
    if (n.length < 1 || n.length > 24) return { ok: false, error: 'bad_name' };
    v.displayName = n;
  }
  if (input.birthDate !== undefined) {
    const a = ageOnDate(input.birthDate, now);
    if (a < 0 || a > 110) return { ok: false, error: 'bad_birth_date' };
    // Birth date is locked after the first save so a refused or corrected age
    // cannot be edited around the 18+ rule.
    if (e && e.birthDate !== input.birthDate) return { ok: false, error: 'birth_date_locked' };
    v.birthDate = input.birthDate;
  }
  if (input.gender !== undefined) {
    if (!['male', 'female', 'other'].includes(input.gender)) return { ok: false, error: 'bad_gender' };
    v.gender = input.gender;
  }
  if (!v.displayName || !v.birthDate || !v.gender) return { ok: false, error: 'missing_required' };
  if (ageOnDate(v.birthDate, now) < MIN_AGE) return { ok: false, error: 'underage' };

  if (input.country !== undefined) {
    const src = input.countrySource === 'user' ? 'user' : 'auto';
    const c = input.country === null || input.country === '' ? null : String(input.country).toUpperCase();
    if (c !== null && !/^[A-Z]{2}$/.test(c)) return { ok: false, error: 'bad_country' };
    // An automatic guess never replaces the user's own choice.
    if (!(src === 'auto' && v.countrySource === 'user')) { v.country = c; v.countrySource = src; }
  }
  if (input.language !== undefined) {
    const src = input.languageSource === 'user' ? 'user' : 'auto';
    const l = input.language === null || input.language === '' ? null : String(input.language).toLowerCase().split(/[-_]/)[0];
    if (l !== null && !/^[a-z]{2,3}$/.test(l)) return { ok: false, error: 'bad_language' };
    if (!(src === 'auto' && v.languageSource === 'user')) { v.language = l; v.languageSource = src; }
  }
  if (input.interests !== undefined) {
    if (!Array.isArray(input.interests) || input.interests.length > MAX_INTERESTS) return { ok: false, error: 'bad_interests' };
    const seen = new Map();
    for (const raw of input.interests) {
      const t = nfc(raw);
      if (t.length < 1 || t.length > 24) return { ok: false, error: 'bad_interests' };
      seen.set(t.toLowerCase(), t);
    }
    v.interests = [...seen.values()];
  }
  return { ok: true, value: v };
}

const ageOf = (birthDate, now) => ageOnDate(birthDate, now);

/** What the owner sees about themselves. */
function ownView(p, now) {
  return {
    publicId: p.publicId,
    displayName: p.displayName,
    birthDate: p.birthDate,
    age: ageOf(p.birthDate, now),
    gender: p.gender,
    country: p.country,
    countrySource: p.countrySource,
    language: p.language,
    languageSource: p.languageSource,
    interests: p.interests,
    avatarVersion: p.avatarVersion,
  };
}

/**
 * What OTHER users may see. Deliberately excludes: Google sub, email, birth
 * year (only the derived age), language, how country was set, timestamps.
 */
function publicView(p, now) {
  return {
    id: p.publicId,
    displayName: p.displayName,
    gender: p.gender,
    age: ageOf(p.birthDate, now),
    country: p.country,
    interests: p.interests,
    avatarVersion: p.avatarVersion,
  };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0; let tooBig = false;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { if (!tooBig) { tooBig = true; chunks.length = 0; reject(Object.assign(new Error('too_large'), { status: 413 })); } return; }
      if (!tooBig) chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * @param {{store, verify:(token)=>Promise<object|null>, allows:(v)=>boolean,
 *          devMode:boolean, now?:()=>Date, maxWritesPerHour?:number}} deps
 * Returns async handler(req,res) -> true if the request was an /api/ request.
 */
function makeApi(deps) {
  const { store, verify, allows, devMode } = deps;
  const clock = deps.now || (() => new Date());
  const maxWrites = deps.maxWritesPerHour || 60;
  const writes = new Map(); // sub -> [timestamps]

  function limited(sub) {
    const now = Date.now();
    const arr = (writes.get(sub) || []).filter((t) => now - t < 3600e3);
    if (arr.length >= maxWrites) { writes.set(sub, arr); return true; }
    arr.push(now); writes.set(sub, arr); return false;
  }

  const json = (res, status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  };

  async function identify(req) {
    const h = String(req.headers.authorization || '');
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (devMode && !token && req.headers['x-dev-sub']) return { sub: 'dev-' + String(req.headers['x-dev-sub']).slice(0, 32) };
    const v = await verify(token);
    if (!v) return { error: 401 };
    if (!devMode && !allows(v)) return { error: 403 };
    return { sub: v.sub };
  }

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    if (!path.startsWith('/api/')) return false;
    try {
      const who = await identify(req);
      if (who.error) { json(res, who.error, { error: who.error === 401 ? 'auth_required' : 'not_allowed' }); return true; }
      const sub = who.sub;
      const Y = clock();

      if (path === '/api/me' && req.method === 'GET') {
        const p = store.get(sub);
        return json(res, p ? 200 : 404, p ? ownView(p, Y) : { error: 'no_profile' }), true;
      }
      if (path === '/api/me' && req.method === 'PUT') {
        if (limited(sub)) return json(res, 429, { error: 'rate_limited' }), true;
        let input;
        try { input = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8')); } catch (e) {
          return json(res, e.status || 400, { error: e.status === 413 ? 'too_large' : 'bad_json' }), true;
        }
        if (!input || typeof input !== 'object' || Array.isArray(input)) return json(res, 400, { error: 'bad_json' }), true;
        const r = validateProfile(input, store.get(sub), Y);
        if (!r.ok) return json(res, 400, { error: r.error }), true;
        return json(res, 200, ownView(store.save(sub, r.value), Y)), true;
      }
      if (path === '/api/me' && req.method === 'DELETE') {
        if (deps.onDelete) deps.onDelete(sub);
        store.deleteAll(sub);
        return json(res, 200, { deleted: true }), true;
      }
      if (path === '/api/me/avatar' && req.method === 'PUT') {
        if (!store.get(sub)) return json(res, 409, { error: 'no_profile' }), true;
        if (limited(sub)) return json(res, 429, { error: 'rate_limited' }), true;
        let buf;
        try { buf = await readBody(req, MAX_AVATAR_BYTES); } catch (e) { return json(res, 413, { error: 'too_large' }), true; }
        const mime = sniffImage(buf);
        if (!mime) return json(res, 415, { error: 'unsupported_image' }), true;
        return json(res, 200, { avatarVersion: store.setAvatar(sub, mime, buf) }), true;
      }
      if (path === '/api/me/avatar' && req.method === 'DELETE') {
        store.deleteAvatar(sub);
        return json(res, 200, { deleted: true }), true;
      }
      if (path === '/api/me/avatar' && req.method === 'GET') {
        const a = store.getAvatar(sub);
        if (!a) return json(res, 404, { error: 'no_avatar' }), true;
        res.writeHead(200, { 'content-type': a.mime, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
        return res.end(a.bytes), true;
      }
      let m;
      if ((m = path.match(/^\/api\/users\/([0-9a-f]{16})$/)) && req.method === 'GET') {
        const p = store.getByPublicId(m[1]);
        return json(res, p ? 200 : 404, p ? publicView(p, Y) : { error: 'not_found' }), true;
      }
      if ((m = path.match(/^\/api\/users\/([0-9a-f]{16})\/avatar$/)) && req.method === 'GET') {
        const p = store.getByPublicId(m[1]);
        const a = p && store.getAvatar(p.sub);
        if (!a) return json(res, 404, { error: 'not_found' }), true;
        res.writeHead(200, { 'content-type': a.mime, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
        return res.end(a.bytes), true;
      }
      if (deps.extra && (await deps.extra({ sub, req, res, path, url, now: Y, json, readBody, limited }))) return true;
      json(res, 404, { error: 'not_found' });
      return true;
    } catch (e) {
      console.error('api error:', e && e.message);
      json(res, 500, { error: 'server_error' });
      return true;
    }
  };
}

module.exports = { ageOnDate, validateProfile, ownView, publicView, sniffImage, makeApi, MAX_AVATAR_BYTES, MIN_AGE };
