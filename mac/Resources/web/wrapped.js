'use strict';

// Orbited (Orbiterm Wrapped): the season's story, a full-window overlay over the dashboard. Every card is a pure function of
// (time, data) drawn on one 1080x1920 canvas, so the story plays live in the app and the same code can later export a
// frame-exact PNG or MP4 on the user's own device. The data is the API's (`GET /v1/wrapped`): the entry (a top-bar
// button) stays hidden until Wrapped is live and has your numbers; it opens by itself once per season, and again when
// the API says it went live (`wrapped_live` on the socket). Everything lives in this one object (no globals).
window.Wrapped = (() => {
  const W = 1080, H = 1920, TRANS = 0.55;
  const C = { ink: '#0c0a12', cream: '#fff4e6', amber: '#ff9a1f', gold: '#ffd23f', ember: '#ff5a1f', ice: '#9fd0ff', violet: '#5b3cf5', rose: '#ff6b8b', lime: '#c8f25a', night: '#0b1030', coal: '#170b07', teal: '#2ee6c5', space: '#07060f' };

  // ---------- math ----------
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const lerp = (a, b, p) => a + (b - a) * p;
  const ease = {
    lin: (p) => p,
    out3: (p) => 1 - Math.pow(1 - p, 3),
    out5: (p) => 1 - Math.pow(1 - p, 5),
    inOut3: (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2),
    outExpo: (p) => (p >= 1 ? 1 : 1 - Math.pow(2, -10 * p)),
    outBack: (p) => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2); },
  };
  const seg = (t, a, b, e = ease.out3) => e(clamp((t - a) / (b - a)));
  function rng(seed) {
    return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
  }
  const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const mix = (a, b, p) => { const A = hex(a), B = hex(b); return `rgb(${A.map((v, i) => Math.round(v + (B[i] - v) * clamp(p))).join(',')})`; };

  // ---------- Turkish formatting ----------
  const nf = new Intl.NumberFormat('tr-TR');
  const fmt1 = (x) => x.toLocaleString('tr-TR', { maximumFractionDigits: 1 });
  const MON = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
  const MON_LOC = ["'ta", "'ta", "'ta", "'da", "'ta", "'da", "'da", "'ta", "'de", "'de", "'da", "'ta"];
  const MON_FROM = ["'TAN", "'TAN", "'TAN", "'DAN", "'TAN", "'DAN", "'DAN", "'TAN", "'DEN", "'DEN", "'DAN", "'TAN"];
  const MON_S = ['Oca', 'Şub', 'Mar', 'Nis', 'May', 'Haz', 'Tem', 'Ağu', 'Eyl', 'Eki', 'Kas', 'Ara'];
  const HOUR_LOC = ["'da", "'de", "'de", "'te", "'te", "'te", "'da", "'de", "'de", "'da", "'da", "'de", "'de", "'te", "'te", "'te", "'da", "'de", "'de", "'da", "'de", "'de", "'de", "'te"];
  const dOf = (iso) => new Date(iso.slice(0, 10) + 'T00:00:00Z');
  const dateTr = (iso) => `${dOf(iso).getUTCDate()} ${MON[dOf(iso).getUTCMonth()]}`;
  const dateLoc = (iso) => dateTr(iso) + MON_LOC[dOf(iso).getUTCMonth()];
  const dateShort = (iso) => `${dOf(iso).getUTCDate()} ${MON_S[dOf(iso).getUTCMonth()]}`;
  const big = (n) => (n >= 1e9 ? { div: 1e9, unit: 'milyar' } : n >= 1e6 ? { div: 1e6, unit: 'milyon' } : n >= 1e4 ? { div: 1e3, unit: 'bin' } : { div: 1, unit: '' });
  const bigStr = (n) => { const b = big(n); return `${fmt1(n / b.div)}${b.unit ? ' ' + b.unit : ''}`; };

  // ---------- drawing ----------
  function setFont(ctx, size, weight = 700, mono = false, spacing) {
    ctx.font = `${mono ? 600 : weight} ${size}px ${mono ? '"Orbiterm Card Mono"' : '"Orbiterm Card"'}`;
    ctx.letterSpacing = `${spacing ?? (mono ? size * 0.08 : -size * 0.028)}px`;
  }
  function txt(ctx, s, x, y, o = {}) {
    const { size = 60, weight = 700, mono = false, color = C.cream, align = 'left', alpha = 1, spacing, base = 'alphabetic' } = o;
    if (alpha <= 0) return;
    ctx.save();
    setFont(ctx, size, weight, mono, spacing);
    ctx.fillStyle = color; ctx.globalAlpha *= alpha; ctx.textAlign = align; ctx.textBaseline = base;
    ctx.fillText(s, x, y);
    ctx.restore();
  }
  function measure(ctx, s, size, weight = 700, mono = false) { ctx.save(); setFont(ctx, size, weight, mono); const w = ctx.measureText(s).width; ctx.restore(); return w; }
  function fit(ctx, s, maxW, size, weight = 700) { const w = measure(ctx, s, size, weight); return w > maxW ? size * (maxW / w) : size; }
  function wrapLines(ctx, s, maxW, size, weight, mono) {
    ctx.save(); setFont(ctx, size, weight, mono);
    const lines = []; let cur = '';
    for (const w of s.split(' ')) { const test = cur ? cur + ' ' + w : w; if (ctx.measureText(test).width > maxW && cur) { lines.push(cur); cur = w; } else cur = test; }
    if (cur) lines.push(cur);
    ctx.restore(); return lines;
  }
  // Words rise out of a mask one after another: the Wrapped headline move. Returns the block's height.
  function kin(ctx, s, x, y, t, t0, o = {}) {
    const { size = 100, weight = 800, mono = false, color = C.cream, maxW = 920, lh = 1.08, stagger = 0.07, dur = 0.7, align = 'left', alpha = 1 } = o;
    const lines = wrapLines(ctx, s, maxW, size, weight, mono);
    let wi = 0;
    lines.forEach((line, li) => {
      const ly = y + li * size * lh;
      ctx.save();
      setFont(ctx, size, weight, mono, o.spacing);
      const space = ctx.measureText(' ').width;
      const words = line.split(' ');
      const widths = words.map((w) => ctx.measureText(w).width);
      const total = widths.reduce((a, b) => a + b, 0) + space * (words.length - 1);
      let cx = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x;
      ctx.beginPath(); ctx.rect(0, ly - size * 1.02, W, size * 1.32); ctx.clip();
      ctx.fillStyle = color; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      words.forEach((w, i) => {
        const a = t0 + wi * stagger; wi++;
        const p = seg(t, a, a + dur, ease.out3);
        if (p > 0) { ctx.globalAlpha = alpha * Math.min(1, p * 1.6); ctx.fillText(w, cx, ly + (1 - p) * size * 1.05); }
        cx += widths[i] + space;
      });
      ctx.restore();
    });
    return lines.length * size * lh;
  }
  function rrect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); }
  function pill(ctx, s, cx, cy, o = {}) {
    const { size = 44, weight = 750, mono = false, bg = C.ink, color = C.cream, padX = size * 0.8, h = size * 2, alpha = 1, scale = 1 } = o;
    if (alpha <= 0 || scale <= 0) return 0;
    const w = measure(ctx, s, size, weight, mono) + padX * 2;
    ctx.save(); ctx.globalAlpha *= alpha; ctx.translate(cx, cy); ctx.scale(scale, scale);
    ctx.fillStyle = bg; rrect(ctx, -w / 2, -h / 2, w, h, h / 2); ctx.fill();
    txt(ctx, s, 0, size * 0.36, { size, weight, mono, color, align: 'center' });
    ctx.restore();
    return w;
  }
  function footer(ctx, color, alpha = 0.5) {
    txt(ctx, 'ORBITERM · ORBITED', 80, 1868, { size: 22, mono: true, color, alpha });
    txt(ctx, 'orbiterm.dev', 1000, 1868, { size: 22, mono: true, color, alpha, align: 'right' });
  }
  function flame(ctx, x, y, s, ph) {
    const f = 1 + Math.sin(ph) * 0.07 + Math.sin(ph * 1.7) * 0.05;
    ctx.save(); ctx.translate(x, y); ctx.scale(s / 40, (s / 40) * f);
    const g = ctx.createLinearGradient(0, 40, 0, -62);
    g.addColorStop(0, '#e8380d'); g.addColorStop(0.5, '#ff7a1a'); g.addColorStop(1, '#ffb23f');
    ctx.fillStyle = g; ctx.beginPath();
    ctx.moveTo(0, -62); ctx.bezierCurveTo(22, -30, 38, -10, 34, 12); ctx.bezierCurveTo(30, 34, 12, 42, 0, 42);
    ctx.bezierCurveTo(-12, 42, -30, 34, -34, 12); ctx.bezierCurveTo(-38, -8, -18, -20, -10, -40); ctx.bezierCurveTo(-6, -24, 4, -24, 0, -62);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#fff1a8'; ctx.beginPath();
    ctx.moveTo(0, -12); ctx.bezierCurveTo(12, 4, 16, 14, 12, 24); ctx.bezierCurveTo(8, 34, -8, 34, -12, 24); ctx.bezierCurveTo(-16, 12, -8, 4, 0, -12);
    ctx.fill(); ctx.restore();
  }

  // ---------- music: synthesized, one loop for everyone, so it costs nothing per user ----------
  const Music = (() => {
    let ac = null, bus, master, an, delay, noiseBuf, timer = null, nextT = 0, step = 0, muted = false, lvl = 0, data;
    let L = { pad: 1 };
    const BPM = 100, STEP = 60 / BPM / 4;
    const CH = [[57, 60, 64, 67, 71], [53, 57, 60, 64, 69], [48, 55, 60, 64, 67], [55, 59, 62, 67, 71]];
    const hz = (n) => 440 * Math.pow(2, (n - 69) / 12);
    function init() {
      if (ac) return;
      ac = new (window.AudioContext || window.webkitAudioContext)();
      master = ac.createGain(); master.gain.value = 0.9;
      const comp = ac.createDynamicsCompressor(); comp.threshold.value = -16; comp.ratio.value = 4;
      an = ac.createAnalyser(); an.fftSize = 512; data = new Uint8Array(an.frequencyBinCount);
      bus = ac.createGain(); bus.gain.value = 0.8;
      delay = ac.createDelay(1); delay.delayTime.value = STEP * 3;
      const fb = ac.createGain(); fb.gain.value = 0.32; const wet = ac.createGain(); wet.gain.value = 0.35;
      delay.connect(fb); fb.connect(delay); delay.connect(wet); wet.connect(bus);
      bus.connect(comp); comp.connect(master); master.connect(an); an.connect(ac.destination);
      noiseBuf = ac.createBuffer(1, ac.sampleRate, ac.sampleRate);
      const ch = noiseBuf.getChannelData(0); for (let i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1;
    }
    function env(g, t, a, peak, d) { g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(peak, t + a); g.gain.exponentialRampToValueAtTime(0.0001, t + a + d); }
    function osc(type, f, t, dur, peak, a = 0.005, dest = bus) {
      const o = ac.createOscillator(); o.type = type; o.frequency.value = f;
      const g = ac.createGain(); env(g, t, a, peak, dur); o.connect(g); g.connect(dest); o.start(t); o.stop(t + a + dur + 0.05); return g;
    }
    function noise(t, dur, peak, type, freq, q = 1) {
      const s = ac.createBufferSource(); s.buffer = noiseBuf; const f = ac.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
      const g = ac.createGain(); env(g, t, 0.002, peak, dur); s.connect(f); f.connect(g); g.connect(bus); s.start(t); s.stop(t + dur + 0.05); return f;
    }
    function pad(ch, t, dur) {
      const f = ac.createBiquadFilter(); f.type = 'lowpass'; f.Q.value = 0.7;
      f.frequency.setValueAtTime(700, t); f.frequency.linearRampToValueAtTime(1500, t + dur * 0.5); f.frequency.linearRampToValueAtTime(800, t + dur); f.connect(bus);
      for (const n of ch.slice(0, 4)) for (const dt of [-8, 8]) {
        const o = ac.createOscillator(); o.type = 'sawtooth'; o.frequency.value = hz(n); o.detune.value = dt;
        const g = ac.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.02, t + 0.5); g.gain.setValueAtTime(0.02, t + dur - 0.3); g.gain.linearRampToValueAtTime(0.0001, t + dur + 0.3);
        o.connect(g); g.connect(f); o.start(t); o.stop(t + dur + 0.4);
      }
    }
    function kick(t) {
      const o = ac.createOscillator(); o.type = 'sine'; o.frequency.setValueAtTime(140, t); o.frequency.exponentialRampToValueAtTime(42, t + 0.14);
      const g = ac.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.85, t + 0.004); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.38);
      o.connect(g); g.connect(bus); o.start(t); o.stop(t + 0.4);
    }
    function play(s, t) {
      const ch = CH[Math.floor(s / 16) % 4], pos = s % 16;
      if (pos === 0 && L.pad) pad(ch, t, STEP * 16);
      if (L.kick && pos % 4 === 0) kick(t);
      if (L.bass && [0, 3, 6, 8, 11, 14].includes(pos)) { osc('triangle', hz(ch[0] - 24), t, STEP * 1.6, 0.2); osc('sine', hz(ch[0] - 24), t, STEP * 1.6, 0.16); }
      if (L.hat && pos % 2 === 1) noise(t, 0.04, pos % 4 === 3 ? 0.07 : 0.035, 'highpass', 8000);
      if (L.arp && pos % 2 === 0) { const g = osc('triangle', hz(ch[(s / 2) % ch.length | 0] + 12), t, 0.22, 0.055, 0.003); g.connect(delay); }
    }
    function sched() { while (nextT < ac.currentTime + 0.15) { play(step, nextT); nextT += STEP; step++; } }
    return {
      start() { init(); ac.resume(); nextT = ac.currentTime + 0.08; step = 0; clearInterval(timer); timer = setInterval(sched, 25); },
      // The story closed: the loop stops and the audio sleeps until the next start.
      stop() { clearInterval(timer); timer = null; if (ac) ac.suspend(); },
      muted: () => muted,
      layers(o) { L = o; },
      fx(name) {
        if (!ac) return;
        const t = ac.currentTime + 0.01;
        if (name === 'whoosh') { const f = noise(t, 0.45, 0.16, 'bandpass', 400, 1.2); f.frequency.setValueAtTime(400, t); f.frequency.exponentialRampToValueAtTime(5000, t + 0.4); }
        if (name === 'tick') osc('sine', 1600 + Math.random() * 300, t, 0.03, 0.045, 0.001);
        if (name === 'blip') osc('sine', 1046, t, 0.12, 0.07, 0.003);
        if (name === 'hit') { for (const n of [60, 64, 67, 72]) osc('sawtooth', hz(n), t, 0.5, 0.035, 0.005); noise(t, 0.6, 0.1, 'highpass', 5000); kick(t); }
        if (name === 'big') { for (const n of [48, 55, 60, 64, 67, 72]) osc('sawtooth', hz(n), t, 1.2, 0.03, 0.01); noise(t, 1.2, 0.12, 'highpass', 4000); kick(t); }
        if (name === 'good') [72, 76, 79, 84].forEach((n, i) => osc('triangle', hz(n), t + i * 0.07, 0.3, 0.09, 0.003));
        if (name === 'bad') { osc('sawtooth', 110, t, 0.35, 0.07); osc('sawtooth', 104, t, 0.35, 0.07); }
      },
      level() { if (!an) return 0; an.getByteFrequencyData(data); let s = 0; for (let i = 1; i < 10; i++) s += data[i]; lvl = lvl * 0.8 + (s / 9 / 255) * 0.2; return lvl; },
      mute() { muted = !muted; if (master) master.gain.setTargetAtTime(muted ? 0 : 0.9, ac.currentTime, 0.05); return muted; },
    };
  })();

  // ---------- state ----------
  let D, CARDS = [];
  const S = { level: 0, quiz: null, quizRects: [], waitIdle: 0, ox: W / 2, oy: H / 2 };
  const STARS = (() => { const r = rng(7); return Array.from({ length: 260 }, () => ({ a: r() * Math.PI * 2, r: r() * 1150, z: r(), v: 0.3 + r() })); })();
  const DROPS = (() => { const r = rng(11); const g = '{}<>/=;:()[]01λ→*#$'; return Array.from({ length: 150 }, () => ({ x: r(), y: r(), v: 0.4 + r() * 0.9, z: r(), g: g[(r() * g.length) | 0], c: r() })); })();
  const RANKS = ['Academy Student', 'Genin', 'Chunin', 'Jonin', 'ANBU', 'Sannin', 'Kage'];
  const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V'];

  function buildCards(D) {
    // Real accounts can lack parts of the recap (no token usage, no weekly place, no attacks): the server sends null or 0
    // there. Those cards are left out (see the end); the defaults only keep the shared code below from tripping on them.
    const has = { model: !!D.topModel, tokens: D.tokens > 0, place: D.weeks.length > 0 && D.bestPlace != null, attacks: D.attacks.fired + D.attacks.received > 0 };
    D = { ...D, topModel: D.topModel ?? { id: '', name: '', share: 0 }, topEffort: D.topEffort ?? '', bestPlace: D.bestPlace ?? 0 };
    const hoursComment = D.hours < 5 ? 'Isınıyorsun.' : D.hours < 20 ? 'Güzel başlangıç.' : D.hours < 50 ? 'Bravo.' : D.hours < 100 ? 'Ciddi iş bu.' : D.hours < 200 ? 'Vay vay vay.' : 'Ehh… bu nasıl?';
    const ticks = (from, to, n) => Array.from({ length: n }, (_, i) => [from + (to - from) * Math.pow(i / n, 1.8), 'tick']);
    // quiz options: the four models you used most, in an order that does not give the answer away
    const r = rng(D.tag);
    const opts = D.models.slice(0, 4).map((m) => m.name);
    for (const fill of ['Sonnet 5.5', 'Haiku 5.5', 'GPT-6 Astra', 'Gemini 4 Argon']) if (opts.length < 4 && !opts.includes(fill)) opts.push(fill);
    for (let i = opts.length - 1; i > 0; i--) { const j = (r() * (i + 1)) | 0; [opts[i], opts[j]] = [opts[j], opts[i]]; }
    if (opts[0] === D.topModel.name) [opts[0], opts[2]] = [opts[2], opts[0]];
    const correctIdx = opts.indexOf(D.topModel.name);
    const QW = 3.4;

    const personaBg = { marathon: '#ff5a3c', sunset: '#ff7a59', night: '#3b35c9', morning: '#ffd23f', steady: '#2ee6c5' }[D.persona.id] ?? C.amber;
    const places = D.weeks.map((w) => w.place);
    const worst = Math.max(...places);

    const cards = [
      // 1. Intro
      {
        dur: 7, layers: { pad: 1 }, cues: [[2.6, 'blip']],
        render(ctx, t) {
          ctx.fillStyle = C.ink; ctx.fillRect(0, 0, W, H);
          const warp = 1 - seg(t, 0, 1.6, ease.out3);
          ctx.lineCap = 'round';
          for (const s of STARS) {
            const rr = (s.r + t * s.v * 60) % 1150;
            const len = 8 + warp * s.z * 200;
            const x1 = 540 + Math.cos(s.a) * rr, y1 = 760 + Math.sin(s.a) * rr;
            const x0 = 540 + Math.cos(s.a) * Math.max(0, rr - len), y0 = 760 + Math.sin(s.a) * Math.max(0, rr - len);
            ctx.strokeStyle = `rgba(255,244,230,${(0.25 + 0.6 * s.z + S.level * 0.4) * clamp(rr / 200)})`;
            ctx.lineWidth = 1 + s.z * 3; ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
          }
          // a planet rises: the season's sun
          const rise = seg(t, 0.4, 2.8, ease.out5), py = lerp(2600, 1780, rise), pr = 560;
          const glow = ctx.createRadialGradient(540, py, pr * 0.7, 540, py, pr * 1.6 + S.level * 120);
          glow.addColorStop(0, 'rgba(255,154,31,0.35)'); glow.addColorStop(1, 'rgba(255,154,31,0)');
          ctx.fillStyle = glow; ctx.fillRect(0, 0, W, H);
          const ring = (a0, a1) => {
            ctx.save(); ctx.lineWidth = 22; ctx.strokeStyle = 'rgba(255,214,160,0.8)';
            ctx.beginPath(); ctx.ellipse(540, py, pr * 1.6, pr * 0.3, -0.16, a0, a1); ctx.stroke();
            ctx.lineWidth = 6; ctx.strokeStyle = 'rgba(255,214,160,0.45)';
            ctx.beginPath(); ctx.ellipse(540, py, pr * 1.78, pr * 0.36, -0.16, a0, a1); ctx.stroke(); ctx.restore();
          };
          ring(Math.PI, Math.PI * 2);
          const pg = ctx.createRadialGradient(540 - pr * 0.35, py - pr * 0.45, pr * 0.1, 540, py, pr);
          pg.addColorStop(0, '#ffd27a'); pg.addColorStop(0.45, '#ff9a1f'); pg.addColorStop(0.8, '#d9480f'); pg.addColorStop(1, '#5a1a08');
          ctx.fillStyle = pg; ctx.beginPath(); ctx.arc(540, py, pr, 0, Math.PI * 2); ctx.fill();
          ctx.save(); ctx.beginPath(); ctx.arc(540, py, pr, 0, Math.PI * 2); ctx.clip();
          for (let i = 0; i < 5; i++) { ctx.fillStyle = `rgba(90,26,8,${0.1 + (i % 2) * 0.06})`; ctx.fillRect(0, py - pr + 120 + i * 150 + Math.sin(t + i) * 10, W, 40 + i * 6); }
          ctx.restore();
          ring(0, Math.PI);
          txt(ctx, 'ORBITED 2026 · SEZON 1', 84, 300, { size: 28, mono: true, color: C.amber, alpha: seg(t, 0.3, 1) });
          kin(ctx, 'Senin ilk sezonun.', 80, 520, t, 1.0, { size: 200, weight: 850, maxW: 920, lh: 0.98 });
          const pp = seg(t, 2.6, 3.2, ease.outBack);
          if (pp > 0) {
            const nm = D.name, tg = ` #${D.tag}`;
            const w1 = measure(ctx, nm, 52, 800), w2 = measure(ctx, tg, 52, 500), w = w1 + w2 + 80;
            ctx.save(); ctx.translate(80 + w / 2, 960); ctx.scale(pp, pp);
            ctx.fillStyle = C.cream; rrect(ctx, -w / 2, -50, w, 100, 50); ctx.fill();
            txt(ctx, nm, -w / 2 + 40, 18, { size: 52, weight: 800, color: C.ink });
            txt(ctx, tg, -w / 2 + 40 + w1, 18, { size: 52, weight: 500, color: '#6b5f55' });
            ctx.restore();
          }
          kin(ctx, `${dateLoc(D.joined)} geldin.`, 80, 1110, t, 3.4, { size: 56, weight: 600 });
          const all = D.activeDays === D.days.length;
          kin(ctx, all ? 'Sezonun her gününde buradaydın.' : `Sezonda ${D.activeDays} gün buradaydın.`, 80, 1180, t, 3.8, { size: 56, weight: 600, color: all ? C.amber : C.cream });
        },
      },
      // 2. Active hours
      {
        dur: 8.5, layers: { pad: 1, kick: 1, bass: 1 }, cues: [...ticks(0.8, 3.0, 26), [3.5, 'hit'], [5.8, 'blip']],
        render(ctx, t) {
          ctx.fillStyle = C.amber; ctx.fillRect(0, 0, W, H);
          ctx.lineWidth = 3;
          for (let i = 0; i < 8; i++) {
            const rr = 140 + i * 120 + ((t * 40) % 120) + S.level * 30;
            ctx.strokeStyle = `rgba(12,10,18,${0.11 * (1 - i / 8)})`; ctx.beginPath(); ctx.arc(540, 1000, rr, 0, Math.PI * 2); ctx.stroke();
          }
          ctx.save(); ctx.translate(540, 1000); ctx.rotate(t * 0.6); ctx.strokeStyle = 'rgba(12,10,18,0.16)'; ctx.lineWidth = 14; ctx.lineCap = 'round';
          ctx.beginPath(); ctx.arc(0, 0, 470, 0, Math.PI * 0.35); ctx.stroke(); ctx.restore();
          kin(ctx, "Bu sezon Orbiterm'de", 540, 380, t, 0.2, { size: 70, weight: 650, color: C.ink, align: 'center' });
          const p = seg(t, 0.8, 3.2, ease.outExpo);
          const sc = 0.85 + 0.15 * seg(t, 0.8, 1.3, ease.outBack);
          ctx.save(); ctx.translate(540, 1040); ctx.scale(sc, sc);
          txt(ctx, nf.format(Math.round(D.hours * p)), 0, 0, { size: 430, weight: 900, color: C.ink, align: 'center', alpha: seg(t, 0.8, 1) });
          ctx.restore();
          txt(ctx, 'saat', 540, 1170, { size: 110, weight: 800, color: C.ink, align: 'center', alpha: seg(t, 1.2, 1.8) });
          const cp = seg(t, 3.5, 4.1, ease.outBack);
          if (cp > 0) { ctx.save(); ctx.translate(540, 1335); ctx.rotate(-0.05); pill(ctx, hoursComment, 0, 0, { size: 76, weight: 900, bg: C.ink, color: C.cream, scale: cp }); ctx.restore(); }
          kin(ctx, `Kesintisiz ${fmt1(D.hours / 24)} gün eder.`, 540, 1540, t, 4.6, { size: 54, weight: 650, color: C.ink, align: 'center' });
          kin(ctx, `${nf.format(Math.round(D.hours / 2))} film izleyebilirdin.`, 540, 1610, t, 4.9, { size: 54, weight: 650, color: C.ink, align: 'center' });
          const c = D.community, ra = seg(t, 5.8, 6.4);
          txt(ctx, c.rank === 1 ? `${c.people} KİŞİ ARASINDA 1. ZİRVE SENİN.` : `${c.people} KİŞİ ARASINDA ${c.rank}.`, 540, 1730, { size: 32, mono: true, color: C.ink, align: 'center', alpha: ra });
          txt(ctx, `Topluluk saatlerinden payın: %${fmt1(c.share * 100)}`, 540, 1782, { size: 36, weight: 600, color: C.ink, align: 'center', alpha: seg(t, 6.1, 6.7) * 0.8 });
          footer(ctx, C.ink);
        },
      },
      // 3. Fire days calendar
      {
        dur: 9, layers: { pad: 1, kick: 1, bass: 1, hat: 1 }, cues: [[0.9, 'blip'], ...ticks(1.2, 2.6, 12), [4.6, 'hit']],
        render(ctx, t) {
          ctx.fillStyle = C.coal; ctx.fillRect(0, 0, W, H);
          const g = ctx.createRadialGradient(540, 1950, 100, 540, 1950, 1100 + S.level * 200);
          g.addColorStop(0, 'rgba(255,90,31,0.35)'); g.addColorStop(1, 'rgba(255,90,31,0)'); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
          kin(ctx, 'Alevli günlerin', 80, 290, t, 0.2, { size: 120, weight: 850 });
          txt(ctx, '5 SAATİ GEÇTİĞİN GÜNLER', 84, 360, { size: 28, mono: true, color: C.amber, alpha: seg(t, 0.6, 1.2) });
          const fs = nf.format(Math.round(D.fireDays * seg(t, 0.9, 2.4, ease.outExpo)));
          txt(ctx, fs, 72, 640, { size: 250, weight: 900, color: C.amber, alpha: seg(t, 0.9, 1.1) });
          txt(ctx, 'gün', 72 + measure(ctx, nf.format(D.fireDays), 250, 900) + 30, 640, { size: 90, weight: 800, alpha: seg(t, 1.4, 2) });
          const cell = 112, gap = 14, gx = (W - (7 * cell + 6 * gap)) / 2, gy = 800;
          ['Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt', 'Paz'].forEach((d, i) => txt(ctx, d, gx + i * (cell + gap) + cell / 2, gy - 22, { size: 24, mono: true, align: 'center', alpha: 0.45 * seg(t, 1, 1.5) }));
          D.days.forEach((day, i) => {
            const a = 1.2 + i * 0.035, ap = seg(t, a, a + 0.4, ease.outBack);
            if (ap <= 0) return;
            const x = gx + (i % 7) * (cell + gap), y = gy + Math.floor(i / 7) * (cell + gap), h = D.daySeries[i];
            ctx.save(); ctx.translate(x + cell / 2, y + cell / 2); ctx.scale(ap, ap);
            ctx.fillStyle = h === 0 ? 'rgba(255,244,230,0.07)' : h >= 5 ? '#ffefd6' : mix('#3b1a0c', '#a8441a', h / 5);
            rrect(ctx, -cell / 2, -cell / 2, cell, cell, 22); ctx.fill();
            if (day === D.bestDay.day) { ctx.lineWidth = 8 * seg(t, 4.6, 5); ctx.strokeStyle = C.amber; rrect(ctx, -cell / 2 - 6, -cell / 2 - 6, cell + 12, cell + 12, 26); ctx.stroke(); }
            ctx.restore();
            if (h >= 5) flame(ctx, x + cell / 2, y + cell / 2 + 14, 30 * ap, t * 9 + i);
            txt(ctx, String(+day.slice(8)), x + 12, y + 30, { size: 20, mono: true, color: h >= 5 ? C.coal : C.cream, alpha: 0.5 * ap, spacing: 0 });
          });
          kin(ctx, `En uzun günün: ${dateTr(D.bestDay.day)} · ${fmt1(D.bestDay.hours)} saat`, 80, 1660, t, 4.6, { size: 50, weight: 700 });
          kin(ctx, `En uzun serin: ${D.streak} gün üst üste`, 80, 1735, t, 5.0, { size: 50, weight: 700, color: C.amber });
          footer(ctx, C.cream);
        },
      },
      // 4. Quiz: guess your model, then the reveal
      {
        dur: QW + 7.6, waitAt: QW, layers: { pad: 1, arp: 1 }, cues: [[QW + 2.2, 'hit'], [QW + 3.0, 'blip']],
        onKey(k) { const i = '1234'.indexOf(k); if (i >= 0 && i < opts.length) return answer(i, correctIdx); return false; },
        onClick(x, y) { if (S.quiz) return false; const hit = S.quizRects.findIndex((r) => x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3]); return hit >= 0 ? answer(hit, correctIdx) : false; },
        render(ctx, t) {
          const amb = t + S.waitIdle, q = S.quiz;
          ctx.fillStyle = C.violet; ctx.fillRect(0, 0, W, H);
          ctx.save(); ctx.globalAlpha = 1 - 0.85 * seg(t, QW + 1.7, QW + 2.3); ctx.translate(540, 1150); ctx.strokeStyle = 'rgba(255,244,230,0.12)'; ctx.lineWidth = 3;
          for (let i = 0; i < 3; i++) {
            ctx.beginPath(); ctx.ellipse(0, 0, 300 + i * 170, 110 + i * 60, -0.3, 0, Math.PI * 2); ctx.stroke();
            const a = amb * (0.5 + i * 0.25) + i * 2;
            ctx.fillStyle = [C.cream, C.gold, C.rose][i];
            const ex = Math.cos(a) * (300 + i * 170), ey = Math.sin(a) * (110 + i * 60);
            ctx.beginPath(); ctx.arc(ex * Math.cos(-0.3) - ey * Math.sin(-0.3), ex * Math.sin(-0.3) + ey * Math.cos(-0.3), 14 + S.level * 14, 0, Math.PI * 2); ctx.fill();
          }
          ctx.restore();
          const out = seg(t, QW + 1.7, QW + 2.3, ease.inOut3);
          if (out < 1) {
            ctx.save(); ctx.globalAlpha = 1 - out;
            kin(ctx, 'Sence bu sezon en çok hangi modelle çalıştın?', 80, 320, t, 0.2, { size: 90, weight: 850 });
            const y0 = 820, rh = 150, gp = 26;
            S.quizRects = [];
            opts.forEach((name, i) => {
              const a = 1.4 + i * 0.12, ap = seg(t, a, a + 0.5, ease.out3);
              if (ap <= 0) return;
              let x = 80 - out * 200;
              const y = y0 + i * (rh + gp) + (1 - ap) * 60;
              const fb = q ? seg(t, QW, QW + 0.5) : 0;
              const isRight = i === correctIdx, isPick = q && q.choice === i;
              if (q && isPick && !q.correct) x += Math.sin(t * 60) * 16 * (1 - seg(t, QW, QW + 0.7));
              ctx.save(); ctx.globalAlpha *= ap;
              rrect(ctx, x, y, 920, rh, 30);
              const lit = !q && t >= QW - 0.4 && Math.floor(amb * 2.4) % opts.length === i;
              ctx.fillStyle = q && isRight ? `rgba(255,244,230,${fb})` : q && isPick ? `rgba(255,107,139,${fb})` : lit ? 'rgba(255,244,230,0.16)' : 'rgba(255,244,230,0.04)';
              ctx.fill(); ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(255,244,230,0.55)'; ctx.stroke();
              const ink = q && isRight && fb > 0.5;
              ctx.fillStyle = ink ? C.violet : 'rgba(255,244,230,0.9)'; ctx.beginPath(); ctx.arc(x + 70, y + rh / 2, 34, 0, Math.PI * 2); ctx.fill();
              txt(ctx, 'ABCD'[i], x + 70, y + rh / 2 + 12, { size: 34, mono: true, color: ink ? C.cream : C.violet, align: 'center', spacing: 0 });
              txt(ctx, name, x + 130, y + rh / 2 + 21, { size: 58, weight: 750, color: ink ? C.violet : C.cream });
              ctx.restore();
              S.quizRects[i] = [x, y, 920, rh];
            });
            if (!q) txt(ctx, 'BİRİNE TIKLA · 1–4', 540, 1700, { size: 28, mono: true, align: 'center', alpha: (0.45 + 0.3 * Math.sin(amb * 4)) * seg(t, 2.4, 3) });
            ctx.restore();
          }
          if (t >= QW + 2.2) {
            // the answer line says something about your own numbers, not just "right" or "wrong"
            const sh = D.topModel.share, runner = D.models[1];
            const line = !q || q.timeout ? 'Cevap:'
              : q.correct ? (sh >= 0.9 ? 'Doğru. Başka modele neredeyse hiç şans tanımadın.' : sh >= 0.6 && runner ? `Doğru. Ama ${runner.name} de boş durmadı.` : 'Doğru. Ama yarış kıl payıydı.')
              : `Hayır, ${opts[q.choice]} değil.`;
            const lh = kin(ctx, line, 80, 560, t, QW + 2.2, { size: 58, weight: 700 });
            const rv = seg(t, QW + 2.4, QW + 3.1, ease.out3);
            txt(ctx, D.topModel.name, 80, 560 + lh + 170 + (1 - rv) * 50, { size: fit(ctx, D.topModel.name, 920, 180, 900), weight: 900, alpha: rv });
            D.models.slice(0, 3).forEach((m, i) => {
              const y = 1040 + i * 150, a = QW + 3.0 + i * 0.25, bp = seg(t, a, a + 1.2, ease.out3);
              txt(ctx, m.name, 80, y, { size: 46, weight: 750, alpha: seg(t, a, a + 0.4) });
              txt(ctx, `%${Math.round(m.share * 100)}`, 1000, y, { size: 40, mono: true, align: 'right', alpha: seg(t, a + 0.6, a + 1) });
              ctx.fillStyle = 'rgba(255,244,230,0.18)'; rrect(ctx, 80, y + 26, 920, 26, 13); ctx.fill();
              if (bp > 0) { ctx.fillStyle = i === 0 ? C.cream : 'rgba(255,244,230,0.6)'; rrect(ctx, 80, y + 26, Math.max(26, 920 * m.share * bp), 26, 13); ctx.fill(); }
            });
            kin(ctx, `En sevdiğin ayar: ${D.topEffort} effort.`, 80, 1560, t, QW + 4.2, { size: 50, weight: 650 });
            txt(ctx, 'TOKEN PAYINA GÖRE', 84, 1630, { size: 26, mono: true, alpha: 0.5 * seg(t, QW + 4.5, QW + 5) });
          }
          footer(ctx, C.cream);
        },
      },
      // 5. Tokens
      {
        dur: 9, layers: { pad: 1, kick: 1, bass: 1, hat: 1, arp: 1 }, cues: [...ticks(0.8, 3.0, 24), [4.0, 'blip'], [5.6, 'blip']],
        render(ctx, t) {
          ctx.fillStyle = C.cream; ctx.fillRect(0, 0, W, H);
          for (const d of DROPS) {
            const y = ((d.y * (H + 200) + t * d.v * 420) % (H + 200)) - 100;
            txt(ctx, d.g, d.x * W, y, { size: 30 + d.z * 30, mono: true, color: d.c < 0.4 ? C.amber : d.c < 0.7 ? C.violet : C.ember, alpha: 0.1 + 0.16 * d.z + S.level * 0.2, spacing: 0 });
          }
          const pile = 220 * seg(t, 0.5, 7, ease.out3);
          const pg = ctx.createLinearGradient(0, H - pile - 60, 0, H); pg.addColorStop(0, 'rgba(255,154,31,0)'); pg.addColorStop(1, 'rgba(255,154,31,0.35)');
          ctx.fillStyle = pg; ctx.fillRect(0, H - pile - 60, W, pile + 60);
          kin(ctx, 'Modeller senin için', 80, 350, t, 0.2, { size: 84, weight: 750, color: C.ink });
          const b = big(D.reasoning), p = seg(t, 0.8, 3.0, ease.outExpo);
          txt(ctx, fmt1((D.reasoning * p) / b.div), 72, 680, { size: 300, weight: 900, color: C.violet, alpha: seg(t, 0.8, 1) });
          txt(ctx, b.unit, 80, 820, { size: 120, weight: 850, color: C.ink, alpha: seg(t, 1.2, 1.8) });
          kin(ctx, 'token düşündü.', 80, 950, t, 2.2, { size: 110, weight: 850, color: C.ink });
          const th = kin(ctx, `Toplamda ${bigStr(D.tokens)} token yaktın.`, 80, 1200, t, 4.0, { size: 58, weight: 700, color: C.ink });
          kin(ctx, `Bu kadar metin ${nf.format(Math.round(D.tokens / 120000))} roman eder.`, 80, 1200 + th + 14, t, 4.5, { size: 58, weight: 700, color: C.ink });
          const c = D.community;
          pill(ctx, `TOKENDE ${c.tokPeople} KİŞİ ARASINDA ${c.tokRank}.`, 540, 1460, { size: 32, mono: true, bg: C.ink, color: C.cream, h: 92, scale: seg(t, 5.6, 6.1, ease.outBack) });
          footer(ctx, C.ink);
        },
      },
      // 6. Leaderboard race
      {
        dur: 9, layers: { pad: 1, kick: 1, bass: 1, hat: 1, arp: 1 }, cues: [...places.map((_, i) => [1.2 + (3.2 * i) / Math.max(1, places.length - 1), 'blip']), [5.0, 'hit']],
        render(ctx, t) {
          ctx.fillStyle = C.night; ctx.fillRect(0, 0, W, H);
          kin(ctx, 'Sıralama yolculuğun', 80, 290, t, 0.2, { size: 104, weight: 850, maxW: 920 });
          txt(ctx, 'HAFTALIK XP SIRALAMASI', 84, 500, { size: 28, mono: true, color: C.ice, alpha: seg(t, 0.8, 1.3) });
          const x0 = 170, x1 = 930, y0 = 720, y1 = 1300, n = places.length;
          const maxP = Math.max(5, Math.max(...places) + 2);
          const yOf = (p) => y0 + ((p - 1) / (maxP - 1)) * (y1 - y0);
          const xOf = (i) => (n === 1 ? (x0 + x1) / 2 : x0 + (i * (x1 - x0)) / (n - 1));
          const ga = seg(t, 0.6, 1.2);
          ctx.strokeStyle = `rgba(159,208,255,${0.12 * ga})`; ctx.lineWidth = 2;
          for (let k = 0; k <= 4; k++) { const y = y0 + (k * (y1 - y0)) / 4; ctx.beginPath(); ctx.moveTo(x0 - 30, y); ctx.lineTo(x1 + 30, y); ctx.stroke(); }
          txt(ctx, '#1', x0 - 60, y0 + 10, { size: 28, mono: true, color: C.ice, align: 'right', alpha: ga * 0.7 });
          txt(ctx, `#${maxP}`, x0 - 60, y1 + 10, { size: 28, mono: true, color: C.ice, align: 'right', alpha: ga * 0.5 });
          D.weeks.forEach((w, i) => txt(ctx, dateShort(w.week), xOf(i), y1 + 90, { size: 26, mono: true, color: C.ice, align: 'center', alpha: ga * 0.6 }));
          const lp = seg(t, 1.2, 4.4, ease.inOut3) * Math.max(0, n - 1);
          const k = Math.min(n - 1, Math.floor(lp)), f = lp - k;
          const hx = n === 1 ? xOf(0) : lerp(xOf(k), xOf(Math.min(n - 1, k + 1)), f), hy = n === 1 ? yOf(places[0]) : lerp(yOf(places[k]), yOf(places[Math.min(n - 1, k + 1)]), f);
          if (t > 1.2) {
            ctx.save(); ctx.strokeStyle = C.ice; ctx.lineWidth = 10; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.shadowColor = C.ice; ctx.shadowBlur = 30;
            ctx.beginPath(); ctx.moveTo(xOf(0), yOf(places[0])); for (let i = 1; i <= k; i++) ctx.lineTo(xOf(i), yOf(places[i])); ctx.lineTo(hx, hy); ctx.stroke(); ctx.restore();
          }
          places.forEach((p, i) => {
            const at = 1.2 + (3.2 * i) / Math.max(1, n - 1), pp = seg(t, at, at + 0.45, ease.outBack);
            if (pp <= 0) return;
            ctx.fillStyle = C.cream; ctx.beginPath(); ctx.arc(xOf(i), yOf(p), 14 * pp, 0, Math.PI * 2); ctx.fill();
            pill(ctx, `#${p}`, xOf(i), yOf(p) - 70, { size: 36, weight: 850, bg: p === 1 ? C.gold : C.cream, color: C.night, h: 70, padX: 22, scale: pp });
          });
          if (t > 1.2) { ctx.fillStyle = `rgba(255,244,230,${0.25 + S.level * 0.5})`; ctx.beginPath(); ctx.arc(hx, hy, 34 + S.level * 20, 0, Math.PI * 2); ctx.fill(); ctx.fillStyle = C.cream; ctx.beginPath(); ctx.arc(hx, hy, 20, 0, Math.PI * 2); ctx.fill(); }
          const best = D.bestPlace;
          const head = D.weeksFirst > 0 ? `${D.weeksFirst} hafta zirvedeydin.` : D.weeksTop10 > 0 ? `${D.weeksTop10} hafta ilk 10'daydın.` : `En iyi sıran: #${best}.`;
          const sub = D.weeksFirst > 0 ? `En kötü haftan bile #${worst}.` : D.weeksTop10 > 0 ? `En iyi sıran: #${best}.` : `İlk 10'a ${best - 10} basamak kaldı.`;
          const hh = kin(ctx, head, 80, 1560, t, 5.0, { size: 96, weight: 850, color: D.weeksFirst > 0 ? C.gold : C.cream });
          kin(ctx, sub, 80, 1560 + hh + 4, t, 5.5, { size: 54, weight: 650, color: C.ice });
          footer(ctx, C.ice);
        },
      },
      // 7. Spaceship battles (orb_attacks, fired ones, since the attacks launched)
      {
        dur: 9.5, layers: { pad: 1, kick: 1, bass: 1, hat: 1 }, cues: [...ticks(0.9, 2.8, 20), [3.2, 'hit'], [5.0, 'blip'], [5.6, 'blip']],
        render(ctx, t) {
          const A = D.attacks;
          ctx.fillStyle = C.space; ctx.fillRect(0, 0, W, H);
          for (const s of STARS) {
            let x = ((s.r / 1150) * (W + 40) - t * (40 + s.z * 220)) % (W + 40); if (x < 0) x += W + 40;
            ctx.fillStyle = `rgba(255,244,230,${0.2 + 0.6 * s.z})`; ctx.fillRect(x - 20, (s.a / (Math.PI * 2)) * H, 2 + s.z * 10 * (1 + S.level), 2 + s.z * 2);
          }
          kin(ctx, 'Uzay savaşların', 80, 290, t, 0.2, { size: 100, weight: 850 });
          txt(ctx, `${dateTr(A.since).toLocaleUpperCase('tr-TR')}${MON_FROM[dOf(A.since).getUTCMonth()]} BERİ`, 84, 360, { size: 28, mono: true, color: C.rose, alpha: seg(t, 0.6, 1.2) });
          const p = seg(t, 0.9, 2.8, ease.outExpo);
          txt(ctx, nf.format(Math.round(A.fired * p)), 80, 640, { size: 230, weight: 900, color: C.rose, alpha: seg(t, 0.9, 1.1) });
          txt(ctx, 'saldırı yaptın', 86, 710, { size: 44, weight: 700, alpha: seg(t, 1.3, 1.8) });
          txt(ctx, nf.format(Math.round(A.received * p)), 1000, 640, { size: 230, weight: 900, color: C.ice, align: 'right', alpha: seg(t, 0.9, 1.1) });
          txt(ctx, 'kez vuruldun', 994, 710, { size: 44, weight: 700, align: 'right', alpha: seg(t, 1.3, 1.8) });
          // the scene: your ship fires at a friend's planet
          const sy = 1010 + Math.sin(t * 2) * 16, la = seg(t, 1.2, 1.8);
          ctx.save(); ctx.strokeStyle = C.ice; ctx.lineWidth = 5; ctx.globalAlpha = la;
          ctx.fillStyle = '#1b2a6b'; ctx.beginPath(); ctx.arc(930, 1010, 70, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
          ctx.beginPath(); ctx.ellipse(930, 1010, 120, 26, -0.3, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
          for (let k = 0; k < 5; k++) {
            const ph = (t * 1.3 + k * 0.21) % 1, lx = 330 + ph * 560, ly = lerp(sy + (k % 2 ? 26 : -26), 1010, ph);
            ctx.save(); ctx.globalAlpha = la; ctx.strokeStyle = C.rose; ctx.lineWidth = 8; ctx.lineCap = 'round'; ctx.shadowColor = C.rose; ctx.shadowBlur = 20;
            ctx.beginPath(); ctx.moveTo(lx - 90, ly); ctx.lineTo(lx, ly); ctx.stroke();
            if (ph > 0.88) { ctx.fillStyle = `rgba(255,210,63,${1 - (ph - 0.88) / 0.12})`; ctx.beginPath(); ctx.arc(880, 1010, 20 + ((ph - 0.88) / 0.12) * 70, 0, Math.PI * 2); ctx.fill(); }
            ctx.restore();
          }
          ship(ctx, 220, sy, 1.5 * seg(t, 0.8, 1.4, ease.outBack), t);
          const row = (label, who, y, a0, color) => {
            if (!who) return;
            txt(ctx, label, 84, y, { size: 30, mono: true, color, alpha: seg(t, a0, a0 + 0.4) });
            pill(ctx, `${who.name} ×${who.n}`, 80 + (measure(ctx, `${who.name} ×${who.n}`, 56, 850) + 72) / 2, y + 80, { size: 56, weight: 850, bg: color, color: C.space, h: 112, padX: 36, scale: seg(t, a0 + 0.2, a0 + 0.7, ease.outBack) });
          };
          row('EN ÇOK VURDUĞUN', A.topTarget, 1260, 4.6, C.rose);
          row('BAŞ DÜŞMANIN', A.nemesis, 1480, 5.2, C.ice);
          kin(ctx, `Savaşa ${nf.format(Math.round(A.orbSpent))} ORB harcadın.`, 80, 1740, t, 6.0, { size: 50, weight: 700 });
          footer(ctx, C.cream);
        },
      },
      // 8. Clock of the day, then the persona card flip
      {
        dur: 12.5, layers: { pad: 1, arp: 1, bass: 1 }, cues: [[2.6, 'blip'], [5.6, 'whoosh'], [6.9, 'big']],
        render(ctx, t) {
          const A = 1 - seg(t, 5.0, 5.6, ease.inOut3);
          if (A > 0) {
            ctx.save(); ctx.globalAlpha = 1;
            ctx.fillStyle = C.ink; ctx.fillRect(0, 0, W, H);
            ctx.globalAlpha = A;
            const pk = D.peakHour, hh = String(pk).padStart(2, '0');
            kin(ctx, `En çok saat ${hh}:00${HOUR_LOC[pk]} çalışıyorsun.`, 80, 320, t, 0.2, { size: 90, weight: 850 });
            txt(ctx, 'SON HAFTALARINA GÖRE', 84, 520, { size: 26, mono: true, color: C.amber, alpha: A * seg(t, 1, 1.5) });
            const cx = 540, cy = 1100, r0 = 200, rmax = 430, mx = Math.max(...D.hod) || 1;
            const col = (h) => (h < 6 ? '#6f7dff' : h < 12 ? C.gold : h < 18 ? C.amber : C.rose);
            ctx.lineCap = 'round';
            for (let h = 0; h < 24; h++) {
              const ang = -Math.PI / 2 + (h / 24) * Math.PI * 2;
              const len = Math.max(6, (D.hod[h] / mx) * (rmax - r0)) * seg(t, 0.8 + h * 0.05, 1.4 + h * 0.05, ease.out3);
              ctx.save(); if (h === pk) { ctx.shadowColor = col(h); ctx.shadowBlur = 40; }
              ctx.strokeStyle = h === pk ? C.cream : col(h); ctx.lineWidth = h === pk ? 38 : 30;
              ctx.beginPath(); ctx.moveTo(cx + Math.cos(ang) * r0, cy + Math.sin(ang) * r0); ctx.lineTo(cx + Math.cos(ang) * (r0 + len), cy + Math.sin(ang) * (r0 + len)); ctx.stroke(); ctx.restore();
            }
            [[0, '00'], [6, '06'], [12, '12'], [18, '18']].forEach(([h, s]) => { const ang = -Math.PI / 2 + (h / 24) * Math.PI * 2; txt(ctx, s, cx + Math.cos(ang) * (rmax + 50), cy + Math.sin(ang) * (rmax + 50) + 10, { size: 28, mono: true, align: 'center', alpha: 0.5 }); });
            txt(ctx, `${hh}:00`, cx, cy + 36, { size: 100, weight: 900, align: 'center', alpha: seg(t, 2.6, 3.2) });
            ctx.restore();
          }
          if (t >= 5.0) {
            ctx.save(); ctx.globalAlpha = seg(t, 5.0, 5.6);
            ctx.fillStyle = personaBg; ctx.fillRect(0, 0, W, H);
            ctx.strokeStyle = 'rgba(12,10,18,0.08)'; ctx.lineWidth = 3;
            for (let i = 0; i < 10; i++) { ctx.beginPath(); ctx.arc(540, 1040, 200 + i * 110 + ((t * 30) % 110) + S.level * 25, 0, Math.PI * 2); ctx.stroke(); }
            ctx.restore();
            kin(ctx, 'Senin çalışma kişiliğin', 540, 300, t, 5.3, { size: 80, weight: 850, color: C.ink, align: 'center' });
            const ap = seg(t, 5.2, 5.9, ease.outBack), fp = seg(t, 6.0, 6.9, ease.inOut3), sx = Math.cos(fp * Math.PI);
            const cw = 660, ch = 920, ccy = 1030 + Math.sin(t * 1.4) * 8;
            if (ap > 0) {
              ctx.save(); ctx.translate(540, ccy); ctx.scale(Math.abs(sx) * ap, ap); ctx.rotate(-0.025 * (1 - fp));
              ctx.shadowColor = 'rgba(12,10,18,0.35)'; ctx.shadowBlur = 60; ctx.shadowOffsetY = 30;
              if (sx >= 0) {
                ctx.fillStyle = C.ink; rrect(ctx, -cw / 2, -ch / 2, cw, ch, 44); ctx.fill(); ctx.shadowColor = 'transparent';
                ctx.strokeStyle = 'rgba(255,154,31,0.5)'; ctx.lineWidth = 4;
                for (let i = 0; i < 4; i++) { ctx.beginPath(); ctx.ellipse(0, -40, 120 + i * 50, 40 + i * 18, -0.35, 0, Math.PI * 2); ctx.stroke(); }
                txt(ctx, '?', 0, 60, { size: 300, weight: 900, color: C.cream, align: 'center' });
                txt(ctx, 'ORBITERM', 0, ch / 2 - 60, { size: 28, mono: true, color: C.amber, align: 'center' });
              } else {
                ctx.fillStyle = C.cream; rrect(ctx, -cw / 2, -ch / 2, cw, ch, 44); ctx.fill(); ctx.shadowColor = 'transparent';
                personaIcon(ctx, D.persona.id, 0, -230, t, personaBg);
                const nl = wrapLines(ctx, D.persona.name, 560, 92, 900);
                nl.forEach((l, i) => txt(ctx, l, 0, 40 + i * 92, { size: 92, weight: 900, color: C.ink, align: 'center' }));
                const ly = 40 + nl.length * 92 + 20;
                wrapLines(ctx, D.persona.line, 540, 42, 650).forEach((l, i) => txt(ctx, l, 0, ly + i * 52, { size: 42, weight: 650, color: C.ink, align: 'center', alpha: 0.85 }));
                wrapLines(ctx, D.persona.detail, 540, 26, 600, true).forEach((l, i) => txt(ctx, l, 0, ch / 2 - 110 + i * 38, { size: 24, mono: true, color: C.ink, align: 'center', alpha: 0.6 }));
              }
              ctx.restore();
            }
            let row = [], rows = [[]], rw = 0;
            for (const tr of D.persona.traits) { const w = measure(ctx, tr, 40, 750) + 72 + 20; if (rw + w > 960 && rows[rows.length - 1].length) { rows.push([]); rw = 0; } rows[rows.length - 1].push([tr, w]); rw += w; }
            let ti = 0;
            rows.forEach((r, ri) => {
              const total = r.reduce((a, [, w]) => a + w, 0) - 20; let x = 540 - total / 2;
              r.forEach(([tr, w]) => { pill(ctx, tr, x + (w - 20) / 2, 1620 + ri * 104, { size: 40, weight: 750, bg: C.ink, color: C.cream, h: 84, padX: 36, scale: seg(t, 7.6 + ti * 0.15, 8.1 + ti * 0.15, ease.outBack) }); x += w; ti++; });
            });
            footer(ctx, C.ink);
          } else footer(ctx, C.cream);
        },
      },
      // 8. Rank climb and badges
      {
        dur: 9.5, layers: { pad: 1, kick: 1, bass: 1, hat: 1, arp: 1 }, cues: [[3.4, 'hit'], ...ticks(5.0, 5.0 + D.badges.length * 0.06, Math.min(12, D.badges.length))],
        render(ctx, t) {
          ctx.fillStyle = C.lime; ctx.fillRect(0, 0, W, H);
          kin(ctx, 'Academy Student olarak başladın.', 80, 250, t, 0.2, { size: 76, weight: 850, color: C.ink });
          const cur = Math.max(0, RANKS.indexOf(D.rank)), climb = seg(t, 1.0, 3.4, ease.inOut3) * cur;
          const yOf = (i) => 1120 - i * 96, lx = 150;
          ctx.lineCap = 'round';
          ctx.strokeStyle = 'rgba(12,10,18,0.2)'; ctx.lineWidth = 6; ctx.beginPath(); ctx.moveTo(lx, yOf(0)); ctx.lineTo(lx, yOf(6)); ctx.stroke();
          ctx.strokeStyle = C.ink; ctx.lineWidth = 10; ctx.beginPath(); ctx.moveTo(lx, yOf(0)); ctx.lineTo(lx, yOf(climb)); ctx.stroke();
          RANKS.forEach((name, i) => {
            const reached = climb >= i - 0.001, here = i === cur && t >= 3.4;
            ctx.fillStyle = C.ink; ctx.strokeStyle = C.ink; ctx.lineWidth = 5;
            ctx.beginPath(); ctx.arc(lx, yOf(i), 16, 0, Math.PI * 2); reached ? ctx.fill() : ctx.stroke();
            if (here) {
              const sp = seg(t, 3.4, 3.9, ease.outBack), w = measure(ctx, name, 64, 900) + 80;
              ctx.save(); ctx.translate(210 + w / 2, yOf(i) - 20); ctx.scale(sp, sp); ctx.fillStyle = C.ink; rrect(ctx, -w / 2, -50, w, 100, 50); ctx.fill(); ctx.restore();
              txt(ctx, name, 250, yOf(i) + 2, { size: 64, weight: 900, color: C.lime, alpha: sp });
              txt(ctx, `SEVİYE ${D.level}`, 210 + w + 30, yOf(i) - 8, { size: 30, mono: true, color: C.ink, alpha: seg(t, 3.7, 4.1) });
            } else txt(ctx, name, 210, yOf(i) + 14, { size: 46, weight: 750, color: C.ink, alpha: reached ? 1 : 0.3 });
          });
          ctx.fillStyle = C.ink; ctx.beginPath(); ctx.arc(lx, yOf(climb), 26 + S.level * 10, 0, Math.PI * 2); ctx.fill();
          kin(ctx, D.rank !== 'Academy Student' ? `Şimdi ${D.rank}.` : `Seviye ${D.level}.`, 80, 1290, t, 3.6, { size: 120, weight: 900, color: C.ink });
          kin(ctx, D.badges.length ? `${D.badges.length} rozet topladın.` : 'İlk rozetin seni bekliyor.', 80, 1400, t, 4.6, { size: 54, weight: 750, color: C.ink });
          let x = 80, y = 1470;
          D.badges.forEach((b, i) => {
            const label = b.name + (b.tier > 1 ? ' ' + ROMAN[b.tier] : ''), w = measure(ctx, label, 28, 700) + 48;
            if (x + w > 1000) { x = 80; y += 72; }
            const sp = seg(t, 5.0 + i * 0.06, 5.4 + i * 0.06, ease.outBack);
            pill(ctx, label, x + w / 2, y, { size: 28, weight: 700, bg: C.ink, color: C.lime, h: 58, padX: 24, scale: sp });
            x += w + 12;
          });
          footer(ctx, C.ink);
        },
      },
      // 9. Summary: the share card
      {
        dur: 4.5, layers: { pad: 1, bass: 1, arp: 1 }, cues: [[0.1, 'big']],
        render(ctx, t) {
          ctx.fillStyle = C.ink; ctx.fillRect(0, 0, W, H);
          const bh = 800 * seg(t, 0, 0.6, ease.out3);
          ctx.fillStyle = C.amber; ctx.fillRect(0, 0, W, bh);
          ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W, bh); ctx.clip();
          ctx.fillStyle = 'rgba(217,72,15,0.35)'; ctx.beginPath(); ctx.arc(980, 640, 330 + S.level * 30, 0, Math.PI * 2); ctx.fill();
          ctx.strokeStyle = 'rgba(12,10,18,0.25)'; ctx.lineWidth = 8; ctx.beginPath(); ctx.ellipse(980, 640, 520, 110, -0.2, 0, Math.PI * 2); ctx.stroke();
          ctx.restore();
          const a0 = seg(t, 0.3, 0.8);
          txt(ctx, 'ORBITED 2026 · SEZON 1', 84, 170, { size: 28, mono: true, color: C.ink, alpha: a0 });
          txt(ctx, D.name, 80, 320, { size: fit(ctx, D.name, 920, 124, 900), weight: 900, color: C.ink, alpha: a0 });
          txt(ctx, `#${D.tag}`, 84, 385, { size: 38, mono: true, color: C.ink, alpha: a0 * 0.6 });
          pill(ctx, D.persona.name, 80 + (measure(ctx, D.persona.name, 46, 850) + 72) / 2, 500, { size: 46, weight: 850, bg: C.ink, color: C.amber, h: 96, padX: 36, scale: seg(t, 0.5, 1, ease.outBack) });
          txt(ctx, `${D.rank} · Seviye ${D.level}`, 80, 690, { size: 54, weight: 800, color: C.ink, alpha: seg(t, 0.6, 1.1) });
          const stats = [['AKTİF SAAT', nf.format(Math.round(D.hours))], has.model ? ['FAVORİ MODEL', D.topModel.name] : ['AKTİF GÜN', nf.format(D.activeDays)], has.place ? ['EN İYİ SIRA', `#${D.bestPlace}`] : ['EN UZUN SERİ', `${D.streak} gün`], ['ALEVLİ GÜN', nf.format(D.fireDays)]];
          stats.forEach(([label, value], i) => {
            const x = 80 + (i % 2) * 480, y = 960 + Math.floor(i / 2) * 300, a = seg(t, 0.7 + i * 0.15, 1.2 + i * 0.15);
            txt(ctx, label, x + 4, y, { size: 28, mono: true, color: C.amber, alpha: a });
            txt(ctx, value, x, y + 120 + (1 - a) * 30, { size: fit(ctx, value, 430, 112, 900), weight: 900, alpha: a });
          });
          const a2 = seg(t, 1.5, 2);
          ctx.fillStyle = `rgba(255,244,230,${0.15 * a2})`; ctx.fillRect(80, 1560, 920, 3);
          txt(ctx, [has.tokens && `${bigStr(D.tokens)} token`, `${D.badges.length} rozet`, `${D.friends} arkadaş`].filter(Boolean).join(' · '), 80, 1650, { size: 44, weight: 650, alpha: a2 * 0.85 });
          txt(ctx, 'orbiterm.dev', 80, 1730, { size: 32, mono: true, color: C.amber, alpha: a2 });
        },
      },
    ];

    // Share posters: one story-shaped picture per card, in the first person, with the key number in the middle and
    // nothing inside Instagram's top 250 px and bottom 340 px. Friends' names stay out of them.
    const A = D.attacks, all = D.activeDays === D.days.length, b = big(D.reasoning);
    const posters = [
      { bg: C.ink, fg: C.cream, accent: C.amber, deco: 'planet', kicker: 'İLK SEZONUM', big: String(D.activeDays), unit: all ? 'gün, hiç ara vermeden' : "gün Orbiterm'de çalıştım", sub: `${dateLoc(D.joined)} başladım.` },
      { bg: C.amber, fg: C.ink, accent: C.ink, deco: 'rings', kicker: 'BU SEZON', big: nf.format(Math.round(D.hours)), unit: 'saat AI ile çalıştım', sub: `${D.community.people} kişi arasında ${D.community.rank}. oldum.` },
      { bg: C.coal, fg: C.cream, accent: C.amber, deco: 'flames', kicker: 'ALEVLİ GÜNLERİM', big: nf.format(D.fireDays), unit: '5 saati geçtiğim gün', sub: `En uzun günüm: ${fmt1(D.bestDay.hours)} saat` },
      { bg: C.violet, fg: C.cream, accent: C.gold, deco: 'bars', kicker: 'EN ÇOK ÇALIŞTIĞIM MODEL', big: D.topModel.name, bigSize: 230, unit: `token payı %${Math.round(D.topModel.share * 100)}`, sub: D.topEffort ? `${D.topEffort} effort` : '' },
      { bg: C.cream, fg: C.ink, accent: C.violet, deco: 'glyphs', kicker: 'MODELLER BENİM İÇİN', big: fmt1(D.reasoning / b.div), unit: `${b.unit} token düşündü`, sub: `Toplamda ${bigStr(D.tokens)} token` },
      { bg: C.night, fg: C.cream, accent: C.gold, deco: 'line', kicker: 'SIRALAMA', big: `#${D.bestPlace}`, unit: D.weeksFirst > 0 ? `${D.weeksFirst} hafta zirvedeydim` : D.weeksTop10 > 0 ? `${D.weeksTop10} hafta ilk 10'daydım` : 'en iyi haftalık sıram', sub: '' },
      {
        bg: C.space, fg: C.cream, accent: C.rose, deco: 'ship', kickerY: 670, bigSize: 250, kicker: 'UZAY SAVAŞLARIM', big: nf.format(A.fired), unit: 'saldırı yaptım',
        sub: `${A.received} kez vuruldum · ${nf.format(Math.round(A.orbSpent))} ORB yaktım`,
        rows: [['EN ÇOK VURDUĞUM', A.topTarget, C.rose], ['BAŞ DÜŞMANIM', A.nemesis, C.ice]].filter((r) => r[1]),
      },
      { bg: personaBg, fg: C.ink, accent: C.ink, deco: 'icon', kicker: 'ÇALIŞMA KİŞİLİĞİM', big: D.persona.name, bigSize: 170, unit: D.persona.line, sub: D.persona.detail },
      { bg: C.lime, fg: C.ink, accent: C.ink, deco: 'ladder', kicker: 'RÜTBEM', big: D.rank, bigSize: 260, unit: `Seviye ${D.level} · ${D.badges.length} rozet`, sub: D.rank !== 'Academy Student' ? 'Academy Student olarak başladım.' : 'Yolun daha başındayım.' },
      null, // the summary card is already a share card
    ];
    cards.forEach((c, i) => (c.poster = posters[i]));
    const keep = [true, true, true, has.model, has.tokens, has.place, has.attacks, true, true, true];
    return cards.filter((_, i) => keep[i]);
  }

  function renderPoster(ctx, p) {
    ctx.save();
    ctx.fillStyle = p.bg; ctx.fillRect(0, 0, W, H);
    posterDeco(ctx, p);
    txt(ctx, 'ORBITERM · ORBITED 2026', 540, 300, { size: 30, mono: true, color: p.accent, align: 'center' });
    txt(ctx, 'İLK SEZON', 540, 350, { size: 24, mono: true, color: p.fg, align: 'center', alpha: 0.55 });
    const ky = p.kickerY ?? 730;
    txt(ctx, p.kicker, 540, ky, { size: 34, mono: true, color: p.accent, align: 'center' });
    // one line if it still reads big when shrunk to fit, else up to two lines
    let size = p.bigSize ?? 320, lines;
    const one = fit(ctx, p.big, 940, size, 900);
    if (one >= size * 0.6) { lines = [p.big]; size = one; }
    else { lines = wrapLines(ctx, p.big, 940, size, 900); while (lines.length > 2 && size > 80) { size *= 0.9; lines = wrapLines(ctx, p.big, 940, size, 900); } }
    let y = ky + 30;
    for (const l of lines) { const s = fit(ctx, l, 940, size, 900); y += s * 0.86; txt(ctx, l, 540, y, { size: s, weight: 900, color: p.fg, align: 'center' }); y += s * 0.14; }
    y += 90;
    for (const l of wrapLines(ctx, p.unit, 900, 66, 800)) { txt(ctx, l, 540, y, { size: 66, weight: 800, color: p.fg, align: 'center' }); y += 76; }
    if (p.sub) { y += 20; for (const l of wrapLines(ctx, p.sub, 860, 42, 600)) { txt(ctx, l, 540, y, { size: 42, weight: 600, color: p.fg, align: 'center', alpha: 0.8 }); y += 52; } }
    // people rows (the attack poster): a label over a pill, side by side
    if (p.rows && p.rows.length) {
      y += 50;
      p.rows.forEach(([label, who, color], i) => {
        const cx = p.rows.length === 1 ? 540 : i === 0 ? 290 : 790, s = `${who.name} ×${who.n}`;
        txt(ctx, label, cx, y, { size: 30, mono: true, color, align: 'center' });
        pill(ctx, s, cx, y + 72, { size: fit(ctx, s, 420, 54, 850), weight: 850, bg: color, color: p.bg, h: 104, padX: 30 });
      });
    }
    const nm = D.name, tg = ` #${D.tag}`, w1 = measure(ctx, nm, 46, 850), w2 = measure(ctx, tg, 46, 500), w = w1 + w2 + 76;
    ctx.fillStyle = p.fg; rrect(ctx, 540 - w / 2, 1430, w, 92, 46); ctx.fill();
    txt(ctx, nm, 540 - w / 2 + 38, 1492, { size: 46, weight: 850, color: p.bg });
    txt(ctx, tg, 540 - w / 2 + 38 + w1, 1492, { size: 46, weight: 500, color: p.bg, alpha: 0.65 });
    txt(ctx, 'orbiterm.dev', 540, 1572, { size: 28, mono: true, color: p.fg, align: 'center', alpha: 0.6 });
    ctx.restore();
  }

  function posterDeco(ctx, p) {
    ctx.save();
    const t = 2.2;
    if (p.deco === 'planet') {
      for (const s of STARS) { ctx.fillStyle = `rgba(255,244,230,${0.15 + 0.5 * s.z})`; ctx.fillRect(540 + Math.cos(s.a) * s.r, 760 + Math.sin(s.a) * s.r, 2 + s.z * 3, 2 + s.z * 3); }
      const pg = ctx.createRadialGradient(400, 1700, 60, 540, 1950, 620);
      pg.addColorStop(0, '#ffd27a'); pg.addColorStop(0.45, '#ff9a1f'); pg.addColorStop(0.85, '#d9480f'); pg.addColorStop(1, '#5a1a08');
      ctx.fillStyle = pg; ctx.beginPath(); ctx.arc(540, 2050, 600, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(255,214,160,0.7)'; ctx.lineWidth = 18; ctx.beginPath(); ctx.ellipse(540, 2000, 980, 170, -0.12, Math.PI * 1.05, Math.PI * 1.95); ctx.stroke();
    } else if (p.deco === 'rings') {
      ctx.strokeStyle = 'rgba(12,10,18,0.1)'; ctx.lineWidth = 4;
      for (let i = 0; i < 9; i++) { ctx.beginPath(); ctx.arc(540, 960, 160 + i * 130, 0, Math.PI * 2); ctx.stroke(); }
    } else if (p.deco === 'flames') {
      const g = ctx.createRadialGradient(540, 1950, 100, 540, 1950, 1100); g.addColorStop(0, 'rgba(255,90,31,0.4)'); g.addColorStop(1, 'rgba(255,90,31,0)'); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      for (let i = 0; i < 7; i++) {
        const x = 540 + (i - 3) * 126, lit = i < Math.min(7, D.fireDays);
        ctx.fillStyle = lit ? '#ffefd6' : 'rgba(255,244,230,0.08)'; rrect(ctx, x - 54, 460, 108, 108, 22); ctx.fill();
        if (lit) flame(ctx, x, 528, 30, i * 2);
      }
    } else if (p.deco === 'bars') {
      D.models.slice(0, 3).forEach((m, i) => {
        ctx.fillStyle = 'rgba(255,244,230,0.16)'; rrect(ctx, 180, 450 + i * 64, 720, 30, 15); ctx.fill();
        ctx.fillStyle = i === 0 ? C.gold : 'rgba(255,244,230,0.6)'; rrect(ctx, 180, 450 + i * 64, Math.max(30, 720 * m.share), 30, 15); ctx.fill();
      });
    } else if (p.deco === 'glyphs') {
      for (const d of DROPS) txt(ctx, d.g, d.x * W, d.y * H, { size: 30 + d.z * 30, mono: true, color: d.c < 0.4 ? C.amber : d.c < 0.7 ? C.violet : C.ember, alpha: 0.12 + 0.14 * d.z, spacing: 0 });
    } else if (p.deco === 'line') {
      const pl = D.weeks.map((w) => w.place), n = pl.length, mx = Math.max(5, Math.max(...pl) + 2);
      const xy = (i) => [n === 1 ? 540 : 200 + (i * 680) / (n - 1), 440 + ((pl[i] - 1) / (mx - 1)) * 180];
      ctx.strokeStyle = C.ice; ctx.lineWidth = 8; ctx.lineJoin = 'round'; ctx.shadowColor = C.ice; ctx.shadowBlur = 24;
      ctx.beginPath(); pl.forEach((_, i) => { const [x, y] = xy(i); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); ctx.stroke();
      ctx.shadowBlur = 0; pl.forEach((pp, i) => { const [x, y] = xy(i); ctx.fillStyle = pp === 1 ? C.gold : C.cream; ctx.beginPath(); ctx.arc(x, y, 13, 0, Math.PI * 2); ctx.fill(); });
    } else if (p.deco === 'ship') {
      for (const s of STARS) { ctx.fillStyle = `rgba(255,244,230,${0.15 + 0.5 * s.z})`; ctx.fillRect((s.r / 1150) * W, (s.a / (Math.PI * 2)) * H, 2 + s.z * 8, 2 + s.z * 2); }
      ctx.strokeStyle = C.rose; ctx.lineWidth = 8; ctx.lineCap = 'round'; ctx.shadowColor = C.rose; ctx.shadowBlur = 20;
      [[520, 500], [700, 520], [860, 540]].forEach(([x, y]) => { ctx.beginPath(); ctx.moveTo(x - 90, y); ctx.lineTo(x, y); ctx.stroke(); });
      ctx.shadowBlur = 0; ship(ctx, 300, 520, 1.3, t);
    } else if (p.deco === 'icon') {
      ctx.strokeStyle = 'rgba(12,10,18,0.08)'; ctx.lineWidth = 4;
      for (let i = 0; i < 9; i++) { ctx.beginPath(); ctx.arc(540, 520, 180 + i * 130, 0, Math.PI * 2); ctx.stroke(); }
      ctx.translate(540, 520); ctx.scale(0.95, 0.95); personaIcon(ctx, D.persona.id, 0, 0, t, C.cream);
    } else if (p.deco === 'ladder') {
      const cur = RANKS.indexOf(D.rank);
      ctx.strokeStyle = 'rgba(12,10,18,0.25)'; ctx.lineWidth = 6; ctx.beginPath(); ctx.moveTo(240, 520); ctx.lineTo(840, 520); ctx.stroke();
      ctx.strokeStyle = C.ink; ctx.lineWidth = 10; ctx.beginPath(); ctx.moveTo(240, 520); ctx.lineTo(240 + cur * 100, 520); ctx.stroke();
      for (let i = 0; i < 7; i++) { ctx.fillStyle = C.ink; ctx.strokeStyle = C.ink; ctx.lineWidth = 5; ctx.beginPath(); ctx.arc(240 + i * 100, 520, i === cur ? 30 : 16, 0, Math.PI * 2); i <= cur ? ctx.fill() : ctx.stroke(); }
    }
    ctx.restore();
  }

  function ship(ctx, x, y, s, t) {
    if (s <= 0) return;
    ctx.save(); ctx.translate(x, y); ctx.scale(s, s);
    const fl = 46 + Math.sin(t * 30) * 10;
    const g = ctx.createLinearGradient(-60 - fl, 0, -50, 0); g.addColorStop(0, 'rgba(255,90,31,0)'); g.addColorStop(1, C.gold);
    ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(-46, -16); ctx.lineTo(-60 - fl, 0); ctx.lineTo(-46, 16); ctx.fill();
    ctx.fillStyle = C.rose;
    ctx.beginPath(); ctx.moveTo(10, -10); ctx.lineTo(-58, -66); ctx.lineTo(-36, -14); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.moveTo(10, 10); ctx.lineTo(-58, 66); ctx.lineTo(-36, 14); ctx.closePath(); ctx.fill();
    ctx.fillStyle = C.cream; ctx.beginPath(); ctx.moveTo(92, 0); ctx.lineTo(-50, -34); ctx.lineTo(-34, 0); ctx.lineTo(-50, 34); ctx.closePath(); ctx.fill();
    ctx.fillStyle = C.ice; ctx.beginPath(); ctx.ellipse(28, 0, 18, 9, 0, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  function personaIcon(ctx, id, x, y, t, color) {
    ctx.save(); ctx.translate(x, y);
    ctx.fillStyle = color; ctx.beginPath(); ctx.arc(0, 0, 150, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = C.ink; ctx.fillStyle = C.ink; ctx.lineWidth = 12; ctx.lineCap = 'round';
    if (id === 'marathon') {
      ctx.beginPath(); ctx.arc(0, 12, 86, 0, Math.PI * 2); ctx.stroke();
      ctx.fillRect(-18, -100, 36, 22); ctx.beginPath(); ctx.moveTo(0, 12); const a = t * 3; ctx.lineTo(Math.cos(a) * 62, 12 + Math.sin(a) * 62); ctx.stroke();
      for (let i = 0; i < 12; i++) { const b = (i / 12) * Math.PI * 2; ctx.lineWidth = i % 3 ? 4 : 8; ctx.beginPath(); ctx.moveTo(Math.cos(b) * 70, 12 + Math.sin(b) * 70); ctx.lineTo(Math.cos(b) * 80, 12 + Math.sin(b) * 80); ctx.stroke(); }
    } else if (id === 'sunset') {
      ctx.save(); ctx.beginPath(); ctx.rect(-150, -150, 300, 165); ctx.clip(); ctx.fillStyle = C.cream; ctx.beginPath(); ctx.arc(0, 15, 80, 0, Math.PI * 2); ctx.fill(); ctx.restore();
      for (let i = 0; i < 3; i++) { ctx.lineWidth = 10 - i * 2; ctx.beginPath(); ctx.moveTo(-110 + i * 20, 40 + i * 28); ctx.lineTo(110 - i * 20, 40 + i * 28); ctx.stroke(); }
      for (let i = 0; i < 5; i++) { const b = Math.PI + 0.35 + i * 0.6; ctx.lineWidth = 8; ctx.beginPath(); ctx.moveTo(Math.cos(b) * 100, 15 + Math.sin(b) * 100); ctx.lineTo(Math.cos(b) * 125, 15 + Math.sin(b) * 125); ctx.stroke(); }
    } else if (id === 'night') {
      ctx.fillStyle = C.cream; ctx.beginPath(); ctx.arc(-10, 0, 80, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = color; ctx.beginPath(); ctx.arc(28, -24, 70, 0, Math.PI * 2); ctx.fill();
    } else if (id === 'morning') {
      ctx.fillStyle = C.cream; ctx.beginPath(); ctx.arc(0, 0, 64, 0, Math.PI * 2); ctx.fill();
      for (let i = 0; i < 8; i++) { const b = (i / 8) * Math.PI * 2 + t * 0.5; ctx.beginPath(); ctx.moveTo(Math.cos(b) * 90, Math.sin(b) * 90); ctx.lineTo(Math.cos(b) * 120, Math.sin(b) * 120); ctx.stroke(); }
    } else {
      ctx.rotate(t * 1.5); ctx.beginPath();
      for (let i = 0; i < 4; i++) { const b = (i / 4) * Math.PI * 2; ctx.lineTo(Math.cos(b) * 110, Math.sin(b) * 110); ctx.lineTo(Math.cos(b + Math.PI / 4) * 30, Math.sin(b + Math.PI / 4) * 30); }
      ctx.closePath(); ctx.fill(); ctx.fillStyle = color; ctx.beginPath(); ctx.arc(0, 0, 18, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }

  function answer(i, correctIdx) {
    if (S.quiz) return true;
    S.quiz = { choice: i, correct: i === correctIdx, timeout: i == null };
    Music.fx(S.quiz.timeout ? 'blip' : S.quiz.correct ? 'good' : 'bad');
    return true;
  }

  // ---------- player ----------
  let root = null, cv, ctx, barsEl, sheetEl, shImg, shNote, startEl, E = {};
  let idx = 0, t = 0, prev = null, playing = false, isOpen = false, raf = 0, opener = null, drawFailed = false;
  let live = null; // { season, data } while the API says Wrapped is live and has your numbers
  // Three separate reasons to stop the clock, so one can never leave another stuck: Space / the pause button, a held
  // press, the share sheet. (One shared flag froze the story when a press was released off the canvas.)
  const hold = { user: false, press: false, sheet: false };
  const running = () => playing && !hold.user && !hold.press && !hold.sheet;

  function renderCard(c, i, tt) { c.save(); c.globalAlpha = 1; c.setLineDash([]); c.shadowColor = 'transparent'; CARDS[i].render(c, tt); c.restore(); }
  function draw() {
    ctx.save();
    if (prev && t < TRANS) {
      renderCard(ctx, prev.i, prev.t);
      ctx.beginPath(); ctx.arc(S.ox, S.oy, ease.inOut3(clamp(t / TRANS)) * 2300, 0, Math.PI * 2); ctx.clip();
    }
    renderCard(ctx, idx, t);
    ctx.restore();
  }
  function go(i, ox = W / 2, oy = H / 2) {
    if (i < 0 || i >= CARDS.length) return;
    prev = { i: idx, t }; idx = i; t = 0; S.ox = ox; S.oy = oy;
    if (CARDS[i].waitAt != null) { S.quiz = null; S.waitIdle = 0; }
    Music.layers(CARDS[i].layers); Music.fx('whoosh');
    E.share.style.display = i === CARDS.length - 1 ? 'none' : '';
    E.endbtns.style.display = i === CARDS.length - 1 ? 'flex' : 'none';
  }
  function updateBars() {
    barsEl.querySelectorAll('i').forEach((el, i) => { el.style.width = (i < idx ? 100 : i > idx ? 0 : clamp(t / CARDS[idx].dur) * 100) + '%'; });
  }
  let last = performance.now();
  function frame(now) {
    if (!isOpen) return;
    raf = requestAnimationFrame(frame); // first, so one bad frame can never stop the loop
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    S.level = Music.level();
    if (running()) {
      const c = CARDS[idx], t0 = t;
      t += dt;
      if (c.waitAt != null && !S.quiz && t >= c.waitAt) {
        t = c.waitAt; S.waitIdle += dt;
        if (S.waitIdle > 12) answer(null, -1);
      }
      for (const [at, name] of c.cues || []) if (t0 < at && at <= t) Music.fx(name);
      if (t >= c.dur) { if (idx < CARDS.length - 1) go(idx + 1); else t = c.dur; }
    }
    try { draw(); } catch (err) { if (!drawFailed) { drawFailed = true; console.error('Orbited: a frame failed', err); } }
    updateBars();
  }

  // input: click right side = next, left edge = back, hold = pause
  const toLogical = (e) => { const r = cv.getBoundingClientRect(); return [((e.clientX - r.left) / r.width) * W, ((e.clientY - r.top) / r.height) * H]; };
  let holdTimer = null, pressId = null;
  // A press is captured, so its release always comes back here, wherever the pointer ends up.
  function endPress(e, click) {
    if (pressId == null || (e && e.pointerId !== pressId)) return;
    pressId = null; clearTimeout(holdTimer);
    if (hold.press) { hold.press = false; return; } // a hold only pauses; letting go resumes
    if (!click) return;
    const [x, y] = toLogical(e);
    const c = CARDS[idx];
    if (c.onClick && c.onClick(x, y)) return;
    if (x < W * 0.28) go(idx - 1, x, y); else go(idx + 1, x, y);
  }
  function togglePause() { hold.user = !hold.user; E.pause.style.opacity = hold.user ? 0.45 : 1; }
  // The story is modal: while it is open the app behind it gets no keys. Esc closes the share sheet, then the story.
  function onKey(e) {
    if (!isOpen) return;
    e.stopImmediatePropagation();
    if (e.key === 'Escape') { e.preventDefault(); if (sheetEl.classList.contains('on')) closeShare(); else close(); return; }
    if (!playing) return;
    if (sheetEl.classList.contains('on')) return;
    const c = CARDS[idx];
    if (c.onKey && c.onKey(e.key)) return;
    if (e.key === 'ArrowRight') go(idx + 1); else if (e.key === 'ArrowLeft') go(idx - 1);
    else if (e.key === ' ') { togglePause(); e.preventDefault(); } else if (e.key === 'm' || e.key === 'M') E.mute.click();
  }

  // Share: a story-shaped poster of the card (not a screenshot of it), previewed in a sheet, saved or copied as PNG. In
  // the app the picture goes through the same bridge as the share card (Cloud.swift on the Mac, src/sharecard.js on
  // Windows: `shareImage`, to Downloads or the clipboard); in a plain browser, a download link and the Clipboard API.
  function drawShare(c, i) { const p = CARDS[i].poster; if (p) renderPoster(c, p); else renderCard(c, i, CARDS[i].dur); }
  const bridge = () => window.webkit?.messageHandlers?.cloud || null;
  const png64 = (url) => url.slice(url.indexOf(',') + 1);
  let shUrl = '', shIdx = 0;
  const shName = () => `orbiterm-orbited-${String((live && live.season) || 'season').replace(/[^A-Za-z0-9]/g, '') || 'season'}-${shIdx + 1}.png`;
  function openShare(i) {
    hold.sheet = true; shIdx = i; shNote.textContent = '';
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    drawShare(c.getContext('2d'), i);
    shUrl = c.toDataURL('image/png');
    shImg.src = shUrl; sheetEl.classList.remove('on'); void sheetEl.offsetWidth; sheetEl.classList.add('on');
  }
  function closeShare() { if (sheetEl) sheetEl.classList.remove('on'); hold.sheet = false; }
  async function shSave() {
    if (!shUrl) return;
    const h = bridge();
    if (h) {
      const r = await h.postMessage({ type: 'shareImage', action: 'save', png: png64(shUrl), name: shName() }).catch(() => null);
      shNote.textContent = r && r.ok ? 'İndirilenler klasörüne kaydedildi' : 'Kaydedilemedi, tekrar dene';
      return;
    }
    const a = document.createElement('a'); a.href = shUrl; a.download = shName(); a.click(); shNote.textContent = 'İndirilenler klasörüne kaydedildi';
  }
  async function shCopy() {
    if (!shUrl) return;
    const h = bridge();
    if (h) {
      const r = await h.postMessage({ type: 'shareImage', action: 'copy', png: png64(shUrl), name: shName() }).catch(() => null);
      if (r && r.ok) { shNote.textContent = 'Panoya kopyalandı'; return; }
      if (r) { shNote.textContent = 'Kopyalanamadı, Kaydet’i kullan'; return; }
    }
    try {
      const blob = await (await fetch(shUrl)).blob();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); shNote.textContent = 'Panoya kopyalandı';
    } catch { shNote.textContent = 'Kopyalanamadı, Kaydet’i kullan'; }
  }

  // ---------- the overlay ----------
  const SVG = {
    pause: '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>',
    mute: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/></svg>',
    share: '<svg viewBox="0 0 24 24"><path d="M12 15V3M7 8l5-5 5 5"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>',
    close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    entry: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.6l1.6 4.2 4.3 1.6-4.3 1.6L8 13.4 6.4 9 2.1 7.4l4.3-1.6z"/><path d="M13 11.2v3M11.5 12.7h3"/></svg>',
  };
  function build() {
    if (root) return;
    root = document.createElement('div');
    root.className = 'wr-root';
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', 'Orbited 2026');
    root.innerHTML =
      `<button type="button" class="wr-x" data-wr="close" title="Kapat · Esc" aria-label="Kapat">${SVG.close}</button>` +
      '<div class="wr-stage">' +
      '<canvas class="wr-cv" width="1080" height="1920"></canvas>' +
      '<div class="wr-bars"></div>' +
      `<div class="wr-tools"><button type="button" class="wr-ib" data-wr="pause" title="Durdur (Space)">${SVG.pause}</button><button type="button" class="wr-ib" data-wr="mute" title="Ses (M)">${SVG.mute}</button></div>` +
      `<button type="button" class="wr-share" data-wr="share">${SVG.share}Paylaş</button>` +
      '<div class="wr-endbtns" data-wr="endbtns"><button type="button" class="wr-save" data-wr="save">Görseli kaydet</button><button type="button" class="wr-again" data-wr="again">Baştan izle</button></div>' +
      '<div class="wr-sheet"><div class="wr-ttl">Story olarak paylaş · 1080×1920</div><img class="wr-shimg" alt="">' +
      '<div class="wr-btns"><button type="button" class="wr-shsave" data-wr="shSave">Kaydet</button><button type="button" data-wr="shCopy">Kopyala</button><button type="button" data-wr="shClose">Kapat</button></div>' +
      '<div class="wr-shnote" aria-live="polite"></div></div>' +
      '<div class="wr-start"><h1>Orbited<br>2026</h1><p data-wr="sub"></p><button type="button" class="wr-go" data-wr="go">Orbited\'ını aç</button>' +
      '<div class="wr-keys">Tıkla: ileri · sol kenar: geri · basılı tut: durdur · ← → · Space · M · Esc: kapat</div></div>' +
      '</div>';
    document.body.appendChild(root);
    root.querySelectorAll('[data-wr]').forEach((el) => (E[el.dataset.wr] = el));
    cv = root.querySelector('.wr-cv'); ctx = cv.getContext('2d', { alpha: false });
    barsEl = root.querySelector('.wr-bars'); sheetEl = root.querySelector('.wr-sheet');
    shImg = root.querySelector('.wr-shimg'); shNote = root.querySelector('.wr-shnote'); startEl = root.querySelector('.wr-start');

    cv.addEventListener('pointerdown', (e) => {
      if (!playing || e.button !== 0) return;
      clearTimeout(holdTimer); hold.press = false;
      pressId = e.pointerId; cv.setPointerCapture(e.pointerId);
      holdTimer = setTimeout(() => { if (pressId != null) hold.press = true; }, 220);
    });
    cv.addEventListener('pointerup', (e) => endPress(e, true));
    cv.addEventListener('pointercancel', (e) => endPress(e, false));
    cv.addEventListener('lostpointercapture', (e) => endPress(e, false));
    addEventListener('blur', () => { pressId = null; clearTimeout(holdTimer); hold.press = false; });
    addEventListener('keydown', onKey, true);
    E.close.onclick = close;
    E.pause.onclick = togglePause;
    E.mute.onclick = (e) => { const m = Music.mute(); e.currentTarget.style.opacity = m ? 0.45 : 1; };
    E.shSave.onclick = shSave;
    E.shCopy.onclick = shCopy;
    E.shClose.onclick = closeShare;
    sheetEl.addEventListener('pointerup', (e) => { if (e.target === sheetEl) closeShare(); });
    E.share.onclick = () => openShare(idx);
    E.save.onclick = () => openShare(CARDS.length - 1);
    E.again.onclick = () => { prev = null; idx = 0; t = 0; S.quiz = null; go(0); prev = null; };
    E.go.onclick = () => {
      startEl.style.display = 'none';
      try { Music.start(); } catch (err) { console.error('Orbited: no audio', err); }
      Music.layers(CARDS[0].layers);
      idx = 0; t = 0; prev = null; S.quiz = null; playing = true;
      E.share.style.display = '';
    };
  }

  let fontsReady = null;
  const fonts = () => (fontsReady = fontsReady || Promise.all([document.fonts.load('800 100px "Orbiterm Card"'), document.fonts.load('600 30px "Orbiterm Card Mono"')]).catch(() => {}));

  /** Opens the story (start screen first: the music needs a click). Does nothing unless Wrapped is live with your data. */
  function open() {
    if (!live || isOpen) return;
    build();
    try { localStorage.setItem(seenKey(live.season), '1'); } catch {}
    D = live.data; CARDS = buildCards(D);
    barsEl.innerHTML = CARDS.map(() => '<div class="wr-bar"><i></i></div>').join('');
    const s = D.season;
    E.sub.textContent = s && s.start && s.end ? `İlk sezon · ${dateTr(s.start)} – ${dateTr(s.end)} ${s.end.slice(0, 4)}` : `Sezon ${live.season || ''}`.trim();
    idx = 0; t = 6; prev = null; S.quiz = null; S.waitIdle = 0; playing = false; drawFailed = false;
    hold.user = false; hold.press = false; closeShare();
    E.pause.style.opacity = 1; E.mute.style.opacity = Music.muted() ? 0.45 : 1;
    E.share.style.display = 'none'; E.endbtns.style.display = 'none'; startEl.style.display = '';
    opener = document.activeElement;
    root.hidden = false; isOpen = true;
    last = performance.now();
    cancelAnimationFrame(raf); raf = requestAnimationFrame(frame);
    fonts();
    E.go.focus({ preventScroll: true });
  }
  function close() {
    if (!isOpen) return;
    isOpen = false; playing = false; cancelAnimationFrame(raf);
    closeShare(); Music.stop();
    pressId = null; clearTimeout(holdTimer); hold.press = false;
    root.hidden = true;
    if (opener && opener.isConnected) opener.focus({ preventScroll: true });
  }

  // ---------- live gate ----------
  const seenKey = (season) => `orbited.opened.${season || ''}`;
  let btn = null, seq = 0;
  function mountButton() {
    if (btn) return;
    const anchor = document.getElementById('newchat');
    if (!anchor) return;
    btn = document.createElement('button');
    btn.id = 'wrapped-open';
    btn.type = 'button';
    btn.className = 'topbtn icon wr-topbtn';
    btn.hidden = true;
    btn.title = 'Orbited 2026: sezonunun özeti';
    btn.setAttribute('aria-label', 'Orbited 2026');
    btn.innerHTML = SVG.entry;
    anchor.parentElement.insertBefore(btn, anchor);
    btn.addEventListener('click', open);
  }
  /** Asks the API whether Wrapped is live; shows the entry, and opens it once per season when `auto`. Any error, a 404 from an
   *  older API included, means "not live", silently. */
  async function check(auto) {
    const my = ++seq;
    let r = null;
    try { r = window.Social && Social.call ? await Social.call('GET', 'v1/wrapped') : null; } catch { r = null; }
    if (my !== seq) return;
    const ok = !!r && !r.error && r.live === true && !!r.data && typeof r.data === 'object';
    live = ok ? { season: String(r.season || ''), data: r.data } : null;
    if (btn) btn.hidden = !live;
    if (!live || !auto || isOpen) return;
    let seen = false;
    try { seen = localStorage.getItem(seenKey(live.season)) === '1'; } catch {}
    if (!seen) open();
  }
  function boot() {
    mountButton();
    window.Social?.on?.((ev) => {
      if (ev.type === 'wrapped_live' || ev.type === 'hello' || ev.type === 'account') check(true);
    });
    setTimeout(() => check(true), 2500);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

  return { open, close, check, isOpen: () => isOpen };
})();
