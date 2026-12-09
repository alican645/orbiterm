'use strict';
// Where Claude Code's command-line program is. The app may have started with a PATH that doesn't have it yet (the native
// installer adds ~/.local/bin for new shells, npm's folder may be missing), so the places the installers use are tried
// too, as mcp.js and notesai.js do.
const fs = require('fs');
const os = require('os');
const path = require('path');

/** The full path of `claude`, or null. `deps` stand in for the system in tests. */
function findClaude(deps = {}) {
  // Loaded here, not at the top: terminals.js loads this file.
  const which = deps.which || require('./terminals').which;
  const exists = deps.exists || fs.existsSync;
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return which('claude');
  const home = deps.home || os.homedir();
  const appData = deps.appData || process.env.APPDATA || path.win32.join(home, 'AppData', 'Roaming');
  const own = path.win32.join(home, '.local', 'bin', 'claude.exe');
  const npm = path.win32.join(appData, 'npm', 'claude.cmd');
  return which('claude.exe') || (exists(own) ? own : null) || which('claude.cmd') || (exists(npm) ? npm : null);
}

/** `claude` as the first word of a shell command: PowerShell's call operator on a quoted path on Windows, the quoted path
 *  elsewhere, or the bare name when it isn't found (the shell's PATH may still have it). */
function claudeCommand(deps = {}) {
  const found = findClaude(deps);
  if (!found) return 'claude';
  if ((deps.platform || process.platform) === 'win32') return `& '${found.replace(/'/g, "''")}'`;
  return `'${found.replace(/'/g, `'\\''`)}'`;
}

module.exports = { findClaude, claudeCommand };
