// Cloudflare Tunnels live in ONE account, and a CNAME to
// <tunnelId>.cfargotunnel.com only proxies for DNS records in that SAME account
// (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/routing-to-tunnel/dns/).
// `cloudflared tunnel create` always uses the account behind ~/.cloudflared/cert.pem,
// so a domain that belongs to a different Cloudflare account (it has its own
// API token in Settings › Domains) needs its tunnel created/deleted through the
// Cloudflare API with THAT token, plus a locally written credentials file.
// Domains without their own token keep using the cloudflared CLI path.
//
// Network calls go through `opts.request` (default: cloudflare-api.cfApiRequest,
// looked up on the module object so tests can mock it) — tests inject a fake.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cloudflareApi = require('./cloudflare-api');
const domains = require('./domains');

const defaultRequest = (...args) => cloudflareApi.cfApiRequest(...args);

/** Account id that owns a zone: GET /zones/{id} → result.account.id */
async function getZoneAccountId(zoneId, apiToken, request = defaultRequest) {
  let res;
  try {
    res = await request('GET', `/client/v4/zones/${zoneId}`, apiToken);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (!res || !res.success) return { ok: false, error: cloudflareApi.formatCfErrors(res, 'zone-read') };
  const accountId = res.result && res.result.account && res.result.account.id;
  if (!accountId) return { ok: false, error: 'Cloudflare did not return an account id for this zone.' };
  return { ok: true, accountId };
}

/**
 * Create a locally-managed tunnel in `accountId`. Returns the credentials
 * object in the same shape cloudflared itself writes to <uuid>.json.
 */
async function createAccountTunnel(accountId, tunnelName, apiToken, request = defaultRequest) {
  const secret = crypto.randomBytes(32).toString('base64');
  let res;
  try {
    res = await request('POST', `/client/v4/accounts/${accountId}/cfd_tunnel`, apiToken, {
      name: tunnelName,
      tunnel_secret: secret,
      config_src: 'local',
    });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (!res || !res.success) return { ok: false, error: cloudflareApi.formatCfErrors(res, 'tunnel') };
  const tunnelId = res.result && res.result.id;
  if (!tunnelId) return { ok: false, error: 'Cloudflare accepted the tunnel but returned no tunnel id.' };
  return { ok: true, tunnelId, credentials: { AccountTag: accountId, TunnelSecret: secret, TunnelID: tunnelId } };
}

/** Delete a tunnel (drops its active connections first, like `cloudflared tunnel cleanup`). */
async function deleteAccountTunnel(accountId, tunnelId, apiToken, request = defaultRequest) {
  try {
    // Best effort: a tunnel with live connections can't be deleted. Failure
    // here (no connections, or no permission) surfaces from the DELETE below.
    await request('DELETE', `/client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}/connections`, apiToken);
  } catch { /* handled by the delete below */ }
  let res;
  try {
    res = await request('DELETE', `/client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}`, apiToken);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (res && res.success) return { ok: true };
  // Already gone (e.g. deleted from the dashboard) counts as done.
  if (res && (res.errors || []).some(e => e.code === 1003 || /not found/i.test(e.message || ''))) return { ok: true, alreadyGone: true };
  return { ok: false, error: cloudflareApi.formatCfErrors(res, 'tunnel') };
}

function readCredentialsFile(tunnelDir, tunnelId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(tunnelDir, `${tunnelId}.json`), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Account id behind cloudflared's cert.pem (what `cloudflared tunnel create/delete`
 * act on) — the base64 JSON in its "ARGO TUNNEL TOKEN" block. null when the
 * file is missing/unreadable/unrecognised. Only the accountID is ever returned.
 */
function readCertAccountId(certPath = path.join(os.homedir(), '.cloudflared', 'cert.pem')) {
  try {
    const m = fs.readFileSync(certPath, 'utf8').match(/-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]*?)-----END ARGO TUNNEL TOKEN-----/);
    if (!m) return null;
    const parsed = JSON.parse(Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8'));
    return (parsed && typeof parsed.accountID === 'string' && parsed.accountID) || null;
  } catch {
    return null;
  }
}

function rollbackText(tunnelId, accountId, rb) {
  return rb.ok
    ? 'The tunnel that was just created in Cloudflare was removed again.'
    : `ROLLBACK FAILED (${rb.error}): tunnel ${tunnelId} still exists in Cloudflare account ${accountId} — delete it manually (Zero Trust › Networks › Tunnels).`;
}

/**
 * Create the tunnel for `hostname` when its domain has its OWN token (= may be
 * a different account than cert.pem). Writes <configDir>/<id>.json.
 *   { ok:true, via:'cli' }                      → domain has no own token; caller uses cloudflared CLI
 *   { ok:true, via:'api', tunnelId, credFile, accountId, rollback }
 *                                                → created in the domain's account. `rollback()`
 *                                                  deletes it again (+ the credentials file) — callers
 *                                                  MUST call it if a later setup step fails, or the
 *                                                  tunnel is orphaned in the account.
 *   { ok:false, error }                         → message names the domain
 * opts: { request, credMode } — credMode: 0o600 (native) or 0o644 (docker: the
 * container's user 0:0 reads the bind-mounted file), default 0o600.
 */
async function createTunnelForHostname(tunnelName, hostname, configDir, opts = {}) {
  const request = opts.request || defaultRequest;
  const credMode = opts.credMode || 0o600;
  const c = domains.resolveCredentials(hostname);
  if (c.zoneInvalid) return { ok: false, error: `domain ${c.domain || hostname}: zoneId in the domain settings is malformed (expected 32 hex characters)` };
  if (!c.ownToken || !c.zoneId) return { ok: true, via: 'cli', creds: c };

  const label = c.domain || hostname;
  const acct = await getZoneAccountId(c.zoneId, c.apiToken, request);
  if (!acct.ok) return { ok: false, error: `domain ${label}: ${acct.error}` };
  const created = await createAccountTunnel(acct.accountId, tunnelName, c.apiToken, request);
  if (!created.ok) return { ok: false, error: `domain ${label}: ${created.error}` };

  const credFile = path.join(configDir, `${created.tunnelId}.json`);
  const rollback = async () => {
    try { fs.rmSync(credFile, { force: true }); } catch { /* best effort */ }
    // Re-resolve: never keep the token around in a closure longer than needed.
    const again = domains.resolveCredentials(hostname);
    return deleteAccountTunnel(acct.accountId, created.tunnelId, again.apiToken || c.apiToken, request);
  };

  try {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(credFile, JSON.stringify(created.credentials), { mode: credMode });
    try { fs.chmodSync(credFile, credMode); } catch {}
  } catch (e) {
    const rb = await rollback();
    return { ok: false, error: `domain ${label}: tunnel was created but its credentials could not be saved (${e.message}). ${rollbackText(created.tunnelId, acct.accountId, rb)}` };
  }
  return { ok: true, via: 'api', tunnelId: created.tunnelId, credFile, accountId: acct.accountId, rollback };
}

/** Human-readable outcome of a rollback() result, for the caller's error message. */
function describeRollback(created, rb) {
  return rollbackText(created.tunnelId, created.accountId, rb);
}

/**
 * Delete a tunnel through the API when one of `hostnames` belongs to a domain
 * with its own token whose zone is in the tunnel's account (credentials file
 * AccountTag).
 *   null → nothing applicable (no credentials file / no own-token domain / the
 *          tunnel is simply in another account): the caller uses the cloudflared CLI.
 *   { ok:true, domain }
 *   { ok:false, domain, error, fallbackToCli } → the API attempt failed. The caller may only
 *          fall back to the cloudflared CLI when fallbackToCli is true, i.e. the tunnel is
 *          KNOWN to be in the cert.pem account; otherwise the CLI can't reach it and the
 *          real error (naming the domain) must be reported, not hidden.
 * opts: { request, certAccountId } — certAccountId defaults to reading ~/.cloudflared/cert.pem.
 */
async function deleteTunnelForHostnames(tunnelDir, tunnelId, hostnames, opts = {}) {
  const request = opts.request || defaultRequest;
  const creds = readCredentialsFile(tunnelDir, tunnelId);
  const accountTag = creds && creds.AccountTag;
  if (!accountTag) return null;
  const certAccountId = opts.certAccountId !== undefined ? opts.certAccountId : readCertAccountId();
  const cliReachesTunnel = Boolean(certAccountId) && certAccountId === accountTag;

  const seen = new Set();
  const lookupErrors = [];
  for (const hostname of hostnames) {
    const c = domains.resolveCredentials(hostname);
    if (!c.ownToken || !c.zoneId || seen.has(c.zoneId)) continue;
    seen.add(c.zoneId);
    const acct = await getZoneAccountId(c.zoneId, c.apiToken, request);
    if (!acct.ok) { lookupErrors.push({ domain: c.domain || hostname, error: acct.error }); continue; }
    if (acct.accountId !== accountTag) continue;
    const res = await deleteAccountTunnel(accountTag, tunnelId, c.apiToken, request);
    if (res.ok) return { ...res, domain: c.domain };
    return { ok: false, domain: c.domain, error: `domain ${c.domain}: ${res.error}`, fallbackToCli: cliReachesTunnel };
  }

  // The domain's own token could not even tell us which account the zone is in
  // (bad/expired token, missing permission). We can't tell whether this tunnel
  // is in that account, and the CLI (cert.pem) can't reach it unless it is in
  // the cert's account — report the real reason instead of silently trying the CLI.
  if (lookupErrors.length && !cliReachesTunnel) {
    const first = lookupErrors[0];
    return { ok: false, domain: first.domain, error: `domain ${first.domain}: ${first.error}`, fallbackToCli: false };
  }
  return null;
}

/**
 * A tunnel can't serve hostnames from another account's zone. Returns an error
 * string when the zone's account differs from the tunnel's (credentials
 * AccountTag), else null. Unknown (no creds file / lookup failed) → null: this
 * is a guard, not a gate.
 */
async function accountMismatchError(tunnelDir, tunnelId, hostname, creds, request = defaultRequest) {
  const file = readCredentialsFile(tunnelDir, tunnelId);
  const accountTag = file && file.AccountTag;
  if (!accountTag || !creds.zoneId || !creds.apiToken) return null;
  const acct = await getZoneAccountId(creds.zoneId, creds.apiToken, request);
  if (!acct.ok || acct.accountId === accountTag) return null;
  return `${hostname} is in domain ${creds.domain || creds.zoneId}, a different Cloudflare account than this tunnel — a tunnel can only serve hostnames from the account it was created in. Create a separate tunnel for this domain.`;
}

module.exports = {
  getZoneAccountId,
  createAccountTunnel,
  deleteAccountTunnel,
  readCredentialsFile,
  readCertAccountId,
  createTunnelForHostname,
  describeRollback,
  deleteTunnelForHostnames,
  accountMismatchError,
};
