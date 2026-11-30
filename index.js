'use strict';

/**
 * Liqa signaling + matchmaking server.
 *
 * Runs anywhere Node runs; it only relays small JSON messages - video goes P2P.
 *
 * Auth: production fails CLOSED. Every socket must present a Google ID token in
 * `hello`; it is verified against Google's tokeninfo endpoint (audience-checked
 * against GOOGLE_CLIENT_ID) and the user is keyed by the verified `sub`.
 * Set REQUIRE_VERIFIED_TOKEN=0 ONLY for local development.
 *
 * Moderation model (durable in SQLite via db.js, abuse-resistant):
 *  - Reports persist to the reports table.
 *  - A reporter can file at most REPORT_RATE_PER_HOUR reports/hour and at most
 *    one report per room (anti-brigading), enforced from the database so the
 *    limits survive restarts.
 *  - AUTO_SUSPEND_DISTINCT_REPORTERS distinct reporters within 24h trigger a
 *    24h SUSPENSION, not a permanent ban - permanent bans stay a human
 *    decision (review the reports table, then set kind='banned' in bans).
 *  - Suspensions and bans persist in the bans table and are enforced at hello.
 *  - Per-user block lists persist in the blocks table; the matcher honors them.
 *
 * Protocol: see app SignalingClient.kt.
 */

const http = require('http');
const https = require('https');
const { WebSocketServer } = require('ws');
const db = require('./db');
const { makeAllowlist } = require('./allowlist');
const allowlist = makeAllowlist(process.env);

const PORT = process.env.PORT || 8080;

// Fail closed by default; set to '0' explicitly for local development only.
const REQUIRE_VERIFIED_TOKEN = process.env.REQUIRE_VERIFIED_TOKEN !== '0';
// Expected token audience: the WEB OAuth client ID from the Google Cloud
// project (liqa-app-515718). Tokens issued for any other client are rejected.
const GOOGLE_CLIENT_ID =
  process.env.GOOGLE_CLIENT_ID ||
  '847844507071-tg72fad7clae88l8g50bg38kgepiuk64.apps.googleusercontent.com';

const REPORT_RATE_PER_HOUR = 5;
const AUTO_SUSPEND_DISTINCT_REPORTERS = 3;
const SUSPENSION_HOURS = 24;

/* -------------------------------- state --------------------------------- */

/** ws -> {sub, name, gender, region, room, filters, lastPartner, blocks} */
const clients = new Map();
const queue = [];
const rooms = new Map();
let roomSeq = 1;

const mirrorLib = require('./mirror');
let mirror = null; // set in boot() when PGHOST/DATABASE_URL is configured
const profileStore = require('./profile-store');
const { makeApi } = require('./profiles');
const profileApi = makeApi({
  store: profileStore,
  verify: (t) => verifyGoogleToken(t),
  allows: (v) => allowlist.allows(v),
  devMode: !REQUIRE_VERIFIED_TOKEN,
  extra: require('./social').makeSocial(),
  onDelete: (sub) => require('./social-store').deleteAll(sub),
});

/**
 * Acknowledged writes are durable: for any API call that is not a plain read, the HTTP response is held
 * until every change is in Postgres. If Postgres cannot take it the client gets 503, never a success.
 * (The change may still sit in the local copy and be saved by the background retry; the client was told it failed.)
 */
