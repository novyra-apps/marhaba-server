> **هذا المستودع مهجور** — الكود الحالي للسيرفر موجود في `novyra-apps/merhaba-app` داخل `apps/server`.

# Marhaba / Liqa signaling server

Matchmaking and WebRTC signaling server for the random video chat app. It only relays small JSON
messages; the video itself is peer to peer.

- Node.js, `ws` for sockets, `pg` for the database.
- Auth fails closed: every socket presents a Google ID token in `hello`, verified against Google's
  tokeninfo endpoint and audience-checked against `GOOGLE_CLIENT_ID`. Set `REQUIRE_VERIFIED_TOKEN=0`
  only for local development.
- Moderation lives in the database (reports, rate limits per reporter, auto-suspend after distinct
  reporters, bans, blocks), so it survives restarts.
- Protocol notes are in the header of `index.js`; the client side is the app's `SignalingClient`.

## Run

    npm install
    PORT=8080 GOOGLE_CLIENT_ID=<client-id> DB_PATH=./data.db npm start

Environment:

| variable | meaning |
|---|---|
| `PORT` | HTTP/WebSocket port |
| `GOOGLE_CLIENT_ID` | audience the Google ID tokens must carry |
| `DB_PATH` | SQLite file for reports, bans, blocks, profiles |
| `REQUIRE_VERIFIED_TOKEN` | `0` disables token checks; leave unset in production |
| `LIQA_LOCAL_ONLY` | local-only mode |

`start:node23` runs without `--experimental-sqlite`, for Node 23+.

No keys, tokens or database files are committed here.