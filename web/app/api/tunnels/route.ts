import { NextResponse } from 'next/server'
import { runScript } from '@/lib/scripts'
import { TUNNELS_DIR } from '@/lib/paths'
import { createConflict, CONFLICT_TAG } from '@/lib/tunnelGuard'

export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    // tunnel-status.js handles both docker (exact container name match) and native (.pid) modes
    const output = await runScript('tunnel-status.js')
    const data = JSON.parse(output)
    return NextResponse.json(data)
  } catch (e) {
    console.error(e)
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const { name, hostname, port } = await req.json()
    if (!name || !hostname || !port) {
      return NextResponse.json({ error: 'name, hostname, port required' }, { status: 400 })
    }
    const safeName = name.trim().toLowerCase()
    // Never create over an existing tunnel (name, any case) or one already serving this hostname.
    const conflict = createConflict(TUNNELS_DIR, safeName, hostname.trim())
    if (conflict) return NextResponse.json({ error: conflict }, { status: 409 })
    const output = await runScript('create-tunnel.js', [safeName, hostname.trim(), String(port)])
    return NextResponse.json({ message: `สร้าง ${safeName} แล้ว`, output })
  } catch (e) {
    console.error(e)
    const message = e instanceof Error ? e.message : String(e)
    // The script re-checks (race / another caller) and tags its refusal.
    if (message.includes(CONFLICT_TAG)) {
      return NextResponse.json({ error: message.replace(/^Error:\s*/, '').replace(CONFLICT_TAG, '').trim() }, { status: 409 })
    }
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
