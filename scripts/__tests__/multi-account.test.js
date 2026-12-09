const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Per-domain Cloudflare API tokens (domain in another account than the global
// token's). Everything here is fake: tokens are literals, Cloudflare is an
// injected `request`/`upsertTunnelCname` fake — no network, no real token.
// Same temp-root pattern as dns-route-core.test.js (DATA_DIR is resolved from
// TUNNEL_ROOT/TUNNEL_DATA_DIR at require time).
const FILES = [
  'domains.js', 'settings-store.js', 'runtime.js', 'cloudflared-bin.js', 'cloudflare-api.js',
  'tunnel-account.js', 'tunnel-guard.js', 'dns-route-core.js', 'auth-gate-cf-rule.js', 'auth-gate-country.js', 'delete-tunnel.js', 'ui-helper.js',
];

function setup(t, { globalToken = 'global-tok', globalZone } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-account-root-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-account-data-'));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  for (const f of FILES) fs.copyFileSync(path.join(__dirname, '..', f), path.join(root, 'scripts', f));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // Any real network call fails the test loudly (see dns-route-core.test.js withEnv).
  t.mock.method(require('https'), 'request', () => { throw new Error('real network call attempted in a unit test'); });

  // '' (not undefined) so a dotenv load of a real .env can't refill it.
  const prev = { T: process.env.CLOUDFLARE_API_TOKEN, Z: process.env.ZONE_ID };
  process.env.CLOUDFLARE_API_TOKEN = globalToken || '';
  process.env.ZONE_ID = globalZone || '';
  t.after(() => {
    if (prev.T === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = prev.T;
    if (prev.Z === undefined) delete process.env.ZONE_ID; else process.env.ZONE_ID = prev.Z;
  });

  for (const f of FILES) delete require.cache[require.resolve(path.join(root, 'scripts', f))];
  const pr = process.env.TUNNEL_ROOT, pd = process.env.TUNNEL_DATA_DIR;
  process.env.TUNNEL_ROOT = root;
  process.env.TUNNEL_DATA_DIR = dataDir;
  try {
    const m = f => require(path.join(root, 'scripts', f));
    return {
      root, dataDir,
      domains: m('domains.js'), tunnelAccount: m('tunnel-account.js'), dnsRouteCore: m('dns-route-core.js'),
      store: m('settings-store.js'), cfRule: m('auth-gate-cf-rule.js'), cloudflareApi: m('cloudflare-api.js'),
    };
  } finally {
    if (pr === undefined) delete process.env.TUNNEL_ROOT; else process.env.TUNNEL_ROOT = pr;
    if (pd === undefined) delete process.env.TUNNEL_DATA_DIR; else process.env.TUNNEL_DATA_DIR = pd;
  }
}

const TWO_DOMAINS = [
  { domain: 'a.com', zoneId: '11111111111111111111111111111111' },                                  // no own token -> global
  { domain: 'b.org', zoneId: '22222222222222222222222222222222', apiToken: 'tok-b-secret' },        // own token (other account)
  { domain: 'deep.b.org', zoneId: '33333333333333333333333333333333', apiToken: 'tok-deep' },    // more specific suffix
];

// ---- resolver ---------------------------------------------------------------

test('resolveCredentials: own token for its domain, global fallback for the rest, longest suffix wins', (t) => {
  const { domains } = setup(t);
  domains.saveDomains(TWO_DOMAINS);

  const a = domains.resolveCredentials('app.a.com');
  assert.deepEqual([a.zoneId, a.apiToken, a.tokenSource, a.ownToken], ['11111111111111111111111111111111', 'global-tok', 'global', false]);

  const b = domains.resolveCredentials('x.b.org');
  assert.deepEqual([b.zoneId, b.apiToken, b.tokenSource, b.ownToken], ['22222222222222222222222222222222', 'tok-b-secret', 'domain', true]);

  const deep = domains.resolveCredentials('x.deep.b.org');
  assert.deepEqual([deep.zoneId, deep.apiToken, deep.domain], ['33333333333333333333333333333333', 'tok-deep', 'deep.b.org']);
});

test('resolveCredentials: hostname matching no configured domain -> nothing (never guesses a zone or token)', (t) => {
  const { domains } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const r = domains.resolveCredentials('nope.example.net');
  assert.deepEqual([r.zoneId, r.apiToken, r.source], [null, null, null]);
  // not even a "b.org"-lookalike
  assert.equal(domains.resolveCredentials('notb.org').zoneId, null);
});

test('resolveCredentials: legacy install (no domains.config.json) keeps using global token + settings zone', (t) => {
  const { domains } = setup(t, { globalToken: 'legacy-tok', globalZone: '66666666666666666666666666666666' });
  const r = domains.resolveCredentials('anything.example.com');
  assert.deepEqual([r.zoneId, r.apiToken, r.source, r.tokenSource], ['66666666666666666666666666666666', 'legacy-tok', 'settings', 'global']);
});

test('resolveCredentials: domain without own token and no global token -> null token (not undefined/garbage)', (t) => {
  const { domains } = setup(t, { globalToken: '' });
  domains.saveDomains([{ domain: 'a.com', zoneId: '11111111111111111111111111111111' }]);
  const r = domains.resolveCredentials('x.a.com');
  assert.equal(r.zoneId, '11111111111111111111111111111111');
  assert.equal(r.apiToken, null);
});

test('token-change / no-cache: editing the token file changes the very next resolve', (t) => {
  const { domains } = setup(t);
  domains.saveDomains([{ domain: 'b.org', zoneId: '22222222222222222222222222222222', apiToken: 'old-tok' }]);
  assert.equal(domains.resolveCredentials('x.b.org').apiToken, 'old-tok');
  domains.saveDomains([{ domain: 'b.org', zoneId: '22222222222222222222222222222222', apiToken: 'new-tok' }]);
  assert.equal(domains.resolveCredentials('x.b.org').apiToken, 'new-tok');
  domains.saveDomains([{ domain: 'b.org', zoneId: '22222222222222222222222222222222' }]); // cleared -> global
  assert.equal(domains.resolveCredentials('x.b.org').apiToken, 'global-tok');
});

test('resolveZone keeps its old shape (no token leaks through it)', (t) => {
  const { domains } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  assert.deepEqual(domains.resolveZone('x.b.org'), { zoneId: '22222222222222222222222222222222', domain: 'b.org', source: 'domains' });
});

test('domains-file: saved with mode 0600, entries without apiToken (pre-existing installs) still load', { skip: process.platform === 'win32' && 'POSIX modes' }, (t) => {
  const { domains } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  assert.equal(fs.statSync(domains.CONFIG_PATH).mode & 0o777, 0o600);
});

test('domains-file: an old-format file (no apiToken keys) loads and resolves via global', (t) => {
  const { domains, dataDir } = setup(t);
  fs.writeFileSync(path.join(dataDir, 'domains.config.json'), JSON.stringify({ domains: [{ domain: 'old.com', zoneId: '77777777777777777777777777777777' }] }));
  const r = domains.resolveCredentials('www.old.com');
  assert.deepEqual([r.zoneId, r.apiToken, r.ownToken], ['77777777777777777777777777777777', 'global-tok', false]);
});

test('listZoneCredentials (cleanup-all-cnames / list-cnames): one token per zone', (t) => {
  const { domains } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const byZone = Object.fromEntries(domains.listZoneCredentials().map(z => [z.zoneId, z.apiToken]));
  assert.deepEqual(byZone, { '11111111111111111111111111111111': 'global-tok', '22222222222222222222222222222222': 'tok-b-secret', '33333333333333333333333333333333': 'tok-deep' });
});

test('listZoneCredentials: legacy single zone -> the settings zone with the global token', (t) => {
  const { domains } = setup(t, { globalToken: 'g', globalZone: '55555555555555555555555555555555' });
  assert.deepEqual(domains.listZoneCredentials().map(z => [z.zoneId, z.apiToken]), [['55555555555555555555555555555555', 'g']]);
});

// ---- route DNS --------------------------------------------------------------

function makeTunnel(dataDir, name, tunnelId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', credentials) {
  const dir = path.join(dataDir, 'tunnels', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.yml'), `tunnel: ${tunnelId}\ncredentials-file: x.json\n`);
  if (credentials) fs.writeFileSync(path.join(dir, `${tunnelId}.json`), JSON.stringify(credentials));
  return dir;
}

test('route-dns-token: each hostname is routed with ITS domain\'s token + zone', async (t) => {
  const { domains, dnsRouteCore, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  makeTunnel(dataDir, 'tun');
  const calls = [];
  const upsertTunnelCname = async (zoneId, hostname, tunnelId, apiToken) => { calls.push({ zoneId, hostname, apiToken }); return { ok: true, action: 'created' }; };
  const opts = { tunnelsDir: path.join(dataDir, 'tunnels'), upsertTunnelCname };

  assert.equal((await dnsRouteCore.routeDns('tun', 'app.a.com', opts)).ok, true);
  assert.equal((await dnsRouteCore.routeDns('tun', 'app.b.org', opts)).ok, true);
  assert.deepEqual(calls, [
    { zoneId: '11111111111111111111111111111111', hostname: 'app.a.com', apiToken: 'global-tok' },
    { zoneId: '22222222222222222222222222222222', hostname: 'app.b.org', apiToken: 'tok-b-secret' },
  ]);
});

test('dns-error: permission error on a domain token names the domain, never retries with the global token, never prints the token', async (t) => {
  const { domains, dnsRouteCore, dataDir, cloudflareApi } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  makeTunnel(dataDir, 'tun');
  const tokensSeen = [];
  // Uses the real formatCfErrors so the permission wording is the shipped one.
  const upsertTunnelCname = async (zoneId, hostname, tunnelId, apiToken) => {
    tokensSeen.push(apiToken);
    return { ok: false, error: cloudflareApi.formatCfErrors({ errors: [{ code: 9109, message: 'Unauthorized to access requested resource' }] }) };
  };
  const result = await dnsRouteCore.routeDns('tun', 'app.b.org', { tunnelsDir: path.join(dataDir, 'tunnels'), upsertTunnelCname });
  assert.equal(result.ok, false);
  assert.match(result.message, /b\.org/);
  assert.match(result.message, /Zone > DNS > Edit/);
  assert.match(result.message, /domain token/);
  assert.deepEqual(tokensSeen, ['tok-b-secret']); // exactly one attempt, with the domain's token only
  assert.ok(!result.message.includes('tok-b-secret'));
});

test('route DNS refuses a hostname whose zone is in a different account than the tunnel', async (t) => {
  const { domains, dnsRouteCore, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  makeTunnel(dataDir, 'tun', undefined, { AccountTag: 'acct-1', TunnelSecret: 's', TunnelID: 'x' });
  let upserted = false;
  const result = await dnsRouteCore.routeDns('tun', 'app.b.org', {
    tunnelsDir: path.join(dataDir, 'tunnels'),
    upsertTunnelCname: async () => { upserted = true; return { ok: true, action: 'created' }; },
    cfRequest: async () => ({ success: true, result: { account: { id: 'acct-2' } } }),
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /different Cloudflare account/);
  assert.equal(upserted, false);
});

test('route DNS proceeds when the zone is in the tunnel\'s own account', async (t) => {
  const { domains, dnsRouteCore, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  makeTunnel(dataDir, 'tun', undefined, { AccountTag: 'acct-2', TunnelSecret: 's', TunnelID: 'x' });
  const result = await dnsRouteCore.routeDns('tun', 'app.b.org', {
    tunnelsDir: path.join(dataDir, 'tunnels'),
    upsertTunnelCname: async () => ({ ok: true, action: 'created' }),
    cfRequest: async () => ({ success: true, result: { account: { id: 'acct-2' } } }),
  });
  assert.equal(result.ok, true);
});

// ---- create / delete tunnel in the domain's account --------------------------

function fakeCf(handlers) {
  const calls = [];
  const request = async (method, urlPath, token, body) => {
    calls.push({ method, urlPath, token, body });
    const h = handlers.find(x => x.method === method && x.match.test(urlPath));
    if (!h) throw new Error(`unexpected ${method} ${urlPath}`);
    return typeof h.res === 'function' ? h.res(body) : h.res;
  };
  return { calls, request };
}

test('autostart-run: tunnel for a domain with its own token is created in ITS account; credentials file is what cloudflared needs', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const cf = fakeCf([
    { method: 'GET', match: /\/zones\/22222222222222222222222222222222$/, res: { success: true, result: { account: { id: 'acct-2' } } } },
    { method: 'POST', match: /\/accounts\/acct-2\/cfd_tunnel$/, res: b => ({ success: true, result: { id: '11111111-2222-3333-4444-555555555555', name: b.name } }) },
  ]);
  const configDir = path.join(dataDir, 'tunnels', 'tun-b');
  const r = await tunnelAccount.createTunnelForHostname('tun-b', 'app.b.org', configDir, { request: cf.request });

  assert.equal(r.ok, true);
  assert.equal(r.via, 'api');
  assert.equal(r.tunnelId, '11111111-2222-3333-4444-555555555555');
  assert.ok(cf.calls.every(c => c.token === 'tok-b-secret'), 'every call uses the domain token');
  const post = cf.calls.find(c => c.method === 'POST');
  assert.equal(post.body.name, 'tun-b');
  assert.equal(post.body.config_src, 'local');
  assert.equal(Buffer.from(post.body.tunnel_secret, 'base64').length, 32);

  const cred = JSON.parse(fs.readFileSync(path.join(configDir, `${r.tunnelId}.json`), 'utf8'));
  assert.deepEqual(Object.keys(cred).sort(), ['AccountTag', 'TunnelID', 'TunnelSecret']);
  assert.equal(cred.AccountTag, 'acct-2');
  assert.equal(cred.TunnelID, r.tunnelId);
  assert.equal(cred.TunnelSecret, post.body.tunnel_secret);
});

test('create: domain WITHOUT its own token keeps the cloudflared-CLI path (no API call)', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const cf = fakeCf([]);
  const r = await tunnelAccount.createTunnelForHostname('tun-a', 'app.a.com', path.join(dataDir, 'tunnels', 'tun-a'), { request: cf.request });
  assert.deepEqual([r.ok, r.via], [true, 'cli']);
  assert.equal(cf.calls.length, 0);
});

test('create: legacy install (no domains) keeps the cloudflared-CLI path', async (t) => {
  const { tunnelAccount, dataDir } = setup(t, { globalZone: '55555555555555555555555555555555' });
  const cf = fakeCf([]);
  const r = await tunnelAccount.createTunnelForHostname('t', 'app.example.com', path.join(dataDir, 'tunnels', 't'), { request: cf.request });
  assert.equal(r.via, 'cli');
  assert.equal(cf.calls.length, 0);
});

test('create: missing Account > Cloudflare Tunnel > Edit is reported clearly with the domain, token not echoed', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const cf = fakeCf([
    { method: 'GET', match: /\/zones\/22222222222222222222222222222222$/, res: { success: true, result: { account: { id: 'acct-2' } } } },
    { method: 'POST', match: /cfd_tunnel$/, res: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] } },
  ]);
  const r = await tunnelAccount.createTunnelForHostname('tun-b', 'app.b.org', path.join(dataDir, 'tunnels', 'tun-b'), { request: cf.request });
  assert.equal(r.ok, false);
  assert.match(r.error, /b\.org/);
  assert.match(r.error, /Account > Cloudflare Tunnel > Edit/);
  assert.ok(!r.error.includes('tok-b-secret'));
  assert.equal(fs.existsSync(path.join(dataDir, 'tunnels', 'tun-b')), false, 'no half-written tunnel folder');
});

test('create: zone lookup failure names the domain and the zone-read permission', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const cf = fakeCf([{ method: 'GET', match: /\/zones\//, res: { success: false, errors: [{ code: 9109, message: 'Unauthorized' }] } }]);
  const r = await tunnelAccount.createTunnelForHostname('t', 'app.b.org', path.join(dataDir, 'tunnels', 't'), { request: cf.request });
  assert.equal(r.ok, false);
  assert.match(r.error, /b\.org/);
  assert.match(r.error, /cannot read this zone/);
});

test('delete-cleanup: API-created tunnel is deleted in its account with the domain token (connections first)', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const id = '11111111-2222-3333-4444-555555555555';
  const dir = makeTunnel(dataDir, 'tun-b', id, { AccountTag: 'acct-2', TunnelSecret: 's', TunnelID: id });
  const cf = fakeCf([
    { method: 'GET', match: /\/zones\/22222222222222222222222222222222$/, res: { success: true, result: { account: { id: 'acct-2' } } } },
    { method: 'DELETE', match: /\/cfd_tunnel\/[^/]+\/connections$/, res: { success: true, result: null } },
    { method: 'DELETE', match: /\/cfd_tunnel\/[^/]+$/, res: { success: true, result: { id } } },
  ]);
  const r = await tunnelAccount.deleteTunnelForHostnames(dir, id, ['app.b.org'], { request: cf.request, certAccountId: null });
  assert.equal(r.ok, true);
  assert.deepEqual(cf.calls.map(c => `${c.method} ${c.urlPath}`), [
    'GET /client/v4/zones/22222222222222222222222222222222',
    `DELETE /client/v4/accounts/acct-2/cfd_tunnel/${id}/connections`,
    `DELETE /client/v4/accounts/acct-2/cfd_tunnel/${id}`,
  ]);
  assert.ok(cf.calls.every(c => c.token === 'tok-b-secret'));
});

test('delete: tunnel from the cert.pem account, or domain without own token -> null (caller uses cloudflared CLI)', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const id = '11111111-2222-3333-4444-555555555555';
  const dir = makeTunnel(dataDir, 'tun', id, { AccountTag: 'acct-1', TunnelSecret: 's', TunnelID: id });
  // b.org has an own token but its zone is in acct-2, the tunnel is acct-1 -> not ours to delete via API
  const cf = fakeCf([{ method: 'GET', match: /\/zones\/22222222222222222222222222222222$/, res: { success: true, result: { account: { id: 'acct-2' } } } }]);
  assert.equal(await tunnelAccount.deleteTunnelForHostnames(dir, id, ['app.b.org'], { request: cf.request, certAccountId: null }), null);
  assert.equal(cf.calls.some(c => c.method === 'DELETE'), false);
  // a.com has no own token -> no API attempt at all
  const cf2 = fakeCf([]);
  assert.equal(await tunnelAccount.deleteTunnelForHostnames(dir, id, ['app.a.com'], { request: cf2.request, certAccountId: null }), null);
  assert.equal(cf2.calls.length, 0);
  // no credentials file (old tunnel) -> null
  assert.equal(await tunnelAccount.deleteTunnelForHostnames(path.join(dataDir, 'nowhere'), id, ['app.b.org'], { request: cf2.request, certAccountId: null }), null);
});

test('delete: permission failure is reported with the domain and the missing permission', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const id = '11111111-2222-3333-4444-555555555555';
  const dir = makeTunnel(dataDir, 'tun-b', id, { AccountTag: 'acct-2', TunnelSecret: 's', TunnelID: id });
  const cf = fakeCf([
    { method: 'GET', match: /\/zones\/22222222222222222222222222222222$/, res: { success: true, result: { account: { id: 'acct-2' } } } },
    { method: 'DELETE', match: /connections$/, res: { success: false, errors: [] } },
    { method: 'DELETE', match: /cfd_tunnel\/[^/]+$/, res: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] } },
  ]);
  const r = await tunnelAccount.deleteTunnelForHostnames(dir, id, ['app.b.org'], { request: cf.request, certAccountId: null });
  assert.equal(r.ok, false);
  assert.match(r.error, /b\.org/);
  assert.match(r.error, /Account > Cloudflare Tunnel > Edit/);
});

