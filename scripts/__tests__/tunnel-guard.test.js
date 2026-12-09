const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

// Never create a tunnel over an existing one. create-tunnel.js / route-dns.js run
// as real child processes against a temp TUNNEL_ROOT/TUNNEL_DATA_DIR/HOME; a
// --require stub records (and for Cloudflare, refuses) every outbound call so we
// can prove a refusal happened BEFORE cloudflared / the Cloudflare API / any write.
// Nothing real is touched: tokens are literals, no network, no real data dir.
const SCRIPTS = path.join(__dirname, '..');
const UUID = '11111111-2222-3333-4444-555555555555';
const UUID2 = '99999999-8888-7777-6666-555555555555'; // what the faked Cloudflare API returns

const STUB = `
const fs = require('fs'), path = require('path'), cp = require('child_process');
const log = (k, v) => fs.appendFileSync(process.env.STUB_CALLS, k + ' ' + v + '\\n');
cp.spawnSync = (bin) => ({ status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') });  // "cloudflared --version"
cp.execFileSync = (bin, args) => {
  log('cloudflared', args.join(' '));
  if (args[0] === 'tunnel' && args[1] === 'create') {
    if (process.env.STUB_CREATE_DELAY_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.STUB_CREATE_DELAY_MS));
    const home = path.join(process.env.HOME, '.cloudflared');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, '${UUID}.json'), '{"TunnelID":"${UUID}"}');
    return 'Created tunnel ' + args[2] + ' with id ${UUID}\\n';
  }
  throw new Error('unexpected cloudflared call');
};
if (process.env.STUB_API) {
  // tunnel-account.js looks cfApiRequest up on the module object, so this fakes the whole Cloudflare API.
  const ca = require(path.join(process.env.TUNNEL_ROOT, 'scripts', 'cloudflare-api.js'));
  ca.cfApiRequest = async (method, p, token, body) => {
    log('cf', method + ' ' + p + ' token=' + token + (body && body.name ? ' name=' + body.name : ''));
    if (method === 'GET' && /\\/zones\\/[a-f0-9]{32}$/.test(p)) return { success: true, result: { account: { id: 'acct-novaone' } } };
    if (method === 'POST' && /cfd_tunnel$/.test(p)) return { success: true, result: { id: '${UUID2}' } };
    return { success: true, result: {} };
  };
}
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
  const run = (script, args, extra = {}) => spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
  const runAsync = (script, args, extra = {}) => new Promise(resolve => {
    const c = spawn(process.execPath, [path.join(root, 'scripts', script), ...args], { cwd, env: { ...env, ...extra } });
    let stdout = '', stderr = '';
    c.stdout.on('data', d => { stdout += d; });
    c.stderr.on('data', d => { stderr += d; });
    c.on('close', status => resolve({ status, stdout, stderr }));
  });
  const callLog = () => fs.readFileSync(calls, 'utf8').trim();
  const existing = (name, host, { cred = true } = {}) => {
    const d = path.join(tunnels, name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'config.yml'), `tunnel: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\ningress:\n  - hostname: ${host}\n    service: http://localhost:1\n  - service: http_status:404\n`);
    if (cred) fs.writeFileSync(path.join(d, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json'), '{}');
    return d;
  };
  return { root, data, home, tunnels, run, runAsync, callLog, existing, env, cwd };
}

const snapshot = dir => fs.readdirSync(dir, { recursive: true }).sort().join('|') + '|' +
  fs.readdirSync(dir, { recursive: true }).filter(f => fs.statSync(path.join(dir, f)).isFile()).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('');

test('create-tunnel.js refuses an existing name on the SAME domain: no cloudflared, no network, no file written', t => {
  const s = setup(t);
  const dir = s.existing('huy', 'huy.sabuytube.xyz');
  const before = snapshot(s.data);
  const r = s.run('create-tunnel.js', ['huy', 'huy2.sabuytube.xyz', '3000']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /\[TUNNEL_CONFLICT\]/);
  assert.match(r.stderr, /มี tunnel ชื่อ "huy" อยู่แล้ว \(huy\.sabuytube\.xyz\) บน domain sabuytube\.xyz/);
  assert.equal(s.callLog(), '');
  assert.equal(snapshot(s.data), before);
  assert.ok(fs.existsSync(path.join(dir, 'config.yml')));
});

