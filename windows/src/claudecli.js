'use strict';
// Where Claude Code's command-line program is. The app may have started with a PATH that doesn't have it yet (the native
// installer adds ~/.local/bin for new shells, npm's folder may be missing), so the places the installers use are tried
// too, as mcp.js and notesai.js do. Looked for off the main thread (where.exe can take seconds), once per sign-in.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

/** A program on PATH, or null: terminals.js's `which` without blocking. */
function whichAsync(name) {
  const win = process.platform === 'win32';
  // where.exe looks in its current folder before PATH: run from System32, a claude.exe left in the app's folder isn't taken.
  const cwd = win ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') : undefined;
  return new Promise((resolve) => {
    execFile(win ? 'where.exe' : 'which', [name], { cwd, encoding: 'utf8', windowsHide: true, timeout: 3000 }, (err, out) =>
      resolve(err ? null : String(out).split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null));
  });
}

const existsAsync = (p) => fs.promises.stat(p).then((s) => s.isFile(), () => false);

// What the last look found (null: nothing), for the sign-in's terminal and its status checks.
let found = null;

// The look under way, if any: calls made meanwhile share it, so an older, slower look can't overwrite a newer one.
let looking = null;

/** The full path of `claude`, or null, looked for now and remembered. `deps` stand in for the system in tests. */
function findClaudeAsync(deps) {
  if (deps) return look(deps);
  if (!looking) looking = look({}).finally(() => (looking = null));
  return looking;
}
async function look(deps) {
  const which = deps.which || whichAsync;
  const exists = deps.exists || existsAsync;
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return (found = await which('claude'));
  const home = deps.home || os.homedir();
  const appData = deps.appData || process.env.APPDATA || path.win32.join(home, 'AppData', 'Roaming');
  const own = path.win32.join(home, '.local', 'bin', 'claude.exe');
  const npm = path.win32.join(appData, 'npm', 'claude.cmd');
  found = (await which('claude.exe')) || ((await exists(own)) ? own : null) || (await which('claude.cmd')) || ((await exists(npm)) ? npm : null);
  return found;
}

/** The path the last look found, without looking again. */
const lastFound = () => found;

/** `claude` as the first word of a shell command: PowerShell's call operator on a quoted path on Windows, the quoted path
 *  elsewhere, or the bare name when there is no path (the shell's PATH may still have it). */
function commandFor(p, platform = process.platform) {
  if (typeof p !== 'string' || !p.trim()) return 'claude';
  return platform === 'win32' ? `& ${quoteFor(p, platform)}` : quoteFor(p, platform);
}

/** A shell-safe word for `platform`: PowerShell's single quotes on Windows, POSIX ones elsewhere (terminals.js's `quote`).
 *  PowerShell ends a single-quoted string at the typographic single quotes too: each of them is doubled, as ' is. */
const quoteFor = (s, platform) =>
  platform === 'win32' ? `'${String(s).replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'` : `'${String(s).replace(/'/g, `'\\''`)}'`;

module.exports = { findClaudeAsync, lastFound, commandFor, quoteFor, whichAsync, existsAsync };
