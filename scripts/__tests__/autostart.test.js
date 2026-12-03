const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// autostart.js/tunnel-meta.js/runtime.js all resolve their paths from
// TUNNEL_ROOT/TUNNEL_DATA_DIR at require time — each test loads a fresh copy
// under its own temp root, forced into native mode (this sandbox has Docker
// available, so getEffectiveMode() would otherwise pick 'docker').
const COPIED_FILES = [
  'autostart.js', 'tunnel-meta.js', 'runtime.js', 'cloudflared-bin.js', 'auth-gate.js', 'auth-gate-crypto.js',
  'auth-gate-country.js', 'auth-gate-lockout.js', 'auth-gate-cf-rule.js', 'cloudflare-api.js', 'settings-store.js', 'domains.js',
];

function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autostart-test-root-'));
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  for (const f of COPIED_FILES) {
    fs.copyFileSync(path.join(__dirname, '..', f), path.join(dir, 'scripts', f));
  }
  return dir;
}

function loadModule(root, dataDir) {
  const modPath = path.join(root, 'scripts', 'autostart.js');
  const runtimePath = path.join(root, 'scripts', 'runtime.js');
  const binPath = path.join(root, 'scripts', 'cloudflared-bin.js');
  for (const f of COPIED_FILES) {
    delete require.cache[require.resolve(path.join(root, 'scripts', f))];
  }
  const prevRoot = process.env.TUNNEL_ROOT;
  const prevData = process.env.TUNNEL_DATA_DIR;
  process.env.TUNNEL_ROOT = root;
  if (dataDir) process.env.TUNNEL_DATA_DIR = dataDir;
  else delete process.env.TUNNEL_DATA_DIR;
  try {
    // Force native mode so the test doesn't depend on Docker availability.
    fs.writeFileSync(path.join(dataDir, 'runtime.config.json'), JSON.stringify({ mode: 'native' }));
    const cloudflaredBin = require(binPath);
    return { mod: require(modPath), runtime: require(runtimePath), cloudflaredBin };
  } finally {
    if (prevRoot === undefined) delete process.env.TUNNEL_ROOT; else process.env.TUNNEL_ROOT = prevRoot;
    if (prevData === undefined) delete process.env.TUNNEL_DATA_DIR; else process.env.TUNNEL_DATA_DIR = prevData;
  }
}

function makeTunnel(dataDir, name, { withCredentials = true } = {}) {
  const tunnelDir = path.join(dataDir, 'tunnels', name);
  fs.mkdirSync(tunnelDir, { recursive: true });
  // getTunnelNames() requires config.yml to even list the folder as a tunnel.
  fs.writeFileSync(path.join(tunnelDir, 'config.yml'), 'tunnel: fake-id\n');
  if (withCredentials) {
    fs.writeFileSync(path.join(tunnelDir, 'fake-id.json'), '{}');
  }
  return tunnelDir;
}

test('run() starts autostart tunnels that are not running, skips running ones, ignores autostart=false, and reports failures', (t) => {
  const root = makeTempRoot();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autostart-test-data-'));
  const { mod, runtime, cloudflaredBin } = loadModule(root, dataDir);

  // Stand in for cloudflared with the current Node binary (always exists, no network needed).
  t.mock.method(cloudflaredBin, 'getCloudflaredPath', () => process.execPath);

  // A: flagged, not running -> should start
  makeTunnel(dataDir, 'stopped-flagged');
  const { setAutostart } = require(path.join(root, 'scripts', 'tunnel-meta.js'));
  setAutostart('stopped-flagged', true);

  // B: flagged, already running (own pid) -> should skip
  makeTunnel(dataDir, 'running-flagged');
  setAutostart('running-flagged', true);
  const runDir = runtime.getRuntimeDir('running-flagged');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, '.pid'), String(process.pid));

  // C: not flagged -> should be ignored entirely
  makeTunnel(dataDir, 'stopped-unflagged');

  // D: flagged but missing credentials file -> nativeStart throws -> failed
  makeTunnel(dataDir, 'broken-flagged', { withCredentials: false });
  setAutostart('broken-flagged', true);

  // settleMs:0 — the stand-in "cloudflared" (node) exits at once, which the post-start liveness check would flag.
  const summary = mod.run({ settleMs: 0 });
  t.after(() => { try { runtime.nativeStop('stopped-flagged'); } catch {} });

  assert.equal(summary.mode, 'native');
  assert.deepEqual(summary.started, ['stopped-flagged']);
  assert.deepEqual(summary.skipped, ['running-flagged']);
  assert.equal(summary.failed.length, 1);
  assert.equal(summary.failed[0].name, 'broken-flagged');
  assert.match(summary.failed[0].error, /credentials/);
  assert.deepEqual(summary.gate, { needed: false, started: false, tunnels: [] });
});

