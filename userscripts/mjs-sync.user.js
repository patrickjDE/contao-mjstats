// ==UserScript==
// @name         MJS sync
// @namespace    patrickj-mjs
// @version      1.1.1
// @description  Decodes the Mahjong Soul client's own WebSocket traffic and sends your game list and replays to your Contao site; does not actively send requests to the game servers, unless configured that way.
// @match        https://mahjongsoul.game.yo-star.com/*
// @require      https://cdn.jsdelivr.net/npm/protobufjs@7.4.0/dist/light/protobuf.min.js#sha256=1da001f4c01a5cd050ebca0668bcb4541b44b57f944ad4661b8a4ccaaf29958b
// @run-at       document-start
// @grant        none
// @sandbox      raw
// ==/UserScript==

/*
 * This script only talks to the game server when you start fetchReplays() by hand or enable autoFetchReplays. Otherwise it:
 *   1. downloads the public protobuf schema (liqi.json) from the game's static web host
 *      (the EN client is a Unity build with the schema compiled in, so it never loads it itself),
 *   2. reads every WebSocket frame the client sends/receives and decodes it with that schema,
 *   3. sends game list entries and opened replays to your Contao site (POST /_mjs/import).
 *
 * Setup, once, in the web console (F12) on the game page:
 *   __mjs.sync.configure('https://your-site.example/_mjs/import', 'the MJS_IMPORT_TOKEN value', { autoFetchReplays: true })
 * The URL and token are kept in this page's localStorage.
 *
 * What gets sent, and when:
 *   - game list pages (Records screen, each page you load)   -> one row per game
 *   - a replay when you open it                                -> full decoded log, stored with the game
 *   - optionally, missing replays after a successful game-list upload -> fetched after a short delay
 * Everything the server confirms is remembered in localStorage and never sent again.
 *
 * Console API:
 *   __mjs.sync.status()        configuration, account, queue and sent counts
 *   __mjs.sync.flush()         send queued items now
 *   __mjs.sync.forget()        clear the sent log, so everything seen from now on is sent again
 *   __mjs.sync.fetchReplays({delay, limit})   fetch the replays the server is missing (open one replay first)
 *   __mjs.sync.stopReplays() / replayStatus()
 *   __mjs.methods()            counts per decoded method / notification
 *   __mjs.log / __mjs.errors   decoded entries / frames that could not be decoded
 *   __mjs.dump('GameRecord')   download decoded entries (all, or those whose name contains the string)
 *
 * Frame format:
 *   01 <Wrapper>                  server push (notify)
 *   02 <idx u16 LE> <Wrapper>     request
 *   03 <idx u16 LE> <Wrapper>     response (Wrapper.name empty, matched to request by idx)
 *   Wrapper = { name: ".lq.Service.method" | ".lq.NotifyType", data: bytes }
 */
