// Drives the REAL web/proxy.ts `proxy()` (not just desktop-gate.js): transpiles
// proxy.ts + lib/auth.ts + lib/paths.ts with the repo's own `typescript` into a
// temp dir, copies the plain-JS libs next to them, and resolves `next/server`
// from web/node_modules. No `next build`, no new dependency. CI installs both
// root and web deps before `npm run verify`; if either is missing the tests
// skip (loudly) rather than fail.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const WEB = path.join(__dirname, '..', '..', 'web');
let ts = null;
try { ts = require('typescript'); } catch { /* skipped below */ }
const haveNext = fs.existsSync(path.join(WEB, 'node_modules', 'next', 'server.js'));
const skip = !ts || !haveNext ? 'needs root `typescript` + web/node_modules (npm ci --prefix web)' : false;

const SECRET = 'proxy-runtime-test-secret-0123456789abcdef';
let proxy;
let NextRequest;
let dataDir;
const saved = {};

function setup() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-runtime-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-runtime-data-'));
  fs.mkdirSync(path.join(out, 'lib'));
  const compile = (src, dst) => {
    const js = ts.transpileModule(fs.readFileSync(path.join(WEB, src), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    fs.writeFileSync(path.join(out, dst), js);
  };
  compile('proxy.ts', 'proxy.js');
  compile('lib/auth.ts', 'lib/auth.js');
  compile('lib/paths.ts', 'lib/paths.js');
  for (const f of ['desktop-gate.js', 'redirect-origin.js', 'env-file.js']) {
    fs.copyFileSync(path.join(WEB, 'lib', f), path.join(out, 'lib', f));
  }
  for (const k of ['DESKTOP_MODE', 'ADMIN_PASSWORD', 'SESSION_SECRET', 'TUNNEL_DATA_DIR', 'NODE_PATH']) saved[k] = process.env[k];
  process.env.DESKTOP_MODE = '1';
  delete process.env.ADMIN_PASSWORD;
  process.env.SESSION_SECRET = SECRET;
  process.env.TUNNEL_DATA_DIR = dataDir; // read once at paths.js load
  process.env.NODE_PATH = path.join(WEB, 'node_modules');
  Module._initPaths();
  ({ proxy } = require(path.join(out, 'proxy.js')));
  ({ NextRequest } = require(path.join(WEB, 'node_modules', 'next', 'server.js')));
}

function teardown() {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  Module._initPaths();
}

let tick = 1_700_000_000;
function setPasswordFile(value) {
  const f = path.join(dataDir, '.env');
  if (value === null) { fs.rmSync(f, { force: true }); return; }
  fs.writeFileSync(f, `ADMIN_PASSWORD=${value}\n`);
  fs.utimesSync(f, ++tick, tick); // distinct mtime so env-file's cache invalidates
}

const hit = (headers, pathname = '/') =>
  proxy(new NextRequest(new URL(pathname, 'http://localhost:8888'), { headers }));

test('proxy(): DESKTOP_MODE gate, real request path', { skip }, async (t) => {
  setup();
  t.after(teardown);

  await t.test('no password: public Host = 403', async () => {
    assert.equal((await hit({ host: 'x.example.com' })).status, 403);
  });
  await t.test('no password: public Host + X-Forwarded-Host localhost = 403', async () => {
    assert.equal((await hit({ host: 'x.example.com', 'x-forwarded-host': 'localhost' })).status, 403);
  });
  await t.test('no password: bare Host ::1 = 403', async () => {
    assert.equal((await hit({ host: '::1' })).status, 403);
  });
  await t.test('no password: direct loopback passes through (what Next injects included)', async () => {
    for (const headers of [
      { host: '127.0.0.1:8888' },
      { host: '[::1]:8888' },
      { host: 'localhost:8888', 'x-forwarded-for': '127.0.0.1', 'x-forwarded-host': 'localhost:8888', 'x-forwarded-proto': 'http', 'x-forwarded-port': '8888' },
    ]) {
      const res = await hit(headers);
      assert.equal(res.status, 200, JSON.stringify(headers));
      assert.equal(res.headers.get('x-middleware-next'), '1', JSON.stringify(headers));
    }
  });
  await t.test('no password: loopback Host but cf-* proxy evidence = 403 (Connection-stripped hops are covered by Host)', async () => {
    assert.equal((await hit({ host: 'localhost:8888', 'cf-connecting-ip': '1.2.3.4' })).status, 403);
  });
  await t.test('password written at runtime: public goes to /login, no restart', async () => {
    setPasswordFile('correct-horse-9');
    const res = await hit({ host: 'x.example.com' });
    assert.equal(res.status, 307);
    assert.equal(res.headers.get('location'), 'https://x.example.com/login');
    assert.equal((await hit({ host: 'x.example.com' }, '/login')).status, 200);
    assert.equal((await hit({ host: 'x.example.com' }, '/api/settings')).status, 401);
  });
  await t.test('password in .env while process.env has an EMPTY ADMIN_PASSWORD still counts as set', async () => {
    process.env.ADMIN_PASSWORD = '';
    assert.equal((await hit({ host: 'x.example.com' })).status, 307);
    delete process.env.ADMIN_PASSWORD;
  });
  await t.test('password removed again: back to 403', async () => {
    setPasswordFile(null);
    assert.equal((await hit({ host: 'x.example.com' })).status, 403);
  });
});
