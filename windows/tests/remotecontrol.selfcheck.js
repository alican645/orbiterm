'use strict';
// remotecontrol.js end to end without a network: the browser's side is the web page's own code (orbiterm-landing
// remote/remote.js, WebCrypto) when it sits next to this repo, else this file's Node copy of the same steps; the relay is a
// fake socket that hands frames over as the API does (join, from, to, bye). Pairing, the list, an approval answered, a
// prompt, the live terminal, a hidden session, and the frames it must refuse.
//   node tests/remotecontrol.selfcheck.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createRemoteControl, b64, bytes, keys: nodeKeys, seal: nodeSeal, open: nodeOpen } = require('../src/remotecontrol');
const approvalPrompt = require('../src/approvalprompt');

let failed = 0;
const check = (ok, what) => {
  if (ok) console.log(`ok   ${what}`);
  else {
    failed++;
    console.log(`FAIL ${what}`);
  }
};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// The browser's crypto: the page's (remote.js) if the landing repo is there.
const page = path.join(__dirname, '..', '..', '..', 'orbiterm-landing', 'remote', 'remote.js');
let B;
if (fs.existsSync(page)) {
  vm.runInThisContext(fs.readFileSync(page, 'utf8'));
  const R = globalThis.OrbitermRemote;
  B = { name: 'remote.js (WebCrypto)', keys: (ikm, nb, nm, id) => R.keys(R.bytes(ikm), nb, nm, id), seal: async (m, k, s) => R.b64(await R.seal(new TextEncoder().encode(JSON.stringify(m)), k.tx, s)),
    open: async (d, k, s) => { const o = await R.open(R.bytes(d), k.rx, s); return o && JSON.parse(new TextDecoder().decode(o)); } };
} else {
  B = { name: 'Node', keys: async (ikm, nb, nm, id) => { const k = nodeKeys(bytes(ikm), Buffer.from(nb), Buffer.from(nm), id); return { tx: k.browserToPC, rx: k.pcToBrowser }; },
    seal: async (m, k, s) => b64(nodeSeal(Buffer.from(JSON.stringify(m)), k.tx, s)), open: async (d, k, s) => { const o = nodeOpen(bytes(d), k.rx, s); return o && JSON.parse(o.toString()); } };
}
console.log(`(the browser's crypto: ${B.name})`);

