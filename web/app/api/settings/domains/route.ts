import { NextResponse } from 'next/server'
import { readDomains, writeDomains, toPublicDomain, isValidDomain, isValidZoneId, type DomainEntry } from '@/lib/domains-store'

export const dynamic = 'force-dynamic'

// Contract (frontend): every response lists domains as
//   { domain, zoneId, apiTokenSet: boolean, apiTokenMasked: string | null }
// — the per-domain Cloudflare API token is NEVER returned, only a masked tail.
// A domain without its own token uses the global token (Settings › Cloudflare).

export async function GET() {
  return NextResponse.json({ domains: readDomains().map(toPublicDomain) })
}

// Body: { domain, zoneId, apiToken? } — apiToken omitted = keep the stored one,
// '' = clear it (fall back to the global token), non-empty string = set/replace.
export async function POST(req: Request) {
  try {
    const { domain, zoneId, apiToken } = await req.json() as Partial<DomainEntry>
    if (!domain || !zoneId) {
      return NextResponse.json({ error: 'domain and zoneId are required' }, { status: 400 })
    }
    // Both are interpolated into Cloudflare API URL paths later — reject anything else.
    if (!isValidDomain(domain)) {
      return NextResponse.json({ error: 'domain must be a valid hostname (e.g. example.com)' }, { status: 400 })
    }
    if (!isValidZoneId(zoneId)) {
      return NextResponse.json({ error: 'zoneId must be a 32-character hex Cloudflare Zone ID' }, { status: 400 })
    }
    if (apiToken !== undefined && typeof apiToken !== 'string') {
      return NextResponse.json({ error: 'apiToken must be a string' }, { status: 400 })
    }
    const cfg = readDomains()
    const idx = cfg.findIndex(d => d.domain === domain)
    const entry: DomainEntry = idx >= 0 ? { ...cfg[idx], zoneId } : { domain, zoneId }
    if (apiToken !== undefined) {
      const token = apiToken.trim()
      if (token) entry.apiToken = token
      else delete entry.apiToken
    }
    if (idx >= 0) cfg[idx] = entry
    else cfg.push(entry)
    writeDomains(cfg)
    return NextResponse.json({ ok: true, domains: cfg.map(toPublicDomain) })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}

export async function DELETE(req: Request) {
  try {
    const { searchParams } = new URL(req.url)
    const domain = searchParams.get('domain')
    if (!domain) {
      return NextResponse.json({ error: 'domain query param required' }, { status: 400 })
    }
    const cfg = readDomains().filter(d => d.domain !== domain)
    writeDomains(cfg)
    return NextResponse.json({ ok: true, domains: cfg.map(toPublicDomain) })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
