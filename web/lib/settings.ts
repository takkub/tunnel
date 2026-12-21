// Mirrors scripts/settings-store.js — both read/write the same
// <TUNNEL_DATA_DIR>/settings.json directly (same convention as
// domains.js / web/app/api/settings/domains, runtime.js / lib/runtime.ts).
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { TUNNEL_DATA_DIR } from './paths'
import { getEnvValue } from './env-file'
import { updateEnvFile } from './env-writer'

const SETTINGS_FILE = path.join(TUNNEL_DATA_DIR, 'settings.json')

interface StoredCloudflare { apiToken?: string; zoneId?: string; zoneName?: string }
interface StoredR2 { accountId?: string; accessKeyId?: string; secretAccessKey?: string; bucket?: string; publicUrl?: string; analyticsToken?: string }
interface StoredDesktop { launchAtLogin?: boolean; autostartTunnelsOnLaunch?: boolean; webPort?: number | null }
interface StoredSettings { cloudflare?: StoredCloudflare; r2?: StoredR2; desktop?: StoredDesktop }

function readRaw(): StoredSettings {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
  } catch {
    return {}
  }
}

function writeRaw(data: StoredSettings) {
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true })
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  try { fs.chmodSync(SETTINGS_FILE, 0o600) } catch {}
}

function getCloudflareToken(): string | null {
  return readRaw().cloudflare?.apiToken || getEnvValue(TUNNEL_DATA_DIR, 'CLOUDFLARE_API_TOKEN') || null
}

function getZoneId(): string | null {
  // trimmed: a Zone ID with stray whitespace must not read back as malformed
  const v: unknown = readRaw().cloudflare?.zoneId || getEnvValue(TUNNEL_DATA_DIR, 'ZONE_ID')
  // non-string (hand-edited settings.json) reads as unset instead of throwing
  return (typeof v === 'string' && v.trim()) || null
}

function getZoneName(): string | null {
  return readRaw().cloudflare?.zoneName || null
}

export function maskToken(token: string | null): string | null {
  if (!token) return null
  if (token.length <= 4) return '*'.repeat(token.length)
  return '*'.repeat(token.length - 4) + token.slice(-4)
}

export interface CloudflareSettingsView {
  apiTokenSet: boolean
  apiTokenMasked: string | null
  zoneId: string | null
  zoneName: string | null
}

export function getCloudflareSettings(): CloudflareSettingsView {
  const token = getCloudflareToken()
  return { apiTokenSet: Boolean(token), apiTokenMasked: maskToken(token), zoneId: getZoneId(), zoneName: getZoneName() }
}

// Pass apiToken/zoneId/zoneName as '' to clear the stored override (apiToken/
// zoneId fall back to .env again); omit a key entirely to leave it untouched.
export function setCloudflareSettings(update: { apiToken?: string; zoneId?: string; zoneName?: string }): CloudflareSettingsView {
  const raw = readRaw()
  const cloudflare: StoredCloudflare = { ...raw.cloudflare }
  if (update.apiToken !== undefined) {
    if (!update.apiToken) delete cloudflare.apiToken
    else cloudflare.apiToken = update.apiToken
  }
  if (update.zoneId !== undefined) {
    if (!update.zoneId) delete cloudflare.zoneId
    else cloudflare.zoneId = update.zoneId.trim()
  }
  if (update.zoneName !== undefined) {
    if (!update.zoneName) delete cloudflare.zoneName
    else cloudflare.zoneName = update.zoneName
  }
  writeRaw({ ...raw, cloudflare })
  return getCloudflareSettings()
}

function getR2Field(key: keyof StoredR2, envVar: string | null): string | null {
  return readRaw().r2?.[key] || (envVar ? getEnvValue(TUNNEL_DATA_DIR, envVar) : null) || null
}

export interface R2SettingsView {
  accountId: string | null
  accessKeyId: string | null
  bucket: string | null
  publicUrl: string | null
  secretSet: boolean
  secretMasked: string | null
  analyticsTokenSet: boolean
  analyticsTokenMasked: string | null
}

export function getR2Settings(): R2SettingsView {
  const secret = getR2Field('secretAccessKey', 'R2_SECRET_ACCESS_KEY')
  const analyticsToken = getR2Field('analyticsToken', null)
  return {
    accountId: getR2Field('accountId', 'R2_ACCOUNT_ID'),
    accessKeyId: getR2Field('accessKeyId', 'R2_ACCESS_KEY_ID'),
    bucket: getR2Field('bucket', 'R2_BUCKET'),
    publicUrl: getR2Field('publicUrl', null),
    secretSet: Boolean(secret),
    secretMasked: maskToken(secret),
    analyticsTokenSet: Boolean(analyticsToken),
    analyticsTokenMasked: maskToken(analyticsToken),
  }
}

