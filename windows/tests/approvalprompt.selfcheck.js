'use strict';
// approvalprompt.js's checks: the Mac's own (mac/tests/approval/main.swift), against the same screens
// (mac/tests/approval/fixtures: real ones, see ApprovalPrompt.swift) and the same made-up ones it must refuse.
//   node tests/approvalprompt.selfcheck.js
const fs = require('fs');
const path = require('path');
const { parse } = require('../src/approvalprompt');

let failed = 0;
const check = (ok, what) => {
  if (ok) console.log(`ok   ${what}`);
  else {
    failed++;
    console.log(`FAIL ${what}`);
  }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const dir = path.join(__dirname, '..', '..', 'mac', 'tests', 'approval', 'fixtures');
const fixture = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
const O = (n, label, key) => ({ n, label, key });

// Claude Code: a Bash command. Offered: 1 Yes, 4 No; never 2 (always allow) or 3 (switch to auto mode).
const bash = parse(fixture('claude-2.1.337-bash.txt'), 'claude');
check(bash?.question === 'Do you want to proceed?', 'claude bash: question');
check(same(bash?.options, [O(1, 'Yes', '1'), O(4, 'No', '4')]), 'claude bash: only Yes (1) and No (4)');
check(same(bash?.detail, ['Bash command', 'Create empty file probe-bash.txt', 'touch probe-bash.txt']), 'claude bash: detail');
check(bash && !bash.above.includes('Do you want') && !bash.above.includes('auto mode'), 'claude bash: above leaves the menu out');
check(parse(fixture('claude-2.1.337-bash.txt'), 'codex') === null, "claude's menu read as codex: null");

// Claude Code: a new file. Option 2 switches to accept edits ("auto-approve"): never offered.
const write = parse(fixture('claude-2.1.337-write.txt'), 'claude');
check(write?.question === 'Do you want to create probe-write.txt?', 'claude write: question');
check(same(write?.options, [O(1, 'Yes', '1'), O(3, 'No', '3')]), 'claude write: only Yes (1) and No (3)');
check(write?.detail[0] === 'Create file', 'claude write: detail');
check(write && !write.above.toLowerCase().includes('auto-approve'), "claude write: an option's words aren't above");
check(write?.fingerprint !== bash?.fingerprint, 'different menus, different fingerprints');
check(parse(fixture('claude-2.1.337-write.txt'), 'claude')?.fingerprint === write?.fingerprint, 'same menu, same fingerprint');

// The same at 112 columns (the app's chat view): option 2 wraps, its "(shift+tab)" on the next line.
const write112 = parse(fixture('claude-2.1.337-write-112.txt'), 'claude');
check(same(write112?.options, [O(1, 'Yes', '1'), O(3, 'No', '3')]), 'claude write, 112 columns: the wrapped option 2 read and left out');

// After the answer: no menu.
check(parse(fixture('claude-2.1.337-after-no.txt'), 'claude') === null, 'claude after No: null');

// Codex: a command and an edit. Offered: y and Esc; never p / a (don't ask again).
for (const name of ['codex-0.174.0-exec.txt', 'codex-0.174.0-exec-2.txt']) {
  const p = parse(fixture(name), 'codex');
  check(p?.question === 'Would you like to run the following command?', `${name}: question`);
  check(same(p?.options, [O(1, 'Yes', 'y'), O(3, 'No', '\x1b')]), `${name}: only Yes (y) and No (Esc)`);
  check(p?.detail[p.detail.length - 1].startsWith('$ touch probe-codex') && p?.detail[0] === 'Environment: local', `${name}: detail`);
}
const exec1 = parse(fixture('codex-0.174.0-exec.txt'), 'codex');
const exec2 = parse(fixture('codex-0.174.0-exec-2.txt'), 'codex');
check(exec1?.fingerprint !== exec2?.fingerprint, 'codex: another command, another fingerprint');
const edit = parse(fixture('codex-0.174.0-edit.txt'), 'codex');
check(edit?.question === 'Would you like to make the following edits?', 'codex edit: question');
check(same(edit?.options.map((o) => o.key), ['y', '\x1b']), 'codex edit: only y and Esc');
check(parse(fixture('codex-0.174.0-exec.txt'), 'claude') === null, "codex's menu read as claude: null");
check(parse(fixture('codex-0.174.0-exec.txt'), 'cursor') === null, 'a tool not checked by hand: null');

// Made up: what it must refuse.
const base = fixture('claude-2.1.337-bash.txt');
const swap = (a, b) => base.split(a).join(b);
check(parse(`${base}\n⏺ Bash(touch probe-bash.txt)\n  ⎿  done\n`, 'claude') === null, 'a menu left above newer output: null');
check(parse(swap(' Esc to cancel', ' Press any key'), 'claude') === null, 'another footer: null');
check(parse(swap('   3. Yes, and switch', '   5. Yes, and switch'), 'claude') === null, 'numbers out of order: null');
const wrapped = parse(swap('   2. Yes, and always allow access to /Users/dev/probe-claude from this project',
  '   2. Yes, and always allow access to /Users/dev/probe-claude from\n      this project'), 'claude');
check(same(wrapped?.options, bash?.options), 'a wrapped option is read whole (and still not offered)');
check(wrapped?.fingerprint !== bash?.fingerprint, 'a wrapped menu has its own fingerprint');
const wrappedYes = parse(swap(' ❯ 1. Yes\n', ' ❯ 1. Yes,\n      and always allow\n'), 'claude');
check(same(wrappedYes?.options.map((o) => o.n), [4]), "Yes wrapped into an always-allow isn't offered");
check(parse(swap(' Do you want to proceed?\n', ' Do you want to proceed?\n      stray indented line\n'), 'claude') === null,
  'an indented line no option owns: null');
check(parse(swap(' Do you want to proceed?', ' Proceed now'), 'claude') === null, 'no question: null');
const onlyUnsafe = swap(' ❯ 1. Yes\n', ' ❯ 1. Yes, always\n').split('   4. No\n').join("   4. No, and don't ask again\n");
check(parse(onlyUnsafe, 'claude') === null, 'nothing safe to offer: null');
check(same(parse(swap('   4. No', '   4. Yes, proceed'), 'claude')?.options.map((o) => o.n), [1]), "a label not on the list isn't offered");
const codexSwap = fixture('codex-0.174.0-exec.txt').split('1. Yes, proceed (y)').join('1. Yes, proceed (a)');
check(same(parse(codexSwap, 'codex')?.options.map((o) => o.label), ['No']), "codex: Yes with an unexpected key isn't offered");
const trust = [
  '─'.repeat(120),
  ' Accessing workspace:',
  ' Quick safety check: Is this a project you created or one you trust?',
  ' ❯ No, exit',
  '   Yes, I trust this folder',
  ' Enter to confirm · Esc to cancel',
].join('\n');
check(parse(trust, 'claude') === null, "claude's folder trust dialog: null");
check(parse('', 'claude') === null, 'an empty screen: null');

// What only this side has. The Mac's own fingerprints of the same fixtures (tests/approval-fingerprints.json, made by
// ApprovalPrompt.swift): an answer checks the menu by it, so both must hash the same text.
const fps = JSON.parse(fs.readFileSync(path.join(__dirname, 'approval-fingerprints.json'), 'utf8')).fingerprints;
for (const [name, fp] of Object.entries(fps)) {
  const p = parse(fixture(name), name.startsWith('codex') ? 'codex' : 'claude');
  check((p ? p.fingerprint : 'nil') === fp, `${name}: the Mac's fingerprint`);
}
// Rows ending in \r (never from term:screen, which joins with \n): no question ends in "?", so no menu. Fails closed.
check(parse(base.split('\n').join('\r\n'), 'claude') === null, 'CRLF rows: null');

console.log(failed === 0 ? 'all passed' : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
