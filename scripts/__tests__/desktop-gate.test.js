const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { evaluateDesktopGate, isDirectLoopbackRequest } = require('../../web/lib/desktop-gate');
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

// Headers as the proxy sees them: Host plus whatever the request carried. A
// direct hit also carries the x-forwarded-* Next injects itself (measured).
const PUBLIC = new Headers({ host: 'x.example.com' });
const LOOPBACK = new Headers({ host: '127.0.0.1:8888' });
const NEXT_DIRECT = {
  host: '127.0.0.1:8888',
  'x-forwarded-for': '127.0.0.1',
  'x-forwarded-host': '127.0.0.1:8888',
  'x-forwarded-port': '8888',
  'x-forwarded-proto': 'http',
};
const h = (o) => new Headers(o);

test('no password: public host is forbidden, loopback is bypassed (also with what Next injects)', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: PUBLIC, dataDir }), 'forbid');
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: LOOPBACK, dataDir }), 'bypass');
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: h(NEXT_DIRECT), dataDir }), 'bypass');
});

// Regression: the password set for the first time at runtime (written to
// <dataDir>/.env by PUT /api/settings, process.env untouched in a gate that
// can't see it) used to leave tunnel requests on 403 until the app restarted.
test('password written to .env after the first check opens the gate with no restart', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: PUBLIC, dataDir }), 'forbid');
  fs.writeFileSync(path.join(dataDir, '.env'), 'ADMIN_PASSWORD=correct-horse-9\n');
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: PUBLIC, dataDir }), 'continue');
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: LOOPBACK, dataDir }), 'continue');
});

test('password mirrored onto process.env opens the gate too', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  process.env.ADMIN_PASSWORD = 'correct-horse-9';
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: PUBLIC, dataDir }), 'continue');
});

test('empty password value counts as not set', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  fs.writeFileSync(path.join(dataDir, '.env'), 'ADMIN_PASSWORD=\n');
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: PUBLIC, dataDir }), 'forbid');
});

// Regression: an empty ADMIN_PASSWORD exported into process.env (docker-compose
// `${ADMIN_PASSWORD:-}`, a launcher's `ADMIN_PASSWORD=`) used to shadow the
// password in <dataDir>/.env, so the gate saw "no password" while the login
// route (same getEnvValue) and the file disagreed with what the user set.
test('empty process.env ADMIN_PASSWORD does not hide the password in .env', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  process.env.ADMIN_PASSWORD = '';
  fs.writeFileSync(path.join(dataDir, '.env'), 'ADMIN_PASSWORD=correct-horse-9\n');
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: PUBLIC, dataDir }), 'continue');
  fs.rmSync(path.join(dataDir, '.env'));
  __resetCacheForTests(dataDir);
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: PUBLIC, dataDir }), 'forbid');
});

test('unreadable .env fails closed, even for loopback', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  // A directory named .env: stat succeeds, readFileSync throws EISDIR.
  fs.mkdirSync(path.join(dataDir, '.env'));
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: PUBLIC, dataDir }), 'forbid');
  assert.equal(evaluateDesktopGate({ desktopMode: true, headers: LOOPBACK, dataDir }), 'forbid');
});

