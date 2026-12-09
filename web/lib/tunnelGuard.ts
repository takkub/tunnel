// Read-only mirror of scripts/tunnel-guard.js › checkHostnameFree (same rule, same message text)
// so route-dns can answer 409 without spawning a script. The create decision (name reuse across
// domains, id derivation, race lock) lives ONLY in the script — create routes just map its
// CONFLICT_TAG refusal to 409 (see createdName / conflictError below).
import fs from 'fs'
import path from 'path'

const CRED_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i
// scripts/tunnel-guard.js TAG — a script's refusal arrives in the error text.
export const CONFLICT_TAG = '[TUNNEL_CONFLICT]'

interface ExistingTunnel { name: string; displayName: string; hostnames: string[] }

function ingressHostnames(configPath: string): string[] {
  let text: string
  try { text = fs.readFileSync(configPath, 'utf8') } catch { return [] }
  return Array.from(text.matchAll(/^\s*-?\s*hostname:\s*["']?([^\s"'#]+)/gim), m => m[1])
}

function readDisplayName(dir: string, fallback: string): string {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(dir, 'tunnel.json'), 'utf8')).displayName
    if (typeof d === 'string' && d.trim()) return d.trim()
  } catch { /* no/invalid tunnel.json → legacy tunnel, displayName = id */ }
  return fallback
}

function listExistingTunnels(tunnelsDir: string): ExistingTunnel[] {
  let entries: fs.Dirent[]
  try { entries = fs.readdirSync(tunnelsDir, { withFileTypes: true }) } catch { return [] }
  const tunnels: ExistingTunnel[] = []
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const dir = path.join(tunnelsDir, e.name)
    const configPath = path.join(dir, 'config.yml')
    let files: string[] = []
    try { files = fs.readdirSync(dir) } catch { /* unreadable → no files */ }
    if (!fs.existsSync(configPath) && !files.some(f => CRED_FILE.test(f))) continue
    tunnels.push({ name: e.name, displayName: readDisplayName(dir, e.name), hostnames: ingressHostnames(configPath) })
  }
  return tunnels
}

const label = (t: ExistingTunnel) =>
  t.displayName.toLowerCase() === t.name.toLowerCase() ? `"${t.displayName}"` : `"${t.displayName}" [id: ${t.name}]`

/** Conflict message when another tunnel than `exceptName` (an id) already serves `hostname`, else null. */
export function hostnameConflict(tunnelsDir: string, exceptName: string, hostname: string, tunnels = listExistingTunnels(tunnelsDir)): string | null {
  const h = hostname.trim().toLowerCase()
  const owner = tunnels.find(t => t.name.toLowerCase() !== exceptName.toLowerCase() && t.hostnames.some(x => x.toLowerCase() === h))
  return owner
    ? `hostname "${hostname}" ถูก tunnel ${label(owner)} ใช้อยู่แล้ว — ถ้าสร้าง/ชี้ DNS ซ้ำ tunnel เดิมจะหลุด ใช้ hostname อื่น หรือลบ tunnel ${label(owner)} ก่อน`
    : null
}

/** The tunnel id create-tunnel.js actually used (its `NAME:<id>` stdout line), else `fallback`. */
export function createdName(output: string, fallback: string): string {
  const m = output.match(/^NAME:(\S+)\s*$/m)
  return m ? m[1] : fallback
}

/** Script refusal → clean message for a 409 (null when `message` is not a conflict). */
export function conflictError(message: string): string | null {
  return message.includes(CONFLICT_TAG) ? message.replace(/^Error:\s*/, '').replace(CONFLICT_TAG, '').trim() : null
}
