// ==UserScript==
// @name         MJS sync
// @namespace    patrickj-mjs
// @version      1.0.1
// @description  Passively decodes the Mahjong Soul client's own WebSocket traffic and sends your game list and opened replays to your Contao site.
// @match        https://mahjongsoul.game.yo-star.com/*
// @require      https://cdn.jsdelivr.net/npm/protobufjs@7.4.0/dist/light/protobuf.min.js#sha256=1da001f4c01a5cd050ebca0668bcb4541b44b57f944ad4661b8a4ccaaf29958b
// @run-at       document-start
// @grant        none
// @sandbox      raw
// ==/UserScript==

/*
 * This script never talks to the game server. It:
 *   1. downloads the public protobuf schema (liqi.json) from the game's static web host
 *      (the EN client is a Unity build with the schema compiled in, so it never loads it itself),
 *   2. reads every WebSocket frame the client sends/receives and decodes it with that schema,
 *   3. sends game list entries and opened replays to your Contao site (POST /_mjs/import).
 *
 * Setup, once, in the web console (F12) on the game page:
 *   __mjs.sync.configure('https://your-site.example/_mjs/import', 'the MJS_IMPORT_TOKEN value')
 * The URL and token are kept in this page's localStorage.
 *
 * What gets sent, and when:
 *   - game list pages (Records screen, each page you load)   -> one row per game
 *   - a replay when you open it                                -> full decoded log, stored with the game
 * Everything the server confirms is remembered in localStorage and never sent again.
 *
 * Console API:
 *   __mjs.sync.status()        configuration, account, queue and sent counts
 *   __mjs.sync.flush()         send queued items now
 *   __mjs.sync.forget()        clear the sent log, so everything seen from now on is sent again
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
                return;
            }

            if (kind === 3) {
                const entry = requests.get(idx) || { kind: 'req', name: '(unmatched)', idx, url: ws.url };
                requests.delete(idx);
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

        const sent = new Set(readStorage(SENT_KEY, []));
        const queue = new Map(); // key -> { key, kind: 'game' | 'replay', payload }
        let accountId = null;
        let timer = null;
        let flushing = false;
        let warnedUnconfigured = false;
        let lastResult = null;

        const config = () => readStorage(CONFIG_KEY, null);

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
            let failed = 0;
            let networkError = null;
            try {
                for (const body of batches) {
                    const result = await post(cfg, body);
                    (result.accepted || []).forEach(key => { markSent(key); accepted++; });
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
            configure(url, token) {
                writeStorage(CONFIG_KEY, { url, token });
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
    if (OrigWS) {
        class MjsWebSocket extends OrigWS {
            constructor(url, protocols) {
                super(url, protocols);
                this.addEventListener('message', ev => {
                    try { handleFrame(this, 'in', ev.data); } catch (e) { /* ignore */ }
                });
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
