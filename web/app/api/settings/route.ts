import { NextResponse } from 'next/server'
import { getCloudflareSettings, setCloudflareSettings, getR2Settings, setR2Settings, getDesktopSettings, setDesktopSettings, getAdminSettings, setAdminPassword } from '@/lib/settings'
import { getCloudflaredStatus } from '@/lib/cloudflared'
import { isDockerAvailable, getRuntimeMode, getEffectiveMode, setRuntimeMode } from '@/lib/runtime'
import { TUNNEL_DATA_DIR } from '@/lib/paths'
import { getAppVersion } from '@/lib/version'
import { isValidZoneId } from '@/lib/domains-store'

export const dynamic = 'force-dynamic'

const MIN_ADMIN_PASSWORD_LENGTH = 8

function buildSettings() {
  return {
    cloudflare: getCloudflareSettings(),
    r2: getR2Settings(),
    desktop: getDesktopSettings(),
    admin: getAdminSettings(),
    runtime: {
      mode: getRuntimeMode(),
      effectiveMode: getEffectiveMode(),
      dockerAvailable: isDockerAvailable(),
      dataDir: TUNNEL_DATA_DIR,
      desktopMode: Boolean(process.env.DESKTOP_MODE),
    },
    cloudflared: getCloudflaredStatus(),
    appVersion: getAppVersion(),
  }
}

export async function GET() {
  return NextResponse.json(buildSettings())
}

export async function PUT(req: Request) {
  try {
    const body = await req.json()

    if (body.cloudflare) {
      // Central Zone ID: trim; '' clears; anything else non-hex-32 is refused (it goes into API URL paths).
      let zoneId: string | undefined = body.cloudflare.zoneId
      if (zoneId !== undefined) {
        if (typeof zoneId !== 'string') {
          return NextResponse.json({ error: 'cloudflare.zoneId must be a string' }, { status: 400 })
        }
        zoneId = zoneId.trim()
        if (zoneId && !isValidZoneId(zoneId)) {
          return NextResponse.json({ error: 'cloudflare.zoneId must be a 32-character hex Cloudflare Zone ID (or empty to clear it)' }, { status: 400 })
        }
      }
      setCloudflareSettings({
        apiToken: body.cloudflare.apiToken,
        zoneId,
        zoneName: body.cloudflare.zoneName,
      })
    }

    if (body.r2) {
      for (const key of ['accountId', 'accessKeyId', 'secretAccessKey', 'bucket', 'publicUrl', 'analyticsToken'] as const) {
        if (body.r2[key] !== undefined && typeof body.r2[key] !== 'string') {
          return NextResponse.json({ error: `r2.${key} must be a string` }, { status: 400 })
        }
      }
      setR2Settings({
        accountId: body.r2.accountId,
        accessKeyId: body.r2.accessKeyId,
        secretAccessKey: body.r2.secretAccessKey,
        bucket: body.r2.bucket,
        publicUrl: body.r2.publicUrl,
        analyticsToken: body.r2.analyticsToken,
      })
    }

    if (body.admin?.password !== undefined) {
      if (typeof body.admin.password !== 'string' || body.admin.password.length < MIN_ADMIN_PASSWORD_LENGTH) {
        return NextResponse.json(
          { error: `admin.password must be a string of at least ${MIN_ADMIN_PASSWORD_LENGTH} characters` },
          { status: 400 }
        )
      }
      setAdminPassword(body.admin.password)
    }

    if (body.desktop) {
      if (
        body.desktop.webPort !== undefined &&
        body.desktop.webPort !== null &&
        body.desktop.webPort !== 0 &&
        (!Number.isInteger(body.desktop.webPort) || body.desktop.webPort < 1 || body.desktop.webPort > 65535)
      ) {
        return NextResponse.json({ error: 'desktop.webPort must be an integer between 1 and 65535, or 0/null to clear it' }, { status: 400 })
      }
      setDesktopSettings({
        launchAtLogin: body.desktop.launchAtLogin,
        autostartTunnelsOnLaunch: body.desktop.autostartTunnelsOnLaunch,
        webPort: body.desktop.webPort,
      })
    }

    if (body.runtime?.mode !== undefined) {
      if (!['auto', 'docker', 'native'].includes(body.runtime.mode)) {
        return NextResponse.json({ error: 'runtime.mode must be auto, docker, or native' }, { status: 400 })
      }
      setRuntimeMode(body.runtime.mode)
    }

    return NextResponse.json(buildSettings())
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
