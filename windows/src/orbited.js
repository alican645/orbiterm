'use strict';
// Orbited as a pre-rendered video (the Mac's OrbitedVideo; contract: araştırma/orbited/VIDEO-CONTRACT.md). The API hands the
// page a `video` ({ version, url, sha256, bytes, ... }) and the page sends it here as { type: 'orbited', op: 'sync', season,
// video }. This downloads the MP4 in the background (our S3 host only, max 200 MB, size + SHA-256 checked, temp file and an
// atomic rename, the newest version per season kept), tells the page with `orbited` events, and serves the verified file as
// orbited://video/<sha>.mp4 with HTTP Range, so a <video> can play and seek it. Nothing is rendered on this PC.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const HEX64 = /^[0-9a-f]{64}$/;
// A season id as the API's keys take it (orbited/<season>/…), the Mac's OrbitedVideo.isSeason.
const SEASON = /^[A-Za-z0-9._-]{1,32}$/;
const MAX_BYTES = 200 * 1024 * 1024;
const MAX_POSTER = 20 * 1024 * 1024;
// The bucket the API presigns to (orbiterm-api/src/attachments.ts: ATTACH_S3_BUCKET orbiterm-files, ATTACH_S3_REGION
// eu-central-1; staging and production share the bucket and differ by key prefix), virtual-hosted style.
const HOSTS = ['orbiterm-files.s3.eu-central-1.amazonaws.com'];
const TRANSIENT = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

/**
 * Options: app, net (electron's), emit(detail) (an `orbited` event to the page), staging, localOk (plain http to this PC:
 * a staging package or a run from the sources, never a release), downloads() (the user's Downloads folder), name() (the
 * account's name, for the saved file's), folder? (tests), hosts? (tests), retryDelays? (tests), idleMs? (tests).
 */
