import { NextResponse } from 'next/server'
import { getCloudflaredStatus } from '@/lib/cloudflared'
import { getCloudflareSettings, getAdminSettings } from '@/lib/settings'
import { computeNeedsOnboarding } from '@/lib/setup-status'
import { readDomains } from '@/lib/domains-store'

export const dynamic = 'force-dynamic'

export async function GET() {
  const { installed, loggedIn } = getCloudflaredStatus()
  const cloudflare = getCloudflareSettings()
  const domains = readDomains()
  const admin = getAdminSettings()
  const desktopMode = Boolean(process.env.DESKTOP_MODE)

  const steps = {
    cloudflaredInstalled: installed,
    loggedIn,
    // A domain with its own token/zone (Settings › Domains) counts too — an
    // install that only configured per-domain credentials is not "unset".
    tokenSet: cloudflare.apiTokenSet || domains.some(d => d.apiToken),
    zoneSet: Boolean(cloudflare.zoneId) || domains.some(d => d.zoneId),
    adminPasswordSet: admin.passwordSet,
  }

  const needsOnboarding = computeNeedsOnboarding({
    installed,
    loggedIn,
    zoneSet: steps.zoneSet,
    adminPasswordSet: steps.adminPasswordSet,
    desktopMode,
  })

  return NextResponse.json({ needsOnboarding, steps })
}