function holdUntilDurable(res, idemKey) {
  const w = res.writeHead.bind(res), wr = res.write.bind(res), e = res.end.bind(res);
  let head = null; const chunks = [];
  res.writeHead = (...a) => { head = a; return res; };
  res.write = (c) => { if (c != null) chunks.push(Buffer.from(c)); return true; };
  res.end = (c) => {
    if (c != null && typeof c !== 'function') chunks.push(Buffer.from(c));
    // Remember what the handler answered, so a retry with the same Idempotency-Key replays it instead of writing again.
    if (idemKey && head && head[0] >= 200 && head[0] < 300) idem.set(idemKey, { at: Date.now(), head, chunks: chunks.slice() });
    mirror.drain().then((ok) => {
      if (!ok) { w(503, { 'content-type': 'application/json' }); return e('{"error":"storage_unavailable"}'); }
      if (head) w(...head); for (const k of chunks) wr(k); e();
    });
    return res;
  };
}
// Idempotency-Key replay cache (in memory, 15 min). Keyed by caller token + method + path + key.
const idem = new Map();
setInterval(() => { const t = Date.now() - 15 * 60 * 1000; for (const [k, v] of idem) if (v.at < t) idem.delete(k); }, 60000).unref();
function idemKeyOf(req) {
  const k = req.headers['idempotency-key'];
  if (!k || String(k).length > 100) return null;
  const who = require('crypto').createHash('sha256').update(String(req.headers.authorization || req.headers['x-dev-sub'] || '')).digest('hex').slice(0, 16);
  return who + '|' + req.method + '|' + req.url + '|' + k;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url.split('?')[0] === '/api/storage-status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(mirror ? mirror.status() : { durable: false, note: 'local storage only' }));
  }
  if (mirror && req.url.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD') {
    const ik = idemKeyOf(req);
    const hit = ik && idem.get(ik);
    if (hit) {
      // Replay: the first attempt already ran. Answer with its result once everything is durable; do not run it again.
      const ok = await mirror.drain();
      if (!ok) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":"storage_unavailable"}'); }
      res.writeHead(...hit.head); for (const k of hit.chunks) res.write(k); return res.end();
    }
    holdUntilDurable(res, ik);
  }
  if (req.url.startsWith('/api/') && (await profileApi(req, res))) return;
  // Dev-only PC test peer (browser stands in for a second phone). Never served
  // when token verification is enforced.
  if (!REQUIRE_VERIFIED_TOKEN && req.url.startsWith('/peerlog?')) {
    console.log('[pc-peer] ' + decodeURIComponent(req.url.slice(9)).slice(0, 200));
    res.writeHead(204); return res.end();
  }
  if (!REQUIRE_VERIFIED_TOKEN && req.url.split('?')[0] === '/peer') {
    try {
      const html = require('fs').readFileSync(require('path').join(__dirname, 'test', 'pc-peer.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(html);
    } catch { /* fall through to health */ }
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, clients: clients.size, waiting: queue.length }));
});

const wss = new WebSocketServer({ server, path: '/ws' });

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

/** Verify a Google ID token against Google's tokeninfo endpoint. */
function verifyGoogleToken(token) {
  return new Promise((resolve) => {
    if (!token) return resolve(null);
    const url =
      'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token);
    https
      .get(url, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            const info = JSON.parse(body);
            const audOk = info.aud === GOOGLE_CLIENT_ID;
            if (res.statusCode === 200 && audOk && info.sub && Number(info.exp) * 1000 > Date.now()) {
              resolve({
                sub: 'g:' + info.sub,
                email: info.email || '',
                emailVerified: info.email_verified === true || info.email_verified === 'true',
                name: info.name || '',
              });
            } else {
              resolve(null);
            }
          } catch {
            resolve(null);
          }
        });
      })
      .on('error', () => resolve(null));
  });
}

function publicProfile(p) {
  const base = { name: p.name, gender: p.gender, region: p.region, sub: p.sub };
  // Saved-profile facts for the call screen (verified age, country, public id).
  // Only what publicView already exposes to other users; never email or birth date.
  try {
    const prof = require('./profile-store').get(p.sub);
    if (prof) {
      const v = require('./profiles').publicView(prof, new Date());
      return { ...base, name: v.displayName || base.name, gender: v.gender || base.gender, id: v.id, age: v.age, country: v.country, interests: v.interests };
    }
  } catch (e) { /* fall back to the socket-declared fields */ }
  return base;
}

const { compatible, normalizeFilters } = require('./match-rules');

function tryMatch(ws) {
  const me = clients.get(ws);
  if (!me) return;
  for (let i = 0; i < queue.length; i++) {
    const other = queue[i];
    if (other === ws || other.readyState !== 1) {
      queue.splice(i, 1);
      i--;
      continue;
    }
    const them = clients.get(other);
    if (!them) {
      queue.splice(i, 1);
      i--;
      continue;
    }
    // Avoid instantly re-matching with the person just skipped, unless they
    // are the only candidate left in the queue.
    const isLastPartner = me.lastPartner && me.lastPartner === them.sub;
    if (compatible(me, them) && !(isLastPartner && queue.length > 1)) {
      queue.splice(i, 1);
      const roomId = 'room-' + roomSeq++;
      rooms.set(roomId, [ws, other]);
      me.room = roomId;
      them.room = roomId;
      me.lastPartner = them.sub;
      them.lastPartner = me.sub;
      send(ws, { type: 'matched', room: roomId, initiator: true, peer: publicProfile(them) });
      send(other, { type: 'matched', room: roomId, initiator: false, peer: publicProfile(me) });
      console.log(`matched ${roomId}: "${me.name}" <-> "${them.name}"`);
      return;
    }
  }
  if (!queue.includes(ws)) queue.push(ws);
  send(ws, { type: 'queued' });
}

