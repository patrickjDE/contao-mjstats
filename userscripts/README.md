# MJS sync userscript

`mjs-sync.user.js` sends your Mahjong Soul (EN) games to the Contao site. It reads the traffic the game
client already sends and receives. By default, it only sends requests to the game server itself when you
start `fetchReplays()` by hand; an optional config toggle can start fetching after game-list rows are uploaded.

## Server (once)

1. Set a random token in the Contao project's `.env.local`, e.g. from `openssl rand -hex 32`:
   ```
   MJS_IMPORT_TOKEN=<token>
   ```
2. Clear the cache (`vendor/bin/contao-console cache:clear`).
3. Check the endpoint. A 400 "accountId missing" means it works:
   ```sh
   curl -i -X POST https://<site>/_mjs/import -H "Authorization: Bearer <token>" -d '{}'
   ```
   A 401 means the token doesn't match, a 503 means it isn't set, and a 404 means the route cache needs clearing.

## Browser (each browser / profile)

1. Install [Tampermonkey](https://www.tampermonkey.net/), then install `mjs-sync.user.js` (open it from
   Tampermonkey's dashboard, *Utilities → Import from file*, or paste it into a new script).
2. Open the game at https://mahjongsoul.game.yo-star.com/ and log in.
3. In the web console (F12), run once:
   ```js
   __mjs.sync.configure('https://<site>/_mjs/import', '<token>')
   ```
   To enable automatic fetching after successful game-list uploads, use the optional third argument:
   ```js
   __mjs.sync.configure('https://<site>/_mjs/import', '<token>', { autoFetchReplays: true })
   ```
   To change options later without resupplying the URL or token:
   ```js
   __mjs.sync.configure({ autoFetchReplays: true })
   ```
   Options are updated together, by key: supplied keys change while other saved options and the URL/token remain
   unchanged. `autoFetchReplays` is off by default; pass `{ autoFetchReplays: false }` to turn it off. Omitting
   the option when reconfiguring the URL or token preserves its current setting. Configuration is stored in this
   browser profile.
4. If you use a content blocker (uMatrix, uBlock in advanced mode, …), allow XHR/fetch from the game page to
   `<site>`, and save the rule.
5. Open your game records. Within a few seconds the console logs `[MJS] sync: N stored, 0 rejected, 0 still queued`.
   With automatic fetching enabled, after at least one new game row is stored, replay fetching starts after five
   seconds. Open any replay once in the current page/session first so the userscript has a request template.

The URL, token and the list of what was already sent are kept in the game page's `localStorage`, so each
browser or profile is set up separately. A new browser starts with an empty sent log and sends again whatever
the client loads there. That is harmless: the server matches games by UUID and updates instead of duplicating.

## What gets sent

- **Game list:** every page of your records that the client loads (one row per game). To backfill old games,
  filter the records by date and page back to the oldest game.
- **Replays:** a replay when you open it (the full decoded log, used for per-round stats).

## Fetching missing replays

Per-round stats need a replay for each game. To manually fetch the ones the server doesn't have yet:

1. Open any replay in the client (its request is copied for the others), then close it again.
2. In the console:
   ```js
   __mjs.sync.fetchReplays()                          // all missing, one every 5-7.5 s
   __mjs.sync.fetchReplays({ delay: 8000, limit: 100 }) // slower, at most 100
   ```
3. Leave the tab open. Progress is logged every 10 replays; `__mjs.sync.replayStatus()` shows it at any time,
   `__mjs.sync.stopReplays()` stops after the current one.

The list of missing replays comes from the server (ranked games without a replay, newest first), so it works
the same in every browser, and a stopped run simply continues where it left off. The script stops by itself
at the first error (e.g. when the game server refuses; `replayStatus().error` says why) or when the connection
closes. The wait between replays is random, between `delay` and 1.5 × `delay`. The minimum
delay is 2 s; at the default, about 1600 replays take almost 3 hours.

## Console commands

| Command | Does |
|---|---|
| `__mjs.sync.status()` | Configuration, account, queued items, sent counts, rejections this session |
| `__mjs.sync.flush()` | Send queued items now |
| `__mjs.sync.forget()` | Clear the sent log, so everything seen from now on is sent again |
| `__mjs.sync.fetchReplays({ delay, limit })` | Fetch the replays the server is missing (see above) |
| `__mjs.sync.replayStatus()` / `stopReplays()` | Progress of / stop the replay fetching |
| `__mjs.reloadSchema()` | Download the protobuf schema again (after a game update, if decoding fails) |

The token can be read by any script on the game page. If it leaks, change `MJS_IMPORT_TOKEN` and run
`configure()` again.
