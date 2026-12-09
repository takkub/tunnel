const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// huy and huy-novaonehub coexist (prefix ids). The delete/cleanup CLIs must treat names
// as exact: removing "huy" may never stop a container, delete a Cloudflare tunnel, drop a
// DNS route/CNAME or remove a folder of "huy-novaonehub" — and vice versa. Real child
// processes run against a temp TUNNEL_ROOT/DATA_DIR/HOME; a --require stub fakes docker,
// cloudflared and api.cloudflare.com and logs every call. Nothing real is touched.
const SCRIPTS = path.join(__dirname, '..');
const U_HUY = '11111111-1111-1111-1111-111111111111';
const U_NOVA = '22222222-2222-2222-2222-222222222222';
const Z = 'abcdef0123456789abcdef0123456789';

const STUB = `
const fs = require('fs'), cp = require('child_process'), https = require('https'), { EventEmitter } = require('events');
const log = s => fs.appendFileSync(process.env.STUB_CALLS, s + '\\n');
// docker/cloudflared as real substring-happy tools: a --filter name= returns BOTH huy containers.
cp.execSync = cmd => {
  log('exec ' + cmd);
  if (/^cloudflared --version/.test(cmd)) return 'v';
  if (/^docker ps -a --filter name=/.test(cmd)) return 'c-huy\\nc-nova\\n';
  if (/^docker ps -a --format/.test(cmd)) return 'c-huy cloudflared-tunnel-huy\\nc-nova cloudflared-tunnel-huy-novaonehub\\nc-web tunnel-web\\n';
  if (/^cloudflared tunnel list/.test(cmd))
    return 'ID NAME CREATED\\n${U_NOVA} huy-novaonehub 2026-01-01\\n${U_HUY} huy 2026-01-01\\n';
  if (/tunnel route dns list/.test(cmd))
    return 'huy.sabuytube.xyz ${U_HUY}\\nhuy-nova.novaonehub.club ${U_NOVA}\\nhuy.other.club ${U_NOVA}\\n';
  return '';
};
https.request = (opts, cb) => {
  log('https ' + opts.method + ' ' + opts.path);
  const req = new EventEmitter();
  req.end = () => setImmediate(() => {
    const res = new EventEmitter();
    cb(res);
    let result = [];
    if (opts.method === 'GET' && /dns_records/.test(opts.path)) result = [
      { id: 'rec-huy', type: 'CNAME', name: 'huy.sabuytube.xyz', content: '${U_HUY}.cfargotunnel.com' },
      { id: 'rec-nova', type: 'CNAME', name: 'huy-nova.novaonehub.club', content: '${U_NOVA}.cfargotunnel.com' },
      { id: 'rec-other', type: 'CNAME', name: 'huy.other.club', content: '${U_NOVA}.cfargotunnel.com' },
    ];
    res.emit('data', JSON.stringify({ success: true, result }));
    res.emit('end');
  });
  return req;
};
`;

function setup(t) {
  const [root, data, home, cwd] = ['root', 'data', 'home', 'cwd'].map(n => fs.mkdtempSync(path.join(os.tmpdir(), `exact-${n}-`)));
  t.after(() => { for (const d of [root, data, home, cwd]) fs.rmSync(d, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'scripts'));
  for (const f of fs.readdirSync(SCRIPTS)) if (f.endsWith('.js')) fs.copyFileSync(path.join(SCRIPTS, f), path.join(root, 'scripts', f));
  fs.writeFileSync(path.join(data, 'runtime.config.json'), JSON.stringify({ mode: 'native' }));
  fs.writeFileSync(path.join(cwd, 'stub.js'), STUB);
  const calls = path.join(cwd, 'calls.log');
  fs.writeFileSync(calls, '');
  const tunnels = path.join(data, 'tunnels');
  const mk = (name, host, uuid) => {
    const d = path.join(tunnels, name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'config.yml'), `tunnel: ${uuid}\ningress:\n  - hostname: ${host}\n    service: http://localhost:1\n  - service: http_status:404\n`);
    fs.writeFileSync(path.join(d, `${uuid}.json`), '{}');
  };
  mk('huy', 'huy.sabuytube.xyz', U_HUY);
  mk('huy-novaonehub', 'huy-nova.novaonehub.club', U_NOVA);
  const env = {
    ...process.env, TUNNEL_ROOT: root, TUNNEL_DATA_DIR: data, HOME: home, USERPROFILE: home,
    CLOUDFLARE_API_TOKEN: 'fake-token', ZONE_ID: Z, STUB_CALLS: calls,
    NODE_OPTIONS: `--require ${path.join(cwd, 'stub.js').replace(/\\/g, '/')}`,
  };
  // steps: [waitForOutputRegex, textToSend] — keys are sent only once the prompt is on screen
  const run = (script, args, steps) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [path.join(root, 'scripts', script), ...args], { cwd, env });
    let out = '', i = 0;
    const timer = setTimeout(() => { c.kill(); reject(new Error('timeout\n' + out)); }, 30000);
    // a text array = separate keystrokes (the picker compares each stdin chunk as ONE key)
    const send = keys => [].concat(keys).forEach((k, n) => setTimeout(() => c.stdin.write(k), 150 * n));
    // once the last key is sent, close stdin: a resumed pipe would otherwise keep force-delete alive forever
    const pump = () => {
      while (i < steps.length && steps[i][0].test(out)) {
        send(steps[i][1]);
        if (++i === steps.length) setTimeout(() => c.stdin.end(), 1500);
      }
    };
    c.stdout.on('data', d => { out += d; pump(); });
    c.stderr.on('data', d => { out += d; });
    c.on('close', status => { clearTimeout(timer); resolve({ status, out }); });
  });
  const callLog = () => fs.readFileSync(calls, 'utf8');
  return { tunnels, run, callLog };
}