function leaveRoom(ws, { requeue } = { requeue: false }) {
  const me = clients.get(ws);
  if (!me || !me.room) return;
  const roomId = me.room;
  const pair = rooms.get(roomId);
  rooms.delete(roomId);
  me.room = null;
  if (pair) {
    const other = pair.find((s) => s !== ws);
    if (other && other.readyState === 1) {
      const them = clients.get(other);
      if (them) {
        them.room = null;
        send(other, { type: 'peer_left' });
        if (requeue) tryMatch(other);
      }
    }
  }
}

function removeFromQueue(ws) {
  const i = queue.indexOf(ws);
  if (i >= 0) queue.splice(i, 1);
}

/* ------------------------------ moderation ------------------------------ */

/**
 * Record a report. Returns true when accepted, false when rate-limited or a
 * duplicate for this room. Auto-suspends the reported user (24h) once
 * AUTO_SUSPEND_DISTINCT_REPORTERS distinct reporters reported them in 24h.
 * Permanent bans remain a human decision (bans table, kind='banned').
 * All limits and counts come from the database, so they survive restarts.
 */
/**
 * Block/report/suspend over the old WebSocket protocol have no HTTP response to hold. Wait until the change is in Postgres,
 * then send an ack (old apps ignore unknown message types, so they are unaffected). If Postgres cannot take it, tell the
 * client with storage_error and keep retrying in the background; the failure is logged.
 */
function ackDurable(ws, type) {
  if (!mirror) return send(ws, { type });
  mirror.drain().then((ok) => {
    if (ok) send(ws, { type });
    else { console.error('[mirror] ' + type + ' not durable yet'); send(ws, { type: 'storage_error', of: type }); }
  });
}
function handleReport(ws, reporter, room, reason) {
  const now = Date.now();
  const hourAgo = now - 3600 * 1000;
  const dayAgo = now - 24 * 3600 * 1000;

  const recent = db.recentReportsBy(reporter.sub, hourAgo);
  if (recent.length >= REPORT_RATE_PER_HOUR) return false;
  if (recent.some((r) => r.room === room)) return false;

  const pair = rooms.get(room);
  const otherWs = pair ? pair.find((s) => s !== ws) : null;
  const reported = otherWs ? clients.get(otherWs) : null;

  const entry = {
    at: now,
    room: String(room || ''),
    reason: String(reason || '').slice(0, 100),
    reporterSub: reporter.sub,
    reporterName: reporter.name,
    reportedSub: reported ? reported.sub : '?',
    reportedName: reported ? reported.name : 'unknown',
  };
  db.addReport(entry);
  if (mirror) mirror.flush();
  console.log('report:', entry);

  if (reported) {
    const distinct = db.distinctReporters(reported.sub, dayAgo);
    if (distinct >= AUTO_SUSPEND_DISTINCT_REPORTERS && !db.banKind(reported.sub)) {
      db.suspend(reported.sub, SUSPENSION_HOURS, `${distinct} distinct reporters in 24h`);
      if (mirror) mirror.flush();
      console.log(`auto-suspended ${reported.sub} for ${SUSPENSION_HOURS}h (${distinct} distinct reporters)`);
      const target = [...clients.entries()].find(([, v]) => v.sub === reported.sub);
      if (target) {
        send(target[0], { type: 'error', message: 'suspended' });
        target[0].close(4003, 'suspended');
      }
    }
  }
  return true;
}