test('run() returns empty lists when no tunnels exist', () => {
  const root = makeTempRoot();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autostart-test-data-'));
  const { mod } = loadModule(root, dataDir);

  const summary = mod.run();
  assert.deepEqual(summary, {
    mode: 'native', started: [], skipped: [], failed: [],
    gate: { needed: false, started: false, tunnels: [] },
  });
});

test('run() ensures the native auth gate is running for gate-enabled tunnels, independent of the autostart flag', (t) => {
  const root = makeTempRoot();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autostart-test-data-'));
  const { mod } = loadModule(root, dataDir);
  const authGate = require(path.join(root, 'scripts', 'auth-gate.js'));

  // Gate-enabled tunnel, no autostart flag set — mirrors the real incident: a
  // native tunnel survives an app restart on its own (never touched by the
  // start-loop above), so it never shows up in started/skipped, but its gate
  // proxy still died with the previous app process and needs to come back.
  makeTunnel(dataDir, 'gated', { withCredentials: false });
  fs.writeFileSync(path.join(dataDir, 'tunnels', 'gated', 'auth-gate.json'), JSON.stringify({ enabled: true }));

  t.mock.method(authGate, 'nativeGateRunning', () => false);
  const ensureMock = t.mock.method(authGate, 'ensureNativeGateRunning', () => {});

  const summary = mod.run();

  assert.equal(ensureMock.mock.calls.length, 1);
  assert.deepEqual(summary.started, []);
  assert.deepEqual(summary.skipped, []);
  assert.deepEqual(summary.gate, { needed: true, started: true, tunnels: ['gated'] });
});

test('run() reports the gate as already running when it needs no restart', (t) => {
  const root = makeTempRoot();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autostart-test-data-'));
  const { mod } = loadModule(root, dataDir);
  const authGate = require(path.join(root, 'scripts', 'auth-gate.js'));

  makeTunnel(dataDir, 'gated', { withCredentials: false });
  fs.writeFileSync(path.join(dataDir, 'tunnels', 'gated', 'auth-gate.json'), JSON.stringify({ enabled: true }));

  t.mock.method(authGate, 'nativeGateRunning', () => true);
  t.mock.method(authGate, 'ensureNativeGateRunning', () => {});

  const summary = mod.run();
  assert.deepEqual(summary.gate, { needed: true, started: false, tunnels: ['gated'] });
});

test('run({online:false}) starts nothing and reports flagged-not-running tunnels as pending; the next online run starts them', (t) => {
  const root = makeTempRoot();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autostart-test-data-'));
  const { mod, runtime, cloudflaredBin } = loadModule(root, dataDir);
  t.mock.method(cloudflaredBin, 'getCloudflaredPath', () => process.execPath);
  const { setAutostart } = require(path.join(root, 'scripts', 'tunnel-meta.js'));

  makeTunnel(dataDir, 'waiting');
  setAutostart('waiting', true);
  makeTunnel(dataDir, 'up');
  setAutostart('up', true);
  const runDir = runtime.getRuntimeDir('up');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, '.pid'), String(process.pid));

  const offline = mod.run({ online: false });
  assert.equal(offline.offline, true);
  assert.deepEqual(offline.pending, ['waiting']);
  assert.deepEqual(offline.started, []);
  assert.deepEqual(offline.skipped, ['up']);
  assert.equal(fs.existsSync(path.join(runtime.getRuntimeDir('waiting'), '.pid')), false, 'must not spawn while offline');

  t.after(() => { try { runtime.nativeStop('waiting'); } catch {} });
  const online = mod.run({ online: true, settleMs: 0 });
  assert.deepEqual(online.started, ['waiting']);
  assert.equal(online.offline, undefined);
});

test('run() reports a native tunnel that exits right after start (cloudflared with no DNS) as failed, not started', (t) => {
  const root = makeTempRoot();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autostart-test-data-'));
  const { mod, cloudflaredBin } = loadModule(root, dataDir);
  // node invoked as `node tunnel --config ...` exits immediately, like cloudflared failing to resolve its edge.
  t.mock.method(cloudflaredBin, 'getCloudflaredPath', () => process.execPath);
  const { setAutostart } = require(path.join(root, 'scripts', 'tunnel-meta.js'));
  makeTunnel(dataDir, 'dies');
  setAutostart('dies', true);

  const summary = mod.run({ settleMs: 5000 });
  assert.deepEqual(summary.started, []);
  assert.equal(summary.failed.length, 1);
  assert.equal(summary.failed[0].name, 'dies');
  assert.match(summary.failed[0].error, /exited right after start/);
});

test('checkConnectivity() is true for a resolvable host and false for an unresolvable one', async () => {
  const root = makeTempRoot();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autostart-test-data-'));
  const { runtime } = loadModule(root, dataDir);
  assert.equal(await runtime.checkConnectivity({ host: 'localhost' }), true);
  assert.equal(await runtime.checkConnectivity({ host: 'nonexistent.invalid' }), false);
});
