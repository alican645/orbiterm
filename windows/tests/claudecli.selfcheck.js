'use strict';
// claudecli.js finds Claude Code where its installers put it when the PATH doesn't have it, and engine.js says why no
// session is live. The system is a stand-in: no where.exe, no files.
//   node tests/claudecli.selfcheck.js
const assert = require('assert');
const Module = require('module');
const { findClaudeAsync, lastFound, commandFor, quoteFor, existsAsync } = require('../src/claudecli');
const { isChatEntry, liveHint } = require('../src/engine');

// Checks run one after another (the lookup's remembered path is shared).
const checks = [];
const check = (what, f) => checks.push([what, f]);

const HOME = 'C:\\Users\\u';
const APPDATA = 'C:\\Users\\u\\AppData\\Roaming';
const OWN = 'C:\\Users\\u\\.local\\bin\\claude.exe';
const NPM = 'C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd';
// `onPath`: name -> path where.exe answers; `files`: paths that exist. `asked` counts the where.exe runs.
const win = (onPath = {}, files = []) => {
  const deps = {
    platform: 'win32', home: HOME, appData: APPDATA, asked: 0,
    which: async (n) => (deps.asked++, onPath[n] || null),
    exists: async (p) => files.includes(p),
  };
  return deps;
};
const find = (deps) => findClaudeAsync(deps);

check('claude.exe on the PATH comes first', async () =>
  assert.strictEqual(await find(win({ 'claude.exe': 'C:\\bin\\claude.exe', 'claude.cmd': 'C:\\npm\\claude.cmd' }, [OWN, NPM])), 'C:\\bin\\claude.exe'));
check("then the native installer's ~/.local/bin/claude.exe", async () =>
  assert.strictEqual(await find(win({ 'claude.cmd': 'C:\\npm\\claude.cmd' }, [OWN, NPM])), OWN));
check('then claude.cmd on the PATH', async () =>
  assert.strictEqual(await find(win({ 'claude.cmd': 'C:\\npm\\claude.cmd' }, [NPM])), 'C:\\npm\\claude.cmd'));
check("then npm's %APPDATA%\\npm\\claude.cmd", async () => assert.strictEqual(await find(win({}, [NPM])), NPM));
check('nothing anywhere: null, and nothing remembered', async () => {
  assert.strictEqual(await find(win()), null);
  assert.strictEqual(lastFound(), null);
});
check('elsewhere only `which claude`', async () => {
  const asked = [];
  const deps = { platform: 'darwin', which: async (n) => (asked.push(n), n === 'claude' ? '/usr/local/bin/claude' : null), exists: async () => true };
  assert.strictEqual(await find(deps), '/usr/local/bin/claude');
  assert.deepStrictEqual(asked, ['claude']);
});
check('a miss, then installed: the next look finds it', async () => {
  assert.strictEqual(await find(win()), null);
  assert.strictEqual(await find(win({}, [OWN])), OWN);
  assert.strictEqual(lastFound(), OWN);
});
check('the remembered path is used without looking again', async () => {
  const deps = win({ 'claude.exe': 'C:\\bin\\claude.exe' });
  await find(deps);
  const runs = deps.asked;
  for (let i = 0; i < 3; i++) assert.strictEqual(commandFor(lastFound(), 'win32'), `& 'C:\\bin\\claude.exe'`);
  assert.strictEqual(deps.asked, runs);
});