test('create-tunnel.js refuses a different-case name on the same domain (Huy vs huy)', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  const before = snapshot(s.data);
  const r = s.run('create-tunnel.js', ['Huy', 'other.SabuYTube.xyz', '3000']);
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

test('create-tunnel.js: existing name on the same domain (domain with own token) → refused BEFORE the Cloudflare API (no orphan tunnel)', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  fs.writeFileSync(path.join(s.data, 'domains.config.json'), JSON.stringify({ domains: [{ domain: 'sabuytube.xyz', zoneId: 'b'.repeat(32), apiToken: 'fake-token' }] }));
  const before = snapshot(s.data);
  const r = s.run('create-tunnel.js', ['huy', 'other.sabuytube.xyz', '3000']);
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

// ───────────── same name on a DIFFERENT domain → its own id; existing tunnels are never touched ─────────────
// id = folder name (what the whole system keys on, and the name sent to Cloudflare); displayName = what the user typed.
const crypto = require('crypto');
const dirHash = dir => {
  const h = crypto.createHash('sha256');
  for (const f of fs.readdirSync(dir, { recursive: true }).sort()) {
    const full = path.join(dir, f);
    h.update(f);
    if (fs.statSync(full).isFile()) h.update(fs.readFileSync(full));
  }
  return h.digest('hex');
};
const meta = (s, id) => JSON.parse(fs.readFileSync(path.join(s.tunnels, id, 'tunnel.json'), 'utf8'));
const cfg = (s, id) => fs.readFileSync(path.join(s.tunnels, id, 'config.yml'), 'utf8');
const folders = s => fs.readdirSync(s.tunnels).sort();
const lockFile = s => path.join(s.data, '.create-tunnel.lock');

test('same name on another domain (CLI, no Domains list): new id + displayName, existing folder byte-identical', t => {
  const s = setup(t);
  const huy = s.existing('huy', 'huy.sabuytube.xyz');
  const before = dirHash(huy);
  const r = s.run('create-tunnel.js', ['huy', 'huy.novaonehub.club', '3000']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`CREATED:${UUID}`));
  assert.match(r.stdout, /^NAME:huy-novaonehub$/m);
  assert.match(s.callLog(), /cloudflared tunnel create huy-novaonehub$/m); // Cloudflare name = id, never the bare "huy"
  assert.doesNotMatch(s.callLog(), /tunnel create huy$/m);
  assert.deepEqual(folders(s), ['huy', 'huy-novaonehub']);
  assert.equal(meta(s, 'huy-novaonehub').displayName, 'huy');
  assert.match(cfg(s, 'huy-novaonehub'), /hostname: huy\.novaonehub\.club/);
  assert.equal(dirHash(huy), before);
  assert.equal(fs.existsSync(lockFile(s)), false); // lock released
});

test('same name, a third domain → third id; same name again on a domain already holding it → 409, nothing changes', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  assert.equal(s.run('create-tunnel.js', ['huy', 'huy.novaonehub.club', '3000']).status, 0);
  const r3 = s.run('create-tunnel.js', ['huy', 'huy.example.org', '3000']);
  assert.equal(r3.status, 0, r3.stderr);
  assert.match(r3.stdout, /^NAME:huy-example$/m);
  assert.equal(meta(s, 'huy-example').displayName, 'huy');

  // huy is now on sabuytube.xyz, novaonehub.club and example.org. The derived tunnels answer to "huy" too (displayName).
  const before = snapshot(s.data), calls = s.callLog();
  for (const host of ['x.sabuytube.xyz', 'x.novaonehub.club', 'x.example.org']) {
    const r = s.run('create-tunnel.js', ['huy', host, '3000']);
    assert.equal(r.status, 1, host);
    assert.match(r.stderr, /\[TUNNEL_CONFLICT\].*มี tunnel ชื่อ "huy"/, host);
  }
  const named = s.run('create-tunnel.js', ['huy', 'y.novaonehub.club', '3000']);
  assert.match(named.stderr, /\[id: huy-novaonehub\]/); // names the real tunnel that collides
  assert.equal(snapshot(s.data), before);
  assert.equal(s.callLog(), calls);
});