function createOrbited(o) {
  const { net } = o;
  const userData = o.app.getPath('userData');
  const sub = o.staging ? 'orbited (staging)' : 'orbited';
  // Like the Viktoria pak: under %LOCALAPPDATA% (userData is the roaming profile; videos are big), one folder per profile.
  const profileKey = `${path.basename(userData)} ${crypto.createHash('sha256').update(path.resolve(userData).toLowerCase()).digest('hex').slice(0, 8)}`;
  const folder = o.folder || path.join(process.env.LOCALAPPDATA || path.join(o.app.getPath('appData'), '..', 'Local'), profileKey, sub);
  const metaFile = path.join(folder, 'orbited.json');
  const hosts = o.hosts || HOSTS;
  const delays = o.retryDelays || [30_000, 120_000, 600_000];
  const idleMs = o.idleMs || 30_000;
  const downloadsDir = () => (o.downloads ? o.downloads() : o.app.getPath('downloads'));

  // season -> { sha, version, bytes, poster: bool }; only verified, finished files are in it.
  let meta = null;
  const loadMeta = () => {
    if (meta) return meta;
    meta = Object.create(null);
    try {
      const j = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (j && typeof j === 'object') {
        for (const [k, v] of Object.entries(j)) if (SEASON.test(k) && v && HEX64.test(String(v.sha)) && Number.isInteger(v.bytes)) meta[k] = v;
      }
    } catch {}
    return meta;
  };
  const referenced = (sha) => Object.values(loadMeta()).some((v) => v.sha === sha);
  function saveMeta() {
    try {
      fs.mkdirSync(folder, { recursive: true });
      const tmp = `${metaFile}.${crypto.randomUUID()}.part`;
      fs.writeFileSync(tmp, JSON.stringify(meta));
      fs.renameSync(tmp, metaFile);
    } catch {}
  }
  const fileOf = (sha) => path.join(folder, `${sha}.mp4`);
  const posterOf = (sha) => path.join(folder, `${sha}.png`);
  const rm = (f) => {
    try {
      fs.rmSync(f, { force: true });
    } catch {}
  };

  function allowed(u) {
    if (u.username || u.password) return false;
    if (u.protocol === 'https:') {
      if (u.port !== '' && u.port !== '443') return false;
      // The URL parser folds "." and ".." away; the path must still sit under /orbited/ (query string = the presigned part).
      return hosts.includes(u.hostname.toLowerCase()) && u.pathname.startsWith('/orbited/') && !/%2e|%2f|%5c|\\/i.test(u.pathname);
    }
    return !!o.localOk && u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname);
  }
  function parseUrl(s) {
    try {
      const u = new URL(String(s));
      return allowed(u) ? u : null;
    } catch {
      return null;
    }
  }

  // ---------- verified files ----------
  const TRUSTED = new Map(); // sha -> 'size:mtimeMs' of a file hashed OK in this run (served without hashing again)
  function stamp(f) {
    try {
      const st = fs.statSync(f);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return null;
    }
  }
  function hashFile(file, size, sha) {
    return new Promise((resolve) => {
      let n;
      try {
        n = fs.statSync(file).size;
      } catch {
        return resolve('bad');
      }
      if (n !== size) return resolve('bad');
      const h = crypto.createHash('sha256');
      const s = fs.createReadStream(file, { highWaterMark: 1 << 20 });
      s.on('data', (c) => h.update(c));
      s.on('error', (e) => resolve(e && TRANSIENT.has(e.code) ? 'busy' : 'bad'));
      s.on('end', () => resolve(h.digest('hex') === sha ? 'ok' : 'bad'));
    });
  }
  const hashing = new Map(); // sha -> the hash running for it (two syncs at once hash the file once)
  async function trusted(sha, size) {
    const st = stamp(fileOf(sha));
    if (!st) return false;
    if (TRUSTED.get(sha) === st) return true;
    let p = hashing.get(sha);
    if (!p) {
      p = hashFile(fileOf(sha), size, sha).finally(() => hashing.delete(sha));
      hashing.set(sha, p);
    }
    const r = await p;
    // The stamp from before the hash: a file changed while it was hashed no longer matches it, so it isn't served.
    if (r === 'ok') {
      TRUSTED.set(sha, st);
      return true;
    }
    if (r === 'bad') rm(fileOf(sha));
    return false;
  }

  // Files nobody refers to (older versions, parts) are removed; `keep` are the shas the metadata names.
  function sweep() {
    const keep = new Set();
    for (const v of Object.values(loadMeta())) keep.add(v.sha);
    try {
      for (const f of fs.readdirSync(folder)) {
        const m = /^([0-9a-f]{64})\.(mp4|png)$/.exec(f);
        if (!m || !keep.has(m[1])) if (f !== 'orbited.json') rm(path.join(folder, f));
      }
    } catch {}
  }

  // ---------- state ----------
  // runs: season -> { sha, version, bytes, url, posterUrl, got, total, req, stream, timer, tries }
  const runs = new Map();
  let lastSeason = '';
  const emit = (detail) => {
    try {
      o.emit(detail);
    } catch {}
  };
  const withSeason = (season, d) => ({ season, ...d });

  // The run's request is aborted and its file closed; the run itself removes its temp files once they are closed (Windows
  // can't remove an open file).
  function cancelRun(season) {
    const r = runs.get(season);
    if (!r) return;
    runs.delete(season);
    clearTimeout(r.timer);
    try {
      r.req && r.req.abort();
    } catch {}
    try {
      r.stream && r.stream.destroy();
    } catch {}
  }

  function dropSeason(season) {
    cancelRun(season);
    const m = loadMeta();
    const old = m[season];
    delete m[season];
    saveMeta();
    if (old && !referenced(old.sha)) {
      TRUSTED.delete(old.sha);
      rm(fileOf(old.sha));
      rm(posterOf(old.sha));
    }
  }

  const readyDetail = (season, v) => withSeason(season, { state: 'ready', src: `orbited://video/${v.sha}.mp4`, version: v.version });

  // ---------- the page's calls ----------
  async function sync(body) {
    const season = typeof body.season === 'string' ? body.season : '';
    if (!SEASON.test(season)) return { state: 'none' };
    lastSeason = season;
    const v = body.video;
    if (v == null) {
      dropSeason(season);
      emit(withSeason(season, { state: 'none' }));
      return { state: 'none' };
    }
    if (typeof v !== 'object') return fail(season, 'bad_video');
    const sha = typeof v.sha256 === 'string' ? v.sha256.toLowerCase() : '';
    const bytes = v.bytes;
    const version = v.version;
    const url = parseUrl(v.url);
    // The same answer as the Mac's (OrbitedVideo.parse): the page falls back to the in-app story on `bad_video`.
    if (!HEX64.test(sha) || !Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_BYTES || !Number.isInteger(version) || !url) {
      return fail(season, 'bad_video');
    }

    const m = loadMeta();
    const have = m[season];
    // A verified file with this sha is cached: ready at once.
    if (have && have.sha === sha && have.bytes === bytes && (await trusted(sha, bytes))) {
      if (m[season] !== have) return sync(body); // the season changed while the file was hashed: answer for what is there now
      if (have.version !== version) {
        have.version = version;
        saveMeta();
      }
      cancelRun(season);
      const d = readyDetail(season, have);
      emit(d);
      return { state: 'ready', src: d.src, version: d.version };
    }
    if (m[season] && m[season].sha === sha) {
      delete m[season]; // the file is gone or damaged: a fresh download
      saveMeta();
    }
    // The same download is already running (or waiting to retry): keep it.
    const run = runs.get(season);
    if (run && run.sha === sha) {
      run.url = url; // a fresher presigned link
      run.version = version;
      const p = parseUrl(v.posterUrl);
      if (p) run.posterUrl = p;
      return run.timer ? { state: 'failed', error: run.error || 'network' } : { state: 'downloading', got: run.got, total: run.total };
    }
    cancelRun(season);
    const r = {
      sha, version, bytes, url, posterUrl: parseUrl(v.posterUrl),
      got: 0, total: bytes, req: null, stream: null, timer: null, tries: 0, error: null,
    };
    runs.set(season, r);
    start(season, r);
    return { state: 'downloading', got: 0, total: bytes };
  }

  function fail(season, error) {
    emit(withSeason(season, { state: 'failed', error }));
    return { state: 'failed', error };
  }

  function start(season, r) {
    r.got = 0;
    emit(withSeason(season, { state: 'downloading', got: 0, total: r.total }));
    run(season, r).then(
      (err) => settle(season, r, err),
      () => settle(season, r, 'network'),
    );
  }

  // A run ended: null = in place and ready; else a short reason, and a retry after 30 s, 2 min, 10 min (the Mac's backoff).
  function settle(season, r, err) {
    if (runs.get(season) !== r) return; // cancelled or replaced
    if (!err) {
      runs.delete(season);
      return;
    }
    if (err === 'cancelled') return;
    r.error = err;
    emit(withSeason(season, { state: 'failed', error: err }));
    if (r.tries >= delays.length) {
      runs.delete(season);
      return;
    }
    const wait = delays[r.tries++];
    r.timer = setTimeout(() => {
      r.timer = null;
      if (runs.get(season) === r) start(season, r);
    }, wait);
    if (r.timer.unref) r.timer.unref();
  }

  function isPng(f) {
    try {
      const fd = fs.openSync(f, 'r');
      try {
        const b = Buffer.alloc(4);
        return fs.readSync(fd, b, 0, 4, 0) === 4 && b.equals(PNG_MAGIC);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }
  }

  async function run(season, r) {
    try {
      fs.mkdirSync(folder, { recursive: true });
    } catch {
      return 'disk';
    }
    const alive = () => runs.get(season) === r;
    // The video: exactly `bytes` with the SHA-256, into its own temp file (closed again before anything else happens to it).
    const part = path.join(folder, `${r.sha}-${crypto.randomUUID()}.part`);
    const err = await download(season, r, r.url, part, r.bytes, r.sha, MAX_BYTES, true);
    if (err || !alive()) {
      rm(part);
      return alive() ? err : 'cancelled';
    }
    // The poster (a share image, optional and best effort): its own temp file, PNG magic checked.
    let hasPoster = false;
    if (r.posterUrl) {
      const pp = path.join(folder, `${r.sha}-${crypto.randomUUID()}.part`);
      const pe = await download(season, r, r.posterUrl, pp, 0, null, MAX_POSTER, false);
      if (!pe && alive() && isPng(pp) && !(await moveIn(pp, posterOf(r.sha)))) hasPoster = true;
      rm(pp);
      if (!alive()) {
        rm(part);
        if (hasPoster && !referenced(r.sha)) rm(posterOf(r.sha));
        return 'cancelled';
      }
    }
    if (await moveIn(part, fileOf(r.sha))) {
      rm(part);
      return 'disk';
    }
    if (!alive()) {
      if (!referenced(r.sha)) {
        rm(fileOf(r.sha));
        rm(posterOf(r.sha));
      }
      return 'cancelled';
    }
    const m = loadMeta();
    const old = m[season];
    m[season] = { sha: r.sha, version: r.version, bytes: r.bytes, poster: hasPoster };
    saveMeta();
    TRUSTED.set(r.sha, stamp(fileOf(r.sha)));
    // Only the newest version per season stays.
    if (old && old.sha !== r.sha && !referenced(old.sha)) {
      TRUSTED.delete(old.sha);
      rm(fileOf(old.sha));
      rm(posterOf(old.sha));
    }
    emit(readyDetail(season, m[season]));
    return null;
  }

  // The rename may fail with EPERM/EBUSY for a moment while antivirus holds the new file: retried briefly. null = moved.
  async function moveIn(part, dest) {
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(part, dest);
        return null;
      } catch (e) {
        if (!e || !TRANSIENT.has(e.code) || i >= 9) return 'disk';
      }
      await new Promise((res) => setTimeout(res, Math.min(100 * (i + 1), 400)));
    }
  }

  // Resolves null when the file at `part` is complete: for the video, exactly `size` bytes with SHA-256 `sha`; for the poster
  // (sha null), anything up to `max`. Else a short reason. Redirects are followed only to an allowed address. It resolves
  // only once the file is closed, so the caller can remove or move it.
  function download(season, r, url, part, size, sha, max, progress) {
    return new Promise((resolve) => {
      let done = false;
      let idle = null;
      let req = null;
      let out = null;
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(idle);
        if (res !== null) {
          try {
            req && req.abort();
          } catch {}
        }
        if (r.req === req) r.req = null;
        if (out && r.stream === out) r.stream = null;
        if (out && !out.closed) {
          out.once('close', () => resolve(res));
          if (res !== null) out.destroy();
        } else resolve(res);
      };
      const dead = () => runs.get(season) !== r;
      try {
        req = net.request({ method: 'GET', url: url.href, redirect: 'manual', useSessionCookies: false, cache: 'no-store' });
      } catch {
        return finish('network');
      }
      r.req = req; // the poster's too: cancelRun aborts whichever is running
      const bump = () => {
        clearTimeout(idle);
        idle = setTimeout(() => finish('network'), idleMs);
      };
      bump();
      let hops = 0;
      req.on('redirect', (_status, _method, location) => {
        let next = null;
        try {
          next = new URL(location, url);
        } catch {}
        if (!next || !allowed(next) || ++hops > 3) return finish('network');
        req.followRedirect();
      });
      req.on('error', () => finish(dead() ? 'cancelled' : 'network'));
      req.on('abort', () => finish('cancelled'));
      req.on('response', (res) => {
        if (done) return;
        if (res.statusCode !== 200) return finish(`http ${res.statusCode}`);
        // A length said up front that can't be right: stop before writing anything.
        const said = Number(res.headers['content-length']);
        if (Number.isFinite(said) && (said > max || (size && said !== size))) return finish('size');
        try {
          out = fs.createWriteStream(part, { flags: 'wx' });
        } catch {
          return finish('disk');
        }
        r.stream = out;
        const hash = sha ? crypto.createHash('sha256') : null;
        let n = 0;
        let last = 0;
        out.on('error', () => finish('disk'));
        res.on('data', (chunk) => {
          if (done) return;
          bump();
          n += chunk.length;
          if (n > max || (size && n > size)) return finish('size');
          if (hash) hash.update(chunk);
          if (!out.write(chunk) && typeof res.pause === 'function') {
            res.pause();
            out.once('drain', () => res.resume());
          }
          const now = Date.now();
          if (progress && now - last >= 250 && !dead()) {
            last = now;
            r.got = n;
            emit(withSeason(season, { state: 'downloading', got: n, total: r.total })); // at most 4 times a second
          }
        });
        res.on('aborted', () => finish(dead() ? 'cancelled' : 'network'));
        res.on('error', () => finish('network'));
        res.on('end', () => {
          if (done) return;
          clearTimeout(idle);
          out.once('close', () => {
            if (done) return;
            if (dead()) return finish('cancelled');
            if (size && n !== size) return finish('size');
            if (!size && n <= 0) return finish('network');
            if (hash && hash.digest('hex') !== sha) return finish('checksum');
            if (progress) {
              r.got = n;
              emit(withSeason(season, { state: 'downloading', got: n, total: r.total }));
            }
            finish(null);
          });
          out.end();
        });
      });
      req.end();
    });
  }

  // ---------- saving ----------
  // The season the page last synced (or the one named in the request), else the newest one kept.
  function current(season) {
    const m = loadMeta();
    for (const s of [season, lastSeason]) if (s && m[s]) return [s, m[s]];
    const keys = Object.keys(m).sort();
    return keys.length ? [keys[keys.length - 1], m[keys[keys.length - 1]]] : null;
  }
  function uniqueIn(dir, base, ext) {
    for (let i = 1; i < 1000; i++) {
      const f = path.join(dir, i === 1 ? `${base}${ext}` : `${base} (${i})${ext}`);
      if (!fs.existsSync(f)) return f;
    }
    return path.join(dir, `${base}-${crypto.randomUUID().slice(0, 8)}${ext}`);
  }
  // The account's name in a file name, as the Mac's: letters and digits of any script, space . _ - (no / \ : < > " | ? *,
  // control or direction characters), 40 at most. It always follows "Orbited <season> - ", so it can't make a reserved
  // name (CON, NUL…), a hidden one or a path.
  const clean = (s) => String(s || '').normalize('NFC').replace(/[^\p{L}\p{N}._ -]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40).replace(/[. ]+$/, '');
  // `Orbited <season> - <name>.mp4` in Downloads, " (2)" and on if the name is taken. { ok, path? }.
  async function save(body, poster) {
    const c = current(typeof body.season === 'string' && SEASON.test(body.season) ? body.season : '');
    if (!c) return { ok: false };
    const [season, v] = c;
    const src = poster ? posterOf(v.sha) : fileOf(v.sha);
    if (poster ? !v.poster || !fs.existsSync(src) : !(await trusted(v.sha, v.bytes))) return { ok: false };
    let who = '';
    try {
      who = clean(o.name ? o.name() : '');
    } catch {}
    const base = `Orbited ${season}${who ? ` - ${who}` : ''}`;
    try {
      const dir = downloadsDir();
      fs.mkdirSync(dir, { recursive: true });
      const ext = poster ? '.png' : '.mp4';
      for (let tries = 0; tries < 5; tries++) {
        const dest = uniqueIn(dir, base, ext);
        try {
          fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
          return { ok: true, path: dest };
        } catch (e) {
          if (!e || e.code !== 'EEXIST') throw e;
        }
      }
    } catch {}
    return { ok: false };
  }

  async function handle(body) {
    switch (body && body.op) {
      case 'sync':
        return await sync(body);
      case 'save':
        return await save(body, false);
      case 'savePoster':
        return await save(body, true);
      default:
        return { error: 'unknown request' };
    }
  }

  // ---------- serving: orbited://video/<sha>.mp4, with Range ----------
  function parseRange(h, size) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(h || '').trim());
    if (!m || (m[1] === '' && m[2] === '')) return null;
    let start, end;
    if (m[1] === '') {
      const n = Number(m[2]);
      if (n <= 0) return 'bad';
      start = Math.max(0, size - n);
      end = size - 1;
    } else {
      start = Number(m[1]);
      end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    }
    return start >= size || start > end ? 'bad' : { start, end };
  }

  function respond(request) {
    const base = { 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
    let sha = null;
    try {
      const u = new URL(request.url);
      const m = u.hostname === 'video' && /^\/([0-9a-f]{64})\.mp4$/.exec(u.pathname);
      if (u.protocol === 'orbited:' && m) sha = m[1];
    } catch {}
    const v = sha && Object.values(loadMeta()).find((x) => x.sha === sha);
    let st = null;
    if (v) {
      try {
        st = fs.statSync(fileOf(sha));
      } catch {}
    }
    const size = st ? st.size : 0;
    // Only a file hashed OK in this run is served, and only while it is the very file that was hashed (same size and time).
    if (!v || size <= 0 || size !== v.bytes || TRUSTED.get(sha) !== `${st.size}:${st.mtimeMs}`) return new Response(null, { status: 404, headers: base });
    const headers = { ...base, 'Content-Type': 'video/mp4' };
    const range = request.headers.get('range');
    let start = 0, end = size - 1, status = 200;
    if (range) {
      const r = parseRange(range, size);
      if (r === 'bad') return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
      if (r) {
        ({ start, end } = r);
        status = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      }
    }
    headers['Content-Length'] = String(end - start + 1);
    if (request.method === 'HEAD') return new Response(null, { status, headers });
    return new Response(Readable.toWeb(fs.createReadStream(fileOf(sha), { start, end })), { status, headers });
  }

  // Registered on the dashboard's session (the page that plays it); anything else is a 404.
  function attach(ses) {
    if (ses.protocol.isProtocolHandled('orbited')) return;
    ses.protocol.handle('orbited', respond);
  }

  // A verified file from an earlier run is trusted again only after it is hashed once (async), so a page asking for it
  // before that gets a sync answer that hashes it. Startup just clears what no metadata names.
  function init() {
    sweep();
  }

  return { init, handle, attach, respond, sweep };
}

module.exports = { createOrbited };
