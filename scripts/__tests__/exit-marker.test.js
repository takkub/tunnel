const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const path = require('path');

// web/lib/scripts.ts runScript() resolves on this marker (both streams) instead
// of waiting for process teardown, so the exact format is a contract.
const HOOK = path.join(__dirname, '..', 'exit-marker.js');
const MARKER = /\n\u0001TUNNEL_EXIT:(-?\d+)\n$/;

function run(code) {
  return spawnSync(process.execPath, ['-r', HOOK, '-e', code], { encoding: 'utf8' });
}

test('exit-marker: marker follows normal output on stdout and stderr with exit code 0', () => {
  const r = run('console.log("out"); console.error("err")');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.replace(MARKER, ''), 'out\n');
  assert.equal(r.stderr.replace(MARKER, ''), 'err\n');
  assert.equal(MARKER.exec(r.stdout)[1], '0');
  assert.equal(MARKER.exec(r.stderr)[1], '0');
});

test('exit-marker: carries a non-zero process.exit code, after output written just before', () => {
  const r = run('process.stderr.write("boom"); process.exit(3)');
  assert.equal(r.status, 3);
  assert.equal(r.stderr.replace(MARKER, ''), 'boom');
  assert.equal(MARKER.exec(r.stderr)[1], '3');
  assert.equal(MARKER.exec(r.stdout)[1], '3');
});
