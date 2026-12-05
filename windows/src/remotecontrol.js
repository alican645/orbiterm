'use strict';
// Remote control from the web (Settings › Privacy, off by default): a browser paired with this PC sees its AI sessions on
// remote.orbiterm.dev/remote/. The Mac's RemoteControl.swift, the same protocol byte for byte (tests/remotecrypto.selfcheck.js
// checks it against vectors the Mac's code made). The API only relays (orbiterm-api src/remote.ts): it never has a key,
// and reads nothing but the relay's envelope.
//
//   PC ──wss /v1/remote/host──▶ API ◀──wss /v1/remote/web── browser
//
// Pairing: Settings shows <site>/remote/#pair=<device id>.<P>, as a link (the Mac shows a QR code too). P is 32 random
// bytes; the part after # never reaches a server. P pairs ONE browser: after it, this PC gives that browser its own key K
// (kept by both) and makes a new P, so a link left in a browser's history pairs nothing more. Forgetting a browser
// deletes its K. The keys are kept in one file, sealed by Windows for this user (Electron's safeStorage).
//
// Every relay payload `d` is base64url bytes. A browser starts in the clear:
//   browser → PC  {"v":1,"t":"hello","b":<browser id>,"k":"pair"|"key","n":<16 random bytes, b64url>}
//   PC → browser  {"v":1,"t":"hello","n":<16 random bytes>}            or {"v":1,"t":"error","e":"unpaired"|"full"} and bye
// Both then derive, with HKDF-SHA256 (ikm: P or K, salt: n_browser ‖ n_pc, info: "orbiterm-remote v1 " + browser id),
// 64 bytes: browser→PC key, then PC→browser key (AES-256-GCM). Each sealed frame is
//   0x01 ‖ seq (8 bytes, big-endian) ‖ ciphertext ‖ tag     nonce: 4 zero bytes ‖ seq, additional data: the 9-byte header
// and seq counts from 0 in each direction: a frame out of turn (replayed, dropped, reordered) ends the connection.
// Sealed messages are JSON. The browser's first is {"t":"auth","name":…}; a wrong key fails it and the PC says bye.
//   PC → browser  {"t":"paired","key":<K>}  (pairing only)   {"t":"sessions","list":[…]}   {"t":"error","e":…}
//   browser → PC  {"t":"sessions"} (send the list again)
//                 {"t":"prompt","id":<the browser's own tag>,"sid":<session id>,"text":…}: typed into that session by the safe
//                 path of "Ask <AI> to fix" (mcp.js askFromApp: idle, in front, input empty, permissions not bypassed), never
//                 into a hidden one; answered with {"t":"result","id":…,"ok":true} or {"t":"result","id":…,"ok":false,"error":…}
//                 {"t":"answer","id":…,"nonce":…,"choice":<option number>}: an approval answered (below), the same result
//                 {"t":"watch","sid":…} / {"t":"unwatch"}: the session's live terminal, read only (one per browser tab)
//   PC → browser  {"t":"term","sid":…,"cols":…,"rows":…,"full":<bool>,"data":<text with escape codes>}: its screen, as its
//                 terminal window here draws it (remotescreen.js: rows masked, nothing but text and colours), at most every
//                 50 ms; {"t":"unwatched","sid":…}: it stopped (hidden from the web, ended, refused). The browser never sizes
//                 the pty or types into it: the only input is the prompt and the approval answers above.
// A waiting Claude Code or Codex session whose menu approvalprompt.js reads gets, in the list, "approval": {"nonce",
// "question", "detail":[…], "options":[{"n","label"}]}: only Yes and No, never an option that keeps a permission or
// switches a mode. An answer goes in only through every gate: the nonce is one this PC made (it alone says which
// session), unused (one answer, right or wrong) and under 10 minutes old; the session still waits since the moment of
// the offer; the same menu, with that option, is on its screen; the AI is in front of its session; its permissions aren't
// bypassed (mcp.js answerFromWeb). Then the option's key is typed, and it's ok once the menu went away.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { redactMore, clip } = require('./mcpshared');
const screen = require('./remotescreen');

const MAX_BROWSERS = 10;
const OFFER_LIFE = 600_000;
// The API pings the host socket every 30 s; with none heard for this long, the line counts as dead (cloud.js's `watch`).
const SILENT_MS = 75_000;

// ---------- crypto and encoding (pure; the web page and the Mac must match it byte for byte: see the top) ----------