// Regression (X-Forwarded-Host spoof): `Host: <public>` + `X-Forwarded-Host:
// localhost` read as loopback and reached /api/settings with no login. The
// bypass must rest on the raw Host and on the absence of proxy evidence.
test('no password: client-forged loopback headers never bypass', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  const forbid = (o) => assert.equal(evaluateDesktopGate({ desktopMode: true, headers: h(o), dataDir }), 'forbid', JSON.stringify(o));
  // the reported hole, and its relatives
  forbid({ host: 'x.example.com', 'x-forwarded-host': 'localhost' });
  forbid({ host: 'x.example.com', 'x-forwarded-host': '127.0.0.1:8888' });
  forbid({ host: 'x.example.com', 'x-forwarded-host': '[::1]' });
  forbid({ host: 'x.example.com', 'x-forwarded-host': 'localhost, x.example.com' });
  forbid({ host: 'x.example.com', 'x-forwarded-host': 'x.example.com, localhost' });
  forbid({ host: 'x.example.com', 'x-forwarded-host': 'localhost', 'x-forwarded-for': '127.0.0.1' });
  // loopback Host but proof of a proxy in between (e.g. tunnel rewriting Host)
  forbid({ ...NEXT_DIRECT, 'cf-connecting-ip': '1.2.3.4' });
  forbid({ ...NEXT_DIRECT, 'cf-ray': 'abc-BKK' });
  forbid({ ...NEXT_DIRECT, 'cf-visitor': '{"scheme":"https"}' });
  forbid({ ...NEXT_DIRECT, 'x-forwarded-for': '127.0.0.1, 1.2.3.4' });
  forbid({ ...NEXT_DIRECT, 'x-forwarded-for': '1.2.3.4' });
  forbid({ ...NEXT_DIRECT, 'x-forwarded-proto': 'https' });
  forbid({ ...NEXT_DIRECT, 'x-forwarded-host': 'x.example.com' });
  forbid({ ...NEXT_DIRECT, 'x-forwarded-server': 'proxy' });
  forbid({ ...NEXT_DIRECT, forwarded: 'for=1.2.3.4' });
  forbid({ ...NEXT_DIRECT, via: '1.1 cloudflare' });
  forbid({ ...NEXT_DIRECT, 'x-real-ip': '1.2.3.4' });
  forbid({ ...NEXT_DIRECT, 'true-client-ip': '1.2.3.4' });
});

test('no password: malformed / lookalike Host values never bypass', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  for (const host of [
    undefined, '', 'localhost.', '127.1', '0x7f.1', '2130706433', '127.0.0.1.x.example.com',
    'localhost.x.example.com', 'localhost:1@x.example.com', 'x.example.com@localhost', '127.0.0.1,x.example.com',
    'localhost:abc', 'localhost:', 'localhost:123456', '[::1', '::1', '::1:8888', '[::2]', '0.0.0.0',
  ]) {
    const headers = h(host === undefined ? {} : { host });
    assert.equal(evaluateDesktopGate({ desktopMode: true, headers, dataDir }), 'forbid', JSON.stringify(host));
  }
});

test('isDirectLoopbackRequest: accepts every direct loopback spelling, case-insensitively', () => {
  for (const host of ['localhost', 'localhost:8888', 'LOCALHOST:8888', '127.0.0.1', '127.0.0.1:8888', '[::1]', '[::1]:8888']) {
    assert.equal(isDirectLoopbackRequest(h({ host })), true, host);
    assert.equal(isDirectLoopbackRequest(h({ ...NEXT_DIRECT, host, 'x-forwarded-host': host })), true, host);
  }
  assert.equal(isDirectLoopbackRequest(h({ ...NEXT_DIRECT, 'x-forwarded-for': '::1' })), true);
  assert.equal(isDirectLoopbackRequest(h({ ...NEXT_DIRECT, 'x-forwarded-for': '::ffff:127.0.0.1' })), true);
});

test('outside desktop mode the gate never interferes', (t) => {
  withoutAdminPassword(t);
  const dataDir = makeDataDir();
  assert.equal(evaluateDesktopGate({ desktopMode: false, headers: PUBLIC, dataDir }), 'continue');
  assert.equal(evaluateDesktopGate({ desktopMode: false, headers: LOOPBACK, dataDir }), 'continue');
});

// The fix depends on the gate running on the Node.js runtime (shared
// process.env + fs). A middleware.ts is Edge-only in Next 16 and would bring
// the bug back, so keep the Node.js-runtime proxy.ts as the only gate file.
test('the gate lives in web/proxy.ts (Node.js runtime), not an Edge middleware.ts', () => {
  const webDir = path.join(__dirname, '..', '..', 'web');
  assert.ok(fs.existsSync(path.join(webDir, 'proxy.ts')));
  assert.ok(!fs.existsSync(path.join(webDir, 'middleware.ts')));
});
