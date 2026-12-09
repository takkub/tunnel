import { NextResponse } from 'next/server'
import { runScript } from '@/lib/scripts'
import { createdName, conflictError } from '@/lib/tunnelGuard'

export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  try {
    const { name, hostname, port } = await req.json()
    if (!name || !hostname || !port) {
      return NextResponse.json({ error: 'name, hostname, port required' }, { status: 400 })
    }
    const safeName = name.trim().toLowerCase()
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