function b64(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** base64url text as bytes, or null: only its own letters, and only text that is what b64 writes (as the Mac reads it). */
function bytes(s) {
  if (typeof s !== 'string' || !s || !/^[A-Za-z0-9_-]+$/.test(s) || s.length % 4 === 1) return null;
  const d = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return b64(d) === s ? d : null;
}

const random = (n) => b64(crypto.randomBytes(n));

/** HKDF-SHA256 to 64 bytes: the browser→PC key, then the PC→browser key. */
function keys(ikm, nBrowser, nPC, browser) {
  const out = Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.concat([nBrowser, nPC]), Buffer.from(`orbiterm-remote v1 ${browser}`, 'utf8'), 64));
  return { browserToPC: out.subarray(0, 32), pcToBrowser: out.subarray(32) };
}

function header(seq) {
  const h = Buffer.alloc(9);
  h[0] = 1;
  h.writeBigUInt64BE(BigInt(seq), 1);
  return h;
}

function seal(plain, key, seq) {
  const head = header(seq);
  const c = crypto.createCipheriv('aes-256-gcm', key, Buffer.concat([Buffer.alloc(4), head.subarray(1)]));
  c.setAAD(head);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([head, body, c.getAuthTag()]);
}

/** A sealed frame opened, or null when it isn't the frame `seq` under `key` (out of turn, changed, too short). */
function open(frame, key, seq) {
  const f = Buffer.from(frame);
  const head = header(seq);
  if (f.length < 9 + 16 || !f.subarray(0, 9).equals(head)) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.concat([Buffer.alloc(4), head.subarray(1)]));
    d.setAAD(head);
    d.setAuthTag(f.subarray(f.length - 16));
    return Buffer.concat([d.update(f.subarray(9, f.length - 16)), d.final()]);
  } catch {
    return null;
  }
}

/** A browser's name as it gives it: shown in Settings and the tray menu, so plain and short. */
function label(s) {
  const clean = Array.from(String(s ?? '')).filter((ch) => !/\p{Cc}/u.test(ch)).join('').replace(/^[\t\p{Zs}]+|[\t\p{Zs}]+$/gu, '');
  return clean ? Array.from(clean).slice(0, 60).join('') : 'A browser';
}

/** The API's name in file and setting names, as cloud.js names the device token's file: host, then port. */
function apiName(apiBase) {
  const u = new URL(apiBase);
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/[^A-Za-z0-9.-]/g, '_') || 'api';
  return `${host}${u.port ? `-${u.port}` : ''}`;
}

// The tray's sign while a browser is connected (the Mac's dot.radiowaves.left.and.right): a dot and two waves each side,
// in the app's orange. 32 px for 16 at 200 %, BGRA premultiplied, as mcp.js draws its own.
function trayBitmap() {
  const S = 32, k = S / 16, buf = Buffer.alloc(S * S * 4);
  const on = (x, y) => {
    const dx = x - 8, dy = y - 8, r = Math.hypot(dx, dy);
    if (r <= 1.6) return true;
    if (Math.abs(dy) > Math.abs(dx) * 0.9) return false;
    return Math.abs(r - 4) <= 0.7 || Math.abs(r - 6.8) <= 0.7;
  };
  for (let py = 0; py < S; py++) {
    for (let px = 0; px < S; px++) {
      let hit = 0;
      for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) if (on((px + (sx + 0.5) / 4) / k, (py + (sy + 0.5) / 4) / k)) hit++;
      const a = Math.round((hit / 16) * 255), o = (py * S + px) * 4;
      buf[o] = Math.round((0x08 * a) / 255);
      buf[o + 1] = Math.round((0x80 * a) / 255);
      buf[o + 2] = Math.round((0xf8 * a) / 255);
      buf[o + 3] = a;
    }
  }
  return buf;
}

/**
 * The remote control. deps:
 * - settings: the app's (`remoteControl`, `remoteHidden`, `remoteDevice-<api>`); dataDir: where the sealed key file goes
 * - safeStorage: Electron's; apiBase: the API's address; site: the website (orbiterm.dev, or a development one)
 * - ticket(): cloud.js remoteTicket, { ticket, device, url } or null; WebSocket: the socket class (Node's)
 * - mcp: mcp.js's approvalOffer, answerFromWeb, askFromApp, tabOf, setRemoteAccess, refresh
 * - page(tab): the webContents of that terminal's window (pages/terminal.js), or null; ipcMain: for term:cells
 * - push(json): the dashboard page's __radar.remote; parentWindow(): for the native question
 * - electron (optional): { dialog, Tray, Menu, nativeImage, clipboard }, else require('electron')
 */