const UP_ENTER = '\u001b[A\r';
const forceDelete = (s, name) => s.run('force-delete-tunnel.js', [name], [[/FORCE DELETE tunnel/, UP_ENTER]]);
// cleanup-tunnel picker order = `cloudflared tunnel list` order: [huy-novaonehub, huy]
const cleanup = (s, idx) => s.run('cleanup-tunnel.js', [], [
  [/Select Tunnel to Cleanup/, [...Array(idx).fill('\u001b[B'), '\r']],
  [/to confirm/, 'yes\n'],
]);

const FOREIGN = {
  huy: /huy-novaonehub|c-nova|c-web|22222222-2222|rec-nova|rec-other|novaonehub\.club|huy\.other\.club/,
  'huy-novaonehub': /c-huy\b|c-web|11111111-1111|rec-huy|sabuytube/,
};

function assertOnlyTouched(s, victim, other) {
  const log = s.callLog();
  // every mutating call must name only the victim's identifiers
  const mutating = log.split('\n').filter(l => /docker (stop|rm)|tunnel delete|route dns delete|https DELETE/.test(l)).join('\n');
  assert.ok(mutating, 'expected some deletions to be attempted');
  assert.doesNotMatch(mutating, FOREIGN[victim], `${victim}: touched ${other}\n${mutating}`);
  assert.doesNotMatch(log, /docker ps -a --filter/); // substring query must be gone
  assert.equal(fs.existsSync(path.join(s.tunnels, victim)), false);
  assert.ok(fs.existsSync(path.join(s.tunnels, other, 'config.yml')), `${other} folder must survive`);
}

test('force-delete "huy" never touches huy-novaonehub (container, CF tunnel, DNS route, folder)', async t => {
  const s = setup(t);
  const r = await forceDelete(s, 'huy');
  assert.equal(r.status, 0, r.out);
  assert.match(s.callLog(), /docker stop c-huy/);
  assert.match(s.callLog(), new RegExp(`tunnel delete -f ${U_HUY}`));
  assert.match(s.callLog(), new RegExp(`route dns delete ${U_HUY} huy\\.sabuytube\\.xyz`));
  assertOnlyTouched(s, 'huy', 'huy-novaonehub');
});

test('force-delete "huy-novaonehub" never touches huy', async t => {
  const s = setup(t);
  const r = await forceDelete(s, 'huy-novaonehub');
  assert.equal(r.status, 0, r.out);
  assert.match(s.callLog(), /docker rm c-nova/);
  assert.match(s.callLog(), new RegExp(`route dns delete ${U_NOVA} huy-nova\\.novaonehub\\.club`));
  assertOnlyTouched(s, 'huy-novaonehub', 'huy');
});

test('cleanup "huy" never touches huy-novaonehub (incl. its CNAMEs, even ones whose hostname contains "huy")', async t => {
  const s = setup(t);
  const r = await cleanup(s, 1);
  assert.equal(r.status, 0, r.out);
  assert.match(s.callLog(), /docker stop c-huy/);
  assert.match(s.callLog(), /https DELETE .*rec-huy/);
  assertOnlyTouched(s, 'huy', 'huy-novaonehub');
});

test('cleanup "huy-novaonehub" never touches huy', async t => {
  const s = setup(t);
  const r = await cleanup(s, 0);
  assert.equal(r.status, 0, r.out);
  assert.match(s.callLog(), /https DELETE .*rec-nova/);
  assertOnlyTouched(s, 'huy-novaonehub', 'huy');
});

test('quick-delete "huy" resolves the exact tunnel (list has huy-novaonehub first)', async t => {
  const s = setup(t);
  const r = await s.run('quick-delete-tunnel.js', ['huy'], []);
  assert.equal(r.status, 0, r.out);
  assert.match(s.callLog(), new RegExp(`tunnel delete -f ${U_HUY}`));
  assert.doesNotMatch(s.callLog(), new RegExp(`delete.*${U_NOVA}`));
});

test('tunnel-match: no substring matches', () => {
  const m = require('../tunnel-match');
  assert.deepEqual(m.exactContainerIds('a cloudflared-tunnel-huy-novaonehub\nb cloudflared-tunnel-huy\n', 'huy'), ['b']);
  assert.equal(m.findTunnelInList(`${U_NOVA} huy-novaonehub x\n`, 'huy'), null);
  assert.deepEqual(m.routeHostnamesFor(`huy.a.com ${U_NOVA}\nx.b.com ${U_HUY}\n`, U_HUY, []), ['x.b.com']);
  assert.deepEqual(m.routeHostnamesFor('huy.a.com\n', 'huy', []), []); // name fallback is never an id
});