// ---------- the fakes ----------
const store = new Map();
const settings = { get: (k) => store.get(k), set: (k, v) => store.set(k, v) };
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-selfcheck-'));
const safeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (t) => Buffer.from(`sealed:${Buffer.from(t).toString('base64')}`),
  decryptStringAsync: async (b) => ({ result: Buffer.from(String(b).slice(7), 'base64').toString() }),
};
let sock = null;
class FakeSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this.out = [];
    sock = this;
  }
  send(t) { this.out.push(JSON.parse(t)); }
  close() { this.readyState = 3; }
}
const ipc = new Map();
const ipcMain = { on: (ch, fn) => ipc.set(ch, fn) };
const fixture = fs.readFileSync(path.join(__dirname, '..', '..', 'mac', 'tests', 'approval', 'fixtures', 'claude-2.1.337-bash.txt'), 'utf8');
let screenRows = [[false, Array.from('key=SECRET_TOKEN=abcd1234efgh ok', (ch) => [ch, 1, 2, -1, 1])], [false, [['$', 1, -1, -1, 0]]]];
const wc = {
  isDestroyed: () => false, isLoadingMainFrame: () => false,
  send(ch, rid) {
    if (ch === 'term:cells') setImmediate(() => ipc.get('term:cells')({ sender: wc }, { rid, screen: { cols: 40, rows: 2, cursor: [1, 1], lines: screenRows } }));
  },
};
const answered = [], asked = [];
let remoteOn = () => false;
const mcp = {
  refresh() {}, setRemoteAccess: (fn) => (remoteOn = fn),
  tabOf: (sid) => (sid === 's1' || sid === 's2' ? `tab-${sid}` : null),
  approvalOffer: async (sid) => (sid === 's1' ? { prompt: approvalPrompt.parse(fixture, 'claude'), since: 5 } : null),
  answerFromWeb: async (...a) => (answered.push(a), null),
  askFromApp: async (sid, text) => (asked.push([sid, text]), { ok: true, text: '' }),
};
let trays = 0;
const electron = {
  dialog: { showMessageBox: async () => ({ response: 1 }) },
  Tray: class { constructor() { trays++; } on() {} setToolTip() {} setContextMenu() {} destroy() { trays--; } },
  Menu: { buildFromTemplate: (t) => t }, nativeImage: { createFromBitmap: () => ({}) }, clipboard: { writeText() {} },
};
const pushed = [];
const DEVICE = '11111111-2222-3333-4444-555555555555';
const rc = createRemoteControl({
  settings, dataDir, safeStorage, apiBase: 'http://127.0.0.1:4801', site: 'https://remote.orbiterm.dev', ipcMain, electron,
  ticket: async () => ({ url: 'ws://127.0.0.1:4801/v1/remote/host?ticket=t', device: DEVICE }), WebSocket: FakeSocket, mcp,
  page: (tab) => (tab === 'tab-s1' || tab === 'tab-s2' ? wc : null), parentWindow: () => null, push: (j) => pushed.push(JSON.parse(j)),
});
const briefs = [
  { sessionId: 's1', name: 'x', title: 'fix the DEMO_API_KEY=sk-live-0123456789abcdef bug', cwd: 'C:\\Users\\dev\\proj', status: 'waiting', statusSince: 5, tab: 'tab-s1' },
  { sessionId: 's2', name: 'Codex', ai: true, title: 'other', cwd: 'C:\\w\\two', status: 'idle', statusSince: 1, tab: 'tab-s2' },
];

// ---------- a browser over the fake relay ----------
const from = (c, d) => sock.onmessage({ data: JSON.stringify({ t: 'from', c, d }) });
const toBrowser = (c) => sock.out.filter((m) => m.t === 'to' && m.c === c).map((m) => m.d);
async function browser(c, id, ikm, kind) {
  const b = { c, id, rx: 0, tx: 0, got: [] };
  sock.onmessage({ data: JSON.stringify({ t: 'join', c, b: id }) });
  const nb = new Uint8Array(16).map((_, i) => i + 1);
  from(c, b64(Buffer.from(JSON.stringify({ v: 1, t: 'hello', b: id, k: kind, n: b64(nb) }))));
  const h = JSON.parse(Buffer.from(bytes(toBrowser(c)[0])).toString());
  if (h.t !== 'hello') return { ...b, refused: h };
  b.k = await B.keys(ikm, nb, bytes(h.n), id);
  b.seen = 1;
  b.send = async (m) => from(c, await B.seal(m, b.k, b.tx++));
  b.read = async () => {
    await tick(30);
    const all = toBrowser(c);
    for (; b.seen < all.length; b.seen++) b.got.push(await B.open(all[b.seen], b.k, b.rx++));
    return b.got;
  };
  return b;
}

