'use strict';
// terminals.js's detachAll (the quit, and an update's restart before its installer starts): the terminals running in the
// app are ended and waited for, and a process that never ends doesn't hold the quit past 3 s. node-pty is a stand-in.
//   node tests/quit.selfcheck.js
const Module = require('module');

const killed = [];
let hangs = false;
const fakePty = {
  spawn() {
    let exit = () => {};
    return {
      pid: 4242,
      onData() {},
      onExit(f) {
        const prev = exit;
        exit = (e) => {
          prev(e);
          f(e);
        };
      },
      kill() {
        killed.push(Date.now());
        if (!hangs) setTimeout(() => exit({ exitCode: 0 }), 50);
      },
    };
  },
};
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'node-pty') return fakePty;
  return realLoad.call(this, request, ...rest);
};
const { createTerminals } = require('../src/terminals');

let failed = 0;
const check = (ok, what) => {
  if (ok) console.log(`ok   ${what}`);
  else {
    failed++;
    console.log(`FAIL ${what}`);
  }
};

(async () => {
  const exits = [];
  let t = createTerminals({ onData() {}, onExit: (id) => exits.push(id), host: null });
  await t.spawn({ id: 'a' });
  await t.spawn({ id: 'b' });
  check(t.local('a') && t.local('b'), 'two terminals run in the app');
  let at = Date.now();
  await t.detachAll();
  check(killed.length === 2, 'both are ended');
  check(Date.now() - at < 1000, 'the quit goes on as soon as they have ended');
  check(exits.length === 2 && !t.has('a') && !t.has('b'), 'their ends are told and they are gone');

  hangs = true;
  t = createTerminals({ onData() {}, onExit() {}, host: null });
  await t.spawn({ id: 'c' });
  at = Date.now();
  await t.detachAll();
  const took = Date.now() - at;
  check(took >= 2900 && took < 4000, `one that never ends holds the quit 3 s at most (${took} ms)`);

  t = createTerminals({ onData() {}, onExit() {}, host: null });
  at = Date.now();
  await t.detachAll();
  check(Date.now() - at < 100, 'with none running the quit does not wait');

  console.log(failed ? `${failed} failed` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