(function () {
    'use strict';

    const TAG = '[MJS]';
    const MAX_ENTRIES = 300;
    const MAX_PENDING = 2000;
    const MAX_ERRORS = 50;
    const TO_OBJECT = { longs: String, enums: String, bytes: String, defaults: false };
    // Obfuscation used for in-game ActionPrototype payloads (from community tools; unverified here).
    const XOR_KEYS = [0x84, 0x5e, 0x4e, 0x42, 0x39, 0xa2, 0x1f, 0x60, 0x1c];

    const pb = window.protobuf; // captured now; the game may load its own copy later
    const origFetch = window.fetch.bind(window);
    const log = [];
    const errors = [];
    const pendingFrames = [];
    const seen = new Map();
    const openRequests = new WeakMap(); // socket -> Map(idx -> request entry)

    let root = null;
    let Wrapper = null;
    let schemaSource = null;

    if (!pb) console.warn(TAG, 'protobuf.js not available, frames will be queued but never decoded');

    // ---------- helpers ----------

    function toBase64(bytes) {
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return btoa(bin);
    }

    function unxor(bytes) {
        const out = new Uint8Array(bytes);
        for (let i = 0; i < out.length; i++) {
            out[i] ^= ((23 ^ out.length) + 5 * i + XOR_KEYS[i % XOR_KEYS.length]) & 0xff;
        }
        return out;
    }

    function readStorage(key, fallback) {
        try {
            const v = localStorage.getItem(key);
            return v === null ? fallback : JSON.parse(v);
        } catch (e) {
            return fallback;
        }
    }

    function writeStorage(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch (e) {
            console.warn(TAG, 'localStorage write failed for', key, e);
            return false;
        }
    }

    // ---------- debug log (with token redaction) ----------

    // Login traffic carries access tokens: the log keeps only the field names, never the values.
    const SENSITIVE = /oauth2|login|auth|token|passport/i;

    function redact(obj) {
        if (!obj || typeof obj !== 'object') return obj;
        const out = Array.isArray(obj) ? [] : {};
        for (const k of Object.keys(obj)) {
            out[k] = (obj[k] && typeof obj[k] === 'object') ? redact(obj[k]) : '[redacted]';
        }
        return out;
    }

    function record(entry) {
        try { sync.onDecoded(entry); } catch (e) { console.warn(TAG, 'sync error', e); }
        if (entry.own) return; // replays fetched by fetchReplays(): synced, but too big for the debug log

        if (SENSITIVE.test(entry.name)) {
            for (const k of ['req', 'res', 'data', 'reqRaw', 'resRaw']) {
                if (k in entry) entry[k] = typeof entry[k] === 'string' ? '[redacted]' : redact(entry[k]);
            }
        }
        log.push(entry);
        if (log.length > MAX_ENTRIES) log.shift();

        seen.set(entry.name, (seen.get(entry.name) || 0) + 1);
    }

    function recordError(stage, bytes, err, extra) {
        // The Wrapper name is plain text near the start of the frame; drop the raw bytes of login frames.
        const head = bytes ? String.fromCharCode.apply(null, bytes.subarray(0, 80)) : '';
        const raw = !bytes ? null : (SENSITIVE.test(head) ? '[redacted]' : toBase64(bytes));
        errors.push({ stage, error: String(err), t: Date.now(), raw, ...extra });
        if (errors.length > MAX_ERRORS) errors.shift();
        console.warn(TAG, 'decode error', stage, err);
    }

    // ---------- schema ----------

    function setSchema(json, url) {
        if (root || !pb) return;
        try {
            root = pb.Root.fromJSON(json);
            Wrapper = root.lookupType('.lq.Wrapper');
            schemaSource = url;
            console.log(TAG, 'schema loaded from', url, `- decoding ${pendingFrames.length} queued frames`);
            const queued = pendingFrames.splice(0);
            queued.forEach(f => decodeFrame(f.ws, f.dir, f.bytes, f.t));
        } catch (e) {
            root = null;
            Wrapper = null;
            console.warn(TAG, 'could not load schema from', url, e);
        }
    }

    // The static liqi.json is still published:
    //   /version.json -> {version} -> /resversion{version}.json (~12 MB) -> res/proto/liqi.json prefix
    // Public static files on the game's web host, not game-server API calls.
    // Cached in localStorage per game version, so the big list is only fetched after updates.
    const SCHEMA_CACHE_KEY = 'mjsDiscovery.schema';
    const fetchJson = url => origFetch(url, { cache: 'no-cache' }).then(r => {
        if (!r.ok) throw new Error(`${r.status} for ${url}`);
        return r.json();
    });

    async function loadSchema(force) {
        const base = location.origin + '/';
        const { version } = await fetchJson(base + 'version.json');

        if (!force) {
            const cached = readStorage(SCHEMA_CACHE_KEY, null);
            if (cached && cached.version === version) {
                setSchema(cached.schema, `cache (${cached.url})`);
                return;
            }
        }

        const resversion = await fetchJson(`${base}resversion${version}.json`);
        const entry = resversion.res && resversion.res['res/proto/liqi.json'];
        if (!entry) throw new Error('res/proto/liqi.json not listed in resversion' + version);

        const url = `${base}${entry.prefix}/res/proto/liqi.json`;
        const schema = await fetchJson(url);
        writeStorage(SCHEMA_CACHE_KEY, { version, url, schema });
        setSchema(schema, url);
    }

    const startLoad = force => loadSchema(force).catch(e => console.warn(TAG, 'schema download failed', e));

    // ---------- decoding ----------

    function lookupMethod(fullName) {
        const i = fullName.lastIndexOf('.');
        const service = root.lookup(fullName.slice(0, i));
        const method = service && service.methods && service.methods[fullName.slice(i + 1)];
        if (!method) throw new Error('unknown method ' + fullName);
        method.resolve();
        return method;
    }

    function decodeAs(type, bytes) {
        return type.toObject(type.decode(bytes), TO_OBJECT);
    }

    // Decodes bytes that contain a Wrapper and expands known nested payloads.
    function decodeWrapped(bytes, allowXor) {
        const w = Wrapper.decode(bytes);
        const type = root.lookupType(w.name);
        let msg;
        let xor = false;
        try {
            msg = type.decode(w.data);
        } catch (e) {
            if (!allowXor) throw e;
            msg = type.decode(unxor(w.data));
            xor = true;
        }
        const obj = type.toObject(msg, TO_OBJECT);
        expandNested(msg, obj);
        return { _type: w.name, ...(xor ? { _xor: true } : {}), ...obj };
    }

    function tryWrapped(bytes, allowXor) {
        try {
            return decodeWrapped(bytes, allowXor);
        } catch (e) {
            return { _undecoded: toBase64(bytes), _error: String(e) };
        }
    }

    // Game records (GameDetailRecords) keep their rounds as nested Wrappers:
    //   v1: records[] = bytes, v2: actions[].result = bytes
    function expandNested(msg, obj) {
        if (Array.isArray(msg.records) && msg.records.length && msg.records[0] instanceof Uint8Array) {
            obj.records = msg.records.map(b => tryWrapped(b, true));
        }
        if (Array.isArray(msg.actions)) {
            obj.actions = msg.actions.map((a, i) => (a.result && a.result.length)
                ? { ...obj.actions[i], result: tryWrapped(a.result, true) }
                : obj.actions[i]);
        }
    }

    function handleFrame(ws, dir, data) {
        let bytes;
        if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
        else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
        else if (data instanceof Blob) { data.arrayBuffer().then(b => handleFrame(ws, dir, b)); return; }
        else return; // text frames are not part of the protocol

        const t = Date.now();
        if (!root) {
            pendingFrames.push({ ws, dir, bytes, t });
            if (pendingFrames.length > MAX_PENDING) pendingFrames.shift();
            return;
        }
        decodeFrame(ws, dir, bytes, t);
    }

    function decodeFrame(ws, dir, bytes, t) {
        try {
            const kind = bytes[0];
            let requests = openRequests.get(ws);
            if (!requests) openRequests.set(ws, requests = new Map());

            if (kind === 1) {
                const w = Wrapper.decode(bytes.subarray(1));
                const type = root.lookupType(w.name);
                const msg = type.decode(w.data);
                const data = type.toObject(msg, TO_OBJECT);
                // In-game actions arrive as ActionPrototype { step, name, data } with obfuscated data.
                if (w.name.endsWith('ActionPrototype') && msg.name && msg.data) {
                    try {
                        data.decoded = decodeAs(root.lookupType('.lq.' + msg.name), unxor(msg.data));
                    } catch (e) {
                        data.decodeError = String(e);
                    }
                }
                record({ kind: 'notify', name: w.name, t, url: ws.url, data });
                return;
            }

            const idx = bytes[1] | (bytes[2] << 8);
            const w = Wrapper.decode(bytes.subarray(3));

            if (kind === 2) {
                const entry = { kind: 'req', name: w.name, idx, t, url: ws.url, dir };
                try {
                    entry.req = decodeAs(lookupMethod(w.name).resolvedRequestType, w.data);
                } catch (e) {
                    entry.reqError = String(e);
                    entry.reqRaw = toBase64(w.data);
                }
                requests.set(idx, entry);
                if (dir === 'out') fetcher.onRequest(ws, entry);
                return;
            }

            if (kind === 3) {
                const entry = requests.get(idx) || { kind: 'req', name: '(unmatched)', idx, url: ws.url };
                requests.delete(idx);
                if (fetcher.isOwn(ws, idx)) entry.own = true;
                entry.ms = t - (entry.t || t);
                try {
                    const method = lookupMethod(entry.name);
                    const msg = method.resolvedResponseType.decode(w.data);
                    entry.res = method.resolvedResponseType.toObject(msg, TO_OBJECT);
                    // fetchGameRecord: the full log is a nested Wrapper in `data` (or a download URL in `data_url`)
                    if (msg.data instanceof Uint8Array && msg.data.length) {
                        entry.res.dataDecoded = tryWrapped(msg.data, true);
                    }
                } catch (e) {
                    entry.resError = String(e);
                    entry.resRaw = toBase64(w.data);
                }
                record(entry);
                if (entry.own) fetcher.onResponse(ws, idx, entry);
                return;
            }

            recordError('unknown-kind', bytes, 'first byte ' + kind, { dir, url: ws.url });
        } catch (e) {
            recordError('frame', bytes, e, { dir, url: ws.url });
        }
    }

    // ---------- sync to Contao ----------

    const sync = (() => {
        const CONFIG_KEY = 'mjsSync.config';
        const SENT_KEY = 'mjsSync.sent';
        const GAME_BATCH = 50;
        const RETRY_MS = 60000;
        const DEBOUNCE_MS = 1500;
        const AUTO_FETCH_DELAY_MS = 3000;

        const sent = new Set(readStorage(SENT_KEY, []));
        const queue = new Map(); // key -> { key, kind: 'game' | 'replay', payload }
        let accountId = null;
        let timer = null;
        let autoFetchTimer = null;
        let flushing = false;
        let warnedUnconfigured = false;
        let lastResult = null;

        const config = () => readStorage(CONFIG_KEY, null);
        const configOptions = cfg => ({
            ...(cfg && Object.prototype.hasOwnProperty.call(cfg, 'autoFetchReplays')
                ? { autoFetchReplays: cfg.autoFetchReplays }
                : {}),
            ...(cfg && cfg.options && typeof cfg.options === 'object' && !Array.isArray(cfg.options) ? cfg.options : {}),
        });

        function enqueue(kind, uuid, payload) {
            if (!uuid) return;
            const key = `${kind}:${uuid}`;
            if (sent.has(key) || queue.has(key)) return;
            queue.set(key, { key, kind, payload });
            schedule(DEBOUNCE_MS);
        }

        function schedule(ms) {
            clearTimeout(timer);
            timer = setTimeout(flush, ms);
        }

        function scheduleAutoFetch() {
            clearTimeout(autoFetchTimer);
            autoFetchTimer = setTimeout(() => {
                autoFetchTimer = null;
                const cfg = config();
                if (!cfg || configOptions(cfg).autoFetchReplays !== true) return;
                fetcher.run()
                    .then(result => console.log(TAG, 'replays: auto-fetch', result))
                    .catch(e => console.warn(TAG, 'replays: auto-fetch failed', e));
            }, AUTO_FETCH_DELAY_MS);
        }

        function markSent(key) {
            sent.add(key);
            queue.delete(key);
        }

        function onDecoded(entry) {
            if (entry.kind !== 'req' || !entry.res || entry.res.error) return;
            const res = entry.res;
            const method = entry.name.slice(entry.name.lastIndexOf('.') + 1);

            if (method === 'oauth2Login' && res.account_id) {
                accountId = Number(res.account_id);
                console.log(TAG, 'sync: logged in as account', accountId);
                if (queue.size) schedule(DEBOUNCE_MS);
                return;
            }

            if (/^fetch(Next)?GameRecordList/.test(method)) {
                const list = res.entries || res.record_list || [];
                list.forEach(e => enqueue('game', e.uuid, e));
                return;
            }

            if (method === 'fetchGameRecord' && res.head) {
                if (!res.dataDecoded) {
                    console.warn(TAG, 'sync: replay', res.head.uuid, 'came without inline data',
                        res.data_url ? '(download URL, not supported yet)' : '');
                    return;
                }
                enqueue('replay', res.head.uuid, { uuid: res.head.uuid, head: res.head, data: res.dataDecoded });
            }
        }

        // Ranked games the server has no replay for (newest first), regardless of what this browser sent
        async function missingReplays() {
            const cfg = config();
            if (!cfg || !cfg.url || !cfg.token) throw new Error('not configured, run __mjs.sync.configure(url, token)');
            if (!accountId) throw new Error('account unknown (login not seen yet)');
            const url = new URL('missing', cfg.url);
            url.searchParams.set('accountId', accountId);
            const res = await origFetch(url, { headers: { Authorization: 'Bearer ' + cfg.token } });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(`HTTP ${res.status}: ${json.error || res.statusText}`);
            return json.uuids || [];
        }

        async function post(cfg, body) {
            const res = await origFetch(cfg.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.token },
                body: JSON.stringify(body),
            });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(`HTTP ${res.status}: ${json.error || res.statusText}`);
            return json;
        }

        // Rejections of this page session (key => server error); not persisted, a reload retries them when the game sends them again
        const rejected = new Map();

        async function flush() {
            clearTimeout(timer);
            if (flushing || !queue.size) return;

            const cfg = config();
            if (!cfg || !cfg.url || !cfg.token) {
                if (!warnedUnconfigured) {
                    console.warn(TAG, `sync: not configured, ${queue.size} item(s) waiting. Run __mjs.sync.configure(url, token)`);
                    warnedUnconfigured = true;
                }
                return;
            }
            if (!accountId) {
                console.warn(TAG, 'sync: account unknown (login not seen yet), retrying later');
                schedule(RETRY_MS);
                return;
            }

            flushing = true;
            const items = [...queue.values()];
            const games = items.filter(i => i.kind === 'game');
            const replays = items.filter(i => i.kind === 'replay');
            const batches = [];
            for (let i = 0; i < games.length; i += GAME_BATCH) {
                batches.push({ accountId, games: games.slice(i, i + GAME_BATCH).map(g => g.payload) });
            }
            replays.forEach(r => batches.push({ accountId, replays: [r.payload] }));

            let accepted = 0;
            let acceptedGames = 0;
            let failed = 0;
            let networkError = null;
            try {
                for (const body of batches) {
                    const result = await post(cfg, body);
                    (result.accepted || []).forEach(key => {
                        markSent(key);
                        accepted++;
                        if (key.startsWith('game:')) acceptedGames++;
                    });
                    // Rejected items will not get better by retrying: drop them from the queue, but don't mark them sent.
                    (result.failed || []).forEach(f => {
                        queue.delete(f.key);
                        rejected.set(f.key, f.error);
                        failed++;
                        console.warn(TAG, 'sync: server rejected', f.key, f.error);
                    });
                }
            } catch (e) {
                networkError = e;
            } finally {
                flushing = false;
                writeStorage(SENT_KEY, [...sent]);
            }

            if (acceptedGames && cfg && configOptions(cfg).autoFetchReplays === true) scheduleAutoFetch();

            lastResult = { at: new Date().toISOString(), accepted, failed, error: networkError ? String(networkError) : null };
            if (accepted || failed) console.log(TAG, `sync: ${accepted} stored, ${failed} rejected, ${queue.size} still queued`);
            if (networkError) {
                console.warn(TAG, 'sync: send failed, retrying in', RETRY_MS / 1000, 's:', networkError);
                schedule(RETRY_MS);
            } else if (queue.size) {
                schedule(DEBOUNCE_MS);
            }
        }

        return {
            onDecoded,
            flush,
            missingReplays,
            // The server says it is missing, so send it even if this browser's log says otherwise
            unmarkSent(key) { sent.delete(key); },
            configure(url, token, options = {}) {
                const next = { ...(config() || {}) };
                if (arguments.length === 1 && url && typeof url === 'object' && !Array.isArray(url)) {
                    options = url;
                } else {
                    if (url !== undefined) next.url = url;
                    if (token !== undefined) next.token = token;
                }
                options = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
                next.options = { ...configOptions(next), ...options };
                delete next.autoFetchReplays;
                writeStorage(CONFIG_KEY, next);
                warnedUnconfigured = false;
                schedule(0);
                return 'saved';
            },
            forget() {
                sent.clear();
                writeStorage(SENT_KEY, []);
                return 'sent log cleared';
            },
            status() {
                const cfg = config();
                const counts = { game: 0, replay: 0 };
                sent.forEach(k => { const kind = k.split(':')[0]; counts[kind] = (counts[kind] || 0) + 1; });
                return {
                    configured: !!(cfg && cfg.url && cfg.token),
                    url: cfg && cfg.url,
                    autoFetchReplays: !!(cfg && configOptions(cfg).autoFetchReplays === true),
                    accountId,
                    schemaLoaded: !!root,
                    queued: [...queue.keys()],
                    sentGames: counts.game,
                    sentReplays: counts.replay,
                    rejected: Object.fromEntries(rejected),
                    lastResult,
                };
            },
        };
    })();

    // ---------- hooks: WebSocket ----------

    const OrigWS = window.WebSocket;

    // ---------- replay fetcher (started by hand: __mjs.sync.fetchReplays()) ----------

    // Requests the replays the server is missing through the game's own lobby connection, one at a time
    // and throttled. Each request is a copy of the client's own fetchGameRecord request (so open any replay
    // once first), with a request index far above the client's. The responses are decoded and synced like
    // any other, but hidden from the client, which never asked for them.
    const fetcher = (() => {
        const IDX_FIRST = 0xf000;
        const TIMEOUT_MS = 20000;

        const own = new WeakMap(); // socket -> Map(idx -> callback)
        let template = null; // { ws, req } of the client's last fetchGameRecord request
        let nextIdx = IDX_FIRST;
        let clientIdxClash = false;
        let running = false;
        let stopRequested = false;
        let progress = null;

        const ownFor = ws => { let m = own.get(ws); if (!m) own.set(ws, m = new Map()); return m; };
        const sleep = ms => new Promise(r => setTimeout(r, ms));

        function isOwn(ws, idx) {
            const m = own.get(ws);
            return !!(m && m.has(idx));
        }

        // Synchronous check for the socket's message listeners: is this one of our responses?
        function isOwnResponse(ws, data) {
            if (!(data instanceof ArrayBuffer) || data.byteLength < 3) return false;
            const b = new Uint8Array(data, 0, 3);
            return b[0] === 3 && isOwn(ws, b[1] | (b[2] << 8));
        }

        function onRequest(ws, entry) {
            if (isOwn(ws, entry.idx)) return;
            if (entry.idx >= IDX_FIRST && !clientIdxClash) {
                clientIdxClash = true;
                stopRequested = true;
                console.warn(TAG, 'replays: the client uses request index', entry.idx, '- fetching disabled to avoid clashes');
            }
            if (entry.name === '.lq.Lobby.fetchGameRecord' && entry.req) template = { ws, req: entry.req };
        }

        function onResponse(ws, idx, entry) {
            const m = own.get(ws);
            const callback = m && m.get(idx);
            if (!callback) return;
            // Delete after the current message event, so the client's listeners still skip this frame
            setTimeout(() => m.delete(idx), 0);
            callback(entry);
        }

        function request(uuid) {
            const { ws, req } = template;
            const idx = nextIdx;
            nextIdx = nextIdx >= 0xffff ? IDX_FIRST : nextIdx + 1;

            const type = lookupMethod('.lq.Lobby.fetchGameRecord').resolvedRequestType;
            const data = type.encode(type.fromObject({ ...req, game_uuid: uuid })).finish();
            const wrapper = Wrapper.encode({ name: '.lq.Lobby.fetchGameRecord', data }).finish();
            const frame = new Uint8Array(3 + wrapper.length);
            frame[0] = 2;
            frame[1] = idx & 0xff;
            frame[2] = idx >> 8;
            frame.set(wrapper, 3);

            return new Promise((resolve, reject) => {
                // On timeout the index stays registered, so a late answer is still hidden from the client
                const timer = setTimeout(() => reject(new Error(`no answer within ${TIMEOUT_MS / 1000} s`)), TIMEOUT_MS);
                ownFor(ws).set(idx, entry => { clearTimeout(timer); resolve(entry); });
                ws.send(frame);
            });
        }

        async function loop(uuids, delay) {
            try {
                for (const uuid of uuids) {
                    if (stopRequested) break;
                    if (template.ws.readyState !== OrigWS.OPEN) {
                        console.warn(TAG, 'replays: game connection closed, stopping');
                        break;
                    }
                    progress.current = uuid;
                    sync.unmarkSent('replay:' + uuid);
                    try {
                        const entry = await request(uuid);
                        if (entry.res && entry.res.error) throw new Error('game server error ' + JSON.stringify(entry.res.error));
                        if (!entry.res || !entry.res.dataDecoded) throw new Error(entry.resError || 'no inline replay data');
                        progress.done++;
                    } catch (e) {
                        // Stop at the first problem: a refusal or rate limit won't get better by asking again
                        progress.failed++;
                        progress.error = `${uuid}: ${e}`;
                        console.warn(TAG, 'replays: stopping,', uuid, String(e));
                        break;
                    }
                    if (progress.done % 10 === 0) console.log(TAG, `replays: ${progress.done}/${progress.total}`);
                    await sleep(delay + Math.random() * delay / 2);
                }
            } finally {
                running = false;
                progress.current = null;
                console.log(TAG, `replays: finished, ${progress.done} of ${progress.total} fetched`
                    + (progress.error ? ` (error: ${progress.error})` : stopRequested ? ' (stopped)' : ''));
            }
        }

        async function run({ delay = 5000, limit = Infinity } = {}) {
            if (running) return 'already running, see __mjs.sync.replayStatus()';
            if (clientIdxClash) return 'disabled: the client uses high request indexes';
            if (!root) return 'schema not loaded yet';
            if (!template) return 'open any replay once in this session first, its request is used as the template';
            if (template.ws.readyState !== OrigWS.OPEN) return 'game connection closed, open a replay again';
            if (template.ws.binaryType !== 'arraybuffer') return `unsupported binaryType "${template.ws.binaryType}"`;
            if (delay < 2000) return 'delay must be at least 2000 ms';

            const missing = await sync.missingReplays();
            const uuids = missing.slice(0, limit);
            if (!uuids.length) return 'no replays missing';

            running = true;
            stopRequested = false;
            progress = { total: uuids.length, missing: missing.length, done: 0, failed: 0, error: null, current: null };
            console.log(TAG, `replays: fetching ${uuids.length} of ${missing.length} missing, one every ${delay / 1000}-${delay * 1.5 / 1000} s.`
                + ' Stop with __mjs.sync.stopReplays()');
            loop(uuids, delay);
            return `started (${uuids.length} replays)`;
        }

        return {
            isOwn,
            isOwnResponse,
            onRequest,
            onResponse,
            run,
            stop() {
                if (!running) return 'not running';
                stopRequested = true;
                return 'stopping after the current replay';
            },
            status() {
                return { running, template: !!template, ...(progress || {}) };
            },
        };
    })();

    sync.fetchReplays = fetcher.run;
    sync.stopReplays = fetcher.stop;
    sync.replayStatus = fetcher.status;

    if (OrigWS) {
        // The client's message listeners get every frame except the responses to fetchReplays() requests
        const filtered = new WeakMap(); // client listener -> filtered listener
        const filter = fn => function (ev) {
            if (!fetcher.isOwnResponse(this, ev.data)) return fn.call(this, ev);
        };

        class MjsWebSocket extends OrigWS {
            constructor(url, protocols) {
                super(url, protocols);
                // Registered first, so it decodes a frame before any client listener runs
                super.addEventListener('message', ev => {
                    try { handleFrame(this, 'in', ev.data); } catch (e) { /* ignore */ }
                });
            }

            addEventListener(type, listener, options) {
                if (type === 'message' && typeof listener === 'function') {
                    if (!filtered.has(listener)) filtered.set(listener, filter(listener));
                    return super.addEventListener(type, filtered.get(listener), options);
                }
                return super.addEventListener(type, listener, options);
            }

            removeEventListener(type, listener, options) {
                const actual = (type === 'message' && filtered.get(listener)) || listener;
                return super.removeEventListener(type, actual, options);
            }

            get onmessage() {
                return this.mjsOnmessage || null;
            }

            set onmessage(fn) {
                this.mjsOnmessage = fn;
                super.onmessage = typeof fn === 'function' ? filter(fn) : fn;
            }

            send(data) {
                try { handleFrame(this, 'out', data); } catch (e) { /* ignore */ }
                return super.send(data);
            }
        }
        window.WebSocket = MjsWebSocket;
    }

    startLoad(false);

    // ---------- console API ----------

    window.__mjs = {
        sync,
        log,
        errors,
        get schemaLoaded() { return !!root; },
        get schemaSource() { return schemaSource; },
        reloadSchema() { root = null; Wrapper = null; schemaSource = null; return startLoad(true); },
        methods() {
            const out = {};
            for (const [k, v] of seen) out[k] = v;
            console.table(out);
            return out;
        },
        dump(filter) {
            const entries = filter ? log.filter(e => e.name.includes(filter)) : log;
            const payload = JSON.stringify({ capturedAt: new Date().toISOString(), schemaSource, entries, errors }, null, 2);
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([payload], { type: 'application/json' }));
            a.download = `mjs-capture-${Date.now()}.json`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 5000);
            return `${entries.length} entries`;
        },
    };

    console.log(TAG, 'sync loaded', pb ? `(protobuf.js ${pb.build || ''})` : '(no protobuf.js)');
})();
