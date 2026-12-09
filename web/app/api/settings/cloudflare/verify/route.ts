import { NextResponse } from 'next/server'
import { readDomains } from '@/lib/domains-store'

export const dynamic = 'force-dynamic'

interface CfZone {
  id: string
  name: string
  status: string
  accountId: string | null
}

interface VerifyResult {
  valid: boolean
  zones?: CfZone[]
  error?: string
}

// Lets the setup wizard / Settings › Domains confirm a Cloudflare API token
// works, and lists the zones it can see, so the user picks a zone by name
// instead of having to find its Zone ID by hand. Cloudflare's token-verify
// endpoint can't introspect a token's exact permission scopes, so an active
// token that returns zero zones is treated as the practical signal that it's
// missing Zone.DNS.Edit on the intended domain.
// `accountId` per zone lets the UI show which Cloudflare account a token/domain
// belongs to (tunnels + DNS must be in the same account).
async function verifyToken(apiToken: string): Promise<VerifyResult> {
  const headers = { Authorization: `Bearer ${apiToken}` }

  const verifyRes = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', { headers })
  const verifyBody: any = await verifyRes.json().catch(() => null)
  if (!verifyRes.ok || !verifyBody?.success || verifyBody?.result?.status !== 'active') {
    return { valid: false, error: 'Invalid or inactive Cloudflare API token' }
  }

  const zonesRes = await fetch('https://api.cloudflare.com/client/v4/zones?per_page=50', { headers })
  const zonesBody: any = await zonesRes.json().catch(() => null)
  if (!zonesRes.ok || !zonesBody?.success) {
    return { valid: false, error: 'Token is valid but could not list zones' }
  }

  const zones: CfZone[] = (zonesBody.result || []).map((z: any) => ({ id: z.id, name: z.name, status: z.status, accountId: z.account?.id ?? null }))
  if (zones.length === 0) {
    return { valid: false, error: 'Token is active but has no zone access — grant it Zone.DNS.Edit on the target domain' }
  }

  return { valid: true, zones }
}

// Body: { apiToken } to verify a token the user just typed, OR { domain } to
// verify the token already stored for that domain (so the UI never needs the
// raw token back). Never logs or returns the token — only forwarded as a
// Bearer header to Cloudflare.
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { apiToken?: string; domain?: string }
  let apiToken = body.apiToken
  if (!apiToken && typeof body.domain === 'string') {
    apiToken = readDomains().find(d => d.domain === body.domain)?.apiToken
    if (!apiToken) {
      return NextResponse.json({ valid: false, error: `No API token stored for domain ${body.domain}` } satisfies VerifyResult)
    }
  }
  if (!apiToken || typeof apiToken !== 'string') {
    return NextResponse.json({ valid: false, error: 'apiToken is required' } satisfies VerifyResult)
  }

  try {
    return NextResponse.json(await verifyToken(apiToken))
  } catch (e) {
    return NextResponse.json({ valid: false, error: e instanceof Error ? e.message : String(e) } satisfies VerifyResult)
  }
}
