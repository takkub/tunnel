// Default-deny guard against overwriting an existing local tunnel.
// A tunnel "exists" when <TUNNELS_DIR>/<id>/ holds a config.yml or a
// credentials file (<uuid>.json). An empty/leftover folder (failed earlier
// attempt, only tunnel.json/logs) does NOT count — it can be re-created.
// Names compare case-insensitively on every OS (Windows and default macOS
// are case-insensitive, so "Huy" and "huy" are the same folder there).
//
// Identity model: the FOLDER NAME is a tunnel's id (route [name], autostart,
// pid/log, launchers, docker container name, and the name sent to Cloudflare).
// What the user typed is its displayName (tunnel.json › displayName; absent =
// the id). The same name may be reused on a DIFFERENT domain: the new tunnel
// then gets a derived id (huy → huy-novaonehub) and displayName "huy".
//
// Used by create-tunnel.js, setup-tunnel.js and dns-route-core.js. The web side
// (web/lib/tunnelGuard.ts) only mirrors checkHostnameFree — the create decision
// is made here, once, under acquireCreateLock().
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

function readDisplayName(dir, fallback) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(dir, 'tunnel.json'), 'utf8')).displayName;
    if (typeof d === 'string' && d.trim()) return d.trim();
  } catch { /* no/!valid tunnel.json → legacy tunnel, displayName = id */ }
  return fallback;
}

/** [{ name (= id), displayName, hostnames }] for every existing tunnel folder under tunnelsDir. */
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
    tunnels.push({ name: e.name, displayName: readDisplayName(dir, e.name), hostnames: ingressHostnames(configPath) });
  }
  return tunnels;
}

/** Lower-cased name of EVERY folder under tunnelsDir — even one holding only tunnel.json/autostart leftovers. */
function listFolderNamesLc(tunnelsDir) {
  try {
    return fs.readdirSync(tunnelsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name.toLowerCase());
  } catch { return []; }
}

/** How a tunnel is shown in messages (quoted): its displayName, plus the id when they differ. */
function label(t) {
  return t.displayName.toLowerCase() === t.name.toLowerCase() ? `"${t.displayName}"` : `"${t.displayName}" [id: ${t.name}]`;
}

function describeHost(t) {
  return t.hostnames.length ? ` (${t.hostnames.join(', ')})` : '';
}

/**
 * Domain a hostname belongs to: the configured Settings › Domains entry
 * (longest suffix match) when there is one, else the last two labels. The
 * fallback is coarse for multi-label TLDs (a.x.co.th vs b.y.co.th → "co.th"),
 * which only ever makes two domains look the SAME → refuses, never overwrites.
 * domains.js is required lazily so this file stays dependency-free.
 */
function domainOf(hostname) {
  const h = String(hostname).trim().toLowerCase().replace(/\.$/, '');
  try {
    const z = require('./domains').resolveZone(h);
    if (z && z.domain) return z.domain.toLowerCase();
  } catch { /* no domains module / unreadable config → heuristic */ }
  const parts = h.split('.');
  return parts.length >= 2 ? parts.slice(-2).join('.') : h;
}

const slug = s => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');

/** huy + novaonehub.club → huy-novaonehub; taken → huy-novaonehub-club → …-2, -3. Always matches the name regex. */
function deriveId(name, domain, takenLc) {
  const labels = domain.split('.').filter(Boolean);
  const full = slug(labels.join('-')) || 'd';
  const cands = [];
  if (labels.length > 1) cands.push(`${name}-${slug(labels.slice(0, -1).join('-')) || full}`);
  cands.push(`${name}-${full}`);
  for (const c of cands) if (!takenLc.has(c.toLowerCase())) return c;
  for (let n = 2; ; n++) {
    const c = `${name}-${full}-${n}`;
    if (!takenLc.has(c.toLowerCase())) return c;
  }
}

/**
 * Decide the id a new tunnel gets. Call it INSIDE acquireCreateLock().
 * @returns {{ok:true, id:string, displayName:string} |
 *           {ok:false, code:'NAME_EXISTS'|'HOSTNAME_IN_USE', message:string, existing:{name:string,displayName:string,hostnames:string[]}}}
 *  - name unused                              → id = name
 *  - name used only by tunnels on other domains → derived id, displayName = name
 *  - name used on the SAME domain (or a tunnel whose domain is unknown) → NAME_EXISTS
 *  - hostname already served by any tunnel     → HOSTNAME_IN_USE
 */
