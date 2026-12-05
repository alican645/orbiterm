'use strict';
// remotecontrol.js's crypto against vectors the Mac's own code made (RemoteControl.swift's keys, header, seal, open and
// b64): the same file as orbiterm-landing's test/remote-vectors.json, which the web page (WebCrypto) is checked against.
// So the PC, the Mac and the browser seal and open the same bytes.
//   node tests/remotecrypto.selfcheck.js
const fs = require('fs');
const path = require('path');
const R = require('../src/remotecontrol');

let failed = 0;
const check = (ok, what) => {
  if (ok) console.log(`ok   ${what}`);
  else {
    failed++;
    console.log(`FAIL ${what}`);
  }
};
const V = JSON.parse(fs.readFileSync(path.join(__dirname, 'remote-vectors.json'), 'utf8'));
const hex = (b) => Buffer.from(b).toString('hex');

for (const [i, c] of V.cases.entries()) {
  const k = R.keys(R.bytes(c.ikm), R.bytes(c.nb), R.bytes(c.nm), c.browser);
  check(hex(k.browserToPC) === c.b2m, `case ${i}: browser → PC key`);
  check(hex(k.pcToBrowser) === c.m2b, `case ${i}: PC → browser key`);
  for (const f of c.frames) {
    const seq = Number(f.seq);
    const plain = Buffer.from(f.plain, 'utf8');
    // The browser's frames as the browser seals them; this PC's as the Mac seals its own.
    check(R.b64(R.seal(plain, k.browserToPC, seq)) === f.b2m, `case ${i} seq ${f.seq}: sealed as the browser seals`);
    check(R.b64(R.seal(plain, k.pcToBrowser, seq)) === f.m2b, `case ${i} seq ${f.seq}: sealed as the Mac seals`);
    check(R.open(R.bytes(f.b2m), k.browserToPC, seq)?.toString('utf8') === f.plain, `case ${i} seq ${f.seq}: the browser's frame opened`);
    check(R.open(R.bytes(f.b2m), k.browserToPC, seq + 1) === null, `case ${i} seq ${f.seq}: out of turn refused`);
    check(R.open(R.bytes(f.b2m), k.pcToBrowser, seq) === null, `case ${i} seq ${f.seq}: the other direction's key refused`);
    const bad = R.bytes(f.b2m);
    bad[bad.length - 1] ^= 1;
    check(R.open(bad, k.browserToPC, seq) === null, `case ${i} seq ${f.seq}: a changed frame refused`);
    const head = R.bytes(f.b2m);
    head[0] = 2;
    check(R.open(head, k.browserToPC, seq) === null, `case ${i} seq ${f.seq}: another header refused`);
    check(R.open(R.bytes(f.b2m).subarray(0, 24), k.browserToPC, seq) === null, `case ${i} seq ${f.seq}: too short refused`);
  }
}

check(hex(R.header(0)) === '010000000000000000', 'header: seq 0');
check(hex(R.header(258)) === '010000000000000102', 'header: seq 258, big-endian');
check(hex(R.header(2 ** 40)) === '010000010000000000', 'header: seq 2^40');

// base64url as the Mac reads it: only its letters, no padding, nothing it wouldn't write.
const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
check(R.bytes(R.b64(all))?.equals(all) === true, 'base64url round trip of every byte');
check(R.b64(Buffer.from([0xfb, 0xff])) === '-_8', "base64url's own letters");
for (const bad of ['', 'ab=', 'a+b', 'a/b', 'a b', 'A', null, 'AB']) check(R.bytes(bad) === null, `base64url refused: ${JSON.stringify(bad)}`);
check(R.bytes(R.random(32))?.length === 32 && R.random(32) !== R.random(32), 'random: 32 bytes, never twice the same');

// A browser's name, as RemoteControl.label: plain and short.
check(R.label('  Safari on iPhone\u0007\n ') === 'Safari on iPhone', 'label: control characters and blanks dropped');
check(R.label('') === 'A browser' && R.label(null) === 'A browser', 'label: none given');
check(Array.from(R.label('é'.repeat(80))).length === 60, 'label: 60 characters at most');

// The file and setting names, as cloud.js names the device token's file.
check(R.apiName('https://terminal-api.atalaykarahan.com') === 'terminal-api.atalaykarahan.com', 'api name: production');
check(R.apiName('http://127.0.0.1:4801/') === '127.0.0.1-4801', 'api name: a local API with its port');

console.log(failed === 0 ? 'all passed' : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
