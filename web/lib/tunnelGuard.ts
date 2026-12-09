// Read-only mirror of scripts/tunnel-guard.js (same rules, same message text) so the
// API routes can answer 409 without spawning a script. The scripts re-check on their own.
import fs from 'fs'
import path from 'path'

const CRED_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i
// scripts/tunnel-guard.js TAG — a script's refusal arrives in the error text.
export const CONFLICT_TAG = '[TUNNEL_CONFLICT]'

interface ExistingTunnel { name: string; hostnames: string[] }

function ingressHostnames(configPath: string): string[] {
  let text: string
  try { text = fs.readFileSync(configPath, 'utf8') } catch { return [] }
  return Array.from(text.matchAll(/^\s*-?\s*hostname:\s*["']?([^\s"'#]+)/gim), m => m[1])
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
    tunnels.push({ name: e.name, hostnames: ingressHostnames(configPath) })
  }
  return tunnels
}

/** Conflict message when `name` (case-insensitive) or `hostname` is already taken, else null. */
export function createConflict(tunnelsDir: string, name: string, hostname: string): string | null {
  const tunnels = listExistingTunnels(tunnelsDir)
  const same = tunnels.find(t => t.name.toLowerCase() === name.toLowerCase())
  if (same) {
    const hosts = same.hostnames.length ? ` (${same.hostnames.join(', ')})` : ''
    return `มี tunnel ชื่อ "${same.name}" อยู่แล้ว${hosts} — ใช้ชื่ออื่น หรือใช้ "เปลี่ยน hostname" ที่การ์ดของ tunnel นั้น`
  }
  return hostnameConflict(tunnelsDir, name, hostname, tunnels)
}

/** Conflict message when another tunnel than `exceptName` already serves `hostname`, else null. */
export function hostnameConflict(tunnelsDir: string, exceptName: string, hostname: string, tunnels = listExistingTunnels(tunnelsDir)): string | null {
  const h = hostname.trim().toLowerCase()
  const owner = tunnels.find(t => t.name.toLowerCase() !== exceptName.toLowerCase() && t.hostnames.some(x => x.toLowerCase() === h))
  return owner
    ? `hostname "${hostname}" ถูก tunnel "${owner.name}" ใช้อยู่แล้ว — ถ้าสร้าง/ชี้ DNS ซ้ำ tunnel เดิมจะหลุด ใช้ hostname อื่น หรือลบ tunnel "${owner.name}" ก่อน`
    : null
}