// Pass accountId/accessKeyId/secretAccessKey/bucket/publicUrl/analyticsToken
// as '' to clear the stored override (falls back to .env where applicable);
// omit a key entirely to leave it untouched.
export function setR2Settings(update: { accountId?: string; accessKeyId?: string; secretAccessKey?: string; bucket?: string; publicUrl?: string; analyticsToken?: string }): R2SettingsView {
  const raw = readRaw()
  const r2: StoredR2 = { ...raw.r2 }
  for (const key of ['accountId', 'accessKeyId', 'secretAccessKey', 'bucket', 'publicUrl', 'analyticsToken'] as const) {
    if (update[key] === undefined) continue
    if (!update[key]) delete r2[key]
    else r2[key] = update[key]
  }
  writeRaw({ ...raw, r2 })
  return getR2Settings()
}

// Raw values for server-side use only (building an S3 client, calling the
// Cloudflare GraphQL analytics API) — never return this from an API route,
// unlike getR2Settings()'s masked view above.
export interface R2Credentials {
  accountId: string | null
  accessKeyId: string | null
  secretAccessKey: string | null
  bucket: string | null
  analyticsToken: string | null
}

export function getR2Credentials(): R2Credentials {
  return {
    accountId: getR2Field('accountId', 'R2_ACCOUNT_ID'),
    accessKeyId: getR2Field('accessKeyId', 'R2_ACCESS_KEY_ID'),
    secretAccessKey: getR2Field('secretAccessKey', 'R2_SECRET_ACCESS_KEY'),
    bucket: getR2Field('bucket', 'R2_BUCKET'),
    analyticsToken: getR2Field('analyticsToken', null),
  }
}

// --- Admin password ------------------------------------------------------
// Unlike everything above, ADMIN_PASSWORD (and SESSION_SECRET) live in
// <TUNNEL_DATA_DIR>/.env, not settings.json — that's the file web-serve.js /
// desktop/src/server.ts already thread into the spawned Next server's env,
// and hand-editing .env must keep working for existing installs.
//
// setAdminPassword() also mirrors the new value(s) onto this process's own
// process.env so every reader in this running server sees them immediately —
// no restart needed: the login route and proxy.ts's desktop gate (via
// lib/desktop-gate.js -> getEnvValue()), and lib/auth.ts's getSecret() which
// proxy.ts uses to verify the session cookie. That holds because proxy.ts
// (Next 16's middleware) runs on the Node.js runtime and shares this
// process.env. It was a real bug while this was an Edge-runtime middleware.ts:
// the Edge sandbox kept a process.env snapshot from boot, so after the very
// first password was set every tunnel request still got the "set
// ADMIN_PASSWORD" 403 until the app restarted. Don't move the gate back to
// the Edge runtime.
export interface AdminSettingsView {
  passwordSet: boolean
}

export function getAdminSettings(): AdminSettingsView {
  return { passwordSet: Boolean(getEnvValue(TUNNEL_DATA_DIR, 'ADMIN_PASSWORD')) }
}

export function setAdminPassword(password: string): void {
  const updates: Record<string, string> = { ADMIN_PASSWORD: password }
  if (!getEnvValue(TUNNEL_DATA_DIR, 'SESSION_SECRET')) {
    updates.SESSION_SECRET = crypto.randomBytes(32).toString('hex')
  }
  updateEnvFile(TUNNEL_DATA_DIR, updates)
  for (const [key, value] of Object.entries(updates)) process.env[key] = value
}

const DESKTOP_DEFAULTS: Required<StoredDesktop> = { launchAtLogin: false, autostartTunnelsOnLaunch: true, webPort: null }

export interface DesktopSettingsView {
  launchAtLogin: boolean
  autostartTunnelsOnLaunch: boolean
  webPort: number | null
}

export function getDesktopSettings(): DesktopSettingsView {
  return { ...DESKTOP_DEFAULTS, ...readRaw().desktop }
}

// Omit a key entirely to leave it untouched. Pass webPort as 0/null to clear
// the override and fall back to TUNNEL_WEB_PORT/get-port again.
export function setDesktopSettings(update: { launchAtLogin?: boolean; autostartTunnelsOnLaunch?: boolean; webPort?: number | null }): DesktopSettingsView {
  const raw = readRaw()
  const desktop: StoredDesktop = { ...DESKTOP_DEFAULTS, ...raw.desktop }
  if (update.launchAtLogin !== undefined) desktop.launchAtLogin = Boolean(update.launchAtLogin)
  if (update.autostartTunnelsOnLaunch !== undefined) desktop.autostartTunnelsOnLaunch = Boolean(update.autostartTunnelsOnLaunch)
  if (update.webPort !== undefined) desktop.webPort = update.webPort ? Number(update.webPort) : null
  writeRaw({ ...raw, desktop })
  return getDesktopSettings()
}
