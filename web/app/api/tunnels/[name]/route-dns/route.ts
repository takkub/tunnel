import { NextResponse } from 'next/server'
import { runScript } from '@/lib/scripts'
import { TUNNELS_DIR } from '@/lib/paths'
import { hostnameConflict, CONFLICT_TAG } from '@/lib/tunnelGuard'

export const dynamic = 'force-dynamic'

export async function POST(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params
  let body: { hostname?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const { hostname } = body
  if (!hostname) return NextResponse.json({ error: 'hostname required' }, { status: 400 })
  // "เปลี่ยน hostname" repoints the CNAME — refuse when another tunnel already serves it.
  const conflict = hostnameConflict(TUNNELS_DIR, name, hostname.trim())
  if (conflict) return NextResponse.json({ error: conflict }, { status: 409 })
  try {
    const output = await runScript('route-dns.js', [name, hostname])
    return NextResponse.json({ message: `Route DNS ${hostname} แล้ว`, output })
  } catch (e) {
    console.error(e)
    const message = e instanceof Error ? e.message : String(e)
    if (message.includes(CONFLICT_TAG)) {
      return NextResponse.json({ error: message.replace(CONFLICT_TAG, '').trim() }, { status: 409 })
    }
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
