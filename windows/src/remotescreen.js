'use strict';
// The live terminal on the web (remotecontrol.js's `watch`): a session's screen as its terminal window here shows it,
// drawn row by row into the browser's xterm.js. The Mac's RemoteScreen.swift, the same output for the same screen.
// Not the pty's bytes: rows read back from the window's xterm.js after it parsed them (pages/terminal.js, term:cells).
// So a secret is masked on the whole screen at once (in a raw stream it can be split across two reads or by a colour
// code; on a screen, across rows: see `lines`), and nothing a program prints reaches the browser but text and colours:
// no clipboard writes (OSC 52), titles, links, mode switches or replies. The browser only shows it; it never sizes the pty or types into it.
//
// A row: { wrapped: a soft-wrapped continuation of the row above, cells: [{ text: '' for a cell never written, width: 0
// for the second half of a wide character, sgr: its colours and style as SGR parameters, '' for the default }] }.

const ESC = '\x1b';
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** A cell's text as drawn: never a control character, a space when nothing is left. */
function glyph(text) {
  let t = '';
  for (const ch of String(text ?? '')) {
    const c = ch.codePointAt(0);
    if (c >= 0x20 && !(c >= 0x7f && c <= 0x9f)) t += ch;
  }
  return t || ' ';
}

const rowText = (row) => row.cells.filter((c) => c.width > 0).map((c) => glyph(c.text)).join('');
const trimmed = (s) => s.replace(/ +$/, '');

function styled(row) {
  const cells = row.cells.filter((c) => c.width > 0);
  // Blank cells at the end draw nothing (a coloured background still does).
  while (cells.length && !cells[cells.length - 1].sgr && glyph(cells[cells.length - 1].text) === ' ') cells.pop();
  let s = '';
  let current = '';
  for (const cell of cells) {
    if (cell.sgr !== current) {
      s += `${ESC}[0${cell.sgr ? `;${cell.sgr}` : ''}m`;
      current = cell.sgr;
    }
    s += glyph(cell.text);
  }
  return current ? `${s}${ESC}[0m` : s;
}

// What the mask (redactMore) puts in place of a secret, on the Mac and here.
const MASK = Array.from('‹•••›');
const maskAt = (a, j) => j + MASK.length <= a.length && MASK.every((c, k) => a[j + k] === c);

/**
 * Which characters of `orig` (an array of Unicode scalars) its masked text `masked` (the same) left out: true for each one
 * a ‹•••› took the place of. Every character kept is one `masked` shows, in its order, so what's drawn from these flags
 * never holds more than the masked text does. Null when the two can't be lined up (a mask that writes something else):
 * then all of it counts as masked.
 */
function maskedFlags(orig, masked) {
  const flags = new Array(orig.length).fill(false);
  let i = 0, j = 0;
  while (j < masked.length) {
    const mask = maskAt(masked, j);
    if (i < orig.length && orig[i] === masked[j] && (!mask || maskAt(orig, i))) {
      // A literal character, or a ‹•••› that was there already.
      const n = mask ? MASK.length : 1;
      i += n;
      j += n;
      continue;
    }
    if (!mask) return null;
    // A secret: it ends where the text after this ‹•••› (up to the next one, or the end) starts again in the original.
    let next = j + MASK.length;
    while (next < masked.length && !maskAt(masked, next)) next++;
    const seg = masked.slice(j + MASK.length, next);
    const fits = (k) => seg.every((c, x) => orig[k + x] === c);
    let k = -1;
    if (next === masked.length) {
      const at = orig.length - seg.length;
      if (at > i && fits(at)) k = at;
    } else {
      for (let at = i + 1; at + seg.length < orig.length; at++) if (fits(at)) {
        k = at;
        break;
      }
    }
    if (k < 0) return null;
    for (let x = i; x < k; x++) flags[x] = true;
    i = k;
    j += MASK.length;
  }
  for (let x = i; x < orig.length; x++) flags[x] = true;
  return flags;
}

/** `s` cut to `cols` characters (as Swift counts them: whole graphemes). */
const fit = (s, cols) => Array.from(graphemes.segment(s), (x) => x.segment).slice(0, Math.max(cols, 1)).join('');

/**
 * Each row as a line of text with its colours. What `mask` hides is found on the whole screen, read twice: rows as lines
 * (a soft-wrapped row joined to the one before: a secret wrapped by the terminal; lines joined by \n: a private key over
 * many rows), and every row joined to the next without its blanks at either end (a token an AI's own layout broke over
 * rows, where the terminal sees no wrap). A row with any character hidden by either is drawn plain, each hidden run as
 * ‹•••›, in its own place; the others keep their colours. `plain`: no colours at all (a frame too big with them).
 */