(async () => {
  rc.update(briefs);
  check(rc.json() && JSON.parse(rc.json()).on === false && !sock, 'off: no socket, nothing listed');
  check(remoteOn() === false, 'off: the process reader is not kept up for it');
  await rc.handle({ type: 'enable', on: true });
  rc.sync({ registered: true, hackerName: 'dev', reachable: true });
  await tick(20);
  check(!!sock && sock.url.includes('/v1/remote/host?ticket='), 'on and signed in: the host socket opens with its ticket');
  check(remoteOn() === true, 'on: the process reader is kept up (mcp.js setRemoteAccess)');
  const st = JSON.parse(rc.json());
  const m = /#pair=([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(st.link || '');
  check(!!m && m[1] === DEVICE, 'the pairing link names this PC and carries 32 bytes after #');
  check(fs.readFileSync(path.join(dataDir, 'remote-127.0.0.1-4801.sealed'), 'utf8').startsWith('sealed:'), 'the keys are kept sealed (safeStorage), never in the clear');

  // Pairing with the link: the browser gets its own key, and the link a new one.
  const b1 = await browser('c1', 'browserAAAA', m[2], 'pair');
  await b1.send({ t: 'auth', name: 'Safari on iPhone\u0007' });
  let got = await b1.read();
  const paired = got.find((x) => x.t === 'paired');
  check(!!paired && bytes(paired.key)?.length === 32, 'paired: a key of its own (32 bytes)');
  const after = JSON.parse(rc.json());
  check(after.link && !after.link.endsWith(m[2]), 'the link changed: the old one pairs nothing more');
  check(after.browsers.length === 1 && after.browsers[0].name === 'Safari on iPhone' && after.browsers[0].live, 'Settings lists the browser, its name made plain, connected');
  check(trays === 1, 'a tray sign while a browser is connected');
  const list = got.find((x) => x.t === 'sessions')?.list || [];
  check(list.length === 2 && list[0].ai === 'claude' && list[1].ai === 'codex' && list[0].folder === 'proj', 'the list: both sessions, which AI, the folder');
  check(!JSON.stringify(list).includes('0123456789abcdef'), 'the list is masked (the key in a title)');
  const ap = list[0].approval;
  check(ap && ap.question === 'Do you want to proceed?' && JSON.stringify(ap.options) === JSON.stringify([{ n: 1, label: 'Yes' }, { n: 4, label: 'No' }]), 'a waiting session offers only Yes and No');

  // The old link: refused now (a second browser can't pair with it).
  const stale = await browser('c9', 'browserZZZZ', m[2], 'pair');
  await stale.send({ t: 'auth', name: 'x' });
  await tick(30);
  check(sock.out.some((x) => x.t === 'bye' && x.c === 'c9') && toBrowser('c9').length === 1, 'the used link: its auth fails and the PC says bye (nothing sealed sent)');

  // An answer: a wrong option, then the right one (the nonce is used once, right or wrong).
  await b1.send({ t: 'answer', id: 'a1', nonce: ap.nonce, choice: 2 });
  got = await b1.read();
  const r1 = got.find((x) => x.t === 'result' && x.id === 'a1');
  check(r1 && r1.ok === false && answered.length === 0, "an option not offered (2: always allow): refused, nothing pressed");
  await b1.send({ t: 'answer', id: 'a2', nonce: ap.nonce, choice: 1 });
  got = await b1.read();
  check(got.find((x) => x.t === 'result' && x.id === 'a2')?.ok === false && answered.length === 0, 'the same nonce again: refused (one answer per offer)');
  const fresh = got.filter((x) => x.t === 'sessions').pop()?.list[0].approval;
  check(fresh && fresh.nonce !== ap.nonce, 'the next list brings a new nonce');
  await b1.send({ t: 'answer', id: 'a3', nonce: fresh.nonce, choice: 1 });
  got = await b1.read();
  check(got.find((x) => x.t === 'result' && x.id === 'a3')?.ok === true && answered.length === 1 && answered[0][0] === 's1' && answered[0][1] === 5 && answered[0][3].key === '1',
    "the right one: through mcp.js answerFromWeb with the offer's session, since and key");

  // A prompt goes through askFromApp; raw input and resizing aren't a thing.
  await b1.send({ t: 'prompt', id: 'p1', sid: 's2', text: 'hello' });
  await b1.send({ t: 'input', sid: 's2', data: 'rm -rf /\r' });
  await b1.send({ t: 'resize', sid: 's2', cols: 10, rows: 5 });
  got = await b1.read();
  check(got.find((x) => x.id === 'p1')?.ok === true && asked.length === 1 && asked[0][0] === 's2', 'a prompt: through askFromApp');
  check(got.filter((x) => x.t === 'error' && x.e === 'unsupported').length === 2, 'raw input and resize: unsupported, nothing typed');

  // The live terminal: a full frame, masked, only drawing codes; then only what changed; then nothing after unwatch.
  await b1.send({ t: 'watch', sid: 's1' });
  got = await b1.read();
  const t1 = got.filter((x) => x.t === 'term').pop();
  check(t1 && t1.full === true && t1.cols === 40 && t1.rows === 2, 'watch: a full frame at the terminal\'s size');
  check(t1 && !t1.data.includes('abcd1234') && t1.data.includes('‹•••›'), 'the frame is masked');
  check(t1 && !/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f]/.test(t1.data) && !t1.data.replace(/\x1b\[[0-9;]*[mHJK]/g, '').includes('\x1b'), 'only cursor, clear and colour codes in it (no other control character)');
  screenRows = [screenRows[0], [false, Array.from('$ ls', (ch) => [ch, 1, -1, -1, 0])]];
  rc.output('tab-s1');
  await tick(120);
  got = await b1.read();
  const t2 = got.filter((x) => x.t === 'term').pop();
  check(t2 && t2 !== t1 && t2.full === false && t2.data.startsWith('\x1b[2;1H') && !t2.data.includes('\x1b[1;1H\x1b'), 'output: a frame of the changed row only');
  const n = b1.got.length;
  rc.output('tab-s1');
  await tick(120);
  await b1.read();
  check(b1.got.length === n, 'output with nothing changed: no frame');

  // Hidden from the web: the stream stops at once, the session leaves the list.
  await rc.handle({ type: 'hide', sid: 's1', on: true });
  got = await b1.read();
  check(got.some((x) => x.t === 'unwatched' && x.sid === 's1'), 'hide while watched: unwatched at once');
  check(got.filter((x) => x.t === 'sessions').pop()?.list.every((s) => s.id !== 's1'), 'the hidden session leaves the list');
  await b1.send({ t: 'watch', sid: 's1' });
  await b1.send({ t: 'prompt', id: 'p2', sid: 's1', text: 'x' });
  got = await b1.read();
  check(got.filter((x) => x.t === 'unwatched' && x.error).length === 1 && got.find((x) => x.id === 'p2')?.ok === false && asked.length === 1, 'a hidden session: no watch, no prompt');
  await rc.handle({ type: 'hide', sid: 's1', on: false });

  // Coming back with its own key; a frame replayed ends the connection.
  const b2 = await browser('c2', 'browserAAAA', paired.key, 'key');
  await b2.send({ t: 'auth', name: 'Safari' });
  got = await b2.read();
  check(got.some((x) => x.t === 'sessions') && !got.some((x) => x.t === 'paired'), 'back with its own key: the list, no new key');
  sock.onmessage({ data: JSON.stringify({ t: 'from', c: 'c2', d: await B.seal({ t: 'sessions' }, b2.k, 0) }) });
  await tick(10);
  check(sock.out.some((x) => x.t === 'bye' && x.c === 'c2'), 'a replayed frame (seq 0 again): bye');

  // An unknown browser with "key": unpaired. Forgetting a browser ends its connection.
  const b3 = await browser('c3', 'browserBBBB', paired.key, 'key');
  check(b3.refused && b3.refused.e === 'unpaired', 'an unknown browser: unpaired');
  await rc.handle({ type: 'forget', id: 'browserAAAA' });
  check(sock.out.some((x) => x.t === 'bye' && x.c === 'c1') && JSON.parse(rc.json()).browsers.length === 0 && trays === 0, 'forget: its connection ends, Settings and the tray follow');

  // Off: the socket closes, the reader goes.
  await rc.handle({ type: 'enable', on: false });
  check(sock.readyState === 3 && remoteOn() === false && JSON.parse(rc.json()).link === undefined, 'off: the socket closes, no link');

  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log(failed === 0 ? 'all passed' : `${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
