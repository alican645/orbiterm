'use strict';
// engine.js's codexLog: a Codex session's log is found by the folder it began in, also when Codex writes that folder
// with \\?\ before it (Windows) and the process's own folder has none.
//   node tests/codexlog.selfcheck.js
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codexlog-'));
process.env.CODEX_HOME = home;
const { codexLog } = require('../src/engine');

const now = new Date();
const day = path.join(home, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
fs.mkdirSync(day, { recursive: true });
const write = (id, cwd) => {
  const file = path.join(day, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ timestamp: now.toISOString(), type: 'session_meta', payload: { id, cwd } }) + '\n');
  return file;
};

try {
  const since = Date.now() - 1000;
  const local = write('00000000-0000-0000-0000-000000000001', '\\\\?\\C:\\Users\\dev\\proj');
  const unc = write('00000000-0000-0000-0000-000000000002', '\\\\?\\UNC\\server\\share\\proj');
  write('00000000-0000-0000-0000-000000000003', '\\\\?\\C:\\Users\\dev\\other');

  assert.strictEqual(codexLog('C:\\Users\\dev\\proj', since), local, 'a \\\\?\\ cwd matches the plain folder');
  assert.strictEqual(codexLog('c:\\users\\dev\\PROJ', since), local, 'case does not matter');
  assert.strictEqual(codexLog('\\\\server\\share\\proj', since), unc, 'a \\\\?\\UNC\\ cwd matches the share');
  assert.strictEqual(codexLog('C:\\Users\\dev\\nowhere', since), null, 'another folder matches nothing');
  assert.strictEqual(codexLog('C:\\Users\\dev\\proj', since, new Set([local])), null, 'a claimed log is not taken twice');
  console.log('codexlog selfcheck: ok');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
