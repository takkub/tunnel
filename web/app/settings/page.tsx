'use client'
import { useEffect, useRef, useState } from 'react'
import Button from '@/components/Button'
import Toast from '@/components/Toast'
import RefreshButton from '@/components/RefreshButton'
import CopyButton from '@/components/CopyButton'
import ExposeOnlineForm from '@/components/ExposeOnlineForm'
import R2UsageCard from '@/components/R2UsageCard'
import Masonry from '@/components/Masonry'

type RuntimeMode = 'auto' | 'docker' | 'native'
interface DomainEntry { domain: string; zoneId: string; apiTokenSet?: boolean; apiTokenMasked?: string | null; invalid?: boolean; invalidReason?: string | null }

type UpdateState = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'error'
interface UpdateStatus {
  state: UpdateState
  version: string | null
  currentVersion: string | null
  percent: number | null
  message: string | null
  at: number | null
}

interface WebStatusResponse {
  port: number
  localUrl: string
  desktopMode: boolean
  publicTunnel: { name: string; hostname: string | null; running: boolean; health: string } | null
  mode: 'online' | 'local-only'
  uptimeSec: number
}

function formatUptime(sec: number): string {
  if (sec < 60) return `${sec} วินาที`
  const mins = Math.floor(sec / 60)
  if (mins < 60) return `${mins} นาที`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins ? `${hrs} ชม. ${remMins} นาที` : `${hrs} ชม.`
}

interface SettingsResponse {
  cloudflare: { apiTokenSet: boolean; apiTokenMasked: string | null; zoneId: string | null; zoneName?: string | null; accountEmail?: string }
  r2: { accountId: string | null; accessKeyId: string | null; bucket: string | null; publicUrl: string | null; secretSet: boolean; secretMasked: string | null; analyticsTokenSet: boolean; analyticsTokenMasked: string | null }
  desktop: { launchAtLogin: boolean; autostartTunnelsOnLaunch: boolean }
  runtime: { mode: RuntimeMode; effectiveMode: 'docker' | 'native'; dockerAvailable: boolean; dataDir: string; desktopMode: boolean }
  cloudflared: { installed: boolean; version: string | null; path: string | null; loggedIn: boolean }
  admin?: { passwordSet: boolean }
  appVersion: string
}

function IconZap() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5 flex-shrink-0 text-zinc-400">
      <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
    </svg>
  )
}
function IconBox() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5 flex-shrink-0 text-zinc-400">
      <path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z" />
      <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
      <line x1="12" y1="22.08" x2="12" y2="12" />
    </svg>
  )
}
function IconTerminalSmall() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5 flex-shrink-0 text-zinc-400">
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  )
}

type ModeOption = { value: RuntimeMode; label: string; desc: string; Icon: () => React.ReactElement }
const modeOptions: ModeOption[] = [
  { value: 'auto',   label: 'Auto',   desc: 'ใช้ Docker ถ้ามี, fallback native', Icon: IconZap },
  { value: 'docker', label: 'Docker', desc: 'บังคับใช้ Docker เสมอ',             Icon: IconBox },
  { value: 'native', label: 'Native', desc: 'ใช้ cloudflared โดยตรง',            Icon: IconTerminalSmall },
]

const CARD = 'bg-[#18181b] border border-zinc-800 rounded-2xl p-5'
const GROUP_LABEL = 'block text-[10px] uppercase tracking-wider text-zinc-500 mb-2'

