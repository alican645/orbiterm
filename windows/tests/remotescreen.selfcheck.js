'use strict';
// remotescreen.js's checks: the Mac's own (mac/tests/remotescreen/main.swift), its output on richer screens
// (tests/remotescreen-vectors.json, made by RemoteScreen.swift), the SGR of a cell as the Mac's RemoteControl.sgr writes
// it, and what a page may send (term:cells).
//   node tests/remotescreen.selfcheck.js
const fs = require('fs');
const path = require('path');
const S = require('../src/remotescreen');
const { redactMore } = require('../src/mcpshared');

let failed = 0;
const check = (ok, what) => {
  if (ok) console.log(`ok   ${what}`);
  else {
    failed++;
    console.log(`FAIL ${what}`);
  }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const row = (s, sgr = '', wrapped = false) => ({ wrapped, cells: Array.from(s, (ch) => ({ text: ch, width: 1, sgr })) });
const mask = (s) => s.split('SECRET123').join('‹•••›');
const none = (s) => s;
const esc = '\x1b';

// Colours: a change of SGR opens a run, the line ends reset; trailing default blanks go.
const r = row('ab  ');
r.cells[1].sgr = '1;31';
check(same(S.lines([r], 4, none), [`a${esc}[0;1;31mb${esc}[0m`]), 'colour runs, trailing blanks trimmed');
check(same(S.lines([r], 4, none, true), ['ab']), 'plain: no colours');

// A wide character's second half isn't drawn twice; an unwritten cell is a space.
const wide = { wrapped: false, cells: [{ text: '界', width: 2, sgr: '' }, { text: '', width: 0, sgr: '' }, { text: '', width: 1, sgr: '' }, { text: 'x', width: 1, sgr: '' }] };
check(same(S.lines([wide], 4, none), ['界 x']), 'wide characters and unwritten cells');

// No control character reaches the browser: NUL (an unwritten cell), ESC, BEL, C1 are spaces or dropped.
const ctl = { wrapped: false, cells: [{ text: '\0', width: 1, sgr: '' }, { text: 'a\x1b]52;c;x\x07', width: 1, sgr: '' }, { text: '\x9b', width: 1, sgr: '' }, { text: '\0', width: 1, sgr: '' }] };
check(same(S.lines([ctl], 4, none), [' a]52;c;x']), 'control characters dropped, NUL a space, trailing NUL trimmed');

// A secret on one row: that line plain and masked, the others untouched.
const masked = S.lines([row('key=SECRET123', '32'), row('ok', '33')], 20, mask);
check(same(masked, ['key=‹•••›', `${esc}[0;33mok${esc}[0m`]), 'masked line plain, others coloured');
check(!masked.join('').includes('SECRET'), 'secret gone');

// A secret soft-wrapped over two rows is masked as one line, still two rows.
const wrapped = S.lines([row('tok SECRE'), row('T123 end', '', true), row('next')], 9, mask);
check(same(wrapped, ['tok ‹•••›', '‹•••› end', 'next']), 'secret across a soft wrap masked, each half in its own row');

// A token the AI's own layout broke over two rows (no soft wrap: the terminal saw a line end), indented: joined, masked.
const hard = S.lines([row('key: SECRE'), row('  T123 ok')], 20, mask);
check(same(hard, ['key: ‹•••›', '  ‹•••› ok']), "secret broken over rows by the program's own layout masked");
// A private key over many rows: every row of it hidden (the mask reads lines joined by \n).
const pem = (s) => s.replace(/-----BEGIN KEY-----\n[^\n]*\n[^\n]*\n-----END KEY-----/g, '‹•••›');
const key = S.lines(['$ cat k', '-----BEGIN KEY-----', 'AAAA', 'BBBB', '-----END KEY-----', '$'].map((t) => row(t)), 30, pem);
check(same(key, ['$ cat k', '‹•••›', '‹•••›', '‹•••›', '‹•••›', '$']), 'a secret over many lines: every row of it hidden');
// A mask that writes something else hides everything it touched.
check(same(S.lines([row('ab SECRET123 cd'), row('next')], 20, (s) => s.split('SECRET123').join('***')), ['‹•••›', '‹•••›']),
  "a mask that can't be lined up: all it read is hidden");
const fl = S.maskedFlags(Array.from('a SECRET b SECRET c'), Array.from('a ‹•••› b ‹•••› c'));
check(fl && fl.map((x) => (x ? 'x' : '.')).join('') === '..xxxxxx...xxxxxx..', 'masked flags of two secrets');
check(!wrapped.join('').includes('SECRE') && !wrapped.join('').includes('T123'), 'no half of the secret left');

// Frames: the first clears and draws all; the next only what changed; the cursor always goes last.
check(S.frame(null, ['a', 'b'], { row: 1, col: 3 }) === `${esc}[0m${esc}[H${esc}[2J${esc}[1;1H${esc}[0m${esc}[2Ka${esc}[2;1H${esc}[0m${esc}[2Kb${esc}[0m${esc}[2;4H`, 'full frame');
check(S.frame(['a', 'b'], ['a', 'c', 'd'], { row: 0, col: 0 }) === `${esc}[2;1H${esc}[0m${esc}[2Kc${esc}[3;1H${esc}[0m${esc}[2Kd${esc}[0m${esc}[1;1H`, 'diff frame: changed and new rows only');

// The Mac's output on richer screens: colours with wide characters and an emoji, a secret over three rows cut by whole
// graphemes, plain and a diff with control characters, a key the program broke over rows, a key over many lines.
const V = JSON.parse(fs.readFileSync(path.join(__dirname, 'remotescreen-vectors.json'), 'utf8'));
const vmask = (s) => s.split('SECRET123').join('‹•••›').split('e\u0301clair').join('‹•••›')
  .replace(/KEY=[^ \n]+/g, 'KEY=‹•••›').replace(/BEGIN[^E]*END/g, '‹•••›');
for (const c of V.cases) {
  const rows = c.rows.map((x) => ({ wrapped: x.wrapped, cells: x.cells.map(([text, width, sgr]) => ({ text, width, sgr })) }));
  const lines = S.lines(rows, c.cols, vmask, c.plain);
  check(same(lines, c.want.lines), `${c.name}: the Mac's lines`);
  check(S.frame(c.old || null, lines, { row: c.cursor[0], col: c.cursor[1] }) === c.want.frame, `${c.name}: the Mac's frame`);
}

// A cell's SGR, as RemoteControl.sgr: styles in its order, then the colours (8 + 8 bright + 256 + true colour).
check(S.sgr(-1, -1, 0) === '', 'default: nothing');
check(S.sgr(1, -1, 1) === '1;31', 'bold red');
check(S.sgr(9, 4, 0) === '91;44', 'bright red on blue');
check(S.sgr(200, 15, 0) === '38;5;200;107', '256 colours, bright white background');
check(S.sgr(0x1000000 + 0x0a0b0c, -1, 1 | 2 | 4 | 8 | 16 | 32 | 64) === '1;2;3;4;7;8;9;38;2;10;11;12', 'every style, then a true colour');
check(S.sgr(0x2000000, 1.5, 0) === '', 'nonsense colours: none');

// What a page sends: checked before anything is drawn from it.
const page = { cols: 4, rows: 2, cursor: [1, 4], lines: [[false, [['a', 1, 1, -1, 1], ['', 1, -1, -1, 0]]], [true, [['b', 1, -1, 4, 0]]]] };
const got = S.fromPage(page);
check(got && got.cols === 4 && got.height === 2 && same(got.cursor, { row: 1, col: 4 }), 'term:cells: size and cursor');
check(got && same(S.lines(got.rows, 4, none), [`${esc}[0;1;31ma${esc}[0m`, `${esc}[0;44mb${esc}[0m`]), 'term:cells: rows drawn');
for (const [bad, what] of [
  [{ ...page, cols: 0 }, 'no columns'], [{ ...page, rows: 1 }, 'more lines than rows'], [{ ...page, cursor: [3, 0] }, 'cursor off the screen'],
  [{ ...page, lines: [[false, [['a'.repeat(40), 1, -1, -1, 0]]]] }, 'a cell too long'], [{ ...page, lines: [[false, [[1, 1, -1, -1, 0]]]] }, 'a cell not text'],
  [{ ...page, lines: [[false, [['a', 3, -1, -1, 0]]]] }, 'width 3'], [null, 'nothing'],
]) check(S.fromPage(bad) === null, `term:cells refused: ${what}`);

// The real mask (mcpshared.js redactMore, what the app masks with): an .env line split by a soft wrap.
const env = S.lines([row('$ DEMO_API_KEY=sk-ab'), row('cdef0123456789 ok', '', true)], 20, redactMore);
check(!env.join('').includes('cdef0123') && env.join('').includes('‹•••›'), 'redactMore masks a key wrapped over two rows');

console.log(failed === 0 ? 'all passed' : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