// ---- auth-gate WAF rule ------------------------------------------------------

test('auth-gate rule: created in the hostname\'s own zone with the domain token (not the global zone)', async (t) => {
  const { domains, cfRule, cloudflareApi } = setup(t, { globalZone: '44444444444444444444444444444444' });
  domains.saveDomains(TWO_DOMAINS);
  const calls = [];
  t.mock.method(cloudflareApi, 'cfApiRequest', async (method, urlPath, token) => {
    calls.push({ method, urlPath, token });
    if (method === 'GET') return { success: true, result: { id: 'rs1', rules: [] } };
    return { success: true, result: { rules: [{ id: 'new-rule' }] } };
  });
  const res = await cfRule.upsertCountryRule('g', 'app.b.org', ['TH'], null);
  assert.deepEqual([res.ok, res.ruleId], [true, 'new-rule']);
  assert.ok(calls.every(c => c.token === 'tok-b-secret' && c.urlPath.includes('/zones/22222222222222222222222222222222/')));

  calls.length = 0;
  t.mock.method(cloudflareApi, 'cfApiRequest', async (method, urlPath, token) => {
    calls.push({ method, urlPath, token });
    return method === 'GET' ? { success: true, result: { id: 'rs1', rules: [{ id: 'new-rule' }] } } : { success: true };
  });
  assert.equal((await cfRule.removeCountryRule('new-rule', 'app.b.org')).ok, true);
  assert.ok(calls.every(c => c.token === 'tok-b-secret' && c.urlPath.includes('/zones/22222222222222222222222222222222/')));
});

