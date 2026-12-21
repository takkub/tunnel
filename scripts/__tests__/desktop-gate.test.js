const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { evaluateDesktopGate } = require('../../web/lib/desktop-gate');
const { __resetCacheForTests } = require('../../web/lib/env-file');

function makeDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-gate-test-'));
  __resetCacheForTests(dir);
  return dir;
}

function withoutAdminPassword(t) {
  const prev = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;
  t.after(() => {
    if (prev === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prev;
  });
}

const PUBLIC = 'x.example.com';
const LOOPBACK = '127.0.0.1:8888';

test('no password: public host is forbidden, loopback is bypassed', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  assert.equal(evaluateDesktopGate({ desktopMode: true, host: PUBLIC, dataDir }), 'forbid');
  assert.equal(evaluateDesktopGate({ desktopMode: true, host: LOOPBACK, dataDir }), 'bypass');
});

// Regression: the password set for the first time at runtime (written to
// <dataDir>/.env by PUT /api/settings, process.env untouched in a gate that
// can't see it) used to leave tunnel requests on 403 until the app restarted.
test('password written to .env after the first check opens the gate with no restart', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  assert.equal(evaluateDesktopGate({ desktopMode: true, host: PUBLIC, dataDir }), 'forbid');
  fs.writeFileSync(path.join(dataDir, '.env'), 'ADMIN_PASSWORD=correct-horse-9\n');
  assert.equal(evaluateDesktopGate({ desktopMode: true, host: PUBLIC, dataDir }), 'continue');
  assert.equal(evaluateDesktopGate({ desktopMode: true, host: LOOPBACK, dataDir }), 'continue');
});

test('password mirrored onto process.env opens the gate too', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  process.env.ADMIN_PASSWORD = 'correct-horse-9';
  assert.equal(evaluateDesktopGate({ desktopMode: true, host: PUBLIC, dataDir }), 'continue');
});

test('empty password value counts as not set', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  fs.writeFileSync(path.join(dataDir, '.env'), 'ADMIN_PASSWORD=\n');
  assert.equal(evaluateDesktopGate({ desktopMode: true, host: PUBLIC, dataDir }), 'forbid');
});

test('unreadable .env fails closed, even for loopback', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  // A directory named .env: stat succeeds, readFileSync throws EISDIR.
  fs.mkdirSync(path.join(dataDir, '.env'));
  assert.equal(evaluateDesktopGate({ desktopMode: true, host: PUBLIC, dataDir }), 'forbid');
  assert.equal(evaluateDesktopGate({ desktopMode: true, host: LOOPBACK, dataDir }), 'forbid');
});

test('outside desktop mode the gate never interferes', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  assert.equal(evaluateDesktopGate({ desktopMode: false, host: PUBLIC, dataDir }), 'continue');
  assert.equal(evaluateDesktopGate({ desktopMode: false, host: LOOPBACK, dataDir }), 'continue');
});

// The fix depends on the gate running on the Node.js runtime (shared
// process.env + fs). A middleware.ts is Edge-only in Next 16 and would bring
// the bug back, so keep the Node.js-runtime proxy.ts as the only gate file.
test('the gate lives in web/proxy.ts (Node.js runtime), not an Edge middleware.ts', () => {
  const webDir = path.join(__dirname, '..', '..', 'web');
  assert.ok(fs.existsSync(path.join(webDir, 'proxy.ts')));
  assert.ok(!fs.existsSync(path.join(webDir, 'middleware.ts')));
});
