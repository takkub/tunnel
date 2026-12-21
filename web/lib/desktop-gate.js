// Decision for proxy.ts's DESKTOP_MODE gate, kept here (plain CommonJS, no
// next/server) so scripts/__tests__ can drive the real logic.
//
// 'continue' — fall through to the normal session-cookie gate
// 'bypass'   — desktop app, no admin password, request is a direct loopback
//              connection (see isDirectLoopbackRequest)
// 'forbid'   — desktop app, no admin password, anything else — via the tunnel,
//              or merely not provably direct (or the password could not be
//              read — fail closed)
//
// The password is read through getEnvValue() (process.env first, then the
// mtime-cached <dataDir>/.env), not process.env alone: a password set at
// runtime via PUT /api/settings must open the gate on the next request without
// restarting the app. That only works because proxy.ts runs on the Node.js
// runtime — the old Edge-runtime middleware.ts saw a frozen process.env
// snapshot and had no fs, so a first-time password stayed invisible to it and
// every tunnel request kept getting 403 until the app was restarted.
'use strict';
const { getEnvValue } = require('./env-file');

// "Is this request provably a direct local connection?" — the only thing the
// no-password bypass may rest on. Default-deny: every header a client could
// forge to look local, or that proves a proxy sat in between, fails it.
//
// Trust boundary: all request headers are client-controlled, so the decision
// is made on the raw Host plus the *absence* of proxy evidence — never on
// x-forwarded-host (a tunnel client sending `Host: public` +
// `X-Forwarded-Host: localhost` used to read as loopback and got in without
// a login). What Next itself adds on a direct hit is measured, not assumed:
// x-forwarded-for = the socket peer, x-forwarded-host = Host, x-forwarded-proto
// = http, x-forwarded-port. So x-forwarded-* can't just be rejected outright
// (the Electron window would lock itself out), but each one must be exactly
// what Next would have written, and anything Next never writes — any cf-*
// (cloudflared/Cloudflare always adds cf-connecting-ip, cf-ray), forwarded,
// via, x-real-ip, true-client-ip, an unknown x-forwarded-* — is proxy proof.
// Through the tunnel Cloudflare also appends the real client IP to
// x-forwarded-for, so a forged `127.0.0.1` there still fails.
//
// Why a hop that strips headers (`Connection: cf-connecting-ip, cf-ray`) can't
// help an attacker: the bypass needs the raw Host to be loopback. A tunnel
// ingress rule keeps the public Host by default, so such a request is already
// 'forbid' on Host alone — header stripping only matters if the operator sets
// `httpHostHeader: localhost` on the tunnel (documented as unsafe in
// desktop/README.md; set ADMIN_PASSWORD first).
const PROXY_EVIDENCE_HEADERS = ['forwarded', 'via', 'x-real-ip', 'true-client-ip', 'x-original-host', 'x-original-forwarded-for'];
const NEXT_INJECTED = new Set(['x-forwarded-host', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-port']);

// The gate's own Host allow-list — deliberately NOT redirect-origin's
// isLoopbackHost(), which also accepts a bare `::1` for resolveOrigin's
// internal-host fallback. A real HTTP client always brackets an IPv6 literal
// (`[::1]:8888`), so a bare `::1` Host is never a genuine local connection
// and must not bypass. Exactly localhost / 127.0.0.1 / [::1] + optional port.
function isLoopbackHostHeader(host) {
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host);
}

function isLoopbackAddress(addr) {
  const a = addr.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function isDirectLoopbackRequest(headers) {
  const host = headers.get('host');
  if (!host || !isLoopbackHostHeader(host)) return false;
  for (const [name] of headers) {
    if (name.startsWith('cf-') || PROXY_EVIDENCE_HEADERS.includes(name)) return false;
    if (name.startsWith('x-forwarded-') && !NEXT_INJECTED.has(name)) return false;
  }
  const xfh = headers.get('x-forwarded-host');
  if (xfh !== null && xfh.toLowerCase() !== host.toLowerCase()) return false;
  const xff = headers.get('x-forwarded-for');
  if (xff !== null && !xff.split(',').every(isLoopbackAddress)) return false;
  const xfp = headers.get('x-forwarded-proto');
  if (xfp !== null && xfp.trim().toLowerCase() !== 'http') return false;
  return true;
}

function evaluateDesktopGate({ desktopMode, headers, dataDir }) {
  if (!desktopMode) return 'continue';
  let configured;
  try {
    configured = getEnvValue(dataDir, 'ADMIN_PASSWORD');
  } catch {
    return 'forbid';
  }
  if (configured) return 'continue';
  return isDirectLoopbackRequest(headers) ? 'bypass' : 'forbid';
}

module.exports = { evaluateDesktopGate, isDirectLoopbackRequest };
