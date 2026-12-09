// Default-deny guard against overwriting an existing local tunnel.
// A tunnel "exists" when <TUNNELS_DIR>/<name>/ holds a config.yml or a
// credentials file (<uuid>.json). An empty/leftover folder (failed earlier
// attempt, only tunnel.json/logs) does NOT count — it can be re-created.
// Names compare case-insensitively on every OS (Windows and default macOS
// are case-insensitive, so "Huy" and "huy" are the same folder there).
//
// Used by create-tunnel.js, setup-tunnel.js and dns-route-core.js. Mirrored
// (read-only) by web/lib/tunnelGuard.ts for the API route's 409 — keep both in
// step, including the message text.
'use strict';
const fs = require('fs');
const path = require('path');

const CRED_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;
// Tagged on stderr so the web API can map the script's refusal to HTTP 409.
const TAG = '[TUNNEL_CONFLICT]';

function ingressHostnames(configPath) {
  let text;
  try { text = fs.readFileSync(configPath, 'utf8'); } catch { return []; }
  const out = [];
  for (const m of text.matchAll(/^\s*-?\s*hostname:\s*["']?([^\s"'#]+)/gim)) out.push(m[1]);
  return out;
}

/** [{ name, hostnames }] for every existing tunnel folder under tunnelsDir. */
function listExistingTunnels(tunnelsDir) {
  let entries;
  try { entries = fs.readdirSync(tunnelsDir, { withFileTypes: true }); } catch { return []; }
  const tunnels = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(tunnelsDir, e.name);
    const configPath = path.join(dir, 'config.yml');
    let files = [];
    try { files = fs.readdirSync(dir); } catch { /* unreadable → no files */ }
    if (!fs.existsSync(configPath) && !files.some(f => CRED_FILE.test(f))) continue;
    tunnels.push({ name: e.name, hostnames: ingressHostnames(configPath) });
  }
  return tunnels;
}

function describeHost(t) {
  return t.hostnames.length ? ` (${t.hostnames.join(', ')})` : '';
}

/**
 * @returns {{ok:true} | {ok:false, code:'NAME_EXISTS'|'HOSTNAME_IN_USE', message:string, existing:{name:string,hostnames:string[]}}}
 * checkCreate: name must be unused (and hostname, when given, not served by any tunnel).
 */
function checkCreate(tunnelName, hostname, tunnelsDir) {
  const tunnels = listExistingTunnels(tunnelsDir);
  const sameName = tunnels.find(t => t.name.toLowerCase() === String(tunnelName).toLowerCase());
  if (sameName) {
    return {
      ok: false, code: 'NAME_EXISTS', existing: sameName,
      message: `มี tunnel ชื่อ "${sameName.name}" อยู่แล้ว${describeHost(sameName)} — ใช้ชื่ออื่น หรือใช้ "เปลี่ยน hostname" ที่การ์ดของ tunnel นั้น`,
    };
  }
  return hostname ? checkHostnameFree(hostname, tunnelName, tunnelsDir, tunnels) : { ok: true };
}

/** hostname must not already be served by a tunnel other than `exceptName`. */
function checkHostnameFree(hostname, exceptName, tunnelsDir, tunnels = listExistingTunnels(tunnelsDir)) {
  const h = String(hostname).trim().toLowerCase();
  const owner = tunnels.find(t =>
    t.name.toLowerCase() !== String(exceptName).toLowerCase() &&
    t.hostnames.some(x => x.toLowerCase() === h));
  if (!owner) return { ok: true };
  return {
    ok: false, code: 'HOSTNAME_IN_USE', existing: owner,
    message: `hostname "${hostname}" ถูก tunnel "${owner.name}" ใช้อยู่แล้ว — ถ้าสร้าง/ชี้ DNS ซ้ำ tunnel เดิมจะหลุด ใช้ hostname อื่น หรือลบ tunnel "${owner.name}" ก่อน`,
  };
}

module.exports = { TAG, listExistingTunnels, checkCreate, checkHostnameFree, ingressHostnames };