test('same name on another domain is case-insensitive too (HUY) and keeps the typed casing as displayName', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  const r = s.run('create-tunnel.js', ['HUY', 'huy.novaonehub.club', '3000']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^NAME:HUY-novaonehub$/m);
  assert.equal(meta(s, 'HUY-novaonehub').displayName, 'HUY');
});

test('derived id already used by another tunnel → fuller domain, then a counter; neither is overwritten', t => {
  const s = setup(t);
  const huy = s.existing('huy', 'huy.sabuytube.xyz');
  const taken1 = s.existing('huy-novaonehub', 'a.example.com');
  const h1 = [dirHash(huy), dirHash(taken1)];
  const r = s.run('create-tunnel.js', ['huy', 'huy.novaonehub.club', '3000']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^NAME:huy-novaonehub-club$/m);
  const taken2 = path.join(s.tunnels, 'huy-novaonehub-club');
  const h2 = dirHash(taken2);
  fs.rmSync(path.join(taken2, 'tunnel.json')); // make it look like a different tunnel with no displayName
  fs.writeFileSync(path.join(taken2, 'config.yml'), 'tunnel: x\ningress:\n  - hostname: b.example.com\n    service: http://localhost:1\n');
  const r2 = s.run('create-tunnel.js', ['huy', 'zzz.novaonehub.club', '3000']);
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /^NAME:huy-novaonehub-club-2$/m);
  assert.deepEqual([dirHash(huy), dirHash(taken1)], h1);
  assert.notEqual(h2, '');
});

test('same name on another domain through a domain with its own token: Cloudflare API gets the id as the tunnel name', t => {
  const s = setup(t);
  const huy = s.existing('huy', 'huy.sabuytube.xyz');
  const before = dirHash(huy);
  fs.writeFileSync(path.join(s.data, 'domains.config.json'), JSON.stringify({ domains: [
    { domain: 'sabuytube.xyz', zoneId: 'a'.repeat(32) },
    { domain: 'novaonehub.club', zoneId: 'b'.repeat(32), apiToken: 'fake-token' },
  ] }));
  const r = s.run('create-tunnel.js', ['huy', 'huy.novaonehub.club', '3000'], { STUB_API: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`CREATED:${UUID2}`));
  assert.match(r.stdout, /^NAME:huy-novaonehub$/m);
  assert.match(s.callLog(), /cf POST \/client\/v4\/accounts\/acct-novaone\/cfd_tunnel token=fake-token name=huy-novaonehub$/m);
  assert.doesNotMatch(s.callLog(), /name=huy$/m);
  assert.doesNotMatch(s.callLog(), /^cloudflared/m); // API path: cloudflared never ran
  assert.ok(fs.existsSync(path.join(s.tunnels, 'huy-novaonehub', `${UUID2}.json`)));
  assert.match(cfg(s, 'huy-novaonehub'), new RegExp(`tunnel: ${UUID2}`));
  assert.equal(meta(s, 'huy-novaonehub').displayName, 'huy');
  assert.equal(dirHash(huy), before);
});

test('configured domains decide "same domain" (multi-label suffix), not just the last two labels', t => {
  const s = setup(t);
  s.existing('huy', 'huy.shop.example.co.th');
  fs.writeFileSync(path.join(s.data, 'domains.config.json'), JSON.stringify({ domains: [
    { domain: 'shop.example.co.th', zoneId: 'a'.repeat(32) }, { domain: 'blog.example.co.th', zoneId: 'b'.repeat(32) },
  ] }));
  const other = s.run('create-tunnel.js', ['huy', 'huy.blog.example.co.th', '3000']);
  assert.equal(other.status, 0, other.stderr); // different configured domains although both end in example.co.th
  assert.match(other.stdout, /^NAME:huy-blog-example-co$/m);
  const same = s.run('create-tunnel.js', ['huy', 'x.shop.example.co.th', '3000']);
  assert.equal(same.status, 1);
  assert.match(same.stderr, /TUNNEL_CONFLICT/);
});

