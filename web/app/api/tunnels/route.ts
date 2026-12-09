import { NextResponse } from 'next/server'
import { runScript } from '@/lib/scripts'
import { createdName, conflictError } from '@/lib/tunnelGuard'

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
    // create-tunnel.js decides under a lock: never over an existing tunnel of the same name on the
    // same domain, nor one already serving this hostname (its tagged refusal → 409 below); the same
    // name on another domain gets its own id. `name` in the answer is the real id (use it for
    // /api/tunnels/[name]/...), `displayName` is what the user typed.
    const output = await runScript('create-tunnel.js', [safeName, hostname.trim(), String(port)])
    return NextResponse.json({ message: `สร้าง ${safeName} แล้ว`, name: createdName(output, safeName), displayName: safeName, output })
  } catch (e) {
    console.error(e)
    const message = e instanceof Error ? e.message : String(e)
    const conflict = conflictError(message)
    if (conflict) return NextResponse.json({ error: conflict }, { status: 409 })
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