export default function SettingsPage() {
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null)
  const showToast = (msg: string, type: 'success' | 'error' = 'success') => {
    setToast({ msg, type })
    setTimeout(() => setToast(null), 4000)
  }

  // ---- Unified settings (Cloudflare / Runtime / cloudflared) ----
  const [settings, setSettings] = useState<SettingsResponse | null>(null)
  const [settingsLoading, setSettingsLoading] = useState(true)
  const [settingsUnavailable, setSettingsUnavailable] = useState(false)
  const [selectedMode, setSelectedMode] = useState<RuntimeMode>('auto')
  const [savingRuntime, setSavingRuntime] = useState(false)

  const [tokenInput, setTokenInput] = useState('')
  const [editingToken, setEditingToken] = useState(false)
  const [zoneIdInput, setZoneIdInput] = useState('')
  const [savingCloudflare, setSavingCloudflare] = useState(false)

  const [savingDesktop, setSavingDesktop] = useState<'launchAtLogin' | 'autostartTunnelsOnLaunch' | null>(null)

  const [r2AccountId, setR2AccountId] = useState('')
  const [r2AccessKeyId, setR2AccessKeyId] = useState('')
  const [r2Secret, setR2Secret] = useState('')
  const [r2ClearSecret, setR2ClearSecret] = useState(false)
  const [r2Bucket, setR2Bucket] = useState('')
  const [r2PublicUrl, setR2PublicUrl] = useState('')
  const [savingR2, setSavingR2] = useState(false)

  const [changingPassword, setChangingPassword] = useState(false)
  const [newPassword, setNewPassword] = useState('')
  const [confirmNewPassword, setConfirmNewPassword] = useState('')
  const [savingAdmin, setSavingAdmin] = useState(false)

  const [installing, setInstalling] = useState(false)
  const [loggingIn, setLoggingIn] = useState(false)
  const loginPollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const [webStatus, setWebStatus] = useState<WebStatusResponse | null>(null)
  const [togglingTunnel, setTogglingTunnel] = useState(false)

  const fetchWebStatus = async () => {
    try {
      const res = await fetch('/api/web-status')
      if (res.ok) setWebStatus(await res.json())
    } catch { /* web-status API not ready */ }
  }

  useEffect(() => {
    fetchWebStatus()
    const id = setInterval(fetchWebStatus, 15000)
    return () => clearInterval(id)
  }, [])

  const handleToggleTunnel = async () => {
    if (!webStatus?.publicTunnel) return
    setTogglingTunnel(true)
    try {
      const action = webStatus.publicTunnel.running ? 'stop' : 'start'
      const res = await fetch(`/api/tunnels/${webStatus.publicTunnel.name}/${action}`, { method: 'POST' })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'ทำรายการไม่สำเร็จ')
      showToast(data.message ?? 'สำเร็จ')
      await fetchWebStatus()
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setTogglingTunnel(false)
    }
  }

  const fetchSettings = async () => {
    setSettingsLoading(true)
    try {
      const res = await fetch('/api/settings')
      if (res.ok) {
        const data: SettingsResponse = await res.json()
        setSettings(data)
        setSelectedMode(data.runtime.mode)
        setZoneIdInput(data.cloudflare.zoneId ?? '')
        setR2AccountId(data.r2.accountId ?? '')
        setR2AccessKeyId(data.r2.accessKeyId ?? '')
        setR2Bucket(data.r2.bucket ?? '')
        setR2PublicUrl(data.r2.publicUrl ?? '')
        setSettingsUnavailable(false)
      } else {
        setSettingsUnavailable(true)
      }
    } catch {
      setSettingsUnavailable(true)
    } finally {
      setSettingsLoading(false)
    }
  }

  useEffect(() => {
    fetchSettings()
    return () => { if (loginPollRef.current) clearInterval(loginPollRef.current) }
  }, [])

  const handleSaveRuntime = async () => {
    setSavingRuntime(true)
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runtime: { mode: selectedMode } }),
      })
      const data = await res.json()
      if (res.ok) { setSettings(data); showToast('บันทึก runtime mode แล้ว', 'success') }
      else showToast(data.error ?? 'เกิดข้อผิดพลาด', 'error')
    } catch { showToast('ไม่สามารถบันทึกได้', 'error') }
    finally { setSavingRuntime(false) }
  }

  const handleToggleDesktop = async (key: 'launchAtLogin' | 'autostartTunnelsOnLaunch') => {
    if (!settings) return
    const next = !settings.desktop[key]
    setSavingDesktop(key)
    setSettings({ ...settings, desktop: { ...settings.desktop, [key]: next } })
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ desktop: { [key]: next } }),
      })
      const data = await res.json()
      if (res.ok) { setSettings(data); showToast('บันทึกแล้ว', 'success') }
      else {
        setSettings(prev => prev && { ...prev, desktop: { ...prev.desktop, [key]: !next } })
        showToast(data.error ?? 'เกิดข้อผิดพลาด', 'error')
      }
    } catch {
      setSettings(prev => prev && { ...prev, desktop: { ...prev.desktop, [key]: !next } })
      showToast('ไม่สามารถบันทึกได้', 'error')
    } finally {
      setSavingDesktop(null)
    }
  }

  const handleSaveCloudflare = async (e: React.FormEvent) => {
    e.preventDefault()
    setSavingCloudflare(true)
    try {
      const body: { cloudflare: { apiToken?: string; zoneId?: string } } = { cloudflare: { zoneId: zoneIdInput.trim() } }
      if (editingToken && tokenInput.trim()) body.cloudflare.apiToken = tokenInput.trim()
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await res.json()
      if (res.ok) {
        setSettings(data)
        setTokenInput('')
        setEditingToken(false)
        showToast('บันทึก Cloudflare settings แล้ว', 'success')
      } else showToast(data.error ?? 'เกิดข้อผิดพลาด', 'error')
    } catch { showToast('ไม่สามารถบันทึกได้', 'error') }
    finally { setSavingCloudflare(false) }
  }

  const handleSaveR2 = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!settings) return
    setSavingR2(true)
    try {
      const r2: { accountId?: string; accessKeyId?: string; secretAccessKey?: string; bucket?: string; publicUrl?: string } = {
        accountId: r2AccountId.trim(),
        accessKeyId: r2AccessKeyId.trim(),
        bucket: r2Bucket.trim(),
        publicUrl: r2PublicUrl.trim(),
      }
      if (r2ClearSecret) r2.secretAccessKey = ''
      else if (r2Secret) r2.secretAccessKey = r2Secret
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ r2 }),
      })
      const data = await res.json()
      if (res.ok) {
        setSettings(data)
        setR2Secret('')
        setR2ClearSecret(false)
        showToast('บันทึก R2 settings แล้ว', 'success')
      } else showToast(data.error ?? 'เกิดข้อผิดพลาด', 'error')
    } catch { showToast('ไม่สามารถบันทึกได้', 'error') }
    finally { setSavingR2(false) }
  }

  const handleSaveAnalyticsToken = async (analyticsToken: string) => {
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ r2: { analyticsToken } }),
      })
      const data = await res.json()
      if (res.ok) { setSettings(data); showToast('บันทึก Analytics token แล้ว', 'success') }
      else showToast(data.error ?? 'เกิดข้อผิดพลาด', 'error')
    } catch { showToast('ไม่สามารถบันทึกได้', 'error') }
  }

  const handleSaveAdmin = async (e: React.FormEvent) => {
    e.preventDefault()
    if (newPassword.length < 8) { showToast('รหัสผ่านต้องมีอย่างน้อย 8 ตัวอักษร', 'error'); return }
    if (newPassword !== confirmNewPassword) { showToast('รหัสผ่านไม่ตรงกัน', 'error'); return }
    setSavingAdmin(true)
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ admin: { password: newPassword } }),
      })
      const data = await res.json()
      if (res.ok) {
        setSettings(data)
        setChangingPassword(false)
        setNewPassword('')
        setConfirmNewPassword('')
        showToast('เปลี่ยนรหัสผ่านแอดมินแล้ว', 'success')
      } else showToast(data.error ?? 'เกิดข้อผิดพลาด', 'error')
    } catch { showToast('ไม่สามารถบันทึกได้', 'error') }
    finally { setSavingAdmin(false) }
  }

  const handleInstallCloudflared = async () => {
    setInstalling(true)
    try {
      const res = await fetch('/api/settings/cloudflared/install', { method: 'POST' })
      const data = await res.json()
      if (res.ok) { showToast(`ติดตั้ง cloudflared ${data.version ?? ''} แล้ว`, 'success'); await fetchSettings() }
      else showToast(data.error ?? 'ติดตั้งไม่สำเร็จ', 'error')
    } catch { showToast('ไม่สามารถติดตั้งได้', 'error') }
    finally { setInstalling(false) }
  }

  const handleLoginCloudflared = async () => {
    setLoggingIn(true)
    try {
      const res = await fetch('/api/settings/cloudflared/login', { method: 'POST' })
      const data = await res.json()
      if (!res.ok || !data.url) {
        showToast(data.error ?? 'เริ่ม login ไม่สำเร็จ', 'error')
        setLoggingIn(false)
        return
      }
      window.open(data.url, '_blank', 'noopener,noreferrer')
      const startedAt = Date.now()
      loginPollRef.current = setInterval(async () => {
        try {
          const pollRes = await fetch('/api/settings/cloudflared/login')
          const pollData = await pollRes.json()
          if (pollData.loggedIn) {
            if (loginPollRef.current) clearInterval(loginPollRef.current)
            setLoggingIn(false)
            showToast('เข้าสู่ระบบ Cloudflare แล้ว', 'success')
            await fetchSettings()
          } else if (Date.now() - startedAt > 5 * 60 * 1000) {
            if (loginPollRef.current) clearInterval(loginPollRef.current)
            setLoggingIn(false)
            showToast('หมดเวลารอ login', 'error')
          }
        } catch { /* keep polling */ }
      }, 2000)
    } catch { showToast('ไม่สามารถเริ่ม login ได้', 'error'); setLoggingIn(false) }
  }

  // ---- Domains ----
  const [domains, setDomains] = useState<DomainEntry[]>([])
  const [domainsLoading, setDomainsLoading] = useState(true)
  const [domainInput, setDomainInput] = useState('')
  const [domainZoneInput, setDomainZoneInput] = useState('')
  const [domainTokenInput, setDomainTokenInput] = useState('')
  const [addingDomain, setAddingDomain] = useState(false)
  const [deletingDomain, setDeletingDomain] = useState<string | null>(null)
  // per-domain token edit/verify
  const [editingDomainToken, setEditingDomainToken] = useState<string | null>(null)
  const [editTokenInput, setEditTokenInput] = useState('')
  const [savingDomainToken, setSavingDomainToken] = useState<string | null>(null)
  const [verifyingDomain, setVerifyingDomain] = useState<string | null>(null)
  const [domainVerify, setDomainVerify] = useState<Record<string, { ok: boolean; msg: string }>>({})

  // apiToken: undefined = leave as is, '' = clear (use global token), string = set/replace
  const postDomain = async (domain: string, zoneId: string, apiToken?: string) => {
    const body: { domain: string; zoneId: string; apiToken?: string } = { domain, zoneId }
    if (apiToken !== undefined) body.apiToken = apiToken
    return fetch('/api/settings/domains', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  const handleSaveDomainToken = async (d: DomainEntry, apiToken: string) => {
    setSavingDomainToken(d.domain)
    try {
      const res = await postDomain(d.domain, d.zoneId, apiToken)
      if (res.ok) {
        setEditingDomainToken(null)
        setEditTokenInput('')
        setDomainVerify(prev => { const n = { ...prev }; delete n[d.domain]; return n })
        showToast(apiToken ? 'บันทึก token ของ domain แล้ว' : 'ล้าง token แล้ว — ใช้ token กลาง', 'success')
        fetchDomains()
      } else {
        const data = await res.json().catch(() => ({}))
        showToast(data.error ?? 'เกิดข้อผิดพลาด', 'error')
      }
    } catch { showToast('ไม่สามารถบันทึกได้', 'error') }
    finally { setSavingDomainToken(null) }
  }

  const handleVerifyDomain = async (domain: string) => {
    setVerifyingDomain(domain)
    try {
      const res = await fetch('/api/settings/cloudflare/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain }),
      })
      const data = await res.json().catch(() => ({}))
      const result = data.valid
        ? { ok: true, msg: `token ใช้ได้ — เห็น ${data.zones?.length ?? 0} zone` }
        : { ok: false, msg: data.error ?? 'token ไม่ถูกต้อง' }
      setDomainVerify(prev => ({ ...prev, [domain]: result }))
    } catch { setDomainVerify(prev => ({ ...prev, [domain]: { ok: false, msg: 'ไม่สามารถตรวจสอบได้' } })) }
    finally { setVerifyingDomain(null) }
  }

  const fetchDomains = async () => {
    setDomainsLoading(true)
    try {
      const res = await fetch('/api/settings/domains')
      if (res.ok) {
        const data = await res.json()
        setDomains(data.domains ?? [])
      }
    } catch { /* API not ready */ }
    finally { setDomainsLoading(false) }
  }

  const handleAddDomain = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!domainInput || !domainZoneInput) return
    setAddingDomain(true)
    try {
      const res = await postDomain(domainInput.trim(), domainZoneInput.trim(), domainTokenInput.trim() || undefined)
      if (res.ok) {
        setDomainInput('')
        setDomainZoneInput('')
        setDomainTokenInput('')
        showToast('เพิ่ม domain แล้ว', 'success')
        fetchDomains()
      } else {
        const data = await res.json()
        showToast(data.error ?? 'เกิดข้อผิดพลาด', 'error')
      }
    } catch { showToast('ไม่สามารถเพิ่มได้', 'error') }
    finally { setAddingDomain(false) }
  }

  const handleDeleteDomain = async (domain: string) => {
    setDeletingDomain(domain)
    try {
      const res = await fetch(`/api/settings/domains?domain=${encodeURIComponent(domain)}`, { method: 'DELETE' })
      if (res.ok) {
        showToast('ลบ domain แล้ว', 'success')
        fetchDomains()
      } else {
        const data = await res.json()
        showToast(data.error ?? 'เกิดข้อผิดพลาด', 'error')
      }
    } catch { showToast('ไม่สามารถลบได้', 'error') }
    finally { setDeletingDomain(null) }
  }

  // ---- Requirements ----
  type ReqValue = boolean | { ok: boolean; optional: boolean }
  const [reqs, setReqs] = useState<Record<string, ReqValue>>({})
  const [reqsLoading, setReqsLoading] = useState(false)
  const fetchReqs = async () => {
    setReqsLoading(true)
    const res = await fetch('/api/requirements')
    const data = await res.json()
    setReqs(data.requirements ?? {})
    setReqsLoading(false)
  }

  useEffect(() => {
    fetchReqs()
    fetchDomains()
  }, [])

  // ---- Desktop app update ----
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const updatePollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const fetchUpdateStatus = async () => {
    try {
      const res = await fetch('/api/desktop/update')
      if (res.ok) setUpdateStatus(await res.json())
    } catch { /* desktop app not running this endpoint */ }
  }

  useEffect(() => {
    if (!settings?.runtime.desktopMode) return
    fetchUpdateStatus()
    updatePollRef.current = setInterval(fetchUpdateStatus, 2000)
    return () => { if (updatePollRef.current) clearInterval(updatePollRef.current) }
  }, [settings?.runtime.desktopMode])

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true)
    try {
      await fetch('/api/desktop/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'check' }),
      })
      await fetchUpdateStatus()
    } catch { showToast('ไม่สามารถตรวจสอบอัปเดตได้', 'error') }
    finally { setCheckingUpdate(false) }
  }

  const handleInstallUpdate = async () => {
    try {
      await fetch('/api/desktop/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'install' }),
      })
      showToast('กำลังรีสตาร์ทเพื่อติดตั้งอัปเดต…', 'success')
    } catch { showToast('ไม่สามารถรีสตาร์ทได้', 'error') }
  }

  return (
    <div className="w-full space-y-4">
      {toast && <Toast message={toast.msg} type={toast.type} />}

      {/* Header */}
      <div className="bg-[#18181b] border border-zinc-800 rounded-2xl p-5">
        <h2 className="font-semibold text-zinc-200 mb-1">Settings</h2>
        <p className="text-sm text-zinc-500">จัดการ Cloudflare, runtime mode และ cloudflared</p>
      </div>

      {settingsUnavailable && !settingsLoading && (
        <div className="bg-amber-500/5 border border-amber-500/20 rounded-2xl p-4 text-sm text-amber-300">
          Settings API ยังไม่พร้อมใช้งาน
        </div>
      )}

      <Masonry gap={20}>
      {/* Cloudflare */}
      <section className={CARD}>
        <span className={GROUP_LABEL}>Cloudflare</span>
        <h2 className="font-semibold text-zinc-200 mb-4">Cloudflare</h2>
        {settingsLoading ? (
          <div className="space-y-2 animate-pulse">
            {[1, 2].map(i => <div key={i} className="h-12 bg-zinc-800 rounded-xl" />)}
          </div>
        ) : settings === null ? (
          <p className="text-sm text-zinc-500">API ยังไม่พร้อม</p>
        ) : (
          <form onSubmit={handleSaveCloudflare} className="space-y-3">
            <div>
              <label className="block text-xs text-zinc-500 mb-1.5">API Token</label>
              {!editingToken ? (
                <div className="flex items-center gap-2">
                  <span className="flex-1 bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm font-mono text-zinc-300 truncate">
                    {settings.cloudflare.apiTokenSet ? (settings.cloudflare.apiTokenMasked ?? '••••••••') : 'ยังไม่ได้ตั้งค่า'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setEditingToken(true)}
                    className="flex-shrink-0 px-3.5 py-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-sm font-medium transition-colors"
                  >
                    เปลี่ยน
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <input
                    type="password"
                    autoFocus
                    placeholder="วาง API Token ใหม่"
                    value={tokenInput}
                    onChange={e => setTokenInput(e.target.value)}
                    className="flex-1 bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
                  />
                  <button
                    type="button"
                    onClick={() => { setEditingToken(false); setTokenInput('') }}
                    className="flex-shrink-0 px-3.5 py-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-400 text-sm font-medium transition-colors"
                  >
                    ยกเลิก
                  </button>
                </div>
              )}
              {settings.cloudflare.accountEmail && (
                <p className="text-xs text-zinc-500 mt-1.5">บัญชี: {settings.cloudflare.accountEmail}</p>
              )}
            </div>
            <div>
              <label className="block text-xs text-zinc-500 mb-1.5">Zone ID</label>
              <input
                type="text"
                placeholder="Zone ID จาก Cloudflare"
                value={zoneIdInput}
                onChange={e => setZoneIdInput(e.target.value)}
                className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
              />
              {settings.cloudflare.zoneName && (
                <p className="text-xs text-zinc-500 mt-1.5">โดเมน: {settings.cloudflare.zoneName}</p>
              )}
            </div>
            <Button onClick={() => {}} disabled={savingCloudflare} loading={savingCloudflare} variant="primary" className="w-full">
              บันทึก
            </Button>
          </form>
        )}
      </section>

      {/* Domains */}
      <section className={CARD}>
        <span className={GROUP_LABEL}>Cloudflare</span>
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-semibold text-zinc-200">Domains</h2>
          <RefreshButton onClick={fetchDomains} disabled={domainsLoading} loading={domainsLoading} />
        </div>

        {domainsLoading ? (
          <div className="space-y-2 animate-pulse">
            {[1, 2].map(i => <div key={i} className="h-12 bg-zinc-800 rounded-xl" />)}
          </div>
        ) : domains.length === 0 ? (
          <p className="text-sm text-zinc-500">ยังไม่มี domain</p>
        ) : (
          <ul className="space-y-2">
            {domains.map(d => (
              <li key={d.domain} className="px-3 py-3 rounded-xl bg-zinc-900 border border-zinc-700 space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm text-zinc-100 font-mono truncate">{d.domain}</p>
                    <p className="text-xs text-zinc-500 font-mono truncate">{d.zoneId}</p>
                    {d.invalid && (
                      <div className="mt-1.5 space-y-1">
                        <span className="inline-flex px-2 py-0.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs font-medium text-amber-300">รูปแบบไม่ถูกต้อง</span>
                        <p className="text-xs text-amber-300">
                          {d.invalidReason}{!d.invalidReason?.includes('ลบ') && ' — ลบ domain นี้แล้วเพิ่มใหม่'}
                        </p>
                      </div>
                    )}
                  </div>
                  <button
                    onClick={() => handleDeleteDomain(d.domain)}
                    disabled={deletingDomain === d.domain}
                    className="flex-shrink-0 w-8 h-8 rounded-lg bg-zinc-800 text-zinc-500 hover:text-red-400 hover:bg-red-500/10 flex items-center justify-center text-sm transition-colors disabled:opacity-40"
                    aria-label={`ลบ ${d.domain}`}
                  >
                    {deletingDomain === d.domain ? <span className="w-3 h-3 border border-zinc-500 border-t-zinc-300 rounded-full animate-spin" /> : '✕'}
                  </button>
                </div>

                {editingDomainToken === d.domain ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="password"
                      autoFocus
                      autoComplete="off"
                      placeholder={`วาง API Token ของ ${d.domain}`}
                      aria-label={`API Token ของ ${d.domain}`}
                      value={editTokenInput}
                      onChange={e => setEditTokenInput(e.target.value)}
                      className="flex-1 min-w-0 bg-zinc-950 border border-zinc-700 rounded-xl px-3 py-2.5 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
                    />
                    <button
                      type="button"
                      onClick={() => handleSaveDomainToken(d, editTokenInput.trim())}
                      disabled={!editTokenInput.trim() || savingDomainToken === d.domain}
                      className="flex-shrink-0 px-3 py-2.5 rounded-xl bg-orange-500 hover:bg-orange-400 text-white text-sm font-medium disabled:!bg-zinc-800 disabled:!text-zinc-600 disabled:cursor-not-allowed transition-colors"
                    >
                      บันทึก
                    </button>
                    <button
                      type="button"
                      onClick={() => { setEditingDomainToken(null); setEditTokenInput('') }}
                      className="flex-shrink-0 px-3 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-400 text-sm font-medium transition-colors"
                    >
                      ยกเลิก
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    {d.apiTokenSet ? (
                      <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-orange-500/10 border border-orange-500/30 text-xs text-orange-300 font-mono max-w-full flex-wrap">
                        <span className="font-sans flex-shrink-0">token ของ domain</span>
                        <span className="break-all">{d.apiTokenMasked ?? '••••••••'}</span>
                      </span>
                    ) : (
                      <span className="px-2 py-1 rounded-lg bg-zinc-800 text-xs text-zinc-400">ใช้ token กลาง</span>
                    )}
                    <span className="flex items-center gap-1.5 ml-auto">
                      <button
                        type="button"
                        onClick={() => handleVerifyDomain(d.domain)}
                        disabled={verifyingDomain === d.domain}
                        className="px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium transition-colors disabled:opacity-40 flex items-center gap-1.5"
                      >
                        {verifyingDomain === d.domain && <span className="w-3 h-3 border border-zinc-500 border-t-zinc-300 rounded-full animate-spin" />}
                        ตรวจ token
                      </button>
                      <button
                        type="button"
                        onClick={() => { setEditingDomainToken(d.domain); setEditTokenInput('') }}
                        className="px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium transition-colors"
                      >
                        {d.apiTokenSet ? 'เปลี่ยน' : 'ตั้ง token'}
                      </button>
                      {d.apiTokenSet && (
                        <button
                          type="button"
                          onClick={() => handleSaveDomainToken(d, '')}
                          disabled={savingDomainToken === d.domain}
                          className="px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-red-500/10 text-zinc-400 hover:text-red-400 text-xs font-medium transition-colors disabled:opacity-40"
                        >
                          ล้าง
                        </button>
                      )}
                    </span>
                  </div>
                )}
                {domainVerify[d.domain] && (
                  <p className={`text-xs ${domainVerify[d.domain].ok ? 'text-emerald-400' : 'text-red-400'}`}>{domainVerify[d.domain].msg}</p>
                )}
              </li>
            ))}
          </ul>
        )}

        <form onSubmit={handleAddDomain} className="space-y-2 pt-3">
          <input
            type="text"
            required
            placeholder="example.com"
            value={domainInput}
            onChange={e => setDomainInput(e.target.value)}
            className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
          />
          <input
            type="text"
            required
            placeholder="Zone ID (จาก Cloudflare)"
            value={domainZoneInput}
            onChange={e => setDomainZoneInput(e.target.value)}
            className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
          />
          <input
            type="password"
            autoComplete="off"
            placeholder="API Token ของ domain นี้ (ไม่บังคับ)"
            aria-label="API Token ของ domain นี้"
            value={domainTokenInput}
            onChange={e => setDomainTokenInput(e.target.value)}
            className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
          />
          <button
            type="submit"
            disabled={addingDomain || !domainInput || !domainZoneInput}
            className="min-h-[48px] w-full rounded-xl bg-orange-500 hover:bg-orange-400 active:bg-orange-600 text-white text-sm font-semibold disabled:!bg-zinc-800 disabled:!text-zinc-600 disabled:cursor-not-allowed transition-all duration-150 flex items-center justify-center gap-2"
          >
            {addingDomain && <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />}
            เพิ่ม Domain
          </button>
          <div className="text-xs text-zinc-500 pt-0.5 space-y-1">
            <p>ไม่ใส่ token = ใช้ API Token กลางจากการ์ด Cloudflare (ต้องมีสิทธิ์ Zone › DNS › Edit ครอบ zone นี้ด้วย)</p>
            <p>token ของ domain ต้องมีสิทธิ์ Zone › DNS › Edit, Zone › Zone › Read และ Account › Cloudflare Tunnel › Edit (ใช้สร้าง/ลบ tunnel ใน account นั้น)</p>
            <p>tunnel หนึ่งตัวใช้ hostname ข้าม Cloudflare account ไม่ได้</p>
          </div>
        </form>
      </section>

      {/* cloudflared */}
      <section className={CARD}>
        <span className={GROUP_LABEL}>Cloudflare</span>
        <h2 className="font-semibold text-zinc-200 mb-4">cloudflared</h2>
        {settingsLoading ? (
          <div className="h-16 bg-zinc-800 rounded-xl animate-pulse" />
        ) : settings === null ? (
          <p className="text-sm text-zinc-500">API ยังไม่พร้อม</p>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3 px-3 py-3 rounded-xl bg-zinc-900 border border-zinc-700">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full flex-shrink-0 ${settings.cloudflared.installed ? 'bg-emerald-400' : 'bg-zinc-600'}`} />
                  <span className="text-sm text-zinc-200 font-medium">
                    {settings.cloudflared.installed ? `ติดตั้งแล้ว (${settings.cloudflared.version ?? '?'})` : 'ยังไม่ได้ติดตั้ง'}
                  </span>
                </div>
                {settings.cloudflared.path && (
                  <p className="text-xs text-zinc-500 font-mono truncate mt-0.5">{settings.cloudflared.path}</p>
                )}
              </div>
              <Button onClick={handleInstallCloudflared} disabled={installing} loading={installing} variant="secondary" className="text-xs px-3 py-2 min-h-0 flex-shrink-0">
                {settings.cloudflared.installed ? 'ติดตั้งใหม่' : 'ติดตั้ง'}
              </Button>
            </div>

            <div className="flex items-center justify-between gap-3 px-3 py-3 rounded-xl bg-zinc-900 border border-zinc-700">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`w-2 h-2 rounded-full flex-shrink-0 ${settings.cloudflared.loggedIn ? 'bg-emerald-400' : 'bg-zinc-600'}`} />
                <span className="text-sm text-zinc-200 font-medium">
                  {settings.cloudflared.loggedIn ? 'เข้าสู่ระบบ Cloudflare แล้ว' : 'ยังไม่ได้เข้าสู่ระบบ'}
                </span>
              </div>
              <Button
                onClick={handleLoginCloudflared}
                disabled={loggingIn || !settings.cloudflared.installed}
                loading={loggingIn}
                variant="secondary"
                className="text-xs px-3 py-2 min-h-0 flex-shrink-0"
              >
                {settings.cloudflared.loggedIn ? 'เข้าสู่ระบบใหม่' : 'เข้าสู่ระบบ'}
              </Button>
            </div>
          </div>
        )}
      </section>

      {/* Cloudflare R2 */}
      <section className={CARD}>
        <span className={GROUP_LABEL}>Cloudflare</span>
        <h2 className="font-semibold text-zinc-200 mb-4">Cloudflare R2</h2>
        {settingsLoading ? (
          <div className="space-y-2 animate-pulse">
            {[1, 2, 3].map(i => <div key={i} className="h-12 bg-zinc-800 rounded-xl" />)}
          </div>
        ) : settings === null ? (
          <p className="text-sm text-zinc-500">API ยังไม่พร้อม</p>
        ) : (
          <form onSubmit={handleSaveR2} className="space-y-3">
            <div>
              <label className="block text-xs text-zinc-500 mb-1.5">Account ID</label>
              <input
                type="text"
                placeholder="Account ID"
                value={r2AccountId}
                onChange={e => setR2AccountId(e.target.value)}
                className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
              />
            </div>
            <div>
              <label className="block text-xs text-zinc-500 mb-1.5">Access Key ID</label>
              <input
                type="text"
                placeholder="Access Key ID"
                value={r2AccessKeyId}
                onChange={e => setR2AccessKeyId(e.target.value)}
                className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
              />
            </div>
            <div>
              <label className="block text-xs text-zinc-500 mb-1.5">Secret Access Key</label>
              <div className="flex items-center gap-2">
                <input
                  type="password"
                  placeholder={r2ClearSecret ? '' : (settings.r2.secretSet ? settings.r2.secretMasked ?? '••••••••' : 'วาง Secret Access Key')}
                  value={r2ClearSecret ? '' : r2Secret}
                  disabled={r2ClearSecret}
                  onChange={e => setR2Secret(e.target.value)}
                  className="flex-1 bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors disabled:opacity-40"
                />
                {settings.r2.secretSet && (
                  <button
                    type="button"
                    onClick={() => { setR2ClearSecret(v => !v); setR2Secret('') }}
                    className={`flex-shrink-0 px-3.5 py-3 rounded-xl text-sm font-medium transition-colors ${
                      r2ClearSecret ? 'bg-red-500/10 text-red-400 border border-red-500/20' : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-400'
                    }`}
                  >
                    {r2ClearSecret ? 'ยกเลิกล้าง' : 'ล้าง secret'}
                  </button>
                )}
              </div>
            </div>
            <div>
              <label className="block text-xs text-zinc-500 mb-1.5">Bucket</label>
              <input
                type="text"
                placeholder="Bucket name"
                value={r2Bucket}
                onChange={e => setR2Bucket(e.target.value)}
                className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
              />
            </div>
            <div>
              <label className="block text-xs text-zinc-500 mb-1.5">Public URL</label>
              <input
                type="text"
                placeholder="https://..."
                value={r2PublicUrl}
                onChange={e => setR2PublicUrl(e.target.value)}
                className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
              />
            </div>
            <Button onClick={() => {}} disabled={savingR2} loading={savingR2} variant="primary" className="w-full">
              บันทึก
            </Button>
          </form>
        )}
        {settings && (
          <div className="mt-4">
            <R2UsageCard
              analyticsTokenSet={settings.r2.analyticsTokenSet}
              analyticsTokenMasked={settings.r2.analyticsTokenMasked}
              onSaveAnalyticsToken={handleSaveAnalyticsToken}
            />
          </div>
        )}
      </section>
      {/* Web Server */}
      <section className={CARD}>
        <span className={GROUP_LABEL}>เซิร์ฟเวอร์ & ระบบ</span>
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-semibold text-zinc-200">Web Server</h2>
          {webStatus && (
            <span className="flex items-center gap-1.5 text-xs">
              <span className={`w-2 h-2 rounded-full ${webStatus.mode === 'online' ? 'bg-emerald-400' : 'bg-amber-400'}`} />
              <span className="text-zinc-400">{webStatus.mode === 'online' ? 'Online' : 'Local only'}</span>
            </span>
          )}
        </div>

        {!webStatus ? (
          <div className="h-16 bg-zinc-800 rounded-xl animate-pulse" />
        ) : (
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="px-3 py-2.5 rounded-xl bg-zinc-900 border border-zinc-700">
                <p className="text-xs text-zinc-500 mb-1">ที่อยู่ในเครื่อง</p>
                <div className="flex items-center gap-2">
                  <a href={webStatus.localUrl} target="_blank" rel="noopener noreferrer" className="flex-1 text-sm font-mono text-zinc-200 truncate hover:text-orange-400">
                    {webStatus.localUrl}
                  </a>
                  <CopyButton value={webStatus.localUrl} />
                </div>
              </div>
              <div className="px-3 py-2.5 rounded-xl bg-zinc-900 border border-zinc-700">
                <p className="text-xs text-zinc-500 mb-1">ที่อยู่สาธารณะ</p>
                {webStatus.publicTunnel ? (
                  <div className="flex items-center gap-2">
                    <a href={`https://${webStatus.publicTunnel.hostname}`} target="_blank" rel="noopener noreferrer" className="flex-1 text-sm font-mono text-zinc-200 truncate hover:text-orange-400">
                      {webStatus.publicTunnel.hostname}
                    </a>
                    <CopyButton value={`https://${webStatus.publicTunnel.hostname}`} />
                  </div>
                ) : (
                  <p className="text-sm text-zinc-500">ยังไม่ได้เปิดให้เข้าจากอินเทอร์เน็ต</p>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl bg-zinc-900 border border-zinc-700">
              <p className="text-xs text-zinc-500">ทำงานมาแล้ว {formatUptime(webStatus.uptimeSec)}</p>
              {webStatus.publicTunnel && (
                <Button
                  onClick={handleToggleTunnel}
                  disabled={togglingTunnel}
                  loading={togglingTunnel}
                  variant={webStatus.publicTunnel.running ? 'danger-outline' : 'success-outline'}
                  className="!min-h-0 !py-1.5 !px-3 text-xs"
                >
                  {webStatus.publicTunnel.running ? 'หยุดการเชื่อมต่อสาธารณะ' : 'เริ่มการเชื่อมต่อสาธารณะ'}
                </Button>
              )}
            </div>

            {!webStatus.publicTunnel && (
              <ExposeOnlineForm
                webPort={webStatus.port}
                zoneName={settings?.cloudflare.zoneName ?? null}
                adminPasswordSet={Boolean(settings?.admin?.passwordSet)}
                onExposed={fetchWebStatus}
              />
            )}

            <p className="text-xs text-zinc-500 leading-relaxed">
              เว็บนี้ทำงานคู่กับแอป — ปิดหน้าต่างแล้วแอปจะซ่อนอยู่ใน tray ต่อไป (ไม่หยุดทำงาน)
              {webStatus.desktopMode && ' ถ้าต้องการหยุดจริง ๆ ให้กด Quit จากเมนู tray'}
            </p>
          </div>
        )}
      </section>

      {/* Admin */}
      <section className={CARD}>
        <span className={GROUP_LABEL}>เซิร์ฟเวอร์ & ระบบ</span>
        <h2 className="font-semibold text-zinc-200 mb-4">แอดมิน</h2>
        {settingsLoading ? (
          <div className="h-12 bg-zinc-800 rounded-xl animate-pulse" />
        ) : settings === null ? (
          <p className="text-sm text-zinc-500">API ยังไม่พร้อม</p>
        ) : !changingPassword ? (
          <div className="flex items-center justify-between gap-3 px-3 py-3 rounded-xl bg-zinc-900 border border-zinc-700">
            <div className="flex items-center gap-2 min-w-0">
              <span className={`w-2 h-2 rounded-full flex-shrink-0 ${settings.admin?.passwordSet ? 'bg-emerald-400' : 'bg-zinc-600'}`} />
              <span className="text-sm text-zinc-200 font-medium">
                {settings.admin?.passwordSet ? 'ตั้งรหัสผ่านแล้ว' : 'ยังไม่ได้ตั้งรหัสผ่าน'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setChangingPassword(true)}
              className="flex-shrink-0 px-3.5 py-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-sm font-medium transition-colors"
            >
              เปลี่ยนรหัสแอดมิน
            </button>
          </div>
        ) : (
          <form onSubmit={handleSaveAdmin} className="space-y-3">
            <input
              type="password"
              autoFocus
              required
              minLength={8}
              placeholder="รหัสผ่านใหม่ (อย่างน้อย 8 ตัว)"
              value={newPassword}
              onChange={e => setNewPassword(e.target.value)}
              className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
            />
            <input
              type="password"
              required
              placeholder="ยืนยันรหัสผ่านใหม่"
              value={confirmNewPassword}
              onChange={e => setConfirmNewPassword(e.target.value)}
              className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-4 py-3 text-sm text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-orange-500/60 transition-colors"
            />
            <div className="flex gap-2">
              <Button onClick={() => {}} disabled={savingAdmin} loading={savingAdmin} variant="primary" className="flex-1">
                บันทึก
              </Button>
              <button
                type="button"
                onClick={() => { setChangingPassword(false); setNewPassword(''); setConfirmNewPassword('') }}
                className="px-4 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-400 text-sm font-medium transition-colors"
              >
                ยกเลิก
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Runtime Mode */}
      <section className={CARD}>
        <span className={GROUP_LABEL}>เซิร์ฟเวอร์ & ระบบ</span>
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-semibold text-zinc-200">Runtime Mode</h2>
          {settings && (
            <span className="text-xs px-2.5 py-1 rounded-full bg-zinc-800 border border-zinc-700 text-zinc-400 font-mono">
              {settings.runtime.effectiveMode}
            </span>
          )}
        </div>

        {settingsLoading ? (
          <div className="space-y-2 animate-pulse">
            {[1, 2, 3].map(i => <div key={i} className="h-16 bg-zinc-800 rounded-xl" />)}
          </div>
        ) : settings === null ? (
          <p className="text-sm text-zinc-500">API ยังไม่พร้อม</p>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              {modeOptions.map(opt => (
                <label
                  key={opt.value}
                  className={`flex items-center gap-3 p-4 rounded-xl border cursor-pointer transition-all duration-150 ${
                    selectedMode === opt.value
                      ? 'border-orange-500/40 bg-orange-500/5'
                      : 'border-zinc-700 bg-zinc-900 hover:border-zinc-600'
                  }`}
                >
                  <input
                    type="radio"
                    name="runtimeMode"
                    value={opt.value}
                    checked={selectedMode === opt.value}
                    onChange={() => setSelectedMode(opt.value)}
                    className="accent-orange-500 w-4 h-4 flex-shrink-0"
                  />
                  <opt.Icon />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-zinc-100 text-sm">{opt.label}</span>
                      {opt.value === 'docker' && (
                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                          settings.runtime.dockerAvailable
                            ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                            : 'bg-zinc-800 text-zinc-500 border border-zinc-700'
                        }`}>
                          {settings.runtime.dockerAvailable ? 'พร้อมใช้' : 'ไม่พบ'}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-zinc-500 mt-0.5">{opt.desc}</p>
                  </div>
                </label>
              ))}
            </div>
            <Button
              onClick={handleSaveRuntime}
              disabled={savingRuntime || selectedMode === settings.runtime.mode}
              loading={savingRuntime}
              variant="primary"
              className="w-full"
            >
              บันทึก
            </Button>

            <div className="pt-1 border-t border-zinc-800 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs text-zinc-500">Data Directory</p>
                  <p className="text-sm text-zinc-300 font-mono truncate">{settings.runtime.dataDir}</p>
                </div>
                <CopyButton value={settings.runtime.dataDir} />
              </div>
              {settings.runtime.desktopMode && (
                <span className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full bg-orange-500/10 border border-orange-500/20 text-orange-400 font-medium">
                  Desktop App Mode
                </span>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Requirements */}
      <section className={CARD}>
        <span className={GROUP_LABEL}>เซิร์ฟเวอร์ & ระบบ</span>
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-semibold text-zinc-200">Requirements</h2>
          <RefreshButton onClick={fetchReqs} disabled={reqsLoading} loading={reqsLoading} />
        </div>

        {reqsLoading ? (
          <div className="space-y-1 animate-pulse">
            {[1, 2, 3].map(i => <div key={i} className="h-12 bg-zinc-800 rounded-xl" />)}
          </div>
        ) : Object.keys(reqs).length === 0 ? (
          <p className="text-sm text-zinc-500">ไม่พบข้อมูล</p>
        ) : (
          <ul className="space-y-1">
            {Object.entries(reqs).map(([k, raw]) => {
              const ok = typeof raw === 'boolean' ? raw : raw.ok
              const optional = typeof raw === 'boolean' ? false : raw.optional
              const missingButOptional = !ok && optional
              return (
                <li key={k} className={`flex items-center gap-3 px-3 py-3 rounded-xl text-sm ${
                  ok ? 'bg-emerald-500/5 border border-emerald-500/10'
                    : missingButOptional ? 'bg-zinc-800/40 border border-zinc-700/50'
                    : 'bg-red-500/5 border border-red-500/10'
                }`}>
                  <span className={`w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold flex-shrink-0 ${
                    ok ? 'bg-emerald-500/20 text-emerald-400'
                      : missingButOptional ? 'bg-zinc-700 text-zinc-400'
                      : 'bg-red-500/20 text-red-400'
                  }`}>
                    {ok ? '✓' : missingButOptional ? '–' : '✗'}
                  </span>
                  <span className={ok ? 'text-zinc-200' : 'text-zinc-400'}>
                    {k}{missingButOptional ? ' (ไม่จำเป็นสำหรับ native mode)' : ''}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </section>
      {/* Desktop */}
      {settings?.runtime.desktopMode && (
        <section className={CARD}>
          <span className={GROUP_LABEL}>แอปพลิเคชัน</span>
          <h2 className="font-semibold text-zinc-200 mb-4">Desktop</h2>

          <div className="space-y-3">
            <label className="flex items-center justify-between gap-3 px-3 py-3 rounded-xl bg-zinc-900 border border-zinc-700 cursor-pointer">
              <div className="min-w-0">
                <p className="text-sm text-zinc-200 font-medium">เปิดแอปอัตโนมัติเมื่อเข้าเครื่อง</p>
                <p className="text-xs text-zinc-500 mt-0.5">แอปจะเปิดเองแบบซ่อนใน tray ตอนเปิดเครื่อง</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.desktop.launchAtLogin}
                onClick={() => handleToggleDesktop('launchAtLogin')}
                disabled={savingDesktop !== null}
                className={`flex-shrink-0 relative w-11 h-6 rounded-full transition-colors duration-150 disabled:opacity-40 ${
                  settings.desktop.launchAtLogin ? 'bg-orange-500' : 'bg-zinc-700'
                }`}
              >
                <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white transition-transform duration-150 ${
                  settings.desktop.launchAtLogin ? 'translate-x-5' : ''
                }`} />
              </button>
            </label>

            <label className="flex items-center justify-between gap-3 px-3 py-3 rounded-xl bg-zinc-900 border border-zinc-700 cursor-pointer">
              <div className="min-w-0">
                <p className="text-sm text-zinc-200 font-medium">เริ่ม tunnels ที่ตั้ง autostart ไว้เมื่อเปิดแอป</p>
                <p className="text-xs text-zinc-500 mt-0.5">ใช้ร่วมกับปุ่ม ⚡ Autostart บนการ์ดแต่ละ tunnel</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.desktop.autostartTunnelsOnLaunch}
                onClick={() => handleToggleDesktop('autostartTunnelsOnLaunch')}
                disabled={savingDesktop !== null}
                className={`flex-shrink-0 relative w-11 h-6 rounded-full transition-colors duration-150 disabled:opacity-40 ${
                  settings.desktop.autostartTunnelsOnLaunch ? 'bg-orange-500' : 'bg-zinc-700'
                }`}
              >
                <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white transition-transform duration-150 ${
                  settings.desktop.autostartTunnelsOnLaunch ? 'translate-x-5' : ''
                }`} />
              </button>
            </label>
          </div>
        </section>
      )}

      {/* App info */}
      <section className={CARD}>
        <span className={GROUP_LABEL}>แอปพลิเคชัน</span>
        <div className="flex items-center justify-between mb-3">
          <h2 className="font-semibold text-zinc-200">App</h2>
          <span className="text-xs text-zinc-500 font-mono">v{settings?.appVersion ?? '?'}</span>
        </div>

        {settings?.runtime.desktopMode ? (
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm text-zinc-500">
              {updateStatus?.state === 'checking' && 'กำลังตรวจสอบอัปเดต…'}
              {updateStatus?.state === 'up-to-date' && 'เป็นเวอร์ชันล่าสุดแล้ว'}
              {updateStatus?.state === 'available' && `พบเวอร์ชันใหม่ v${updateStatus.version} — กำลังดาวน์โหลด…`}
              {updateStatus?.state === 'downloading' && `กำลังดาวน์โหลด v${updateStatus.version ?? ''}… ${updateStatus.percent ?? 0}%`}
              {updateStatus?.state === 'downloaded' && `พร้อมติดตั้ง v${updateStatus.version}`}
              {updateStatus?.state === 'error' && (
                <span className="text-red-400">ตรวจสอบอัปเดตไม่สำเร็จ: {updateStatus.message}</span>
              )}
              {(!updateStatus || updateStatus.state === 'idle') && ' '}
            </p>
            {updateStatus?.state === 'downloaded' ? (
              <Button onClick={handleInstallUpdate} variant="success" className="!min-h-0 !py-2 !px-4 text-xs">
                รีสตาร์ทเพื่ออัปเดต
              </Button>
            ) : (
              <Button
                onClick={handleCheckUpdate}
                loading={checkingUpdate || updateStatus?.state === 'checking'}
                disabled={updateStatus?.state === 'downloading' || updateStatus?.state === 'available'}
                variant="secondary"
                className="!min-h-0 !py-2 !px-4 text-xs"
              >
                ตรวจสอบอัปเดต
              </Button>
            )}
          </div>
        ) : (
          <p className="text-sm text-zinc-500">
            ดูเวอร์ชันล่าสุดได้ที่{' '}
            <a
              href="https://github.com/takkub/tunnel/releases"
              target="_blank"
              rel="noopener noreferrer"
              className="text-orange-400 hover:underline"
            >
              GitHub Releases
            </a>
          </p>
        )}
      </section>
      </Masonry>
    </div>
  )
}
