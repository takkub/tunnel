// Mirrors scripts/domains.js — both read/write <TUNNEL_DATA_DIR>/domains.config.json.
// Each entry may carry its own Cloudflare `apiToken` (domain in another account
// than the global token's). Raw tokens never leave this module's write path:
// everything returned to API callers goes through toPublicDomain().
import fs from 'fs'
import path from 'path'
import { TUNNEL_DATA_DIR } from './paths'
import { maskToken } from './settings'

export const DOMAINS_CONFIG_PATH = path.join(TUNNEL_DATA_DIR, 'domains.config.json')

export interface DomainEntry { domain: string; zoneId: string; apiToken?: string }
export interface PublicDomain {
  domain: string; zoneId: string; apiTokenSet: boolean; apiTokenMasked: string | null
  // Additive: true when a hand-edited entry is malformed (scripts skip/refuse it).
  invalid: boolean; invalidReason: string | null
}

// Re-read on every call — no caching, so a Settings change applies immediately.
export function readDomains(): DomainEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(DOMAINS_CONFIG_PATH, 'utf8'))
    return Array.isArray(parsed?.domains) ? parsed.domains : []
  } catch {
    return []
  }
}

export function writeDomains(domains: DomainEntry[]) {
  fs.mkdirSync(path.dirname(DOMAINS_CONFIG_PATH), { recursive: true })
  // 0600: entries may hold a Cloudflare API token.
  fs.writeFileSync(DOMAINS_CONFIG_PATH, JSON.stringify({ domains }, null, 2) + '\n', { mode: 0o600 })
  try { fs.chmodSync(DOMAINS_CONFIG_PATH, 0o600) } catch {}
}

export function toPublicDomain(d: DomainEntry): PublicDomain {
  const invalidReason = !isValidDomain(d.domain)
    ? 'domain ผิดรูปแบบ — ไม่ถูกใช้งาน (ลบแล้วเพิ่มใหม่)'
    : d.zoneId && !isValidZoneId(d.zoneId)
      ? 'Zone ID ผิดรูปแบบ (ต้องเป็นตัวอักษร hex 32 ตัว) — แก้ใน Settings › Domains'
      : null
  return {
    domain: d.domain,
    zoneId: d.zoneId,
    apiTokenSet: Boolean(d.apiToken),
    apiTokenMasked: maskToken(d.apiToken || null),
    invalid: invalidReason !== null,
    invalidReason,
  }
}

// zoneId / domain end up in api.cloudflare.com URL paths on the scripts side, so
// only well-formed values are stored (mirrors scripts/domains.js, which checks
// again because the file can be hand-edited). Cloudflare zone ids are 32 hex chars.
const ZONE_ID_RE = /^[a-f0-9]{32}$/i
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
export const isValidZoneId = (v: unknown): v is string => typeof v === 'string' && ZONE_ID_RE.test(v)
export const isValidDomain = (v: unknown): v is string => typeof v === 'string' && DOMAIN_RE.test(v)