function createRemoteControl(deps) {
  const { settings, WebSocket } = deps;
  const electron = deps.electron || require('electron');
  const api = apiName(deps.apiBase);
  const keyFile = path.join(deps.dataDir, `remote-${api}.sealed`);
  const deviceKey = `remoteDevice-${api}`;

  let enabled = settings.get('remoteControl') === true;
  let hidden = new Set(Array.isArray(settings.get('remoteHidden')) ? settings.get('remoteHidden').filter((x) => typeof x === 'string') : []);
  let signedIn = false, reachable = false;
  let ws = null, opening = false, delay = 2, retry = null, watchdog = null, heard = 0;
  const conns = new Map(); // c -> { browser, pairing, tx, rx, txSeq, rxSeq, authed, watching, shown }
  let briefs = [];
  let lastRows = '';
  let tray = null;
  const offers = new Map(); // sid -> { nonce, since, prompt, made, checked }
  let recheck = null;
  let rechecked = new Map();
  // Sessions an answer is being typed into: no offer, no second answer, until it's done (a second key after the menu
  // closed would land in the input box).
  const answering = new Set();
  // The terminals watched from the web, by session: their tab. Output on that tab draws them again, soon.
  let mirrors = new Map();
  const drawing = new Set(); // a draw is due in 50 ms
  const busy = new Set(); // a draw is reading the screen
  const again = new Set(); // output came while it did

  // ---------- keys, sealed by Windows for this user (the Mac's KeyFile, 0600) ----------
  let store = null; // { pair, browsers: [{ id, key, name, added, seen }] }
  let loading = null;
  function loadStore() {
    if (store) return Promise.resolve(store);
    if (!loading) {
      loading = (async () => {
        if (!(await deps.safeStorage.isAsyncEncryptionAvailable())) throw new Error("Windows can't protect the remote control's keys right now");
        let sealed = null;
        try {
          sealed = fs.readFileSync(keyFile);
        } catch {}
        if (sealed) {
          const s = JSON.parse((await deps.safeStorage.decryptStringAsync(sealed)).result);
          if (s && bytes(s.pair)?.length === 32 && Array.isArray(s.browsers)) {
            store = { pair: s.pair, browsers: s.browsers.filter((b) => b && typeof b.id === 'string' && bytes(b.key)?.length === 32) };
            return store;
          }
        }
        // Written at once: the link shown is the one a restart still knows.
        store = { pair: random(32), browsers: [] };
        await save();
        return store;
      })().finally(() => {
        loading = null;
      });
    }
    return loading;
  }
  let saving = Promise.resolve();
  function save() {
    const text = JSON.stringify(store);
    saving = saving.then(async () => {
      const sealed = await deps.safeStorage.encryptStringAsync(text);
      fs.mkdirSync(path.dirname(keyFile), { recursive: true });
      const tmp = `${keyFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, sealed, { mode: 0o600 });
      fs.renameSync(tmp, keyFile);
    }).catch((e) => console.error('remote: the keys could not be saved:', e.message));
    return saving;
  }

  const deviceId = () => {
    const d = settings.get(deviceKey);
    return typeof d === 'string' && /^[0-9a-f-]{36}$/i.test(d) ? d : null;
  };
  const link = () => (enabled && store && deviceId() ? `${deps.site}/remote/#pair=${deviceId()}.${store.pair}` : null);

  // ---------- the switch, the browsers, hidden sessions ----------
  function setEnabled(on) {
    if (on === enabled) return;
    enabled = on;
    settings.set('remoteControl', on);
    // The server that reads the processes in front of a session (mcp.js) is up while this is on.
    deps.mcp.refresh();
    if (on) loadStore().then(() => changed(), (e) => console.error('remote:', e.message));
    refresh();
    changed();
  }

  function newLink() {
    if (!store) return;
    store.pair = random(32);
    save();
    changed();
  }

  function forget(id) {
    if (!store) return;
    store.browsers = store.browsers.filter((b) => b.id !== id);
    save();
    for (const [c, conn] of conns) if (conn.browser === id) bye(c);
    changed();
  }

  function disconnectAll() {
    for (const c of [...conns.keys()]) bye(c);
    changed();
  }

  function setHidden(sid, on) {
    if (on) hidden.add(sid);
    else hidden.delete(sid);
    settings.set('remoteHidden', [...hidden]);
    pushSessions(true);
    retap();
    changed();
  }

  /** The engine's sessions changed (main.js, with every state; engine.live()). */
  function update(list) {
    briefs = (Array.isArray(list) ? list : []).filter((b) => b && typeof b.sessionId === 'string' && b.status !== 'ended');
    // Ended sessions keep no "hidden" mark.
    const ids = new Set(briefs.map((b) => b.sessionId));
    if (briefs.length && [...hidden].some((h) => !ids.has(h))) {
      hidden = new Set([...hidden].filter((h) => ids.has(h)));
      settings.set('remoteHidden', [...hidden]);
    }
    pushSessions(false);
    retap();
  }

  /** cloud.js's state changed: hosted while the switch is on, signed in, and the API answers. */
  function sync(s) {
    signedIn = !!s && s.registered === true && !!s.hackerName;
    reachable = !!s && !!s.reachable;
    refresh();
  }

  function refresh() {
    if (enabled && signedIn && reachable) openSocket();
    else if (!enabled || !signedIn) closeSocket();
  }

  // ---------- the host socket ----------
  function openSocket() {
    if (ws || opening || typeof WebSocket !== 'function') return;
    opening = true;
    clearTimeout(retry);
    retry = null;
    (async () => {
      await loadStore();
      const r = await deps.ticket();
      if (!enabled || !signedIn) return;
      if (!r || !r.url) return later();
      if (typeof r.device === 'string' && /^[0-9a-f-]{36}$/i.test(r.device) && r.device !== deviceId()) {
        settings.set(deviceKey, r.device);
        changed();
      }
      const t = new WebSocket(r.url);
      ws = t;
      heard = Date.now();
      t.onmessage = (e) => {
        if (ws !== t) return;
        heard = Date.now();
        if (typeof e.data !== 'string') return;
        delay = 2;
        relay(e.data);
      };
      t.onopen = () => {
        heard = Date.now();
        changed();
      };
      t.onerror = t.onclose = () => drop(t);
      clearInterval(watchdog);
      watchdog = setInterval(() => {
        if (ws === t && pingsSeen && Date.now() - heard > SILENT_MS) drop(t);
      }, 5_000);
      watchdog.unref?.();
      changed();
    })()
      .catch((e) => {
        console.error('remote: host socket', e.message);
        later();
      })
      .finally(() => {
        opening = false;
      });
  }

  // Node's WebSocket answers the API's pings by itself and tells of them only on this channel (cloud.js does the same).
  let pingsSeen = false;
  try {
    require('diagnostics_channel').subscribe('undici:websocket:ping', (m) => {
      if (!ws || (m && m.websocket && m.websocket !== ws)) return;
      pingsSeen = true;
      heard = Date.now();
    });
  } catch {}

  function closeSocket() {
    clearTimeout(retry);
    retry = null;
    clearInterval(watchdog);
    const t = ws;
    if (!t) return;
    ws = null;
    conns.clear();
    retap();
    try {
      t.close(1001);
    } catch {}
    changed();
  }

  function later() {
    if (!enabled || !signedIn) return;
    clearTimeout(retry);
    retry = setTimeout(openSocket, delay * 1000);
    retry.unref?.();
    delay = Math.min(delay * 2, 60);
  }

  function drop(t) {
    if (ws !== t) return;
    ws = null;
    clearInterval(watchdog);
    conns.clear();
    retap();
    try {
      t.close(1001);
    } catch {}
    changed();
    later();
  }

  function envelope(msg) {
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch {}
  }

  function bye(c) {
    conns.delete(c);
    envelope({ t: 'bye', c });
    retap();
    paintItem();
  }

  // ---------- the relay's frames ----------
  function relay(text) {
    let m;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (!m || typeof m.c !== 'string') return;
    const c = m.c;
    switch (m.t) {
      case 'join':
        if (typeof m.b === 'string') conns.set(c, { browser: m.b, pairing: false, tx: null, rx: null, txSeq: 0, rxSeq: 0, authed: false, watching: null, shown: null });
        break;
      case 'leave': {
        const conn = conns.get(c);
        conns.delete(c);
        if (conn?.authed) changed();
        retap();
        break;
      }
      case 'from': {
        const conn = conns.get(c);
        const d = conn && bytes(m.d);
        if (!d) return;
        if (!conn.rx) hello(c, conn, d);
        else sealed(c, conn, d);
        break;
      }
      default:
    }
  }

  function hello(c, conn, d) {
    let h;
    try {
      h = JSON.parse(d.toString('utf8'));
    } catch {}
    const nb = h && typeof h.n === 'string' ? bytes(h.n) : null;
    if (!h || h.v !== 1 || h.t !== 'hello' || h.b !== conn.browser || !nb || nb.length !== 16 || !store) return bye(c);
    let secret;
    if (h.k === 'key') {
      const b = store.browsers.find((x) => x.id === conn.browser);
      if (!b) return refuse(c, 'unpaired');
      secret = b.key;
    } else if (h.k === 'pair') {
      if (store.browsers.length >= MAX_BROWSERS) return refuse(c, 'full');
      secret = store.pair;
      conn.pairing = true;
    } else return bye(c);
    const ikm = bytes(secret);
    if (!ikm) return bye(c);
    const nm = crypto.randomBytes(16);
    const k = keys(ikm, nb, nm, conn.browser);
    conn.rx = k.browserToPC;
    conn.tx = k.pcToBrowser;
    plain(c, { v: 1, t: 'hello', n: b64(nm) });
  }

  function refuse(c, why) {
    plain(c, { v: 1, t: 'error', e: why });
    bye(c);
  }

  function plain(c, msg) {
    envelope({ t: 'to', c, d: b64(Buffer.from(JSON.stringify(msg), 'utf8')) });
  }

  function sendSealed(c, conn, msg) {
    if (!conn.tx) return;
    const frame = seal(Buffer.from(JSON.stringify(msg), 'utf8'), conn.tx, conn.txSeq);
    conn.txSeq++;
    envelope({ t: 'to', c, d: b64(frame) });
  }

  function sealed(c, conn, d) {
    const body = open(d, conn.rx, conn.rxSeq);
    let m = null;
    try {
      m = body && JSON.parse(body.toString('utf8'));
    } catch {}
    if (!m || typeof m !== 'object') return bye(c);
    conn.rxSeq++;
    const now = Date.now() / 1000;
    if (!conn.authed) {
      if (m.t !== 'auth') return bye(c);
      const name = label(m.name);
      conn.authed = true;
      if (conn.pairing) {
        // The link did its one job: this browser gets its own key, and the link a new one.
        const key = random(32);
        store.browsers = store.browsers.filter((b) => b.id !== conn.browser);
        store.browsers.push({ id: conn.browser, key, name, added: now, seen: now });
        store.pair = random(32);
        save();
        sendSealed(c, conn, { t: 'paired', key });
      } else {
        const b = store.browsers.find((x) => x.id === conn.browser);
        if (b) {
          b.seen = now;
          b.name = name;
          save();
        }
      }
      rows().then((list) => conns.get(c) === conn && sendSealed(c, conn, { t: 'sessions', list }));
      changed();
      return;
    }
    switch (m.t) {
      case 'sessions':
        rows().then((list) => conns.get(c) === conn && sendSealed(c, conn, { t: 'sessions', list }));
        break;
      case 'prompt':
        prompt(c, conn, m);
        break;
      case 'answer':
        answer(c, conn, m);
        break;
      case 'watch':
        watch(c, conn, m);
        break;
      case 'unwatch':
        conn.watching = null;
        conn.shown = null;
        retap();
        break;
      default:
        sendSealed(c, conn, { t: 'error', e: 'unsupported' });
    }
  }

  /** A command's answer, to the browser that sent it (if it's still the same connection when the command is done). */
  function replier(c, conn, m) {
    const id = String(typeof m.id === 'string' ? m.id : '').slice(0, 40);
    return (error) => {
      if (conns.get(c) !== conn) return;
      sendSealed(c, conn, error == null ? { t: 'result', id, ok: true } : { t: 'result', id, ok: false, error });
    };
  }

  function answer(c, conn, m) {
    const reply = replier(c, conn, m);
    // The session is the one this PC offered the nonce for: nothing the browser says picks it.
    const hit = typeof m.nonce === 'string' ? [...offers].find(([, o]) => o.nonce === m.nonce) : null;
    if (!hit) return reply("That approval isn't open any more. Nothing was pressed.");
    const [sid, offer] = hit;
    // One answer per nonce, right or wrong: a new one comes with the next list.
    offers.delete(sid);
    if (answering.has(sid)) return reply('Another answer to this session is on its way. Nothing was pressed.');
    answering.add(sid);
    const done = (why) => {
      answering.delete(sid);
      reply(why);
      pushSessions(true);
    };
    if (Date.now() - offer.made >= OFFER_LIFE) return done('That approval was offered more than 10 minutes ago. Nothing was pressed.');
    const option = Number.isInteger(m.choice) ? offer.prompt.options.find((o) => o.n === m.choice) : null;
    if (hidden.has(sid) || !option) return done("That isn't one of the options offered. Nothing was pressed.");
    deps.mcp.answerFromWeb(sid, offer.since, offer.prompt.fingerprint, option)
      .then(done, (e) => done(`Couldn't check the session (${e.message}). Nothing was pressed.`));
  }

  function prompt(c, conn, m) {
    const reply = replier(c, conn, m);
    const sid = m.sid;
    if (typeof sid !== 'string' || typeof m.text !== 'string' || !briefs.some((b) => b.sessionId === sid) || hidden.has(sid)) {
      return reply("That session isn't shown on the web.");
    }
    deps.mcp.askFromApp(sid, m.text).then((r) => reply(r.ok ? null : r.text), (e) => reply(e.message));
  }

  // ---------- the live terminal (read only: see remotescreen.js) ----------
  function watch(c, conn, m) {
    const sid = typeof m.sid === 'string' ? m.sid : '';
    if (!briefs.some((b) => b.sessionId === sid) || hidden.has(sid) || !terminal(sid)) {
      return sendSealed(c, conn, { t: 'unwatched', sid: sid.slice(0, 80), error: "This session's terminal can't be shown on the web." });
    }
    conn.watching = sid;
    conn.shown = null;
    retap();
    draw(sid);
  }

  /** The terminal (its tab) of a session the app runs itself, when its window is there to read. */
  function terminal(sid) {
    const tab = deps.mcp.tabOf(sid);
    const wc = tab && deps.page(tab);
    return wc && !wc.isDestroyed() ? tab : null;
  }

  /**
   * After anything changed (a browser came or went, a session hidden or ended, the switch off): only the terminals still
   * watched, and only of sessions still shown, keep drawing; a browser whose session stopped hears so at once.
   */
  function retap() {
    const wanted = new Map();
    for (const [c, conn] of conns) {
      const sid = conn.watching;
      if (!sid) continue;
      const tab = conn.authed && briefs.some((b) => b.sessionId === sid) && !hidden.has(sid) ? wanted.get(sid) || terminal(sid) : null;
      if (tab) wanted.set(sid, tab);
      else {
        conn.watching = null;
        conn.shown = null;
        if (conn.authed) sendSealed(c, conn, { t: 'unwatched', sid });
      }
    }
    mirrors = wanted;
  }

  /** A terminal printed (main.js, for every piece of output): the sessions watched on it are drawn again soon. */
  function output(tab) {
    if (!mirrors.size) return;
    for (const [sid, t] of mirrors) if (t === tab) soon(sid);
  }

  function soon(sid) {
    if (!mirrors.has(sid) || drawing.has(sid)) return;
    drawing.add(sid);
    setTimeout(() => {
      drawing.delete(sid);
      draw(sid);
    }, 50);
  }

  // A terminal window's screen with its cells (pages/terminal.js, term:cells), as screenText in mcp.js asks for its text.
  const asks = new Map(); // rid -> { wc, done }
  let askSeq = 0;
  deps.ipcMain.on('term:cells', (e, m) => {
    const w = m && asks.get(String(m.rid));
    if (!w || w.wc !== e.sender) return;
    asks.delete(String(m.rid));
    w.done(m.screen);
  });
  function cells(tab) {
    const wc = deps.page(tab);
    if (!wc || wc.isDestroyed() || wc.isLoadingMainFrame()) return Promise.resolve(null);
    const rid = String(++askSeq);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        asks.delete(rid);
        resolve(null);
      }, 2000);
      asks.set(rid, { wc, done: (s) => (clearTimeout(timer), resolve(s)) });
      wc.send('term:cells', rid);
    });
  }

  /**
   * The screen of `sid`'s terminal to each browser watching it: the rows that changed since what it was sent, all of them
   * for a new watcher or a new size. One at a time per session; output during one draws again after it.
   */
  async function draw(sid) {
    if (busy.has(sid)) return void again.add(sid);
    const tab = mirrors.get(sid);
    if (!tab) return;
    busy.add(sid);
    try {
      const s = screen.fromPage(await cells(tab));
      if (!s || mirrors.get(sid) !== tab) return;
      let lines = screen.lines(s.rows, s.cols, redactMore);
      // The relay takes 256 KB a frame (base64 and JSON on top): a screen too colourful for it goes plain.
      if (lines.reduce((n, l) => n + Buffer.byteLength(l), 0) > 100_000) lines = screen.lines(s.rows, s.cols, redactMore, true);
      const size = `${s.cols}x${s.height}`;
      const cursor = `${s.cursor.row},${s.cursor.col}`;
      for (const [c, conn] of conns) {
        if (conn.watching !== sid) continue;
        const old = conn.shown && conn.shown.size === size ? conn.shown.lines : null;
        if (old && old.length === lines.length && old.every((l, i) => l === lines[i]) && conn.shown.cursor === cursor) continue;
        conn.shown = { lines, cursor, size };
        sendSealed(c, conn, { t: 'term', sid, cols: s.cols, rows: s.height, full: old == null, data: screen.frame(old, lines, s.cursor) });
      }
    } finally {
      busy.delete(sid);
      if (again.delete(sid)) soon(sid);
    }
  }

  // ---------- sessions as the browser sees them: masked and clipped as for Claude (mcp.js), hidden ones left out ----------
  const aiOf = (b) => (!b.ai ? 'claude' : b.name === 'Codex' ? 'codex' : b.name === 'Antigravity' ? 'agy' : b.name === 'Cursor' ? 'cursor' : null);
  const nameOf = (b) => (b.ai ? String(b.name || '') : 'Claude');
  const baseName = (p) => String(p || '').split(/[\\/]+/).filter(Boolean).pop() || '';

  // One list at a time: offers are made while it's built, and two at once would make two for one menu.
  let listing = Promise.resolve();
  function rows() {
    const run = () => buildRows().catch((e) => (console.error('remote: list', e), []));
    listing = listing.then(run, run);
    return listing;
  }
  async function buildRows() {
    const shown = briefs.filter((b) => !hidden.has(b.sessionId));
    const waiting = new Set(shown.filter((b) => b.status === 'waiting').map((b) => b.sessionId));
    for (const k of [...offers.keys()]) if (!waiting.has(k)) offers.delete(k);
    const out = [];
    for (const b of shown) {
      const row = {
        id: b.sessionId, ai: aiOf(b) || (b.name === 'Gemini' ? 'gemini' : 'ai'), name: clip(redactMore(nameOf(b)), 40), title: clip(redactMore(b.title || ''), 100),
        folder: clip(redactMore(baseName(b.cwd)), 60), status: b.status,
      };
      if (b.waitingFor) row.waitingFor = clip(redactMore(String(b.waitingFor)), 160);
      const o = waiting.has(b.sessionId) ? await offer(b) : null;
      if (o) {
        row.approval = {
          nonce: o.nonce, question: clip(redactMore(o.prompt.question), 200), detail: o.prompt.detail.map((d) => clip(redactMore(d), 200)),
          options: o.prompt.options.map((x) => ({ n: x.n, label: x.label })),
        };
      }
      out.push(row);
    }
    return out;
  }

  /**
   * The approval to offer for a waiting session: the one already offered while its menu is the same (the nonce stays, so
   * the list doesn't change at every look), a new one when the menu is new, none when there's no menu to answer.
   */
  async function offer(b) {
    const sid = b.sessionId;
    if (answering.has(sid)) return null;
    const now = Date.now();
    const had = offers.get(sid);
    if (had && had.since === b.statusSince && now - had.checked < 2000 && now - had.made < OFFER_LIFE) return had;
    const got = await deps.mcp.approvalOffer(sid).catch(() => null);
    if (!got) {
      offers.delete(sid);
      return null;
    }
    const cur = offers.get(sid);
    if (cur && cur.since === got.since && cur.prompt.fingerprint === got.prompt.fingerprint && now - cur.made < OFFER_LIFE) {
      cur.checked = now;
      return cur;
    }
    const o = { nonce: random(16), since: got.since, prompt: got.prompt, made: now, checked: now };
    offers.set(sid, o);
    return o;
  }

  /** A session turns "waiting" a moment before its menu is drawn: look again, once a second, ten times per wait. */
  function lookAgain() {
    const missing = briefs.filter((b) => b.status === 'waiting' && !hidden.has(b.sessionId) && !offers.has(b.sessionId) && !answering.has(b.sessionId))
      .map((b) => `${b.sessionId} ${b.statusSince}`);
    rechecked = new Map([...rechecked].filter(([k]) => missing.includes(k)));
    const key = missing.find((k) => (rechecked.get(k) || 0) < 10);
    if (recheck || !key) return;
    rechecked.set(key, (rechecked.get(key) || 0) + 1);
    recheck = setTimeout(() => {
      recheck = null;
      pushSessions(false);
    }, 1000);
    recheck.unref?.();
  }

  // The engine's state comes many times a second: one list at a time, and the latest wish after it.
  let pushing = false, pushAgain = null;
  function pushSessions(force) {
    // No browser: nothing read (the screens of waiting sessions included).
    if (![...conns.values()].some((c) => c.authed)) {
      lastRows = '';
      offers.clear();
      return;
    }
    if (pushing) {
      pushAgain = pushAgain === true || force;
      return;
    }
    pushing = true;
    rows().then((list) => {
      lookAgain();
      const json = JSON.stringify(list);
      if (!force && json === lastRows) return;
      lastRows = json;
      for (const [c, conn] of conns) if (conn.authed) sendSealed(c, conn, { t: 'sessions', list });
    }).finally(() => {
      pushing = false;
      if (pushAgain !== null) {
        const f = pushAgain;
        pushAgain = null;
        pushSessions(f);
      }
    });
  }

  // ---------- the page (Settings › Privacy) and the tray ----------
  function changed() {
    paintItem();
    if (deps.push) deps.push(json());
  }

  function live() {
    const n = new Map();
    for (const c of conns.values()) if (c.authed) n.set(c.browser, (n.get(c.browser) || 0) + 1);
    return n;
  }

  function state() {
    const on = live();
    const s = {
      on: enabled, hosting: !!ws && ws.readyState === 1, signedIn,
      // Off, nothing is read or made: the key file exists only once the switch was turned on.
      browsers: (enabled && store ? store.browsers : []).slice().sort((a, b) => b.added - a.added)
        .map((b) => ({ id: b.id, name: b.name, added: b.added * 1000, seen: b.seen * 1000, live: on.has(b.id) })),
      sessions: briefs.map((b) => ({ id: b.sessionId, name: clip(nameOf(b), 40), title: clip(b.title || '', 80), hidden: hidden.has(b.sessionId) })),
    };
    const l = link();
    if (l) s.link = l;
    return s;
  }
  const json = () => JSON.stringify(state());

  /** While a browser is connected, a sign in the tray: who, and a one-click way to end it. */
  function paintItem() {
    const on = live();
    if (!enabled || !on.size) {
      if (tray) tray.destroy();
      tray = null;
      return;
    }
    const { Tray, Menu, nativeImage } = electron;
    const title = on.size === 1 ? 'A browser is connected to this PC' : `${on.size} browsers are connected to this PC`;
    try {
      if (!tray) {
        tray = new Tray(nativeImage.createFromBitmap(trayBitmap(), { width: 32, height: 32, scaleFactor: 2 }));
        tray.on('click', () => tray && tray.popUpContextMenu());
      }
      tray.setToolTip(title);
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: title, enabled: false },
        ...(store ? store.browsers.filter((b) => on.has(b.id)).map((b) => ({ label: `   ${b.name}`, enabled: false })) : []),
        { type: 'separator' },
        { label: 'Disconnect browsers', click: () => disconnectAll() },
        { label: 'Turn off remote control', click: () => setEnabled(false) },
      ]));
    } catch (e) {
      console.error('remote: no tray icon:', e.message);
    }
  }

  // Settings › Privacy's remote control (main.js: the dashboard's page only). Turning it on is asked in a native window,
  // which the page can't answer: the page may only ask.
  let asking = false, lastAsk = -Infinity;
  async function confirm() {
    // A page can ask again and again: one question at a time, and not more often than every ten seconds.
    if (asking || Date.now() - lastAsk < 10_000) return false;
    asking = true;
    try {
      const opts = {
        type: 'warning',
        message: 'Turn on remote control from the web?',
        detail: 'A browser you pair with this PC, by opening its link, will see your Claude Code, Codex, Antigravity, Cursor and Gemini CLI sessions: their names, folders and whether they are waiting for you. Everything is encrypted between this PC and that browser; Orbiterm’s server only passes it on. You can hide a session, forget a browser or turn this off at any time.',
        buttons: ['Cancel', 'Turn on'],
        // Cancel is the one Enter and Esc press.
        defaultId: 0, cancelId: 0, noLink: true,
      };
      const parent = deps.parentWindow && deps.parentWindow();
      const r = parent && !parent.isDestroyed() ? await electron.dialog.showMessageBox(parent, opts) : await electron.dialog.showMessageBox(opts);
      return r.response === 1;
    } finally {
      asking = false;
      lastAsk = Date.now();
    }
  }

  async function handle(body) {
    switch (body && body.type) {
      case 'state':
        break;
      case 'enable': {
        const on = body.on === true;
        if (!on || (await confirm())) setEnabled(on);
        if (on && enabled) await loadStore().catch(() => {});
        break;
      }
      case 'newLink':
        newLink();
        break;
      case 'forget':
        if (typeof body.id === 'string') forget(body.id);
        break;
      case 'disconnect':
        disconnectAll();
        break;
      case 'hide':
        if (typeof body.sid === 'string') setHidden(body.sid, body.on === true);
        break;
      case 'copy': {
        const l = link();
        if (l) electron.clipboard.writeText(l);
        break;
      }
      default:
        throw new Error('unknown message');
    }
    return state();
  }

  deps.mcp.setRemoteAccess(() => enabled);
  return {
    handle, update, sync, output, json,
    /** At launch: what was on stays on (its keys read, its socket opened once cloud.js says it's signed in). */
    start() {
      if (enabled) {
        deps.mcp.refresh();
        loadStore().then(() => changed(), (e) => console.error('remote:', e.message));
      }
    },
    /** The app quits. */
    stop() {
      closeSocket();
      if (tray) tray.destroy();
      tray = null;
    },
  };
}

module.exports = { createRemoteControl, keys, header, seal, open, b64, bytes, random, label, apiName };
