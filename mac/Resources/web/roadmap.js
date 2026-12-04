'use strict';

// The Roadmap (the activity bar's rocket): what to build next, as the poll everyone already knows from their messaging
// apps (WhatsApp's, iMessage's): a circle beside each feature, a tap votes, a tap again takes the vote back. 3 votes, no
// down votes. With your 3 in, the results come in where the features are, a bar and a percentage in each row, and
// nothing moves (Apple: "keep content and controls in consistent, predictable positions"); they stay while you move your
// votes, until the round closes. Before that the counts are hidden (a count seen first draws votes to whatever is
// ahead), and everyone gets the features in an order of their own (the first place draws votes too). Under the poll,
// what the votes made: coming next, and shipped (its voters hear when it ships). The rocket's badge counts the votes you
// haven't cast. Votes are the device's, as everything in the app: no account. The API: src/roadmap.ts.
// One page, no tabs: the poll is the first column of the board of tasks anyone can ask to build (a pull request, an ask
// Atalay answers), so it reads left to right as the life of a task: Vote, Open, Building, In review, Shipped, with the
// person on each card, one sheet for a task in full, and a reward when yours is merged. A server without the Build API
// shows the poll alone. The API: src/build.ts.
window.Roadmap = (() => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const api = (method, path, body) =>
    window.webkit.messageHandlers.cloud.postMessage({ type: 'social', method, path, body }).catch(() => ({ error: 'offline' }));
  const say = (msg) => (typeof window.toast === 'function' ? window.toast(msg) : console.warn(msg));
  const handle = (p) => `${p.name}#${String(p.tag).padStart(4, '0')}`;
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const stored = (k, d) => {
    try {
      return localStorage.getItem(k) ?? d;
    } catch {
      return d;
    }
  };
  const store = (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  };
  const CHECK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.5 6.5 11.6 12.8 4.8"/></svg>';

  let R = null; // the API's answer: { round: { n, endsAt, top }, votes, left, revealed, voters, ballot, moved }
  let failed = false;
  let missing = false; // a server without the Roadmap yet (an app out before its API): no rocket at all
  let el = null;
  let shown = false;
  let timer = 0;
  let celebrate = false; // the results come in for the first time: their bars grow
  let nudge = false; // a 4th tap: the line on top says what to do
  const busy = new Set();
  let B = null; // the Build API's answer: { me, open, building, review, shipped, shippedTotal }
  let lastB = ''; // B as text, so an answer that changed nothing doesn't redraw the board
  let buildFailed = false;
  let buildGone = false; // a server without Build yet: only the poll, no board
  let sel = 0; // the task whose sheet is open
  let reward = 0; // the merged task whose reward is on screen
  let layerHTML = '';
  let sureBack = false; // "Give it back" was tapped once
  let working = false; // a request of the sheet is on its way
  let ghTimer = 0;
  let stopFire = () => {};
  // Updates on a task (the person building it posts how it goes; the sheet shows them, newest first).
  let UP = { id: 0, list: null, state: 'loading' }; // the open sheet's updates
  let upSeq = 0; // the newest request for them: an older answer that comes in after it is dropped
  // task id -> { text, status }: a half-typed update outlives a redraw, a closed sheet, a poll and a reload (⌘R), as
  // the "Done when" ticks do.
  const drafts = {};
  let posting = false;
  let sureDel = 0; // the update whose "Delete" was tapped once
  let deleting = 0; // the update on its way out
  let focusCompose = false; // the next sheet that opens puts the cursor in the composer
  let paintedSel = 0;
  let agoSeen = ''; // the "2h ago"s on screen, so a poll that brings nothing new still moves them on

  const need = () => (R ? Math.min(R.votes, R.ballot.length) : 0);
  const used = () => (R ? R.ballot.filter((i) => i.mine).length : 0);
  const left = () => Math.max(0, need() - used());

  async function load() {
    const r = await api('GET', 'v1/roadmap');
    const was = failed;
    failed = !r || !!r.error;
    missing = r?.error === 'Not Found';
    // An answer that changed nothing doesn't draw the page again (the board is on it too).
    const same = !failed && !was && !!R && JSON.stringify(r) === JSON.stringify(R);
    if (!failed) R = r;
    badge();
    if (shown && !same) render();
  }

  // The rocket: a badge with the votes you haven't cast, and a beacon until you've looked at a new round.
  function badge() {
    const ab = document.querySelector('#activity [data-view=roadmap]');
    const b = ab?.querySelector('.vs-badge');
    if (!b) return;
    ab.hidden = missing;
    const n = R ? left() : 0;
    b.hidden = !n;
    b.textContent = String(n);
    ab.classList.toggle('rm-fresh', !!n && String(R.round.n) !== stored('roadmap.seen', ''));
  }

  const day = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(+d) ? '' : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  };

  // ---------- the poll ----------
  // In parts, so the full page (its status and round line sit under the rows of the Vote column) and the poll alone
  // (a server without Build) can put them where they want.
  function pollParts(short) {
    const n = need();
    const k = used();
    const dots = Array.from({ length: n }, (_, i) => `<i class="${i < k ? 'on' : ''}"></i>`).join('');
    const status = nudge
      ? `<p class="rm-status warn"><span class="rm-dots">${dots}</span>Tap one of yours first to free a vote</p>`
      : R.revealed && k === n
        ? `<p class="rm-status done">${CHECK}<b>Thanks for voting</b>${short ? '' : '<span>· tap to change your votes</span>'}</p>`
        : `<p class="rm-status"><span class="rm-dots">${dots}</span><b>${k ? `${n - k} more` : `Choose ${n}`}</b><span>${R.revealed ? 'to use all your votes' : 'to see the results'}</span></p>`;
    const caption = [
      short && R.revealed && k === n ? 'Tap a row to change your votes.' : '',
      `The ${R.round.top} most voted get built next`,
      R.round.endsAt ? `closes ${day(R.round.endsAt)}` : '',
      R.voters ? `${plural(R.voters, 'person', 'people')} voted` : '',
    ]
      .filter(Boolean)
      .join(' · ')
      .replace('. · ', '. ');
    const total = R.ballot.reduce((a, i) => a + (i.votes || 0), 0);
    // Equal votes, equal place (1, 2, 2, 4): a tie on the line is on it for both.
    const rank = (it) => 1 + R.ballot.filter((o) => o.votes > it.votes).length;
    const rows = R.ballot
      .map((it) => {
        const r = R.revealed ? rank(it) : 0;
        const top = r && r <= R.round.top && it.votes > 0;
        const pct = total ? Math.round((100 * it.votes) / total) : 0;
        return (
          `<button type="button" class="rm-opt${it.mine ? ' on' : ''}${top ? ' top' : ''}" data-id="${it.id}" aria-pressed="${it.mine}" title="${it.mine ? 'Your vote · tap to take it back' : 'Tap to vote'}">` +
          `<span class="rm-check">${it.mine ? CHECK : ''}</span>` +
          `<span class="rm-opt-main"><span class="rm-opt-title">${esc(it.title)}</span>` +
          `${it.why || it.by ? `<span class="rm-opt-why">${esc(it.why)}${it.by ? ` <i class="rm-by">· idea by ${esc(handle(it.by))}</i>` : ''}</span>` : ''}` +
          `${R.revealed ? `<span class="rm-meter"><i style="--w:${pct}%"></i></span>` : ''}</span>` +
          `${R.revealed ? `<span class="rm-opt-num"><b>${pct}%</b>${top ? `<em class="rm-rank">#${r}</em>` : `<small>${plural(it.votes, 'vote', 'votes')}</small>`}</span>` : ''}` +
          '</button>'
        );
      })
      .join('');
    return { status, caption, poll: `<div class="rm-poll${R.revealed ? ' revealed' : ''}${celebrate ? ' grow' : ''}" role="group" aria-label="What should we build next?">${rows}</div>` };
  }

  // The poll alone, as a page: a server without the Build API, or while the board has not come yet.
  function pollHTML() {
    const p = pollParts();
    return `<div class="rm-head"><h2>What should we build next?</h2>${p.status}<p class="rm-caption">${esc(p.caption)}</p></div>${p.poll}`;
  }

  // The first column of the board.
  function voteColHTML() {
    let inner;
    let foot = '';
    if (!R) inner = `<div class="bld-empty">${failed ? "Can't reach the server.<small>The vote comes back with the connection.</small>" : 'Loading…'}</div>`;
    else if (!R.ballot.length) inner = '<div class="bld-empty">No vote right now.<small>The next round opens soon.</small></div>';
    else {
      const p = pollParts(true);
      inner = p.poll;
      foot = `${p.status}<p class="rm-caption">${esc(p.caption)}</p>`;
    }
    return (
      `<section class="bld-col vb-votecol" data-s="vote" aria-label="Vote"><div class="bld-col-h"><h3>${ST.vote}Vote${R ? `<span>${R.ballot.length}</span>` : ''}</h3><p>What should we build next?</p></div>` +
      `${inner}<div class="vb-votefoot">${foot}<button type="button" class="rm-ghost" data-act="idea" title="The good ones come up for a vote, with your name on them">Send an idea</button></div></section>`
    );
  }

  // ---------- what the votes made ----------
  function madeHTML() {
    const line = (it, pill, cls) =>
      `<div class="rm-line"><span class="rm-state ${cls}">${esc(pill)}</span><b>${esc(it.title)}</b>` +
      `<small>${plural(it.votes, 'vote', 'votes')}${it.mine ? ' · <span class="rm-also">yours too</span>' : ''}</small></div>`;
    const next = R.moved.filter((i) => i.status === 'progress' || i.status === 'planned');
    const shipped = R.moved.filter((i) => i.status === 'shipped');
    if (!next.length && !shipped.length) return '';
    return (
      '<div class="rm-made">' +
      (next.length ? `<h3>Coming next</h3>${next.map((it) => line(it, it.status === 'progress' ? 'In progress' : 'Planned', it.status)).join('')}` : '') +
      (shipped.length ? `<h3>Shipped</h3>${shipped.map((it) => line(it, it.version || 'Shipped', 'shipped')).join('')}` : '') +
      '</div>'
    );
  }

  // The head of the page: what this place is, and the people on it right now. A press goes to the Building column.
  // With fewer than two people on a task the number would read as "nobody cares", so the people who already shipped
  // speak instead (and the press goes to Shipped); with nothing to show at all, the box is left out.
  function builders() {
    const seen = [];
    for (const it of [...B.building, ...B.review].sort((a, b) => !!b.mine - !!a.mine)) {
      const n = it.mine ? 'you' : whoName(it);
      if (!seen.includes(n)) seen.push(n);
    }
    return seen;
  }
  function listNames(a) {
    const n = a.map((x) => (x === 'you' ? 'You' : x));
    if (n.length > 4) return `${n.slice(0, 3).join(', ')} and ${n.length - 3} more`;
    return n.length < 2 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n.at(-1)}`;
  }
  function peopleHTML() {
    const a = builders();
    const few = a.length < 2;
    const done = [...new Set(B.shipped.filter((x) => !x.team).map(whoName))];
    const total = B.shippedTotal ?? B.shipped.length;
    const who = few ? done : a;
    if (!who.length) return '';
    const line = few ? `${plural(total, 'task', 'tasks')} built by people like you` : `${a.length} people are building right now`;
    const sub = few ? `Latest: ${esc(listNames(done))}` : esc(listNames(a));
    const stack = `<span class="vb-stack" aria-hidden="true">${who.slice(0, 5).map((n) => av(n)).join('')}${who.length > 5 ? `<span class="vb-more">+${who.length - 5}</span>` : ''}</span>`;
    return (
      `<button type="button" class="vb-people" data-jump="${few ? 'shipped' : 'build'}" title="${few ? 'See what they built' : 'See what they are building'}">${stack}<span><b>${line}</b><small>${sub}</small></span>` +
      '<svg class="vb-go" viewBox="0 0 7 12" aria-hidden="true"><path d="M1 1l5 5-5 5"/></svg></button>'
    );
  }

  function render() {
    if (!el) return;
    const body = el.querySelector('.rm-body');
    el.querySelector('.cv-rm > header .meta').textContent = buildGone ? 'vote for what comes next' : 'vote · build';
    let html;
    if (buildGone || !B) {
      // The poll alone: a server without Build, or the board is still on its way.
      if (!R) html = `<div class="mn-empty">${failed ? "can't reach the server · the Roadmap comes back with the connection" : 'loading…'}</div>`;
      else if (!R.ballot.length) html = '<div class="rm-head"><h2>No vote right now</h2><p class="rm-caption">The next round opens soon.</p></div>' + madeHTML();
      else html = pollHTML() + madeHTML();
      html += '<div class="rm-idea"><span><b>Have an idea?</b> The good ones come up for a vote, with your name on them.</span><button type="button" class="rm-ghost" data-act="idea">Send an idea</button></div>';
      if (!buildGone && buildFailed) html += '<div class="mn-empty">can\'t reach the board · it comes back with the connection</div>';
    } else html = boardHTML();
    // The page is drawn anew: the scroll and the focus stay where they were (a vote, a card, a poll's answer).
    const a = document.activeElement;
    const k = a && a !== body && body.contains(a) ? ['id', 'sel', 'jump', 'act'].find((x) => a.dataset[x] != null) : null;
    const q = k && `[data-${k}="${CSS.escape(a.dataset[k])}"]`;
    const at = q ? [...body.querySelectorAll(q)].indexOf(a) : -1;
    const top = body.scrollTop;
    body.innerHTML = html;
    body.scrollTop = top;
    if (at >= 0) body.querySelectorAll(q)[at]?.focus({ preventScroll: true });
    celebrate = false;
    paintLayer();
  }

  async function vote(id) {
    const it = R?.ballot.find((i) => i.id === id);
    if (!it || busy.has(id)) return;
    if (!it.mine && left() <= 0) {
      // A 4th: the line on top says what to do, and shakes a little.
      nudge = true;
      render();
      const s = el.querySelector('.rm-status');
      s?.classList.add('shake');
      // On the board the line is under the rows: a long ballot can have it below the window.
      s?.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      clearTimeout(vote.t);
      vote.t = setTimeout(() => {
        nudge = false;
        if (shown) render();
      }, 2600);
      return;
    }
    nudge = false;
    busy.add(id);
    const add = !it.mine;
    // At once on screen; the answer brings the counts (and puts it right if it failed).
    it.mine = add;
    render();
    badge();
    if (add) window.Sfx?.play('accept', true);
    const was = R.revealed;
    const r = await api(add ? 'POST' : 'DELETE', `v1/roadmap/${id}/vote`, add ? {} : undefined);
    busy.delete(id);
    if (!r || r.error) {
      say(r?.error === 'closed' ? 'that one just left the vote' : "couldn't save your vote · try again");
      it.mine = !add; // as it was, even if the Roadmap can't be reached either
      render();
      badge();
      return load();
    }
    R = r;
    celebrate = !was && R.revealed;
    render();
    badge();
  }

  // ---------- Build: the board ----------
  // Where a task's code lives: "Open the code" and the pull request links.
  const REPO = 'https://github.com/orbiterm/orbiterm';
  const ICON = {
    check: '<svg class="bld-i" viewBox="0 0 16 16"><path d="M3.2 8.5 6.5 11.6 12.8 4.8"/></svg>',
    x: '<svg class="bld-i" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
    copy: '<svg class="bld-i" viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg>',
    bell: '<svg class="bld-i" viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 21h4"/></svg>',
    lock: '<svg class="bld-i" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
    info: '<svg class="bld-i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.01"/></svg>',
    gh: '<svg class="bld-i" viewBox="0 0 24 24" style="fill:currentColor;stroke:none"><path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.57.11.78-.25.78-.55v-2.1c-3.2.7-3.88-1.36-3.88-1.36-.52-1.33-1.28-1.68-1.28-1.68-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.71 1.26 3.37.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.47.11-3.06 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.78 0c2.21-1.49 3.18-1.18 3.18-1.18.63 1.59.23 2.77.11 3.06.74.8 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.26 5.68.42.36.79 1.07.79 2.16v3.2c0 .31.21.67.79.55A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/></svg>',
  };
  // A status icon fills up as a task moves right, so the shape says where it is and not only the colour does.
  const ST = {
    vote: '<svg class="bld-st" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5.2 9.2 8 6.4l2.8 2.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    open: '<svg class="bld-st" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.6 2"/></svg>',
    build: '<svg class="bld-st" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 3.5a4.5 4.5 0 0 1 0 9z" fill="currentColor"/></svg>',
    review: '<svg class="bld-st" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 3.5a4.5 4.5 0 1 1-4.5 4.5H8z" fill="currentColor"/></svg>',
    shipped: '<svg class="bld-st" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M5 8.3 7.1 10.4 11 5.9" fill="none" style="stroke: rgb(var(--panel-rgb))" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };
  // Health of a task, as Linear's project updates: a shape and a word each, so the colour never carries it alone.
  const HP = {
    on_track: { word: 'Going well', icon: '<svg class="bld-hi" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5.2 8.4 7.2 10.4 10.9 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
    at_risk: { word: 'Slower than planned', icon: '<svg class="bld-hi" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2 14.2 13H1.8z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.3v3.2M8 11.2v.01" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>' },
    off_track: { word: 'Stuck', icon: '<svg class="bld-hi" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2" width="12" height="12" rx="3" fill="currentColor"/><path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" fill="none" style="stroke: rgb(var(--panel-rgb))" stroke-width="1.6" stroke-linecap="round"/></svg>' },
  };
  // Only the three known statuses ever reach the page (as a word, an icon, an attribute).
  const hk = (k) => (Object.keys(HP).includes(k) ? k : 'on_track');
  const hp = (k) => HP[hk(k)];
  const ago = (iso) => {
    const t = new Date(iso);
    const m = Math.round((Date.now() - +t) / 60000);
    if (Number.isNaN(m)) return '';
    if (m < 1) return 'just now';
    if (m < 60) return `${m}m ago`;
    if (m < 1440) return `${Math.floor(m / 60)}h ago`;
    if (m < 14400) return `${Math.floor(m / 1440)}d ago`;
    return day(iso);
  };
  const full = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(+d) ? '' : d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  };
  const STW = { open: 'Open', build: 'Building', review: 'In review', shipped: 'Shipped' };
  const SIZE = ['', 'Small', 'Medium', 'Large'];
  const TAKES = ['', 'about an evening', 'about a weekend', 'a week or more'];
  const ON = { both: 'Mac + Windows', mac: 'Mac', windows: 'Windows' };
  const days = (size) => (size === 3 ? 14 : 7);
  const av = (n, s) => `<span class="bld-av${n === 'you' ? ' you' : ''}"${s ? ` style="--s:${s}px"` : ''} aria-hidden="true">${n === 'you' ? 'Y' : esc(String(n || '?')[0].toUpperCase())}</span>`;
  const nobody = (s) => `<span class="bld-nobody"${s ? ` style="--s:${s}px"` : ''} aria-hidden="true"></span>`;
  const whoName = (it) => (it.team ? 'Atalay' : it.by?.name || 'Someone');
  const prLink = (it) => it.prUrl || (it.pr ? `${REPO}/pull/${it.pr}` : REPO);

  const all = () => (B ? [...B.open, ...B.building, ...B.review, ...B.shipped] : []);
  const find = (id) => all().find((i) => i.id === id);
  const kindOf = (it) => (B.open.includes(it) ? 'open' : B.building.includes(it) ? 'build' : B.review.includes(it) ? 'review' : 'shipped');
  const limited = () => !!B && !B.me?.merges && (!!B.me?.task || B.me?.request != null);
  const doneKey = (id) => `build.done.${id}`;
  const ticked = (id) => {
    try {
      return JSON.parse(stored(doneKey(id), '[]'));
    } catch {
      return [];
    }
  };

  async function loadBuild(force) {
    const r = await api('GET', 'v1/build');
    buildGone = r?.error === 'Not Found';
    const was = buildFailed;
    buildFailed = !r || !!r.error;
    if (!buildFailed) {
      const j = JSON.stringify(r);
      if (j !== lastB || force) {
        lastB = j;
        B = r;
        track();
        if (shown) render();
        agoSeen = agoNow();
        // A new update on the task whose sheet is open (someone else's, or from another window), or the task just
        // moved into Building under an open sheet.
        const open = shown && sel && find(sel);
        if (open && (B.building.includes(open) || B.review.includes(open))) loadUpdates(sel, true);
        return;
      }
      // Nothing new, but "2m ago" has become "3m ago": the times are drawn again.
      if (shown && agoNow() !== agoSeen) {
        agoSeen = agoNow();
        render();
        paintUpdates();
        return;
      }
    }
    if (shown && (was !== buildFailed || buildGone)) render();
  }
  const agoNow = () => [...(B ? [...B.building, ...B.review] : []).map((i) => i.lastUpdate?.at), ...(UP.list || []).map((u) => u.at)].map((a) => (a ? ago(a) : '')).join('|');

  // Your task is remembered while you have one; when it turns up merged, its reward shows once.
  function track() {
    const mine = B.me?.task?.id;
    if (mine) store('build.task', String(mine));
    const id = Number(stored('build.task', '0'));
    const done = stored('build.rewarded', '').split(',');
    const hit = B.shipped.find((s) => s.mine || (id && s.id === id));
    if (hit && !done.includes(String(hit.id))) reward = hit.id;
  }

  function closeReward() {
    const id = reward;
    reward = 0;
    store('build.rewarded', [...stored('build.rewarded', '').split(',').filter(Boolean), String(id)].slice(-50).join(','));
    if (Number(stored('build.task', '0')) === id) store('build.task', '0');
    paintLayer();
  }

  // One quiet line on a card: when it was last updated, or the word if it's slower than planned or stuck.
  function upLine(it) {
    const u = it.lastUpdate;
    if (!u) return '';
    const k = hk(u.status);
    const warn = k !== 'on_track';
    return `<span class="bld-up${warn ? ' warn' : ''}" data-h="${k}">${warn ? `${HP[k].icon}${HP[k].word} · ` : 'Updated '}${esc(ago(u.at))}</span>`;
  }

  // One card: the title, a line of facts, and the person slot every card has.
  function cardHTML(it, kind) {
    const you = !!it.mine;
    let m;
    let who;
    if (kind === 'open') {
      m = `${SIZE[it.size]} · ${it.votes} want it`;
      const others = Math.max(0, (it.asks || 0) - 1);
      who = it.locked
        ? `${ICON.lock}After your first merge`
        : it.asked
          ? `${av('you')}<b>You asked</b>· ${others ? `${others} ${others === 1 ? 'other' : 'others'} too · ` : ''}waiting`
          : `${nobody()}Nobody yet${it.asks ? ` · ${it.asks} asked` : ''}${it.first ? '<span class="bld-tag">Good first task</span>' : ''}`;
    } else if (kind === 'build') {
      m = it.team ? 'Orbiterm team' : it.day > 0 ? `Day ${it.day} of ${it.days}` : 'Picked today';
      who = you ? `${av('you')}<b>You</b>` : `${av(whoName(it))}<b>${esc(whoName(it))}</b>`;
    } else if (kind === 'review') {
      m = `Pull request #${it.pr}`;
      who = you ? `${av('you')}<b>You</b>` : `${av(whoName(it))}<b>${esc(whoName(it))}</b>`;
    } else {
      m = it.version ? `Shipped in ${it.version}` : it.team ? 'Ships in next update' : 'Merged · ships in next update';
      who = `${av(whoName(it))}<b>${esc(whoName(it))}</b>`;
    }
    return (
      `<button type="button" class="bld-card${you ? ' you' : ''}${kind === 'open' && it.locked ? ' locked' : ''}" data-sel="${it.id}">` +
      `<span class="bld-t">${esc(it.title)}</span><span class="bld-m">${m}</span>${kind === 'build' || kind === 'review' ? upLine(it) : ''}<span class="bld-who">${who}</span></button>`
    );
  }

  function columnHTML(key, line, items, count, empty = '', after = '') {
    return (
      `<section class="bld-col" data-s="${key}" aria-label="${STW[key]}"><div class="bld-col-h"><h3>${ST[key]}${STW[key]}<span>${count}</span></h3><p>${line}</p></div>` +
      `<div class="bld-stack">${items.length ? items.map((i) => cardHTML(i, key)).join('') : empty}</div>${after}</section>`
    );
  }

  // Your task, above the board: the code to paste in your pull request's title, and where the code is.
  function mineHTML(it) {
    const t = B.me.task;
    const left = Math.max(0, t.days - t.day);
    const late = left <= 2;
    return (
      '<div class="bld-mine" aria-label="Your task">' +
      (t.day <= 1 ? `<p class="bld-yours">${ICON.check}Atalay said yes. It's yours, go build it.</p>` : '') +
      `<div><p class="bld-lbl">Your task · TASK-${it.id}</p><h2><button type="button" data-sel="${it.id}">${esc(it.title)}</button></h2>` +
      (late ? '' : `<p class="bld-when">Open a pull request by <b>${esc(day(t.dueAt))}</b>, ${plural(left, 'day', 'days')} left.</p>`) +
      '</div>' +
      `<div class="bld-acts"><button class="bld-btn" type="button" data-act="compose">Post an update</button><button class="bld-btn" type="button" data-act="copy" data-text="TASK-${it.id}" title="Paste it in your pull request title">${ICON.copy}Copy <span class="bld-code">TASK-${it.id}</span></button>` +
      `<a class="bld-btn${late ? '' : ' primary'}" href="${REPO}" target="_blank" rel="noopener noreferrer">${ICON.gh}Open the code</a></div>` +
      (late
        ? `<div class="bld-nudge"><span><b>${plural(left, 'day', 'days')} left</b> to open a pull request.${t.extended ? '' : ' Need more time? You can add 7 days, once.'}</span><div>` +
          (t.extended ? '' : '<button class="bld-btn primary" type="button" data-act="extend">Add 7 days</button>') +
          '<button class="bld-btn plain" type="button" data-act="back">Give it back</button></div></div>'
        : '') +
      '</div>'
    );
  }

  function boardHTML() {
    const t = B.me?.task;
    const mineItem = t && B.building.find((i) => i.id === t.id);
    const openLine = t && !B.me.merges
      ? `<span class="bld-limit">You can ask for another after TASK-${t.id} is merged.</span>`
      : B.me?.request != null
        ? `<span class="bld-limit">You asked for TASK-${B.me.request}. Waiting for Atalay.</span>`
        : 'Nobody is on these yet. Ask for one.';
    const building = [...B.building].sort((a, b) => !!b.mine - !!a.mine || !!a.team - !!b.team);
    const total = B.shippedTotal ?? B.shipped.length;
    const made = R ? madeHTML() : '';
    return (
      '<div class="bld-wrap">' +
      '<div class="vb-head"><div><h1>Build Orbiterm with us</h1><p>You vote for what comes next. People like you build it. It ships with their name on it.</p></div>' +
      `<div class="vb-side">${peopleHTML()}<a class="vb-code" href="${REPO}" target="_blank" rel="noopener noreferrer">${ICON.gh}Code on GitHub</a></div></div>` +
      (mineItem ? mineHTML(mineItem) : '') +
      '<div class="bld-board">' +
      voteColHTML() +
      columnHTML('open', openLine, B.open, B.open.length, '<div class="bld-empty">Nothing open right now.<small>New tasks open after each vote.</small><button class="bld-btn" type="button" data-jump="vote">Vote on what\'s next</button></div>') +
      columnHTML('build', 'Someone is on it right now.', building, B.building.length, '<div class="bld-empty">Nobody is building right now.</div>') +
      columnHTML('review', 'Built. Waiting for a review.', B.review, B.review.length) +
      columnHTML('shipped', 'Merged. Out now, or in the next update.', B.shipped, total, '', total > B.shipped.length && !B.shipped.some((x) => x.team) ? `<a class="bld-btn plain more" href="${REPO}/pulls?q=is%3Apr+is%3Amerged" target="_blank" rel="noopener noreferrer">Show all ${total}</a>` : '') +
      `</div>${made ? `<div class="vb-made">${made}</div>` : ''}</div>`
    );
  }

  // ---------- the sheet: one task in full, as grouped rows ----------
  function openSheet(it) {
    const me = B.me || {};
    const asks = it.asks || 0;
    const busy2 = limited();
    let small;
    if (it.asked) small = 'You asked for it. Atalay picks who builds it.';
    else if (busy2 && me.task) small = `Free. You can ask for it once TASK-${me.task.id} is merged.`;
    else if (it.locked) small = 'It opens to you after your first merge.';
    else small = asks ? `${plural(asks, 'person', 'people')} asked so far. It can still be yours.` : 'It can be yours.';
    let inner =
      `<div class="bld-person">${nobody()}<div><b>Nobody is building this yet</b><small>${small}</small></div></div>` +
      `<h4>Details</h4><dl class="bld-group"><div><dt>Size</dt><dd>${SIZE[it.size]}, ${TAKES[it.size]}</dd></div><div><dt>Works on</dt><dd>${ON[it.platform] || ON.both}</dd></div>` +
      `<div><dt>Time to open a pull request</dt><dd>${days(it.size)} days</dd></div><div><dt>When it's merged</dt><dd>Merge Shark badge</dd></div>` +
      `<div><dt>Wanted by</dt><dd>${plural(it.votes, 'person', 'people')}</dd></div>` +
      `${it.idea ? `<div><dt>Idea by</dt><dd>${av(it.idea.name)}${esc(handle(it.idea))}</dd></div>` : ''}</dl>` +
      (it.done?.length ? `<h4>Done when</h4><ul class="bld-group">${it.done.map((d) => `<li class="bul">${esc(d)}</li>`).join('')}</ul>` : '') +
      (it.start ? `<h4>Start here</h4><pre class="bld-paths">${esc(it.start)}</pre>` : '');
    let foot;
    if (it.asked) {
      foot =
        `<p class="bld-note">${ICON.info}<span><b>Waiting for Atalay.</b> He picks who builds it, usually within a day. You get a notification either way.</span></p>` +
        `<div class="bld-split"><button class="bld-btn plain" type="button" data-act="unask"${working ? ' disabled' : ''}>Cancel my request</button><button class="bld-btn" type="button" data-close>OK</button></div>`;
    } else if (busy2 && me.request != null) {
      foot = `<button class="bld-btn big" type="button" data-sel="${me.request}">See my request</button><p class="bld-hint">One request at a time.</p>`;
    } else if (busy2 && me.task) {
      foot = `<button class="bld-btn big" type="button" data-sel="${me.task.id}">Go to my task</button><p class="bld-hint">One task at a time until your first merge.</p>`;
    } else if (it.locked) {
      foot = `<p class="bld-note">${ICON.lock}<span><b>Large tasks open after your first merged task.</b> Start with a small or medium one.</span></p><button class="bld-btn big" type="button" data-close>See the other tasks</button>`;
    } else if (it.barred) {
      foot = `<p class="bld-note">${ICON.info}<span><b>Your time on this one ran out.</b> Pick another task.</span></p><button class="bld-btn big" type="button" data-close>See the other tasks</button>`;
    } else if (!me.github) {
      foot = `<button class="bld-btn primary big" type="button" data-act="connect">${ICON.gh}Connect GitHub to ask for this</button><p class="bld-hint">Your pull request is matched to you by your GitHub account. It takes a few seconds.</p>`;
    } else {
      foot = `<button class="bld-btn primary big" type="button" data-act="ask"${working ? ' disabled' : ''}>Ask to build this</button><p class="bld-hint">Atalay picks who builds it, usually within a day. If it's you, you get <b>${days(it.size)} days</b> to open a pull request.</p>`;
    }
    return { inner, foot };
  }

  function mineSheet(it, ups) {
    const t = B.me.task || {};
    const on = ticked(it.id);
    const inner =
      ups +
      (it.done?.length ? `<h4>Done when</h4><ul class="bld-group">${it.done.map((d, k) => `<li><label><input type="checkbox" data-tick="${k}"${on.includes(k) ? ' checked' : ''}><i class="box"></i><span>${esc(d)}</span></label></li>`).join('')}</ul>` : '') +
      (it.start ? `<h4>Start here</h4><pre class="bld-paths">${esc(it.start)}</pre>` : '') +
      `<h4>How to send it</h4><ol class="bld-how"><li>Fork the repo and make a branch: <code>task-${it.id}</code></li><li>Build it and run the app to see it work.</li><li>Open a pull request with this title. A draft is fine.</li></ol>` +
      `<div class="bld-copyrow"><span>TASK-${it.id}: ${esc(it.title)}</span><button class="bld-btn" type="button" data-act="copy" data-text="${esc(`TASK-${it.id}: ${it.title}`)}">${ICON.copy}Copy</button></div>`;
    const foot = `<div class="bld-split"><button class="bld-btn plain" type="button" data-act="back"${working ? ' disabled' : ''}>${sureBack ? 'Tap again to give it back' : 'Give it back'}</button><a class="bld-btn primary" href="${REPO}" target="_blank" rel="noopener noreferrer">${ICON.gh}Open the code</a></div>`;
    void t;
    return { inner, foot };
  }

  function otherSheet(it, kind, ups = '') {
    const nm = whoName(it);
    if (it.team && kind === 'shipped') {
      return {
        inner:
          `<div class="bld-person">${av('Atalay', 36)}<div><b>Atalay</b><small>The Orbiterm team built this. ${it.version ? `It shipped in ${esc(it.version)}.` : 'It ships in the next update.'}</small></div></div>` +
          `<h4>Details</h4><dl class="bld-group"><div><dt>${it.version ? 'Shipped in' : 'Ships in'}</dt><dd>${esc(it.version || 'The next update')}</dd></div></dl>`,
        foot: '',
      };
    }
    if (it.team) {
      return {
        inner: `<div class="bld-person">${av('Atalay', 36)}<div><b>Atalay</b><small>The Orbiterm team is building this one.</small></div></div>`,
        foot: `<button class="bld-btn big" type="button" data-act="follow"${working ? ' disabled' : ''}>${ICON.bell}${it.following ? 'Following · tap to stop' : 'Follow this task'}</button><p class="bld-hint">We'll tell you when it ships.</p>`,
      };
    }
    if (kind === 'shipped') {
      const by = it.by ? handle(it.by) : 'Someone';
      return {
        inner:
          `<div class="bld-person">${av(nm, 36)}<div><b>${esc(by)}</b><small>Built this. ${it.version ? `It shipped in ${esc(it.version)}.` : 'It ships in the next update.'}</small></div></div>` +
          `<h4>Details</h4><dl class="bld-group"><div><dt>${it.version ? 'Shipped in' : 'Ships in'}</dt><dd>${esc(it.version || 'The next update')}</dd></div><div><dt>Pull request</dt><dd>#${it.pr}</dd></div></dl>`,
        foot: `<a class="bld-btn big" href="${prLink(it)}" target="_blank" rel="noopener noreferrer">${ICON.gh}See the pull request</a>`,
      };
    }
    const at = kind === 'build' ? 1 : 2;
    const note = [day(it.grantedAt), kind === 'build' ? `pull request by ${day(it.dueAt)}` : day(it.prAt), it.pr ? `pull request #${it.pr}` : '', ''];
    const merged = it.by?.merges;
    const inner =
      `<div class="bld-person">${av(nm, 36)}<div><b>${esc(it.by ? handle(it.by) : 'Someone')}</b><small>${merged ? `${plural(merged, 'task', 'tasks')} merged before` : 'First task'}</small></div></div>` +
      ups +
      `<h4>Progress</h4><ol class="bld-group">${['Picked', 'Building', 'In review', 'Shipped']
        .map((w, k) => `<li class="step ${k < at ? 'done' : k === at ? 'now' : ''}"><i>${k < at ? ICON.check : ''}</i>${w}<small>${k <= at ? esc(note[k]) : ''}</small></li>`)
        .join('')}</ol>` +
      `<h4>Details</h4><dl class="bld-group"><div><dt>Size</dt><dd>${SIZE[it.size]}</dd></div><div><dt>Wanted by</dt><dd>${plural(it.votes, 'person', 'people')}</dd></div></dl>`;
    const hint = kind === 'build' ? `We'll tell you if ${esc(nm)} gives it back, so you can pick it, and when it ships.` : "We'll tell you when it ships.";
    return {
      inner,
      foot: `<button class="bld-btn big" type="button" data-act="follow"${working ? ' disabled' : ''}>${ICON.bell}${it.following ? 'Following · tap to stop' : 'Follow this task'}</button><p class="bld-hint">${hint}</p>`,
    };
  }

  // ---------- updates: the person building posts how it goes (the API's build.ts, build_updates) ----------
  // The sheet's HTML holds only the frame of this (the composer, an empty list): the list and the draft are put in after
  // it's drawn, so a redraw of the sheet never costs a half-typed update.
  const MAX = 1000;
  const SEG = ['on_track', 'at_risk', 'off_track'];
  const draftKey = (id) => `build.draft.${id}`;
  function draftOf(id) {
    if (!drafts[id]) {
      let d = null;
      try {
        d = JSON.parse(stored(draftKey(id), 'null'));
      } catch {}
      drafts[id] = { text: typeof d?.text === 'string' ? d.text.slice(0, MAX) : '', status: hk(d?.status) };
    }
    return drafts[id];
  }
  function saveDraft(id) {
    const d = drafts[id];
    if (d && (d.text || d.status !== 'on_track')) return store(draftKey(id), JSON.stringify(d));
    try {
      localStorage.removeItem(draftKey(id));
    } catch {}
  }

  function updatesHTML(it) {
    const mine = !!it.mine;
    const seg = SEG.map((k) => `<button type="button" class="bld-segb" role="radio" aria-checked="false" data-ust="${k}" data-h="${k}">${hp(k).icon}${hp(k).word}</button>`).join('');
    return (
      '<h4 id="bld-ups-h">Updates</h4>' +
      (mine
        ? `<div class="bld-compose"><textarea class="bld-ta" maxlength="${MAX}" rows="3" placeholder="What did you get done? What's next?" aria-label="Your update" aria-describedby="bld-count"></textarea>` +
          `<div class="bld-seg" role="radiogroup" aria-label="How is it going?">${seg}</div>` +
          '<div class="bld-comp-row"><span class="bld-count" id="bld-count"></span><button class="bld-btn primary" type="button" data-act="post-update">Post update</button></div></div>'
        : '') +
      // The list isn't live (a poll draws it again, and it would be read out in full each time): what happens is said
      // once, in the line under it, inside the dialog (VoiceOver reads nothing outside an aria-modal one, the toast included).
      '<div class="bld-ups-list" role="region" aria-labelledby="bld-ups-h"></div><p class="bld-sr" role="status" aria-live="polite"></p>'
    );
  }

  // For a screen reader: a word on what just happened (posted, deleted, couldn't), said once.
  function announce(msg) {
    const s = el?.querySelector('.bld-sheet .bld-sr');
    if (!s) return;
    s.textContent = '';
    setTimeout(() => s.isConnected && (s.textContent = msg), 60);
  }

  function upItem(u) {
    const id = Number(u.id);
    const k = hk(u.status);
    const del = u.mine
      ? `<button type="button" class="bld-udel${sureDel === id ? ' sure' : ''}" data-act="del-update" data-uid="${id}"${deleting === id ? ' aria-disabled="true"' : ''}>${deleting === id ? 'Deleting…' : sureDel === id ? 'Tap again to delete' : 'Delete'}</button>`
      : '';
    return (
      `<li class="bld-upd" data-uid="${id}"><div class="bld-upd-h"><span class="bld-hp" data-h="${k}">${HP[k].icon}${HP[k].word}</span>` +
      `<b>${esc(u.by ? handle(u.by) : 'Someone')}</b><time title="${esc(full(u.at))}" datetime="${esc(u.at)}">${esc(ago(u.at))}</time>${del}</div>` +
      `<p>${esc(u.body)}</p></li>`
    );
  }

  // The list alone: its own redraw, with the delete button's focus kept (and, if that button is gone, the focus stays
  // in the sheet rather than falling out of the dialog).
  function paintUpdates() {
    const box = el?.querySelector('.bld-ups-list');
    if (!box) return;
    const f = document.activeElement;
    const had = !!f && box.contains(f);
    const keep = had ? f.dataset?.uid : null;
    if (UP.id !== sel || UP.state === 'loading') box.innerHTML = '<p class="bld-ups-empty">Loading updates…</p>';
    else if (UP.state === 'failed') box.innerHTML = '<p class="bld-ups-empty">Couldn\'t load the updates. <button type="button" class="bld-udel" data-act="ups-retry">Try again</button></p>';
    else if (!UP.list.length) box.innerHTML = '<p class="bld-ups-empty">No updates yet.</p>';
    else box.innerHTML = `<ol class="bld-ups">${UP.list.map(upItem).join('')}</ol>`;
    if (keep) box.querySelector(`[data-uid="${CSS.escape(keep)}"][data-act]`)?.focus({ preventScroll: true });
    if (had && !box.contains(document.activeElement)) el.querySelector('.bld-sheet')?.focus({ preventScroll: true });
  }

  // `quiet`: the list on screen stays while the new one comes (a poll, a sheet opened again); without one yet, it loads.
  async function loadUpdates(id, quiet) {
    if (!quiet || UP.id !== id || !UP.list) UP = { id, list: null, state: 'loading' };
    paintUpdates();
    const n = ++upSeq;
    const r = await api('GET', `v1/build/${id}/updates`);
    // Another sheet, a closed one, or a newer request (a sheet closed and opened again, a post): this answer is old.
    if (n !== upSeq || sel !== id) return;
    if (!r || r.error || !Array.isArray(r.updates)) {
      if (!UP.list) UP = { id, list: null, state: 'failed' };
    } else UP = { id, list: r.updates, state: 'ok' };
    paintUpdates();
  }

  // The composer's draft goes back in after a draw: the text, the status, the counter and, if it had the cursor, the cursor.
  function paintComposer(focus, caret) {
    const c = el?.querySelector('.bld-compose');
    if (!c) return;
    const d = draftOf(sel);
    const ta = c.querySelector('.bld-ta');
    if (ta.value !== d.text) ta.value = d.text;
    // While it posts the text can't change: what was sent is what gets cleared.
    ta.readOnly = posting;
    c.querySelectorAll('[data-ust]').forEach((b) => {
      const on = b.dataset.ust === d.status;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    const n = d.text.length;
    c.querySelector('.bld-count').textContent = n >= MAX - 100 ? `${n}/${MAX}` : '';
    c.querySelector('.bld-count').classList.toggle('full', n >= MAX);
    const b = c.querySelector('[data-act=post-update]');
    b.disabled = posting || !d.text.trim();
    b.textContent = posting ? 'Posting…' : 'Post update';
    if (focus) {
      ta.focus({ preventScroll: !focusCompose });
      if (caret) ta.setSelectionRange(caret[0], caret[1], caret[2]);
      else ta.setSelectionRange(ta.value.length, ta.value.length);
    }
  }

  const UP_ERR = {
    too_many: 'You can post 5 updates a day on a task',
    not_builder: 'Only the person building this can post updates',
    merged: 'This task is already merged',
    not_found: "This task isn't there anymore",
    offline: "You're offline · try again",
  };
  const upErr = (r, fail) => {
    if (r?.error !== 'feedback_banned') return UP_ERR[r?.error] || fail;
    const until = r.until && day(r.until);
    return until ? `You can't post updates until ${until}` : "You can't post updates right now";
  };

  async function postUpdate() {
    const id = sel;
    if (!id || posting) return;
    const d = draftOf(id);
    const text = d.text.trim();
    if (!text) return;
    posting = true;
    paintComposer(false);
    const r = await api('POST', `v1/build/${id}/updates`, { status: d.status, body: text });
    posting = false;
    if (!r || r.error || !r.update) {
      const msg = upErr(r, "Couldn't post your update · try again");
      say(msg);
      if (sel === id) announce(msg);
      return paintComposer(false);
    }
    drafts[id] = { text: '', status: 'on_track' };
    saveDraft(id);
    const it = find(id);
    if (it) {
      it.lastUpdate = { status: r.update.status, body: r.update.body, at: r.update.at };
      it.updates = (it.updates || 0) + 1;
    }
    if (UP.id === id && UP.list) UP = { id, list: [r.update, ...UP.list.filter((x) => x.id !== r.update.id)], state: 'ok' };
    say('Update posted');
    if (sel === id) {
      // From the button (now off, as the field is empty): the cursor goes back to the field, for the next one.
      const f = document.activeElement;
      paintUpdates();
      paintComposer(!f || f === document.body || f.dataset?.act === 'post-update');
      announce('Update posted');
      // A list asked for before the post may come back without it: the server's list again.
      loadUpdates(id, true);
    }
    if (shown) render();
  }

  async function deleteUpdate(uid) {
    if (!uid || deleting) return;
    if (sureDel !== uid) {
      sureDel = uid;
      paintUpdates();
      clearTimeout(deleteUpdate.t);
      deleteUpdate.t = setTimeout(() => {
        sureDel = 0;
        paintUpdates();
      }, 3500);
      return;
    }
    clearTimeout(deleteUpdate.t);
    sureDel = 0;
    deleting = uid;
    paintUpdates();
    const id = sel;
    const r = await api('DELETE', `v1/build/${id}/updates/${uid}`);
    deleting = 0;
    // not_found: it was gone already (deleted from another window), which is what was asked.
    if (!r || (r.error && r.error !== 'not_found')) {
      const msg = upErr(r, "Couldn't delete it · try again");
      say(msg);
      if (sel === id) announce(msg);
      return paintUpdates();
    }
    if (UP.id === id && UP.list) UP = { id, list: UP.list.filter((x) => Number(x.id) !== uid), state: 'ok' };
    paintUpdates();
    say('Update deleted');
    if (sel === id) announce('Update deleted');
    loadBuild(true);
  }

  function sheetHTML() {
    const it = find(sel);
    if (!it) return '';
    const kind = kindOf(it);
    const stw = `<span class="bld-stw" data-s="${kind}">${ST[kind]}${STW[kind]}</span>`;
    const code = kind === 'shipped' ? '' : `<span class="bld-code">TASK-${it.id}</span><span>·</span>`;
    const top = `${code}${stw}${it.mine ? '<span>· yours</span>' : ''}`;
    const ups = kind === 'build' || kind === 'review' ? updatesHTML(it) : '';
    const { inner, foot } = it.mine && kind !== 'shipped' ? (kind === 'build' ? mineSheet(it, ups) : otherSheet(it, kind, ups)) : kind === 'open' ? openSheet(it) : otherSheet(it, kind, ups);
    const head = `<h2>${esc(it.title)}</h2>${it.why ? `<p class="bld-why">${esc(it.why)}</p>` : ''}`;
    return (
      `<div class="bld-scrim" data-close><div class="bld-sheet" role="dialog" aria-modal="true" aria-label="${esc(it.title)}" tabindex="-1"><div class="bld-sh-top">${top}<button class="bld-x" type="button" data-close aria-label="Close">${ICON.x}</button></div>` +
      `<div class="bld-sh-in">${head}${inner}</div>${foot ? `<div class="bld-foot">${foot}</div>` : ''}</div></div>`
    );
  }

  // The one loud moment: your task is merged.
  function rewardHTML() {
    const it = find(reward);
    if (!it) return '';
    const merges = B.me?.merges || 1;
    const tier = merges >= 25 ? 4 : merges >= 10 ? 3 : merges >= 3 ? 2 : 1;
    const metal = ['', 'bronze', 'silver', 'gold', 'diamond'][tier];
    return (
      '<div class="bld-scrim"><div class="bld-reward" role="dialog" aria-label="Your task was merged"><canvas class="bld-fire" aria-hidden="true"></canvas>' +
      `<p class="bld-lbl">Merged · TASK-${it.id}</p><h2>${esc(it.title)}</h2>` +
      `<span class="bld-shark">${window.BadgeArt ? BadgeArt.svg('shark', tier, 96) : ''}</span>` +
      `<div class="bld-badge-name">Merge Shark · ${metal}</div>` +
      '<p>The badge is yours. It ships to everyone in the next update, with your name on it.</p>' +
      `<div class="bld-acts"><a class="bld-btn" href="${prLink(it)}" target="_blank" rel="noopener noreferrer">See it on GitHub</a><button class="bld-btn primary" type="button" data-close>Nice!</button></div></div></div>`
    );
  }

  // The sheet and the reward sit over the panel, outside the page that scrolls.
  function paintLayer() {
    const layer = el?.querySelector('.bld-layer');
    if (!layer) return;
    const html = B && !buildGone ? (reward ? rewardHTML() : sel ? sheetHTML() : '') : '';
    if (html === layerHTML) return;
    layerHTML = html;
    // A sheet drawn again over itself keeps its scroll, what's being typed (and the field's size) and where the focus was.
    const was = layer.querySelector('.bld-sh-in');
    const same = !!was && paintedSel === sel && !reward;
    const keepTop = same ? was.scrollTop : 0;
    const f = same && layer.contains(document.activeElement) ? document.activeElement : null;
    const ta = f?.classList.contains('bld-ta') ? f : null;
    const caret = ta ? [ta.selectionStart, ta.selectionEnd, ta.selectionDirection] : null;
    const oldTa = same ? layer.querySelector('.bld-ta') : null;
    const taBox = oldTa && { h: oldTa.style.height, top: oldTa.scrollTop };
    const focusQ = f && !ta ? focusSel(f) : null;
    stopFire();
    stopFire = () => {};
    // Over a sheet that is already open, a new one doesn't animate in again.
    layer.innerHTML = layer.firstChild && html ? html.replace('class="bld-scrim"', 'class="bld-scrim still"') : html;
    if (!html) return;
    const c = layer.querySelector('canvas.bld-fire');
    if (c && window.Fire && !matchMedia('(prefers-reduced-motion: reduce)').matches) stopFire = Fire.burn(c, { reach: [80, 0, 0], scale: 10, life: 2000, look: 'orange' });
    paintedSel = reward ? 0 : sel;
    const sheet = layer.querySelector('.bld-sheet');
    if (sheet && !reward) {
      paintUpdates();
      const nta = layer.querySelector('.bld-ta');
      if (nta && taBox) nta.style.height = taBox.h;
      paintComposer(!!ta || focusCompose, caret);
      if (nta && taBox) nta.scrollTop = taBox.top;
      layer.querySelector('.bld-sh-in').scrollTop = keepTop;
      if (focusCompose && nta) nta.scrollIntoView({ block: 'nearest' });
      if (!layer.querySelector('.bld-ta:focus')) {
        const back = focusQ && layer.querySelector(focusQ);
        if (back && !back.disabled) back.focus({ preventScroll: true });
        else sheet.focus({ preventScroll: true });
      }
    } else sheet?.focus({ preventScroll: true });
    focusCompose = false;
  }
  // The same control in the sheet drawn again: by what it does (its data-*), the close button by its class.
  function focusSel(n) {
    if (n.classList.contains('bld-x')) return '.bld-x';
    const q = ['act', 'ust', 'tick', 'uid', 'sel', 'text']
      .filter((k) => n.dataset?.[k] != null)
      .map((k) => `[data-${k}="${CSS.escape(n.dataset[k])}"]`)
      .join('');
    return q ? n.tagName.toLowerCase() + q : null;
  }

  function pick(id) {
    const was = sel;
    sel = id;
    sureBack = false;
    sureDel = 0;
    paintLayer();
    // Every time a sheet opens (the same one too): what it shows stays while the newest comes, and one that failed or
    // was closed before its answer came loads again.
    const it = id && B ? find(id) : null;
    if (it && (B.building.includes(it) || B.review.includes(it))) loadUpdates(id, true);
    // A sheet closed: the focus goes back to its card (the board may have been drawn again since it opened).
    if (!id && was) el.querySelector(`.rm-body [data-sel="${was}"]`)?.focus({ preventScroll: true });
  }

  // A press on the people box (or "Vote on what's next"): the column comes into view and says it's the one.
  function jump(key) {
    const col = el?.querySelector(`.bld-col[data-s=${key}]`);
    if (!col) return;
    col.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest', inline: 'nearest' });
    (col.querySelector('.bld-card, .rm-opt') || col).focus?.({ preventScroll: true });
    col.classList.remove('flash');
    void col.offsetWidth;
    col.classList.add('flash');
    setTimeout(() => col.classList.remove('flash'), 1400);
  }

  const ASK_ERR = {
    no_github: 'connect GitHub first',
    busy: 'you already have a task or a request',
    locked: 'that one opens after your first merge',
    barred: 'your time on that task ran out',
    taken: 'someone just took that one',
  };

  // A button of the sheet: one request, then the board as the server has it now.
  async function call(method, path, fail, ok) {
    if (working) return;
    working = true;
    layerHTML = null;
    paintLayer();
    const r = await api(method, path, method === 'POST' ? {} : undefined);
    working = false;
    if (!r || r.error) say(ASK_ERR[r?.error] || fail);
    else if (ok) say(ok);
    await loadBuild(true);
    layerHTML = null;
    paintLayer();
  }

  function connectGithub() {
    if (!window.Account?.github) return say("GitHub sign-in isn't available");
    window.Account.github();
    // The sign-in finishes in the browser: the board looks again until the account has GitHub.
    clearInterval(ghTimer);
    const until = Date.now() + 10 * 60_000;
    ghTimer = setInterval(async () => {
      if (Date.now() > until || !shown) return clearInterval(ghTimer);
      await loadBuild();
      if (B?.me?.github) {
        clearInterval(ghTimer);
        say('GitHub connected');
      }
    }, 3000);
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      say(`copied ${text.length > 40 ? 'to the clipboard' : text}`);
    } catch {
      say("couldn't copy · select it and press ⌘C");
    }
  }

  function onClick(e) {
    const opt = e.target.closest('.rm-opt');
    if (opt) return vote(Number(opt.dataset.id));
    const a = e.target.closest('[data-act]')?.dataset;
    if (a?.act === 'idea') return window.Cloud?.openFeedback();
    const j = e.target.closest('[data-jump]');
    if (j) return jump(j.dataset.jump);
    if (a?.act === 'ask') return call('POST', `v1/build/${sel}/ask`, "couldn't send your request · try again", 'asked · Atalay picks who builds it');
    if (a?.act === 'unask') return call('DELETE', `v1/build/${sel}/ask`, "couldn't take it back · try again");
    if (a?.act === 'extend') return call('POST', `v1/build/${B.me.task.id}/extend`, 'you can add 7 days once, in the last 2 days', '7 days added');
    if (a?.act === 'follow') {
      const it = find(sel);
      return call(it?.following ? 'DELETE' : 'POST', `v1/build/${sel}/follow`, "couldn't save that · try again");
    }
    if (a?.act === 'back') {
      const id = B.me.task?.id;
      if (!id) return;
      // A first tap asks again, a second one gives it back: it can't be undone.
      if (!sureBack) {
        sureBack = true;
        layerHTML = null;
        paintLayer();
        clearTimeout(onClick.t);
        onClick.t = setTimeout(() => {
          sureBack = false;
          layerHTML = null;
          paintLayer();
        }, 3500);
        return;
      }
      sureBack = false;
      sel = 0;
      return call('POST', `v1/build/${id}/give-back`, "couldn't give it back · try again", 'given back · it is open again');
    }
    if (a?.act === 'compose' && B?.me?.task) {
      focusCompose = true;
      layerHTML = null;
      return pick(B.me.task.id);
    }
    if (a?.act === 'post-update') return postUpdate();
    if (a?.act === 'del-update') return deleteUpdate(Number(e.target.closest('[data-uid]').dataset.uid));
    if (a?.act === 'ups-retry') return loadUpdates(sel);
    const st = e.target.closest('[data-ust]');
    if (st) {
      draftOf(sel).status = hk(st.dataset.ust);
      saveDraft(sel);
      return paintComposer(false);
    }
    if (a?.act === 'connect') return connectGithub();
    if (a?.act === 'copy') return copy(e.target.closest('[data-text]').dataset.text);
    const c = e.target.closest('[data-close]');
    if (c && (c === e.target || e.target.closest('button[data-close]'))) return reward ? closeReward() : pick(0);
    const card = e.target.closest('[data-sel]');
    if (card) return pick(Number(card.dataset.sel));
  }

  // "Done when" ticks are the person's own notes to themselves, kept here.
  // The composer: the draft is kept as it's typed; Cmd/Ctrl+Enter posts; the arrows move through the three statuses.
  function onInput(e) {
    if (!e.target.classList?.contains('bld-ta') || !sel) return;
    const d = draftOf(sel);
    const was = d.text.length;
    d.text = e.target.value;
    saveDraft(sel);
    paintComposer(false);
    // The field stops taking text at the limit: said once, as the counter can't be heard.
    if (d.text.length >= MAX && was < MAX) announce(`${MAX} characters, the most an update can have`);
  }
  function onKey(e) {
    if (e.target.classList?.contains('bld-ta') && e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing) {
      // Taken here, so it isn't the app's own ⌘Return (Full Screen) or anything after it.
      e.preventDefault();
      e.stopPropagation();
      return postUpdate();
    }
    const b = e.target.closest?.('[data-ust]');
    if (b && ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      const i = SEG.indexOf(b.dataset.ust) + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : SEG.length - 1);
      draftOf(sel).status = SEG[i % SEG.length];
      saveDraft(sel);
      paintComposer(false);
      el.querySelector(`[data-ust="${draftOf(sel).status}"]`)?.focus();
    }
  }

  function onChange(e) {
    const k = e.target.dataset?.tick;
    if (k == null || !sel) return;
    const on = new Set(ticked(sel));
    if (e.target.checked) on.add(Number(k));
    else on.delete(Number(k));
    store(doneKey(sel), JSON.stringify([...on]));
  }

  // cloud.js makes the view (with the others of the activity bar) and opens it.
  function mount(view) {
    el = view;
    el.innerHTML =
      '<section class="panel cv-rm"><header><span class="tag">roadmap</span><span class="meta">vote for what comes next</span></header>' +
      '<div class="body rm-body"></div><div class="bld-layer"></div></section>';
    el.addEventListener('click', onClick);
    el.addEventListener('change', onChange);
    el.addEventListener('input', onInput);
    el.addEventListener('keydown', onKey);
    // Esc closes the reward or the sheet, and only that: cloud.js's Esc (on window, after this one) would also leave
    // the page for the dashboard.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !shown || !(reward || sel)) return;
      e.stopPropagation();
      // An Esc that ends a Japanese/Chinese input's composition is the keyboard's own, not ours.
      if (e.isComposing) return;
      // In the composer with something typed, a first Esc only leaves the field (the text stays, as a draft does), to the
      // sheet itself so the focus stays in the dialog; a second closes.
      const f = document.activeElement;
      if (!reward && f?.classList?.contains('bld-ta') && f.value.trim()) return el.querySelector('.bld-sheet')?.focus({ preventScroll: true });
      if (reward) closeReward();
      else pick(0);
    });
  }

  function show() {
    shown = true;
    if (R) store('roadmap.seen', String(R.round.n));
    render();
    badge();
    load().then(() => {
      if (R) store('roadmap.seen', String(R.round.n));
      badge();
    });
    loadBuild();
    clearInterval(timer);
    timer = setInterval(() => {
      load();
      loadBuild();
    }, 30_000);
  }

  function hide() {
    if (!shown) return;
    shown = false;
    clearInterval(timer);
    timer = setInterval(load, 600_000);
  }

  // A new round, an item moved on (the admin page), or the line back after it was down: the Roadmap again. A task
  // asked for, given, built or merged (the Build board) comes as its own event.
  window.Social?.on((ev) => {
    if (ev.type === 'roadmap' || ev.type === 'hello') load();
    if (ev.type === 'build' || ev.type === 'hello') loadBuild();
  });
  setTimeout(load, 1500);
  setTimeout(loadBuild, 1800);
  timer = setInterval(load, 600_000);

  return { mount, show, hide, load };
})();
