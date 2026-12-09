const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Never create a tunnel over an existing one. create-tunnel.js / route-dns.js run
// as real child processes against a temp TUNNEL_ROOT/TUNNEL_DATA_DIR/HOME; a
// --require stub records (and for Cloudflare, refuses) every outbound call so we
// can prove a refusal happened BEFORE cloudflared / the Cloudflare API / any write.
// Nothing real is touched: tokens are literals, no network, no real data dir.
const SCRIPTS = path.join(__dirname, '..');
const UUID = '11111111-2222-3333-4444-555555555555';

const STUB = `
const fs = require('fs'), path = require('path'), cp = require('child_process');
const log = (k, v) => fs.appendFileSync(process.env.STUB_CALLS, k + ' ' + v + '\\n');
cp.spawnSync = (bin) => ({ status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') });  // "cloudflared --version"
cp.execFileSync = (bin, args) => {
  log('cloudflared', args.join(' '));
  if (args[0] === 'tunnel' && args[1] === 'create') {
    const home = path.join(process.env.HOME, '.cloudflared');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, '${UUID}.json'), '{"TunnelID":"${UUID}"}');
    return 'Created tunnel ' + args[2] + ' with id ${UUID}\\n';
  }
  throw new Error('unexpected cloudflared call');
};
const https = require('https');
https.request = (...a) => { log('https', 'request'); throw new Error('real network call attempted'); };
`;

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-root-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-data-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-cwd-')); // non-repo cwd: no .env leak
  t.after(() => { for (const d of [root, data, home, cwd]) fs.rmSync(d, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'scripts'));
  for (const f of fs.readdirSync(SCRIPTS)) if (f.endsWith('.js')) fs.copyFileSync(path.join(SCRIPTS, f), path.join(root, 'scripts', f));
  fs.writeFileSync(path.join(data, 'runtime.config.json'), JSON.stringify({ mode: 'native' }));
  fs.writeFileSync(path.join(cwd, 'stub.js'), STUB);
  const calls = path.join(cwd, 'calls.log');
  fs.writeFileSync(calls, '');
  const tunnels = path.join(data, 'tunnels');
  const env = {
    ...process.env, TUNNEL_ROOT: root, TUNNEL_DATA_DIR: data, HOME: home, USERPROFILE: home,
    CLOUDFLARE_API_TOKEN: '', ZONE_ID: '', STUB_CALLS: calls,
    NODE_OPTIONS: `--require ${path.join(cwd, 'stub.js').replace(/\\/g, '/')}`,
  };
  const run = (script, args) => spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], { cwd, env, encoding: 'utf8' });
  const callLog = () => fs.readFileSync(calls, 'utf8').trim();
  const existing = (name, host, { cred = true } = {}) => {
    const d = path.join(tunnels, name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'config.yml'), `tunnel: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\ningress:\n  - hostname: ${host}\n    service: http://localhost:1\n  - service: http_status:404\n`);
    if (cred) fs.writeFileSync(path.join(d, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json'), '{}');
    return d;
  };
  return { root, data, home, tunnels, run, callLog, existing };
}

const snapshot = dir => fs.readdirSync(dir, { recursive: true }).sort().join('|') + '|' +
  fs.readdirSync(dir, { recursive: true }).filter(f => fs.statSync(path.join(dir, f)).isFile()).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('');

test('create-tunnel.js refuses an existing name: no cloudflared, no network, no file written', t => {
  const s = setup(t);
  const dir = s.existing('huy', 'huy.sabuytube.xyz');
  const before = snapshot(s.data);
  const r = s.run('create-tunnel.js', ['huy', 'huy.novaonehub.club', '3000']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /\[TUNNEL_CONFLICT\]/);
  assert.match(r.stderr, /มี tunnel ชื่อ "huy" อยู่แล้ว \(huy\.sabuytube\.xyz\)/);
  assert.equal(s.callLog(), '');
  assert.equal(snapshot(s.data), before);
  assert.ok(fs.existsSync(path.join(dir, 'config.yml')));
});

test('create-tunnel.js refuses a different-case name (Huy vs huy)', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  const before = snapshot(s.data);
  const r = s.run('create-tunnel.js', ['Huy', 'other.example.com', '3000']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ชื่อ "huy" อยู่แล้ว/);
  assert.equal(s.callLog(), '');
  assert.equal(snapshot(s.data), before);
});

