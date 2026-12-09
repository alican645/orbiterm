'use strict';
// claudecli.js finds Claude Code where its installers put it when the PATH doesn't have it, and engine.js says why no
// session is live. The system is a stand-in: no where.exe, no files.
//   node tests/claudecli.selfcheck.js
const assert = require('assert');
const { findClaude, claudeCommand } = require('../src/claudecli');
const { isChatEntry, liveHint } = require('../src/engine');

let failed = 0;
const check = (what, f) => {
  try {
    f();
    console.log(`ok   ${what}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${what}: ${e.message}`);
  }
};

const HOME = 'C:\\Users\\u';
const APPDATA = 'C:\\Users\\u\\AppData\\Roaming';
const OWN = 'C:\\Users\\u\\.local\\bin\\claude.exe';
const NPM = 'C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd';
// `onPath`: name -> path where.exe answers; `files`: paths that exist.
const win = (onPath = {}, files = []) => ({
  platform: 'win32', home: HOME, appData: APPDATA,
  which: (n) => onPath[n] || null,
  exists: (p) => files.includes(p),
});

check('claude.exe on the PATH comes first', () =>
  assert.strictEqual(findClaude(win({ 'claude.exe': 'C:\\bin\\claude.exe', 'claude.cmd': 'C:\\npm\\claude.cmd' }, [OWN, NPM])), 'C:\\bin\\claude.exe'));
check('then the native installer\'s ~/.local/bin/claude.exe', () =>
  assert.strictEqual(findClaude(win({ 'claude.cmd': 'C:\\npm\\claude.cmd' }, [OWN, NPM])), OWN));
check('then claude.cmd on the PATH', () =>
  assert.strictEqual(findClaude(win({ 'claude.cmd': 'C:\\npm\\claude.cmd' }, [NPM])), 'C:\\npm\\claude.cmd'));
check('then npm\'s %APPDATA%\\npm\\claude.cmd', () => assert.strictEqual(findClaude(win({}, [NPM])), NPM));
check('nothing anywhere: null', () => assert.strictEqual(findClaude(win()), null));
check('elsewhere only `which claude`', () => {
  const asked = [];
  const deps = { platform: 'darwin', which: (n) => (asked.push(n), n === 'claude' ? '/usr/local/bin/claude' : null), exists: () => true };
  assert.strictEqual(findClaude(deps), '/usr/local/bin/claude');
  assert.deepStrictEqual(asked, ['claude']);
});

check('Windows: PowerShell call operator on the quoted path', () =>
  assert.strictEqual(claudeCommand(win({}, [OWN])), `& 'C:\\Users\\u\\.local\\bin\\claude.exe'`));
check('Windows: a single quote in the path is doubled', () => {
  const p = "C:\\Users\\o'brien\\.local\\bin\\claude.exe";
  assert.strictEqual(claudeCommand(win({ 'claude.exe': p })), `& 'C:\\Users\\o''brien\\.local\\bin\\claude.exe'`);
});
check('elsewhere: a POSIX-quoted path', () =>
  assert.strictEqual(claudeCommand({ platform: 'linux', which: () => "/home/o'b/claude" }), `'/home/o'\\''b/claude'`));
check('not found: the bare name', () => {
  assert.strictEqual(claudeCommand(win()), 'claude');
  assert.strictEqual(claudeCommand({ platform: 'darwin', which: () => null }), 'claude');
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
check('liveHint: entries that say nothing', () => assert.strictEqual(liveHint(r({ files: 1 })), null));

console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