// PowerShell's rule for a single-quoted string: any of its quote characters twice stands for one.
const PSQ = /['\u2018\u2019\u201A\u201B]/;
const unquotePS = (cmd) => {
  const m = /^& '([\s\S]*)'$/.exec(cmd);
  assert.ok(m, `not a call: ${cmd}`);
  let out = '';
  const body = m[1];
  for (let i = 0; i < body.length; i++) {
    if (PSQ.test(body[i])) {
      assert.ok(i + 1 < body.length && PSQ.test(body[i + 1]), `a lone quote ends the string early: ${cmd}`);
      i++;
    }
    out += body[i];
  }
  return out;
};
const paths = [
  'C:\\Program Files\\Claude Code\\claude.exe',
  "C:\\Users\\O'Brien\\.local\\bin\\claude.exe",
  'C:\\Users\\O\u2019Brien\\.local\\bin\\claude.exe',
  'C:\\a\u2018b\u201Ac\u201Bd\\claude.cmd',
];
check('Windows: spaces need nothing inside the quotes', () =>
  assert.strictEqual(commandFor(paths[0], 'win32'), `& 'C:\\Program Files\\Claude Code\\claude.exe'`));
check("Windows: ' is doubled", () =>
  assert.strictEqual(commandFor(paths[1], 'win32'), `& 'C:\\Users\\O''Brien\\.local\\bin\\claude.exe'`));
check('Windows: \u2019 is doubled with itself', () =>
  assert.strictEqual(commandFor(paths[2], 'win32'), `& 'C:\\Users\\O\u2019\u2019Brien\\.local\\bin\\claude.exe'`));
check('Windows: every path reads back as itself', () => {
  for (const p of paths) assert.strictEqual(unquotePS(commandFor(p, 'win32')), p);
});
check('elsewhere: a POSIX-quoted path', () => assert.strictEqual(commandFor("/home/o'b/claude", 'linux'), `'/home/o'\\''b/claude'`));
check('no path: the bare name', () => {
  for (const p of [null, undefined, '', '   ', 42, {}]) {
    assert.strictEqual(commandFor(p, 'win32'), 'claude');
    assert.strictEqual(commandFor(p, 'darwin'), 'claude');
  }
});
check("an account's folder with \u2019 reads back as itself in PowerShell", () => {
  const dir = 'C:\\Users\\O\u2019Brien\\.claude-accounts\\x';
  assert.strictEqual(unquotePS(`& ${quoteFor(dir, 'win32')}`), dir);
});
check("terminals.js's quote and accountPrefix use the same rule", () => {
  // node-pty isn't built for plain node: a stand-in, as quit.selfcheck.js has.
  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'node-pty' ? {} : realLoad.call(this, request, ...rest);
  };
  const { quote, accountPrefix } = require('../src/terminals');
  Module._load = realLoad;
  const dir = 'C:\\a\u2019b';
  assert.strictEqual(quote(dir), quoteFor(dir, process.platform));
  assert.ok(accountPrefix(dir).includes(quoteFor(dir, process.platform)));
});
check('calls without stand-ins share one look', () => {
  const a = findClaudeAsync();
  assert.strictEqual(findClaudeAsync(), a);
  return a;
});
check('a folder is not the program', async () => {
  assert.strictEqual(await existsAsync(__filename), true);
  assert.strictEqual(await existsAsync(__dirname), false);
});

check('isChatEntry: no kind is a chat', () => assert.strictEqual(isChatEntry({}), true));
check('isChatEntry: kind interactive is a chat', () => assert.strictEqual(isChatEntry({ kind: 'interactive' }), true));
check('isChatEntry: another kind is not', () => assert.strictEqual(isChatEntry({ kind: 'sdk-ts' }), false));
check('isChatEntry: a spare process is not', () => assert.strictEqual(isChatEntry({ spare: true }), false));
check('isChatEntry: a hosted session is not', () => assert.strictEqual(isChatEntry({ hostSessionId: 'abc' }), false));

const r = (o) => ({ folders: 1, files: 0, otherLive: 0, dead: 0, live: 0, ...o });
check('liveHint: no stats yet', () => assert.strictEqual(liveHint(undefined), null));
check('liveHint: no folder', () => assert.strictEqual(liveHint(r({ folders: 0 })), 'noFolder'));
check('liveHint: an empty folder', () => assert.strictEqual(liveHint(r()), 'noEntries'));
check('liveHint: only other kinds running', () => assert.strictEqual(liveHint(r({ files: 2, otherLive: 1, dead: 1 })), 'notInteractive'));
check('liveHint: chats whose process ended', () => assert.strictEqual(liveHint(r({ files: 1, dead: 1 })), 'notRunning'));
check('liveHint: a live chat', () => assert.strictEqual(liveHint(r({ files: 3, live: 1, dead: 1, otherLive: 1 })), null));
check('liveHint: a chat still being matched says nothing yet', () =>
  assert.strictEqual(liveHint(r({ files: 3, pending: 1, dead: 1, otherLive: 1 })), null));
check('liveHint: entries that say nothing', () => assert.strictEqual(liveHint(r({ files: 1 })), null));

(async () => {
  let failed = 0;
  for (const [what, f] of checks) {
    try {
      await f();
      console.log(`ok   ${what}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${what}: ${e.message}`);
    }
  }
  console.log(failed ? `${failed} failed` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