test('create-tunnel.js refuses a hostname another tunnel already serves', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  const before = snapshot(s.data);
  const r = s.run('create-tunnel.js', ['fresh', 'Huy.SabuYTube.xyz', '3000']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /hostname "Huy\.SabuYTube\.xyz" ถูก tunnel "huy" ใช้อยู่แล้ว/);
  assert.equal(s.callLog(), '');
  assert.equal(snapshot(s.data), before);
});

test('create-tunnel.js refuses when the existing tunnel dir has only a credentials file', t => {
  const s = setup(t);
  const d = path.join(s.tunnels, 'credonly');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json'), '{}');
  const r = s.run('create-tunnel.js', ['credonly', 'x.example.com', '3000']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /TUNNEL_CONFLICT/);
  assert.equal(s.callLog(), '');
});

test('create-tunnel.js: new name still creates via cloudflared CLI (config.yml written)', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  const r = s.run('create-tunnel.js', ['fresh', 'fresh.example.com', '3000']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`CREATED:${UUID}`));
  assert.match(s.callLog(), /cloudflared tunnel create fresh/);
  const cfg = fs.readFileSync(path.join(s.tunnels, 'fresh', 'config.yml'), 'utf8');
  assert.match(cfg, /hostname: fresh\.example\.com/);
  // the pre-existing tunnel is untouched
  assert.match(fs.readFileSync(path.join(s.tunnels, 'huy', 'config.yml'), 'utf8'), /huy\.sabuytube\.xyz/);
});

test('create-tunnel.js: a leftover empty/meta-only folder (no config, no cred) can be re-created', t => {
  const s = setup(t);
  const d = path.join(s.tunnels, 'stale');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'tunnel.json'), '{"autostart":false}');
  const r = s.run('create-tunnel.js', ['stale', 'stale.example.com', '3000']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(d, 'config.yml')));
});

test('create-tunnel.js: new name via a domain with its own token still goes through the Cloudflare API', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  fs.writeFileSync(path.join(s.data, 'domains.config.json'), JSON.stringify({ domains: [{ domain: 'example.com', zoneId: 'a'.repeat(32), apiToken: 'fake-token' }] }));
  const r = s.run('create-tunnel.js', ['viaapi', 'viaapi.example.com', '3000']);
  // The stub refuses real network → proves the API path was REACHED for a new name (and rolled back cleanly).
  assert.equal(r.status, 1);
  assert.match(s.callLog(), /https request/);
  assert.doesNotMatch(r.stderr, /TUNNEL_CONFLICT/);
  assert.equal(fs.existsSync(path.join(s.tunnels, 'viaapi', 'config.yml')), false);
});

test('create-tunnel.js: existing name + domain with own token → refused BEFORE the Cloudflare API (no orphan tunnel)', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  fs.writeFileSync(path.join(s.data, 'domains.config.json'), JSON.stringify({ domains: [{ domain: 'novaonehub.club', zoneId: 'b'.repeat(32), apiToken: 'fake-token' }] }));
  const before = snapshot(s.data);
  const r = s.run('create-tunnel.js', ['huy', 'huy.novaonehub.club', '3000']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /TUNNEL_CONFLICT/);
  assert.equal(s.callLog(), ''); // not even a zone lookup
  assert.equal(snapshot(s.data), before);
});

test('route-dns.js ("เปลี่ยน hostname") refuses a hostname another tunnel serves, before any DNS call', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  s.existing('other', 'other.example.com');
  const r = s.run('route-dns.js', ['other', 'HUY.sabuytube.xyz']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /\[TUNNEL_CONFLICT\].*ถูก tunnel "huy" ใช้อยู่แล้ว/);
  assert.equal(s.callLog(), '');
});

test('route-dns.js still routes a tunnel to its OWN hostname', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  const r = s.run('route-dns.js', ['huy', 'huy.sabuytube.xyz']);
  // No token/zone → cloudflared CLI fallback (stubbed → throws 'unexpected'), but never a conflict.
  assert.doesNotMatch(r.stderr, /TUNNEL_CONFLICT/);
  assert.match(s.callLog(), /cloudflared tunnel route dns huy huy\.sabuytube\.xyz/);
});