function planCreate(tunnelName, hostname, tunnelsDir) {
  const tunnels = listExistingTunnels(tunnelsDir);
  const lc = String(tunnelName).toLowerCase();
  const sameNamed = tunnels.filter(t => t.name.toLowerCase() === lc || t.displayName.toLowerCase() === lc);

  const domain = domainOf(hostname);
  for (const s of sameNamed) {
    // A same-named tunnel with no readable hostname has an unknown domain → default-deny.
    if (!s.hostnames.length || s.hostnames.some(h => domainOf(h) === domain)) {
      return {
        ok: false, code: 'NAME_EXISTS', existing: s,
        message: `มี tunnel ชื่อ ${label(s)} อยู่แล้ว${describeHost(s)} บน domain ${domain} — ชื่อเดิมใช้ซ้ำได้เฉพาะคนละ domain ใช้ชื่ออื่น หรือใช้ "เปลี่ยน hostname" ที่การ์ดของ tunnel นั้น`,
      };
    }
  }

  const free = checkHostnameFree(hostname, '', tunnelsDir, tunnels);
  if (!free.ok) return free;

  if (!sameNamed.length) return { ok: true, id: tunnelName, displayName: tunnelName };
  // A derived id never lands on ANY existing folder: a leftover one (only tunnel.json/autostart)
  // would hand its old autostart/displayName/logs to the new tunnel.
  const id = deriveId(tunnelName, domain, new Set([...tunnels.map(t => t.name.toLowerCase()), ...listFolderNamesLc(tunnelsDir)]));
  return { ok: true, id, displayName: tunnelName };
}

/** hostname must not already be served by a tunnel other than `exceptName` (an id). */
function checkHostnameFree(hostname, exceptName, tunnelsDir, tunnels = listExistingTunnels(tunnelsDir)) {
  const h = String(hostname).trim().toLowerCase();
  const owner = tunnels.find(t =>
    t.name.toLowerCase() !== String(exceptName).toLowerCase() &&
    t.hostnames.some(x => x.toLowerCase() === h));
  if (!owner) return { ok: true };
  return {
    ok: false, code: 'HOSTNAME_IN_USE', existing: owner,
    message: `hostname "${hostname}" ถูก tunnel ${label(owner)} ใช้อยู่แล้ว — ถ้าสร้าง/ชี้ DNS ซ้ำ tunnel เดิมจะหลุด ใช้ hostname อื่น หรือลบ tunnel ${label(owner)} ก่อน`,
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function lockHolderGone(lockPath, staleMs) {
  try {
    if (Date.now() - fs.statSync(lockPath).mtimeMs > staleMs) return true;
    const pid = parseInt(fs.readFileSync(lockPath, 'utf8'), 10);
    if (!pid) return false; // holder is between open() and write() — not stale yet
    try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
  } catch { return false; } // vanished meanwhile → the next open('wx') settles it
}

/**
 * Serialise "decide id → create in Cloudflare → write the folder" across processes
 * (web API requests, CLI, wizard): planCreate() is check-then-act, so without this
 * two creates of the same name could both pass it and the second would overwrite the first.
 * Resolves to release() (idempotent; also runs on process exit). The lock file sits next
 * to TUNNELS_DIR so it never shows up as a tunnel. A lock whose holder pid is dead (or
 * older than staleMs) is taken over.
 * ponytail: stale takeover has a tiny window if two waiters reclaim at the same instant —
 * only reachable after a holder crashed; upgrade to a lock dir + rename if it ever bites.
 */
async function acquireCreateLock(tunnelsDir, { timeoutMs = 120000, staleMs = 10 * 60000 } = {}) {
  const lockPath = path.join(path.dirname(tunnelsDir), '.create-tunnel.lock');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (lockHolderGone(lockPath, staleMs)) { try { fs.rmSync(lockPath, { force: true }); } catch { /* retry */ } continue; }
      if (Date.now() > deadline) throw new Error('another tunnel creation is still in progress — try again in a moment');
      await sleep(100);
    }
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { fs.rmSync(lockPath, { force: true }); } catch { /* best effort */ }
  };
  process.on('exit', release);
  return release;
}

module.exports = { TAG, listExistingTunnels, planCreate, checkHostnameFree, ingressHostnames, domainOf, acquireCreateLock };