/* -------------------------------- wiring -------------------------------- */

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: 'error', message: 'bad_json' });
    }

    switch (msg.type) {
      case 'hello': {
        const token = typeof msg.token === 'string' ? msg.token : '';
        verifyGoogleToken(token).then((verified) => {
          if (!verified && REQUIRE_VERIFIED_TOKEN) {
            send(ws, { type: 'error', message: 'auth_required' });
            return ws.close(4001, 'auth_required');
          }
          // Pilot allowlist: a verified Google account that is not allowed is
          // rejected before anything about it is stored or matched.
          if (verified && REQUIRE_VERIFIED_TOKEN && !allowlist.allows(verified)) {
            send(ws, { type: 'error', message: 'not_allowed' });
            return ws.close(4004, 'not_allowed');
          }
          // Dev mode (REQUIRE_VERIFIED_TOKEN=0) accepts a stable devSub so
          // local tests can keep one identity across reconnects/restarts.
          // Production never reaches this branch without a verified token.
          const sub = verified
            ? verified.sub
            : !REQUIRE_VERIFIED_TOKEN && typeof msg.devSub === 'string' && msg.devSub
              ? 'dev-' + msg.devSub.slice(0, 32)
              : 'anon-' + Math.random().toString(36).slice(2, 10);
          const kind = db.banKind(sub);
          if (kind) {
            send(ws, { type: 'error', message: kind });
            return ws.close(4003, kind);
          }
          const profile = {
            sub,
            email: verified ? verified.email : '',
            name: String(msg.name || (verified && verified.name) || 'ضيف').slice(0, 24),
            gender: ['male', 'female', 'other'].includes(msg.gender) ? msg.gender : 'other',
            region: String(msg.region || 'world'),
          };
          if (verified) db.upsertUser(profile);
          clients.set(ws, {
            ...profile,
            room: null,
            filters: normalizeFilters({}),
            lastPartner: null,
            blocks: new Set(db.listBlocks(sub)),
          });
          send(ws, { type: 'ready' });
        });
        break;
      }
      case 'find': {
        const me = clients.get(ws);
        if (!me) return;
        me.filters = normalizeFilters(msg);
        // country/language come from the saved profile (user-correctable), never from the socket
        const prof = require('./profile-store').get(me.sub);
        me.country = prof ? prof.country : null;
        me.language = prof ? prof.language : null;
        leaveRoom(ws, { requeue: true });
        removeFromQueue(ws);
        tryMatch(ws);
        break;
      }
      case 'signal': {
        const me = clients.get(ws);
        if (!me || !me.room || me.room !== msg.room) return;
        const pair = rooms.get(msg.room);
        if (!pair) return;
        const other = pair.find((s) => s !== ws);
        if (other) send(other, { type: 'signal', data: msg.data });
        break;
      }
      case 'next': {
        leaveRoom(ws, { requeue: true });
        removeFromQueue(ws);
        tryMatch(ws);
        break;
      }
      case 'leave': {
        leaveRoom(ws, { requeue: true });
        removeFromQueue(ws);
        break;
      }
      case 'block': {
        const me = clients.get(ws);
        const sub = String(msg.sub || '');
        if (me && sub) {
          me.blocks.add(sub);
          db.addBlock(me.sub, sub);
          ackDurable(ws, 'block_ack');
        }
        break;
      }
      case 'report': {
        const me = clients.get(ws);
        if (!me) return;
        const accepted = handleReport(ws, me, String(msg.room || me.room || ''), msg.reason);
        if (accepted) ackDurable(ws, 'report_ack');
        break;
      }
    }
  });

  ws.on('close', () => {
    leaveRoom(ws, { requeue: true });
    removeFromQueue(ws);
    clients.delete(ws);
  });
});

// Keepalive: ping every 25s, drop connections that do not answer by the next
// round. Also keeps hosts that idle-close quiet sockets from dropping clients.
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 25000);

setInterval(() => {
  for (const ws of [...clients.keys()]) {
    if (ws.readyState !== 1) {
      leaveRoom(ws, { requeue: true });
      removeFromQueue(ws);
      clients.delete(ws);
    }
  }
}, 30000);

async function boot() {
  const pool = mirrorLib.poolFromEnv();
  if (pool) {
    mirror = mirrorLib.makeMirror({ sqlite: db.handle, pg: pool });
    try { await mirror.start(); }
    catch (e) { console.error('[mirror] durable store unavailable, refusing to run without it:', e.message); process.exit(1); }
    const bye = async () => { try { await mirror.stop(); } finally { process.exit(0); } };
    process.on('SIGTERM', bye); process.on('SIGINT', bye);
  } else if (!REQUIRE_VERIFIED_TOKEN || process.env.LIQA_LOCAL_ONLY === '1') {
    if (process.env.RENDER) { console.error('[boot] refusing to run on Render with token checks off or local-only storage'); process.exit(1); }
    console.log('[mirror] LOCAL-ONLY storage (development): wiped when the host restarts');
  } else {
    console.error('[boot] refusing to start: no DATABASE_URL/PGHOST, so storage would be local and empty after a restart. ' +
      'Set the Postgres env vars, or LIQA_LOCAL_ONLY=1 for a deliberate local-only run (never for the pilot).');
    process.exit(1);
  }
  listen();
}
function listen() { server.listen(PORT, () => {
  console.log(
    `liqa-server listening on :${PORT} (ws path /ws), ` +
      `token verification ${REQUIRE_VERIFIED_TOKEN ? 'ENFORCED' : 'OFF (dev mode)'}` +
      (REQUIRE_VERIFIED_TOKEN
        ? `, allowlist ${allowlist.open ? 'OPEN REGISTRATION' : allowlist.emails.size + ' email(s)'}`
        : '')
  );
}); }
boot();