test('auth-gate rule: hostname on an undeclared domain fails instead of using the global zone', async (t) => {
  const { domains, cfRule } = setup(t, { globalZone: '44444444444444444444444444444444' });
  domains.saveDomains(TWO_DOMAINS);
  const res = await cfRule.upsertCountryRule('g', 'x.unknown.net', ['TH'], null);
  assert.equal(res.ok, false);
  assert.match(res.error, /x\.unknown\.net/);
});

// ---- review round 1 -----------------------------------------------------------

const ID = '11111111-2222-3333-4444-555555555555';
const ZONE_B_RESPONSE = { success: true, result: { account: { id: 'acct-2' } } };
const AUTH_ERROR = { success: false, errors: [{ code: 10000, message: 'Authentication error' }] };

// F1 — no silent fallback to the cloudflared CLI -------------------------------

test('F1 delete: own-token domain whose zone lookup fails (bad/expired token) + tunnel not in cert.pem account -> error names the domain, no CLI fallback, no delete call', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const dir = makeTunnel(dataDir, 'tun-b', ID, { AccountTag: 'acct-2', TunnelSecret: 's', TunnelID: ID });
  const cf = fakeCf([{ method: 'GET', match: /\/zones\//, res: AUTH_ERROR }]);
  const r = await tunnelAccount.deleteTunnelForHostnames(dir, ID, ['app.b.org'], { request: cf.request, certAccountId: 'acct-1' });
  assert.equal(r.ok, false);
  assert.equal(r.fallbackToCli, false);
  assert.match(r.error, /domain b\.org/);
  assert.match(r.error, /invalid, expired or revoked/);
  assert.equal(cf.calls.some(c => c.method === 'DELETE'), false);
});

test('F1 delete: zone lookup fails but the tunnel IS in the cert.pem account -> null (the cloudflared CLI can reach it)', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const dir = makeTunnel(dataDir, 'tun-b', ID, { AccountTag: 'acct-1', TunnelSecret: 's', TunnelID: ID });
  const cf = fakeCf([{ method: 'GET', match: /\/zones\//, res: AUTH_ERROR }]);
  assert.equal(await tunnelAccount.deleteTunnelForHostnames(dir, ID, ['app.b.org'], { request: cf.request, certAccountId: 'acct-1' }), null);
});

test('F1 delete: API delete fails -> CLI fallback allowed only when the tunnel is in the cert.pem account', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const dir = makeTunnel(dataDir, 'tun-b', ID, { AccountTag: 'acct-2', TunnelSecret: 's', TunnelID: ID });
  const handlers = [
    { method: 'GET', match: /\/zones\//, res: ZONE_B_RESPONSE },
    { method: 'DELETE', match: /connections$/, res: { success: true } },
    { method: 'DELETE', match: /cfd_tunnel\/[^/]+$/, res: AUTH_ERROR },
  ];
  const other = await tunnelAccount.deleteTunnelForHostnames(dir, ID, ['app.b.org'], { request: fakeCf(handlers).request, certAccountId: 'acct-1' });
  assert.deepEqual([other.ok, other.fallbackToCli], [false, false]);
  const same = await tunnelAccount.deleteTunnelForHostnames(dir, ID, ['app.b.org'], { request: fakeCf(handlers).request, certAccountId: 'acct-2' });
  assert.deepEqual([same.ok, same.fallbackToCli], [false, true]);
});

test('F1 readCertAccountId: reads only the accountID out of the cert.pem token block; junk/missing -> null', (t) => {
  const { tunnelAccount, dataDir } = setup(t);
  const b64 = Buffer.from(JSON.stringify({ zoneID: 'z', accountID: 'acct-cert', apiToken: 'SHOULD-NOT-BE-RETURNED' })).toString('base64');
  const cert = path.join(dataDir, 'cert.pem');
  fs.writeFileSync(cert, `-----BEGIN PRIVATE KEY-----\nxx\n-----END PRIVATE KEY-----\n-----BEGIN ARGO TUNNEL TOKEN-----\n${b64}\n-----END ARGO TUNNEL TOKEN-----\n`);
  assert.equal(tunnelAccount.readCertAccountId(cert), 'acct-cert');
  fs.writeFileSync(cert, 'garbage');
  assert.equal(tunnelAccount.readCertAccountId(cert), null);
  assert.equal(tunnelAccount.readCertAccountId(path.join(dataDir, 'missing.pem')), null);
});

// delete-tunnel.js end to end (the scripts' own entry point), https stubbed.
function stubDeleteTunnelEnv(t, mods, { certAccountId } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-account-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (certAccountId) {
    fs.mkdirSync(path.join(home, '.cloudflared'));
    const b64 = Buffer.from(JSON.stringify({ accountID: certAccountId })).toString('base64');
    fs.writeFileSync(path.join(home, '.cloudflared', 'cert.pem'), `-----BEGIN ARGO TUNNEL TOKEN-----\n${b64}\n-----END ARGO TUNNEL TOKEN-----\n`);
  }
  t.mock.method(os, 'homedir', () => home);
  t.mock.method(mods.runtime, 'nativeStatus', () => false);
  t.mock.method(mods.runtime, 'getEffectiveMode', () => 'native');
  t.mock.method(mods.runtime, 'getDockerContainerNames', () => new Set());
  t.mock.method(mods.cloudflaredBin, 'findCloudflared', () => '/fake/cloudflared');
  const cliCalls = [];
  t.mock.method(require('child_process'), 'execFileSync', (bin, args) => { cliCalls.push([bin, ...args].join(' ')); return ''; });
  // delete-tunnel.js's own DNS-record calls (https directly): record who they authenticate as.
  const dnsAuth = [];
  const { EventEmitter } = require('events');
  t.mock.method(require('https'), 'request', (opts, cb) => {
    dnsAuth.push(`${opts.method} ${opts.path} ${opts.headers.Authorization}`);
    const req = new EventEmitter();
    req.setTimeout = () => {}; req.destroy = () => {};
    req.end = () => { const res = new EventEmitter(); cb(res); res.emit('data', '{"success":true,"result":[]}'); res.emit('end'); };
    return req;
  });
  return { cliCalls, dnsAuth };
}

function makeTunnelFolder(dataDir, name, hostname, credentials) {
  const dir = path.join(dataDir, 'tunnels', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.yml'), `tunnel: ${ID}\ncredentials-file: x.json\ningress:\n  - hostname: ${hostname}\n    service: http://localhost:1\n  - service: http_status:404\n`);
  fs.writeFileSync(path.join(dir, `${ID}.json`), JSON.stringify(credentials));
  return dir;
}

test('F1 delete-tunnel.js: bad domain token on a tunnel from another account -> real error reported, cloudflared tunnel delete NOT tried, DNS cleanup still uses the domain token', async (t) => {
  const s = setup(t);
  s.domains.saveDomains(TWO_DOMAINS);
  const mods = { runtime: require(path.join(s.root, 'scripts', 'runtime.js')), cloudflaredBin: require(path.join(s.root, 'scripts', 'cloudflared-bin.js')) };
  const env = stubDeleteTunnelEnv(t, mods, { certAccountId: 'acct-1' });
  makeTunnelFolder(s.dataDir, 'tun-b', 'app.b.org', { AccountTag: 'acct-2', TunnelSecret: 's', TunnelID: ID });
  t.mock.method(s.cloudflareApi, 'cfApiRequest', async () => AUTH_ERROR);

  const failed = await require(path.join(s.root, 'scripts', 'delete-tunnel.js')).deleteTunnel('tun-b');

  assert.ok(failed.some(x => /cloudflare api delete: domain b\.org: .*invalid, expired or revoked/.test(x)), failed.join(' | '));
  assert.equal(env.cliCalls.some(c => /tunnel (cleanup|delete)/.test(c)), false, env.cliCalls.join(' | '));
  assert.ok(env.dnsAuth.length > 0 && env.dnsAuth.every(x => x.endsWith('Bearer tok-b-secret')), env.dnsAuth.join(' | '));
});

test('F1 delete-tunnel.js: same failure but the tunnel is in the cert.pem account -> cloudflared CLI is used', async (t) => {
  const s = setup(t);
  s.domains.saveDomains(TWO_DOMAINS);
  const mods = { runtime: require(path.join(s.root, 'scripts', 'runtime.js')), cloudflaredBin: require(path.join(s.root, 'scripts', 'cloudflared-bin.js')) };
  const env = stubDeleteTunnelEnv(t, mods, { certAccountId: 'acct-1' });
  makeTunnelFolder(s.dataDir, 'tun-b', 'app.b.org', { AccountTag: 'acct-1', TunnelSecret: 's', TunnelID: ID });
  t.mock.method(s.cloudflareApi, 'cfApiRequest', async () => AUTH_ERROR);

  const failed = await require(path.join(s.root, 'scripts', 'delete-tunnel.js')).deleteTunnel('tun-b');

  assert.deepEqual(failed, []);
  assert.ok(env.cliCalls.some(c => /tunnel delete -f tun-b/.test(c)), env.cliCalls.join(' | '));
});

// F2 — no orphaned tunnel in the domain's account --------------------------------

function createHandlers(extra = []) {
  return [
    { method: 'GET', match: /\/zones\/2{32}$/, res: ZONE_B_RESPONSE },
    { method: 'POST', match: /\/accounts\/acct-2\/cfd_tunnel$/, res: { success: true, result: { id: ID } } },
    { method: 'DELETE', match: /connections$/, res: { success: true } },
    ...extra,
  ];
}

test('F2 create: credentials cannot be written -> the just-created tunnel is deleted again (with the domain token) and the error says so', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const blocker = path.join(dataDir, 'blocker'); // a FILE where a directory is needed -> mkdir fails
  fs.writeFileSync(blocker, 'x');
  const cf = fakeCf(createHandlers([{ method: 'DELETE', match: /cfd_tunnel\/[^/]+$/, res: { success: true } }]));
  const r = await tunnelAccount.createTunnelForHostname('tun-b', 'app.b.org', path.join(blocker, 'sub'), { request: cf.request });
  assert.equal(r.ok, false);
  assert.match(r.error, /b\.org/);
  assert.match(r.error, /was removed again/);
  const del = cf.calls.find(c => c.method === 'DELETE' && c.urlPath.endsWith(`/cfd_tunnel/${ID}`));
  assert.ok(del, 'rollback DELETE issued');
  assert.equal(del.token, 'tok-b-secret');
});

test('F2 create: rollback itself fails -> error carries the orphaned tunnel id + account', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const blocker = path.join(dataDir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const cf = fakeCf(createHandlers([{ method: 'DELETE', match: /cfd_tunnel\/[^/]+$/, res: AUTH_ERROR }]));
  const r = await tunnelAccount.createTunnelForHostname('tun-b', 'app.b.org', path.join(blocker, 'sub'), { request: cf.request });
  assert.equal(r.ok, false);
  assert.match(r.error, /ROLLBACK FAILED/);
  assert.ok(r.error.includes(ID) && r.error.includes('acct-2'), r.error);
  assert.ok(!r.error.includes('tok-b-secret'));
});

test('F2 create: success returns rollback(), for later setup steps that fail — it deletes the tunnel and the credentials file', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const cf = fakeCf(createHandlers([{ method: 'DELETE', match: /cfd_tunnel\/[^/]+$/, res: { success: true } }]));
  const dir = path.join(dataDir, 'tunnels', 'tun-b');
  const r = await tunnelAccount.createTunnelForHostname('tun-b', 'app.b.org', dir, { request: cf.request });
  assert.equal(r.ok, true);
  assert.equal(fs.existsSync(r.credFile), true);
  const rb = await r.rollback();
  assert.equal(rb.ok, true);
  assert.equal(fs.existsSync(r.credFile), false);
  assert.ok(cf.calls.some(c => c.method === 'DELETE' && c.urlPath.endsWith(`/cfd_tunnel/${ID}`)));
});

// F3 — malformed ids never reach api.cloudflare.com --------------------------------

test('F3 resolver: hand-edited malformed zoneId resolves to NO zone (flagged), malformed domain never matches, valid entries unaffected', (t) => {
  const { domains } = setup(t);
  domains.saveDomains([
    { domain: 'evil.com', zoneId: 'x/../accounts/1/cfd_tunnel', apiToken: 'tok-evil' },
    { domain: 'bad domain/../x', zoneId: '8'.repeat(32) },
    { domain: 'good.com', zoneId: '9'.repeat(32) },
  ]);
  const evil = domains.resolveCredentials('app.evil.com');
  assert.deepEqual([evil.zoneId, evil.zoneInvalid], [null, true]);
  assert.equal(domains.resolveCredentials('bad domain/../x').zoneId, null);
  assert.equal(domains.resolveCredentials('app.good.com').zoneId, '9'.repeat(32));
  assert.deepEqual(domains.listZoneCredentials().map(z => z.domain), ['good.com']);
});

test('F3 resolver: a legacy settings/.env zone id that is well-formed keeps working', (t) => {
  const ok = setup(t, { globalZone: 'ab'.repeat(16) });
  assert.equal(ok.domains.resolveCredentials('x.example.com').zoneId, 'ab'.repeat(16));
});

test('F3 resolver: a malformed legacy settings/.env zone id is refused', (t) => {
  const bad = setup(t, { globalZone: '../accounts' });
  const r = bad.domains.resolveCredentials('x.example.com');
  assert.deepEqual([r.zoneId, r.zoneInvalid], [null, true]);
});

test('F3 isValidZoneId / isValidDomain', (t) => {
  const { domains } = setup(t);
  for (const ok of ['a'.repeat(32), 'A1'.repeat(16)]) assert.equal(domains.isValidZoneId(ok), true, ok);
  for (const bad of ['', 'a'.repeat(31), 'a'.repeat(33), 'g'.repeat(32), 'x/../y', `${'a'.repeat(31)}/`, null, undefined, 12]) assert.equal(domains.isValidZoneId(bad), false, String(bad));
  for (const ok of ['example.com', 'a.b.co.th', 'xn--e1afmkfd.xn--p1ai', 'sub-1.example.org']) assert.equal(domains.isValidDomain(ok), true, ok);
  for (const bad of ['', 'localhost', 'a b.com', 'a.com/..', 'a.com?x=1', '-a.com', 'a..com', null]) assert.equal(domains.isValidDomain(bad), false, String(bad));
});

test('F3 route DNS: malformed zoneId -> clear error, nothing sent', async (t) => {
  const { domains, dnsRouteCore, dataDir } = setup(t);
  domains.saveDomains([{ domain: 'evil.com', zoneId: 'x/../accounts/1', apiToken: 'tok-evil' }]);
  makeTunnel(dataDir, 'tun');
  let called = false;
  const result = await dnsRouteCore.routeDns('tun', 'app.evil.com', {
    tunnelsDir: path.join(dataDir, 'tunnels'),
    upsertTunnelCname: async () => { called = true; return { ok: true, action: 'created' }; },
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /ผิดรูปแบบ/);
  assert.equal(called, false);
});

test('F3 URL builders refuse path-changing ids even if called directly', async (t) => {
  const { cloudflareApi } = setup(t); // https.request throws if anything is sent
  assert.deepEqual(await cloudflareApi.listDnsRecords('x/../accounts/1', 'tok'), []);
  assert.equal(await cloudflareApi.deleteDnsRecord('zone', '../x', 'tok'), false);
  assert.match((await cloudflareApi.upsertTunnelCname('a/b', 'h.example.com', ID, 'tok')).error, /malformed zone id/);
  await assert.rejects(cloudflareApi.cfApiRequest('GET', '/client/v4/zones/x/../accounts/1', 'tok'), /malformed API path/);
  await assert.rejects(cloudflareApi.cfApiRequest('GET', '/client/v4/zones/x?y#z', 'tok'), /malformed API path/);
});

test('F3 create tunnel: malformed zoneId -> refused before any Cloudflare call', async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains([{ domain: 'evil.com', zoneId: 'x/../accounts/1', apiToken: 'tok-evil' }]);
  const cf = fakeCf([]);
  const r = await tunnelAccount.createTunnelForHostname('t', 'app.evil.com', path.join(dataDir, 'tunnels', 't'), { request: cf.request });
  assert.equal(r.ok, false);
  assert.match(r.error, /malformed/);
  assert.equal(cf.calls.length, 0);
});

// F4 — file modes ------------------------------------------------------------------

const posixOnly = { skip: process.platform === 'win32' && 'POSIX modes' };

test('F4 saveDomains: 0600, also when it overwrites an existing 0644 file', posixOnly, (t) => {
  const { domains, dataDir } = setup(t);
  const file = path.join(dataDir, 'domains.config.json');
  fs.writeFileSync(file, '{"domains":[]}', { mode: 0o644 });
  domains.saveDomains(TWO_DOMAINS);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('F4 API-created tunnel credentials: 0600 native (default), 0644 for docker', posixOnly, async (t) => {
  const { domains, tunnelAccount, dataDir } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  const mk = () => fakeCf(createHandlers());
  const native = await tunnelAccount.createTunnelForHostname('n', 'app.b.org', path.join(dataDir, 'n'), { request: mk().request });
  assert.equal(fs.statSync(native.credFile).mode & 0o777, 0o600);
  const docker = await tunnelAccount.createTunnelForHostname('d', 'app.b.org', path.join(dataDir, 'd'), { request: mk().request, credMode: 0o644 });
  assert.equal(fs.statSync(docker.credFile).mode & 0o777, 0o644);
});

// F5 — error wording ------------------------------------------------------------------

test('F5 formatCfErrors: 10000 "Authentication error" says the token may be invalid/expired OR lacking the permission; 9109 only the permission', (t) => {
  const { cloudflareApi } = setup(t);
  for (const scope of ['zone', 'zone-read', 'tunnel']) {
    const auth = cloudflareApi.formatCfErrors(AUTH_ERROR, scope);
    assert.match(auth, /invalid, expired or revoked/, scope);
    assert.match(auth, /permission|cannot read/, scope);
  }
  assert.match(cloudflareApi.formatCfErrors(AUTH_ERROR, 'zone'), /Zone > DNS > Edit/);
  assert.match(cloudflareApi.formatCfErrors(AUTH_ERROR, 'tunnel'), /Account > Cloudflare Tunnel > Edit/);
  const perm = cloudflareApi.formatCfErrors({ errors: [{ code: 9109, message: 'Unauthorized to access requested resource' }] }, 'zone');
  assert.match(perm, /Zone > DNS > Edit/);
  assert.doesNotMatch(perm, /invalid, expired/);
});

// Round 3 — small review items -----------------------------------------------------------

test('R3-1 WAF rule: 10000 "Authentication error" says the token may be invalid/expired OR lacking Firewall Edit', async (t) => {
  const { domains, cfRule, cloudflareApi } = setup(t);
  domains.saveDomains(TWO_DOMAINS);
  t.mock.method(cloudflareApi, 'cfApiRequest', async () => AUTH_ERROR);
  const r = await cfRule.upsertCountryRule('t', 'app.b.org', ['TH'], null);
  assert.equal(r.ok, false);
  assert.match(r.error, /invalid, expired or revoked/);
  assert.match(r.error, /Firewall Services > Edit/);
  const perm = { success: false, errors: [{ code: 9109, message: 'Unauthorized: no permission' }] };
  cloudflareApi.cfApiRequest.mock.mockImplementation(async () => perm);
  const r2 = await cfRule.upsertCountryRule('t', 'app.b.org', ['TH'], null);
  assert.match(r2.error, /Firewall Services > Edit/);
  assert.doesNotMatch(r2.error, /invalid, expired/);
});

test('R3-2 malformed zoneId: WAF rule add/remove + zoneInvalidMessage name the domain and Settings › Domains, no API call', async (t) => {
  const { domains, cfRule, cloudflareApi } = setup(t);
  domains.saveDomains([{ domain: 'bad.com', zoneId: 'nothex', apiToken: 'tok-bad' }]);
  const spy = t.mock.method(cloudflareApi, 'cfApiRequest', async () => { throw new Error('must not be called'); });
  const add = await cfRule.upsertCountryRule('t', 'app.bad.com', ['TH'], null);
  const rm = await cfRule.removeCountryRule('rule1', 'app.bad.com');
  for (const r of [add, rm]) {
    assert.equal(r.ok, false);
    assert.match(r.error, /Zone ID ของ domain bad\.com ผิดรูปแบบ/);
    assert.match(r.error, /Settings › Domains/);
  }
  assert.equal(spy.mock.callCount(), 0);
  assert.match(domains.zoneInvalidMessage(domains.resolveCredentials('app.bad.com'), 'app.bad.com'), /bad\.com/);
});

test('R3-3 central Zone ID with surrounding whitespace (settings.json and env) still resolves + keeps its token', (t) => {
  const ZONE = 'AB12'.repeat(8);
  const { domains, dataDir } = setup(t, { globalZone: `  ${ZONE}\t` });
  const viaEnv = domains.resolveCredentials('x.example.com');
  assert.deepEqual([viaEnv.zoneId, viaEnv.apiToken, viaEnv.zoneInvalid], [ZONE, 'global-tok', undefined]);
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ cloudflare: { zoneId: ` ${'cd34'.repeat(8)}\n` } }));
  assert.equal(domains.resolveCredentials('x.example.com').zoneId, 'cd34'.repeat(8));
});

test('R3-3 central Zone ID still malformed after trim -> zoneInvalid with global token kept, message names the CENTRAL Zone ID (not "no token")', (t) => {
  const { domains } = setup(t, { globalZone: ' not-a-zone ' });
  const r = domains.resolveCredentials('x.example.com');
  assert.deepEqual([r.zoneId, r.zoneInvalid, r.apiToken], [null, true, 'global-tok']);
  const msg = domains.zoneInvalidMessage(r, 'x.example.com');
  assert.match(msg, /Zone ID กลาง/);
  assert.match(msg, /Settings › Cloudflare/);
  assert.doesNotMatch(msg, /token/i);
});

test('R3-3 route DNS: malformed central Zone ID -> Zone ID error, not "no token"', async (t) => {
  const { dnsRouteCore, dataDir } = setup(t, { globalZone: 'zzz' });
  const dir = path.join(dataDir, 'tunnels', 'tn');
  fs.mkdirSync(dir, { recursive: true });
  const r = await dnsRouteCore.routeDns('tn', 'x.example.com', { tunnelsDir: path.join(dataDir, 'tunnels'), tunnelId: 'abc', upsertTunnelCname: async () => { throw new Error('must not be called'); } });
  assert.equal(r.ok, false);
  assert.match(r.message, /Zone ID กลาง/);
});

test('R3-3 settings-store.setCloudflareSettings trims the stored zoneId', (t) => {
  const { store, domains } = setup(t);
  store.setCloudflareSettings({ zoneId: `  ${'ef56'.repeat(8)} ` });
  assert.equal(JSON.parse(fs.readFileSync(store.SETTINGS_FILE, 'utf8')).cloudflare.zoneId, 'ef56'.repeat(8));
  assert.equal(domains.resolveCredentials('x.example.com').zoneId, 'ef56'.repeat(8));
});
