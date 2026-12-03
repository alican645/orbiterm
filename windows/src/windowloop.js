'use strict';
// A window caught in a loop: minimized and restored, or hidden and shown, again and again, several times a second, by
// Windows and the app's own handlers answering each other (a window that re-owns itself to the dashboard, or takes the
// keys back, as it comes back up). A user who saw it (Codex in its own window, picked from the taskbar after minimizing
// the app) had the window blink 2 to 4 times a second until the whole PC stopped answering. Whatever starts such a loop,
// this breaks it: each window's changes are counted over the last 2 s, and past a few the app stops re-owning and
// refocusing that window for 5 s, the loop's own changes keeping it held while they go on. Kept free of Electron so it
// runs (and is tested) in plain node; main.js says what a change is and what holding a window means.

// The span changes are counted over, how many it may hold, and how long a window is left alone once it holds more. A user
// minimizing and restoring a window by hand makes three (the minimize, the restore, the dashboard taking it back): two
// rounds in 2 s pass, a loop's four to eight a second don't.
const SPAN_MS = 2000;
const CAP = 6;
const HOLD_MS = 5000;

/**
 * The counter for any number of windows (`key`: the window, or anything that stands for it; held weakly). `now` is the
 * clock, for tests.
 */
function createLoopBreaker({ now = Date.now, span = SPAN_MS, cap = CAP, hold = HOLD_MS } = {}) {
  const seen = new WeakMap(); // key -> { times: [ms...], until: ms }
  /** One change of `key`'s window. True only for the change that starts a hold, so the caller acts once per loop. */
  function note(key) {
    if (!key || typeof key !== 'object') return false;
    let s = seen.get(key);
    if (!s) seen.set(key, (s = { times: [], until: 0 }));
    const t = now();
    s.times = s.times.filter((x) => t - x < span);
    s.times.push(t);
    if (s.times.length <= cap) return false;
    // Still looping: held 5 s from this change, said only the first time.
    const starts = t >= s.until;
    s.until = t + hold;
    return starts;
  }
  /** Whether `key`'s window is being left alone now: no re-owning, no refocusing. */
  function held(key) {
    const s = key && typeof key === 'object' ? seen.get(key) : null;
    return !!s && now() < s.until;
  }
  return { note, held };
}

module.exports = { createLoopBreaker, SPAN_MS, CAP, HOLD_MS };
