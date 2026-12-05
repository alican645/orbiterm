'use strict';
// An approval menu at the bottom of an AI session's screen (Claude Code's or Codex's), read for the web remote control
// (remotecontrol.js): what it asks, the options a browser may pick, and the key each one takes. The Mac's
// ApprovalPrompt.swift, line for line: the same screens give the same menu, the same options and the same fingerprint
// (tests/approvalprompt.selfcheck.js reads the Mac's fixtures, mac/tests/approval/fixtures).
//
// Only a menu in the exact form checked by hand is read; anything else (another tool, another layout) is null, and then
// the browser gets no buttons. An option too long for the terminal wraps onto lines indented under its label: they're
// read as its rest. Only Yes and No are ever offered, never an option that keeps a permission ("always allow", "don't ask
// again"), switches a mode ("auto mode", "accept edits") or that a later version adds: a list of what's allowed, not of
// what isn't.
const crypto = require('crypto');

const DENY = ['always', "don't ask", 'dont ask', 'do not ask', 'bypass', 'auto', 'accept edits', 'allow all',
  'remember', 'session', 'permanent', 'trust'];
// Swift's CharacterSet.whitespaces (Unicode's Zs and the tab; the no-break space is one of them).
const trim = (s) => s.replace(/^[\t\p{Zs}]+|[\t\p{Zs}]+$/gu, '');
const chars = (s) => Array.from(s);

/** "❯ 2. Yes, and …" or "3. No": the number and the label. */
function option(line, marker) {
  let l = chars(line);
  if (l[0] === marker) {
    l = l.slice(1);
    while (l[0] === ' ') l = l.slice(1);
  }
  if (!/^[0-9]$/.test(l[0] || '') || l[1] !== '.' || l[2] !== ' ') return null;
  const label = trim(l.slice(3).join(''));
  return label ? { n: Number(l[0]), label } : null;
}

/** Codex's "Yes, proceed (y)": the label and its key. */
function shortcut(label) {
  if (!label.endsWith(')')) return null;
  const open = label.lastIndexOf('(');
  if (open < 0) return null;
  const key = label.slice(open + 1, -1);
  if (!key || chars(key).length > 5 || !/^[a-z]+$/.test(key)) return null;
  return { label: trim(label.slice(0, open)), key };
}

const isRule = (line, ch) => {
  const c = chars(line);
  return c.length >= 20 && c.every((x) => x === ch);
};

/**
 * The menu on `screen` (the terminal's text, rows joined by \n) of a `kind` ('claude' or 'codex') session, or null:
 * { question, detail: [the lines that say what's asked, at most 12], options: [{ n, label: 'Yes' | 'No', key }],
 *   fingerprint: the whole menu's SHA-256 (every option, offered or not, the question, the details), above: the screen
 *   above the menu (the bypass check reads it, and an option's words aren't the session's mode) }.
 */
function parse(screen, kind) {
  const all = String(screen ?? '').split('\n');
  const lines = all.map(trim);
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  // How far each line is indented (a wrapped option's rest is, deeper than any option's number).
  const indent = all.slice(0, lines.length).map((l) => {
    let n = 0;
    for (const c of l) {
      if (c !== ' ' && c !== ' ') break;
      n++;
    }
    return n;
  });
  if (!lines.length) return null;
  const footer = lines[lines.length - 1];
  let menu;
  if (kind === 'claude') menu = { marker: '❯', question: 'Do you want to ', footer: (l) => l.startsWith('Esc to cancel') };
  else if (kind === 'codex') menu = { marker: '›', question: 'Would you like to ', footer: (l) => l === 'Press enter to confirm or esc to cancel' };
  else return null;
  if (!menu.footer(footer)) return null;

  // The options, bottom up, from just above the footer (at most one empty line between).
  let i = lines.length - 2;
  if (i >= 0 && !lines[i]) i--;
  const raw = [];
  let rest = []; // lines under an option not reached yet: its wrapped rest
  while (i >= 0) {
    const o = option(lines[i], menu.marker);
    if (o) {
      const tail = rest.join(' ');
      raw.unshift({ n: o.n, label: tail ? `${o.label} ${tail}` : o.label, line: [lines[i], ...rest].join('\n') });
      rest = [];
    } else if (lines[i] && indent[i] >= 5 && raw.length + rest.length < 30) {
      rest.unshift(lines[i]);
    } else break;
    i--;
  }
  if (rest.length || !raw.length || raw.length > 9 || raw.some((o, k) => o.n !== k + 1)) return null;

  // The question: right above for Claude; above its details (Environment, Reason, the command) for Codex.
  let q = i;
  if (kind === 'codex') while (q >= 0 && q > i - 16 && !lines[q].startsWith(menu.question)) q--;
  if (!(q >= 0 && q > i - 16 && lines[q].startsWith(menu.question) && lines[q].endsWith('?'))) return null;

  let detail = [];
  let top = q;
  if (kind === 'codex') {
    detail = q < i ? lines.slice(q + 1, i + 1).filter(Boolean) : [];
  } else {
    // Claude's dialog starts at a rule of ─ across; ╌ rules frame the command or the file inside it.
    let r = q - 1;
    while (r >= 0 && r > q - 40 && !isRule(lines[r], '─')) r--;
    if (!(r >= 0 && isRule(lines[r], '─'))) return null;
    top = r;
    detail = lines.slice(r + 1, q).filter((l) => l && !isRule(l, '╌'));
  }

  const options = [];
  for (const o of raw) {
    const low = o.label.toLowerCase();
    if (DENY.some((d) => low.includes(d))) continue;
    if (kind === 'claude') {
      if (o.label === 'Yes' || o.label === 'No' || o.label.startsWith('No, and tell Claude what to do differently')) {
        options.push({ n: o.n, label: o.label.startsWith('No') ? 'No' : 'Yes', key: String(o.n) });
      }
    } else {
      const k = shortcut(o.label);
      if (!k) continue;
      if (k.label === 'Yes, proceed' && k.key === 'y') options.push({ n: o.n, label: 'Yes', key: 'y' });
      if (k.label.startsWith('No, and tell Codex what to do differently') && k.key === 'esc') options.push({ n: o.n, label: 'No', key: '\x1b' });
    }
  }
  if (!options.length) return null;

  const whole = [lines[q], ...detail, ...raw.map((o) => o.line)].join('\n');
  return {
    question: lines[q],
    detail: detail.slice(0, 12),
    options,
    fingerprint: crypto.createHash('sha256').update(whole, 'utf8').digest('hex'),
    above: lines.slice(0, top).join('\n'),
  };
}

module.exports = { parse };