test('retry: a leftover folder is re-created under its OWN name (stale displayName cleared) but never reused as a derived id', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  const stale = path.join(s.tunnels, 'huy-novaonehub');
  fs.mkdirSync(stale, { recursive: true });
  fs.writeFileSync(path.join(stale, 'tunnel.json'), '{"autostart":true,"displayName":"old"}');
  const plain = path.join(s.tunnels, 'plain');
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, 'tunnel.json'), '{"autostart":false,"displayName":"old"}');
  const r = s.run('create-tunnel.js', ['huy', 'huy.novaonehub.club', '3000']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^NAME:huy-novaonehub-club$/m); // the leftover huy-novaonehub is taken, not inherited
  assert.equal(meta(s, 'huy-novaonehub-club').displayName, 'huy');
  assert.equal(fs.readFileSync(path.join(stale, 'tunnel.json'), 'utf8'), '{"autostart":true,"displayName":"old"}');
  assert.equal(s.run('create-tunnel.js', ['plain', 'plain.example.com', '3000']).status, 0);
  assert.equal('displayName' in meta(s, 'plain'), false);
  // and creating the same thing again is now refused, not overwritten
  const again = s.run('create-tunnel.js', ['huy', 'huy2.novaonehub.club', '3000']);
  assert.equal(again.status, 1);
});

test('race: two creates of the same name on the same domain at once → exactly one wins, no overwrite', async t => {
  const s = setup(t);
  const slow = { STUB_CREATE_DELAY_MS: '700' }; // widen the check→write window the lock must cover
  const [a, b] = await Promise.all([
    s.runAsync('create-tunnel.js', ['huy', 'a.sabuytube.xyz', '3000'], slow),
    s.runAsync('create-tunnel.js', ['huy', 'b.sabuytube.xyz', '3000'], slow),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [0, 1], `${a.stderr}\n${b.stderr}`);
  const [win, lose] = a.status === 0 ? [a, b] : [b, a];
  assert.match(lose.stderr, /\[TUNNEL_CONFLICT\]/);
  assert.deepEqual(folders(s), ['huy']);
  assert.equal((s.callLog().match(/tunnel create/g) || []).length, 1); // loser never reached Cloudflare
  assert.match(cfg(s, 'huy'), a.status === 0 ? /a\.sabuytube\.xyz/ : /b\.sabuytube\.xyz/);
  assert.match(win.stdout, /^NAME:huy$/m);
  assert.equal(fs.existsSync(lockFile(s)), false);
});

test('race: same name on two different domains at once → two distinct ids, both intact', async t => {
  const s = setup(t);
  const slow = { STUB_CREATE_DELAY_MS: '500' };
  const [a, b] = await Promise.all([
    s.runAsync('create-tunnel.js', ['huy', 'huy.sabuytube.xyz', '3000'], slow),
    s.runAsync('create-tunnel.js', ['huy', 'huy.novaonehub.club', '3000'], slow),
  ]);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  const ids = [a, b].map(r => r.stdout.match(/^NAME:(\S+)$/m)[1]);
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.includes('huy'));
  assert.deepEqual(folders(s), ids.slice().sort());
  const [ida, idb] = ids;
  assert.match(cfg(s, ida), /hostname: huy\.sabuytube\.xyz/);
  assert.match(cfg(s, idb), /hostname: huy\.novaonehub\.club/);
});