function lines(rows, cols, mask, plain = false) {
  const texts = rows.map((r) => Array.from(rowText(r)));
  const hidden = texts.map((t) => new Array(t.length).fill(false));
  const end = (t) => {
    let e = t.length;
    while (e > 0 && t[e - 1] === ' ') e--;
    return e;
  };
  // One reading: the rows' pieces ([row, from, to]) and the separators between them.
  const read = (parts) => {
    const chars = [], where = [];
    for (const p of parts) {
      if (typeof p === 'string') {
        chars.push(p);
        where.push(null);
      } else for (let x = p[1]; x < p[2]; x++) {
        chars.push(texts[p[0]][x]);
        where.push([p[0], x]);
      }
    }
    const text = chars.join('');
    const masked = mask(text);
    if (masked === text) return;
    const flags = maskedFlags(chars, Array.from(masked));
    where.forEach((w, k) => {
      if (w && (!flags || flags[k])) hidden[w[0]][w[1]] = true;
    });
  };
  const asLines = [], joined = [];
  texts.forEach((t, r) => {
    const wrapsOn = r + 1 < rows.length && rows[r + 1].wrapped;
    asLines.push([r, 0, wrapsOn ? t.length : end(t)]);
    if (!wrapsOn && r + 1 < rows.length) asLines.push('\n');
    let start = 0;
    while (start < t.length && t[start] === ' ') start++;
    joined.push([r, start, Math.max(start, end(t))]);
  });
  read(asLines);
  read(joined);
  return rows.map((r, i) => {
    if (!hidden[i].includes(true)) return plain ? trimmed(rowText(r)) : styled(r);
    let s = '';
    texts[i].forEach((c, k) => {
      if (!hidden[i][k]) s += c;
      else if (k === 0 || !hidden[i][k - 1]) s += MASK.join('');
    });
    return fit(trimmed(s), cols);
  });
}

/**
 * What it takes to bring a screen showing `old` (null: whatever it shows) to `next`: the rows that changed, each
 * cleared and drawn again, then the cursor ({ row, col }, from 0) where the terminal has it.
 */
function frame(old, next, cursor) {
  let s = old == null ? `${ESC}[0m${ESC}[H${ESC}[2J` : '';
  next.forEach((line, i) => {
    if (old == null || i >= old.length || old[i] !== line) s += `${ESC}[${i + 1};1H${ESC}[0m${ESC}[2K${line}`;
  });
  return `${s}${ESC}[0m${ESC}[${cursor.row + 1};${cursor.col + 1}H`;
}

// A cell's style as pages/terminal.js sends it (term:cells): bits of `flags`.
const STYLES = [[1, '1'], [2, '2'], [4, '3'], [8, '4'], [16, '7'], [32, '8'], [64, '9']];

/**
 * A cell's colours and style as SGR parameters ('' for the default), as the Mac's RemoteControl.sgr writes them. `fg`
 * and `bg`: -1 the default, 0-255 a palette colour, 0x1000000 + 0xRRGGBB a true colour; `flags`: bold 1, dim 2, italic 4,
 * underline 8, inverse 16, invisible 32, crossed out 64.
 */
function sgr(fg, bg, flags) {
  const p = [];
  for (const [bit, code] of STYLES) if (flags & bit) p.push(code);
  const color = (c, base) => {
    if (!Number.isInteger(c) || c < 0) return null;
    if (c < 8) return `${base + c}`;
    if (c < 16) return `${base + 52 + c}`;
    if (c < 256) return `${base + 8};5;${c}`;
    if (c >= 0x1000000 && c <= 0x1ffffff) return `${base + 8};2;${(c >> 16) & 255};${(c >> 8) & 255};${c & 255}`;
    return null;
  };
  const f = color(fg, 30);
  if (f) p.push(f);
  const b = color(bg, 40);
  if (b) p.push(b);
  return p.join(';');
}

/**
 * term:cells' screen ({ cols, rows, cursor: [row, col], lines: [[wrapped, [[text, width, fg, bg, flags], …]], …] }), from a
 * page, as rows for `lines`: anything but numbers and short strings in their places makes it null. Its size and cursor too.
 */
function fromPage(m) {
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!m || !int(m.cols, 1, 1000) || !int(m.rows, 1, 500) || !Array.isArray(m.lines) || m.lines.length > m.rows) return null;
  if (!Array.isArray(m.cursor) || !int(m.cursor[0], 0, m.rows) || !int(m.cursor[1], 0, m.cols)) return null;
  const rows = [];
  for (const l of m.lines) {
    if (!Array.isArray(l) || !Array.isArray(l[1]) || l[1].length > m.cols) return null;
    const cells = [];
    for (const c of l[1]) {
      if (!Array.isArray(c) || typeof c[0] !== 'string' || c[0].length > 32 || !int(c[1], 0, 2)) return null;
      cells.push({ text: c[0], width: c[1], sgr: sgr(c[2], c[3], int(c[4], 0, 127) ? c[4] : 0) });
    }
    rows.push({ wrapped: l[0] === true, cells });
  }
  return { rows, cols: m.cols, height: m.rows, cursor: { row: m.cursor[0], col: m.cursor[1] } };
}

module.exports = { lines, frame, sgr, fromPage, glyph, maskedFlags };
