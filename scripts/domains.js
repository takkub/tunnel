const fs = require('fs');
const path = require('path');
const { ROOT, DATA_DIR } = require('./runtime');
const settingsStore = require('./settings-store');

// Must match web/app/api/settings/domains/route.ts's TUNNEL_DATA_DIR-based
// path — that route is what actually writes domains added via Settings ›
// Domains. Previously this pointed at ROOT, so a packaged desktop app (where
// ROOT = resourcesPath/app and DATA_DIR = userData) never saw any domain the
// user added: getZoneIdForHostname() silently fell back to the single
// settings.json zoneId for every hostname, routing every 2nd+ domain's DNS
// into the wrong zone.
const CONFIG_PATH = path.join(DATA_DIR, 'domains.config.json');
// Legacy location (pre-fix installs, or any setup where ROOT === DATA_DIR
// already) — read-only fallback so an existing domains.config.json next to
// scripts/ isn't silently orphaned.
const LEGACY_CONFIG_PATH = path.join(ROOT, 'domains.config.json');

function loadDomains() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')).domains || [];
  } catch {
    if (CONFIG_PATH !== LEGACY_CONFIG_PATH) {
      try {
        return JSON.parse(fs.readFileSync(LEGACY_CONFIG_PATH, 'utf8')).domains || [];
      } catch {}
    }
    return [];
  }
}

function saveDomains(domains) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  // 0600: entries may carry a per-domain Cloudflare apiToken. (mode only applies
  // when the file is created, so chmod too for a pre-existing 0644 file.)
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ domains }, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
}

// zoneId / domain end up in api.cloudflare.com URL paths (and domains.config.json
// can be hand-edited), so only well-formed values are ever used. Cloudflare zone
// ids are 32 hex chars; a domain is a plain DNS name.
const ZONE_ID_RE = /^[a-f0-9]{32}$/i;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const isValidZoneId = v => typeof v === 'string' && ZONE_ID_RE.test(v);
const isValidDomain = v => typeof v === 'string' && DOMAIN_RE.test(v);

/** Extract root domain from hostname, e.g. app.sabuytube.xyz -> sabuytube.xyz.
 * Legacy 2-label heuristic — wrong for multi-label TLDs (co.th, etc). Kept
 * only as a display helper; resolveZone() below no longer uses it. */
function rootDomain(hostname) {
  const parts = hostname.split('.');
  return parts.length >= 2 ? parts.slice(-2).join('.') : hostname;
}

/**
 * Resolve which configured domain (and zone) owns a hostname, by suffix
 * match against domains.config.json entries (hostname === d.domain, or
 * hostname ends with "." + d.domain), preferring the longest/most-specific
 * match. Unlike the old rootDomain() 2-label split, this handles multi-label
 * TLDs (e.g. "app.example.co.th" matching a configured "example.co.th")
 * correctly.
 *
 * Falls back to settings.json/.env ZONE_ID only when domains.config.json has
 * no entries at all (legacy single-zone install). When domains ARE
 * configured but none match this hostname, returns a null zoneId rather than
 * guessing — silently using the wrong zone is exactly the bug this fixes.
 *
 * @returns {{zoneId: string|null, domain: string|null, source: 'domains'|'settings'|null}}
 */
function resolveZone(hostname) {
  const { zoneId, domain, source } = resolveCredentials(hostname);
  return { zoneId, domain, source };
}

/**
 * Same match as resolveZone(), plus the Cloudflare API token that must be used
 * for this hostname: the matched domain's own `apiToken` (domains.config.json)
 * when it has one, otherwise the global token (settings.json › .env). A domain
 * that HAS its own token never silently falls back to the global one — a bad
 * per-domain token must fail loudly, it belongs to a different account.
 * Nothing is cached: every call re-reads the files so a Settings change
 * takes effect on the next operation.
 *
 * @returns {{zoneId: string|null, apiToken: string|null, domain: string|null,
 *   source: 'domains'|'settings'|null, tokenSource: 'domain'|'global'|null, ownToken: boolean}}
 */