test('a lock left by a crashed creator (dead pid) is taken over; a refusal also releases the lock', t => {
  const s = setup(t);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(lockFile(s), String(dead));
  const ok = s.run('create-tunnel.js', ['fresh', 'fresh.example.com', '3000']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(fs.existsSync(lockFile(s)), false);
  const no = s.run('create-tunnel.js', ['fresh', 'other.example.com', '3000']);
  assert.equal(no.status, 1);
  assert.equal(fs.existsSync(lockFile(s)), false);
});

test('legacy tunnels (no displayName) list as displayName = id; the new one lists its typed name', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  assert.equal(s.run('create-tunnel.js', ['huy', 'huy.novaonehub.club', '3000']).status, 0);
  const r = s.run('tunnel-status.js', []);
  assert.equal(r.status, 0, r.stderr);
  const list = Object.fromEntries(JSON.parse(r.stdout).tunnels.map(x => [x.name, x]));
  assert.equal(list['huy'].displayName, 'huy');
  assert.equal(list['huy-novaonehub'].displayName, 'huy');
  assert.equal(list['huy-novaonehub'].hostname, 'huy.novaonehub.club');
  assert.equal(list['huy'].hostname, 'huy.sabuytube.xyz');
});

test('deleting the new tunnel by its id leaves the original (same displayName) untouched', t => {
  const s = setup(t);
  const huy = s.existing('huy', 'huy.sabuytube.xyz');
  assert.equal(s.run('create-tunnel.js', ['huy', 'huy.novaonehub.club', '3000']).status, 0);
  const before = dirHash(huy);
  const calls0 = s.callLog().split('\n').length;
  const code = `require(${JSON.stringify(path.join(s.root, 'scripts', 'delete-tunnel.js'))}).deleteTunnel('huy-novaonehub').then(() => process.exit(0))`;
  const r = spawnSync(process.execPath, ['-e', code], { cwd: s.cwd, env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(folders(s), ['huy']);
  assert.equal(dirHash(huy), before);
  const deleteCalls = s.callLog().split('\n').slice(calls0).join('\n');
  assert.match(deleteCalls, /tunnel cleanup huy-novaonehub$/m);
  assert.match(deleteCalls, /tunnel delete -f huy-novaonehub$/m);
  assert.doesNotMatch(deleteCalls, /(cleanup|-f) huy$/m); // the original's Cloudflare tunnel is never addressed
});

test('derived id skips a leftover folder (tunnel.json only) so it cannot inherit an old autostart', t => {
  const s = setup(t);
  s.existing('huy', 'huy.sabuytube.xyz');
  const left = path.join(s.tunnels, 'huy-novaonehub');
  fs.mkdirSync(left, { recursive: true });
  fs.writeFileSync(path.join(left, 'tunnel.json'), '{"autostart":true}'); // old, no config/cred → not a "tunnel"
  const r = s.run('create-tunnel.js', ['huy', 'huy.novaonehub.club', '3000']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^NAME:huy-novaonehub-club$/m);
  assert.equal(fs.readFileSync(path.join(left, 'tunnel.json'), 'utf8'), '{"autostart":true}');
  assert.notEqual(meta(s, 'huy-novaonehub-club').autostart, true);
});

// cert.pem being a directory makes the copy that follows mkdir fail — a real post-mkdir failure.
const breakAfterMkdir = s => fs.mkdirSync(path.join(s.home, '.cloudflared', 'cert.pem'), { recursive: true });

test('create-tunnel.js failing after mkdir removes the folder THIS run created', t => {
  const s = setup(t);
  breakAfterMkdir(s);
  const r = s.run('create-tunnel.js', ['fresh', 'fresh.example.com', '3000']);
  assert.equal(r.status, 1);
  assert.equal(fs.existsSync(path.join(s.tunnels, 'fresh')), false);
  assert.equal(fs.existsSync(lockFile(s)), false);
});

test('create-tunnel.js failing after mkdir leaves a folder that existed before untouched', t => {
  const s = setup(t);
  breakAfterMkdir(s);
  const d = path.join(s.tunnels, 'stale');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'tunnel.json'), '{"autostart":false}');
  const r = s.run('create-tunnel.js', ['stale', 'stale.example.com', '3000']);
  assert.equal(r.status, 1);
  assert.equal(fs.readFileSync(path.join(d, 'tunnel.json'), 'utf8'), '{"autostart":false}');
});
