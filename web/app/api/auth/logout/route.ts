import { NextRequest, NextResponse } from 'next/server'
import { resolveHost } from '@/lib/redirect-origin'

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  // CSRF guard: a browser-sent Origin must match the host the request actually
  // arrived on. req.nextUrl.origin can't be used — it reflects the server's
  // bind address, and Next 16 reports 127.0.0.1 as "localhost", so a desktop
  // app opened at http://127.0.0.1:<port> was rejected (cookie never cleared).
  const origin = req.headers.get('origin')
  if (origin !== null) {
    let originHost = ''
    try { originHost = new URL(origin).host } catch { /* malformed Origin -> reject below */ }
    if (!originHost || originHost !== resolveHost(req.headers, req.nextUrl.host)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
  }

  const res = NextResponse.json({ ok: true })
  res.cookies.set('tunnel_session', '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 0,
    path: '/',
  })
  return res
}