function resolveCredentials(hostname) {
  const configured = loadDomains();
  let best = null;
  for (const d of configured) {
    if (!d || !isValidDomain(d.domain)) continue; // malformed (hand-edited) entry never matches
    if (hostname === d.domain || hostname.endsWith('.' + d.domain)) {
      if (!best || d.domain.length > best.domain.length) best = d;
    }
  }
  if (best) {
    // A malformed zoneId resolves to NO zone (zoneInvalid) rather than being sent to Cloudflare.
    const zoneInvalid = Boolean(best.zoneId) && !isValidZoneId(best.zoneId);
    return withToken({ zoneId: zoneInvalid ? null : best.zoneId || null, domain: best.domain, source: 'domains', ...(zoneInvalid ? { zoneInvalid: true } : {}) }, best.apiToken);
  }

  if (configured.length === 0) {
    const zoneId = settingsStore.getZoneId();
    if (zoneId && isValidZoneId(zoneId)) return withToken({ zoneId, domain: null, source: 'settings' }, null);
    // Global Zone ID is malformed: keep the global token in the result so callers report
    // "Zone ID is malformed" (zoneInvalidMessage) instead of a misleading "no token".
    if (zoneId) return withToken({ zoneId: null, domain: null, source: 'settings', zoneInvalid: true }, null);
  }
  return { zoneId: null, apiToken: null, domain: null, source: null, tokenSource: null, ownToken: false };
}

function withToken(base, ownToken) {
  if (typeof ownToken === 'string' && ownToken.trim()) return { ...base, apiToken: ownToken.trim(), tokenSource: 'domain', ownToken: true };
  const apiToken = settingsStore.getCloudflareToken();
  return { ...base, apiToken, tokenSource: apiToken ? 'global' : null, ownToken: false };
}

/**
 * Human-readable reason for a `zoneInvalid` result of resolveCredentials(): names
 * WHICH Zone ID is malformed and where to fix it.
 */
function zoneInvalidMessage(creds, hostname) {
  if (creds && creds.domain) {
    return `Zone ID ของ domain ${creds.domain} ผิดรูปแบบ (ต้องเป็นตัวอักษร hex 32 ตัว) — แก้ใน Settings › Domains`;
  }
  return `Zone ID กลาง (Settings › Cloudflare / ZONE_ID ใน .env)${hostname ? ` ที่ใช้กับ ${hostname}` : ''} ผิดรูปแบบ (ต้องเป็นตัวอักษร hex 32 ตัว) — แก้ใน Settings › Cloudflare`;
}

/**
 * Credentials for a zone id (callers that only hold a zoneId, e.g. an explicit
 * override): the configured domain with that zoneId, else global.
 */
function resolveCredentialsForZone(zoneId) {
  if (!isValidZoneId(zoneId)) return { zoneId: null, apiToken: null, domain: null, source: null, tokenSource: null, ownToken: false, zoneInvalid: true };
  const d = loadDomains().find(x => x && x.zoneId === zoneId);
  return withToken({ zoneId, domain: d ? d.domain : null, source: d ? 'domains' : 'settings' }, d && d.apiToken);
}

/**
 * Every zone this install manages, each with the token to use for it — what
 * "scan all zones" tools (cleanup-all-cnames, list-cnames) iterate. Legacy
 * single-zone installs (no domains configured) yield the settings.json zone
 * with the global token.
 * @returns {Array<{domain: string, zoneId: string, apiToken: string|null, tokenSource: string|null, ownToken: boolean}>}
 */
function listZoneCredentials() {
  const configured = loadDomains().filter(d => d && isValidDomain(d.domain) && isValidZoneId(d.zoneId));
  if (configured.length) {
    return configured.map(d => ({ domain: d.domain, zoneId: d.zoneId, ...withToken({}, d.apiToken) }));
  }
  const zoneId = settingsStore.getZoneId();
  return zoneId && isValidZoneId(zoneId) ? [{ domain: 'default', zoneId, ...withToken({}, null) }] : [];
}

/**
 * Return zoneId for a hostname. Prefer resolveZone() where the caller can
 * also use `domain`/`source` to report *why* (e.g. an unmatched domain).
 */
function getZoneIdForHostname(hostname) {
  return resolveZone(hostname).zoneId;
}

module.exports = { loadDomains, saveDomains, getZoneIdForHostname, resolveZone, resolveCredentials, resolveCredentialsForZone, listZoneCredentials, zoneInvalidMessage, rootDomain, isValidZoneId, isValidDomain, CONFIG_PATH };
