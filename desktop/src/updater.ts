// Wires electron-updater to two files under TUNNEL_DATA_DIR since there is no
// IPC channel between the web UI and the main process (same convention as
// settings.ts): the web UI writes update-request.json (via POST
// /api/desktop/update), this module polls it every ~2s the same way
// settings.ts's watchDesktopSettings polls settings.json, and every
// autoUpdater event — including the silent auto-check at launch — is mirrored
// into update-status.json for the web UI (and the tray) to read back.
import { spawn, execFile } from 'child_process'
import { app, Notification, Tray } from 'electron'
import path from 'path'
import { TUNNEL_DATA_DIR, stopServer } from './server'
import { readUpdateRequest, writeUpdateStatus, clearUpdateRequest } from './update-status'
import { appendLog } from './log'
import { findPendingInstaller, buildInstallerArgs, getAppCacheBase } from './updater-pending'
import { writeInstallMarker, clearInstallMarker, consumeInstallMarker, writeGuardScript, guardEnv, spawnGuard, waitForInstallerExit } from './install-guard'

const POLL_INTERVAL_MS = 2000
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
// A request file written before this process started is a leftover from a
// previous app session that quit before acting on it — pollUpdateRequests
// must never replay it (v1.1.11 incident: a stale 'install' request fired
// installUpdate() on every boot with nothing downloaded this session yet).
const APP_START_TIME = Date.now()

function log(line: string): void {
  console.log(line)
  appendLog(TUNNEL_DATA_DIR, line)
}

let autoUpdaterRef: import('electron-updater').AppUpdater | null = null
let trayRef: Tray | null = null
let lastRequestAt = -1
let onDownloadedCallback: ((version: string) => void) | null = null
// Tracks whether *this* process actually has a completed download electron-updater
// knows about — installUpdate() uses it to decide whether quitAndInstall() is even
// worth trying before falling back to a disk-based pending installer.
let hasDownloadedUpdate = false
// Set by the 'update-downloaded' event: what installUpdate() is about to run.
let downloadedVersion: string | null = null
let downloadedFile: string | null = null
// True once electron-updater has logged "Executing: <installer> …" — i.e. the
// installer process was really spawned (see the logger in loadAutoUpdater).
let installerSpawned = false
let installInFlight = false
// If the app is still alive this long after the installer was spawned, quit is
// stuck (v1.1.17 boot took ~60 s and teardown minutes on the affected machine)
// and the NSIS installer is waiting for it: stop the server and hard-exit.
const FORCE_EXIT_AFTER_MS = 20_000

function loadAutoUpdater(): import('electron-updater').AppUpdater | null {
  if (autoUpdaterRef) return autoUpdaterRef
  try {
    // Loaded lazily so dev/unpackaged runs never need electron-updater's
    // network calls or a configured publish feed.
    const { autoUpdater } = require('electron-updater')
    // electron-updater logs every install step (Install: isSilent…, Executing:
    // <installer> with args…, "install call ignored…") through this logger,
    // which defaults to console — invisible in a packaged GUI app. Route it to
    // desktop.log so a silent install failure is diagnosable.
    autoUpdater.logger = {
      info: (m: unknown) => {
        if (String(m).startsWith('Executing:')) installerSpawned = true
        log(`[electron-updater] ${m}`)
      },
      warn: (m: unknown) => log(`[electron-updater:warn] ${m}`),
      error: (m: unknown) => log(`[electron-updater:error] ${m}`),
      debug: (m: unknown) => log(`[electron-updater:debug] ${m}`),
    }
    autoUpdaterRef = autoUpdater
    return autoUpdaterRef
  } catch (err) {
    console.error('[updater] not available:', (err as Error).message)
    return null
  }
}

function setStatus(update: Parameters<typeof writeUpdateStatus>[1]) {
  writeUpdateStatus(TUNNEL_DATA_DIR, update)
}

// Registers autoUpdater's event listeners once, mirroring every event into
// update-status.json. Safe to call even when unpackaged/unavailable — it
// no-ops in that case. `onDownloaded` fires once a download finishes so the
// caller (main.ts) can add a tray-menu "install" item — there is no dialog.
export function initUpdater(tray: Tray | null, onDownloaded?: (version: string) => void): void {
  trayRef = tray
  onDownloadedCallback = onDownloaded ?? null
  const autoUpdater = loadAutoUpdater()
  if (!autoUpdater) return

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true

  autoUpdater.on('checking-for-update', () => {
    log('[updater] checking-for-update')
    hasDownloadedUpdate = false
    setStatus({ state: 'checking', currentVersion: app.getVersion() })
  })
  autoUpdater.on('update-available', info => {
    log(`[updater] update-available ${info.version}`)
    setStatus({ state: 'available', version: info.version, currentVersion: app.getVersion() })
  })
  autoUpdater.on('update-not-available', () => {
    log('[updater] update-not-available')
    hasDownloadedUpdate = false
    setStatus({ state: 'up-to-date', currentVersion: app.getVersion(), version: null })
  })
  autoUpdater.on('download-progress', progress => {
    setStatus({ state: 'downloading', percent: Math.round(progress.percent) })
  })
  autoUpdater.on('update-downloaded', info => {
    log(`[updater] update-downloaded ${info.version} (${info.downloadedFile ?? 'path unknown'})`)
    hasDownloadedUpdate = true
    downloadedVersion = info.version
    downloadedFile = info.downloadedFile ?? null
    setStatus({ state: 'downloaded', version: info.version, percent: 100 })
    trayRef?.setToolTip(`Tunnel Manager — อัปเดต v${info.version} พร้อมติดตั้ง`)
    onDownloadedCallback?.(info.version)
  })
  autoUpdater.on('error', err => {
    log(`[updater] error ${err.message}`)
    setStatus({ state: 'error', message: err.message })
  })
}

// Fire-and-forget: called once at launch (never blocks window/tray creation)
// and on-demand from the tray's "Check for Updates…" item / a web-UI request.
export function checkForUpdates(): void {
  if (!app.isPackaged) return
  const autoUpdater = loadAutoUpdater()
  if (!autoUpdater) return
  autoUpdater.checkForUpdates().catch((err: Error) => {
    log(`[updater] checkForUpdates failed: ${err.message}`)
    setStatus({ state: 'error', message: err.message })
  })
}

// Tray-triggered manual check — same as checkForUpdates() but also notifies
// via a balloon/OS notification once the result is known, since a
// user-initiated click expects visible feedback (unlike the silent
// auto-check at launch).
export function checkForUpdatesManual(): void {
  if (!app.isPackaged) {
    notify('Check for Updates', 'ฟีเจอร์อัปเดตใช้ได้เฉพาะแอปที่ติดตั้งแล้ว (ไม่ใช่ dev build)')
    return
  }
  const autoUpdater = loadAutoUpdater()
  if (!autoUpdater) {
    notify('Check for Updates', 'ตัวอัปเดตไม่พร้อมใช้งาน')
    return
  }

  const onNotAvailable = () => {
    notify('Tunnel Manager', `เป็นเวอร์ชันล่าสุดแล้ว (v${app.getVersion()})`)
    cleanup()
  }
  const onAvailable = (info: { version: string }) => {
    notify('Tunnel Manager', `พบเวอร์ชัน v${info.version} — กำลังดาวน์โหลด…`)
    cleanup()
  }
  const onError = (err: Error) => {
    notify('Check for Updates — ผิดพลาด', err.message)
    cleanup()
  }
  const cleanup = () => {
    autoUpdater.removeListener('update-not-available', onNotAvailable)
    autoUpdater.removeListener('update-available', onAvailable)
    autoUpdater.removeListener('error', onError)
  }

  autoUpdater.once('update-not-available', onNotAvailable)
  autoUpdater.once('update-available', onAvailable)
  autoUpdater.once('error', onError)

  checkForUpdates()
}

// Quits and installs an already-downloaded update — reached from the tray's
// "ติดตั้งอัปเดต vX" item and from POST /api/desktop/update { action: 'install' }
// (via pollUpdateRequests below). isSilent+isForceRunAfter matches the NSIS
// one-click config: no installer UI, app relaunches itself once done.
//
// A "no update filepath, can't quit and install" failure (electron-updater's
// own message, seen in production: this process's autoUpdater had nothing
// downloaded when installUpdate() ran) surfaces asynchronously through the
// 'error' event above, not as a thrown exception from quitAndInstall() itself
// — BaseUpdater.quitAndInstall only ever calls app.quit() *after* a real
// install was actually triggered, so a failure here never quits the app on
// its own. This still needs its own handling though: without a fallback the
// app was just stuck unable to update despite a perfectly good installer
// already sitting on disk from an earlier download.
export function installUpdate(): void {
  const autoUpdater = loadAutoUpdater()
  if (!autoUpdater) {
    setStatus({ state: 'error', message: 'ตัวอัปเดตไม่พร้อมใช้งาน' })
    return
  }
  log(
    `[updater] installUpdate requested — current v${app.getVersion()}, downloaded v${downloadedVersion ?? '?'} ` +
      `(in-memory=${hasDownloadedUpdate}), platform=${process.platform}, pid=${process.pid}, inFlight=${installInFlight}`
  )
  if (installInFlight) {
    log('[updater] an install is already in flight — ignoring duplicate request')
    return
  }

  if (hasDownloadedUpdate) {
    installerSpawned = false
    prepareInstall(downloadedFile)
    // announceInstalling never rejects and waits at most TOAST_WAIT_MS.
    void announceInstalling().then(() => runQuitAndInstall(autoUpdater))
    return
  }

  installFromPendingDisk()
}

function runQuitAndInstall(autoUpdater: import('electron-updater').AppUpdater): void {
  {
    const onInstallError = (err: Error) => {
      log(`[updater] quitAndInstall reported an error, trying pending-installer fallback: ${err.message}`)
      abortInstall()
      installFromPendingDisk()
    }
    autoUpdater.once('error', onInstallError)
    setTimeout(() => autoUpdater.removeListener('error', onInstallError), 5000)
    try {
      autoUpdater.quitAndInstall(true, true)
    } catch (err) {
      autoUpdater.removeListener('error', onInstallError)
      log(`[updater] quitAndInstall threw, trying pending-installer fallback: ${(err as Error).message}`)
      abortInstall()
      installFromPendingDisk()
      return
    }
    // quitAndInstall() spawns the installer synchronously (before it schedules
    // app.quit()), so by now the "Executing:" log line has either happened or
    // electron-updater silently ignored the call ("install call ignored…" is
    // only a warn(), no 'error' event) — never leave that case unnoticed.
    if (installerSpawned) {
      log('[updater] installer spawned by electron-updater; app is quitting')
      armForceExit()
    } else if (process.platform !== 'darwin') {
      log('[updater] quitAndInstall did not spawn an installer (see [electron-updater] lines above) — trying pending-installer fallback')
      abortInstall()
      installFromPendingDisk()
    }
  }
}

// Everything that has to be on disk *before* the installer launches, because
// the app is gone while it runs: the install marker (checked at next boot) and,
// on Windows, the relaunch guard. Never throws — a failure here must not block
// the update itself.
function prepareInstall(installerPath: string | null): void {
  installInFlight = true
  try {
    writeInstallMarker(TUNNEL_DATA_DIR, {
      fromVersion: app.getVersion(),
      toVersion: downloadedVersion,
      installerPath,
    })
    log(`[updater] install marker written (from v${app.getVersion()} to v${downloadedVersion ?? '?'}, installer ${installerPath ?? 'unknown'})`)
    if (process.platform === 'win32') {
      const installerImage = installerPath ? path.basename(installerPath) : `tunnel-${downloadedVersion}-win-x64.exe`
      const script = writeGuardScript(TUNNEL_DATA_DIR)
      const guard = spawnGuard(
        script,
        guardEnv({ exePath: process.execPath, installerImage, markerFile: path.join(TUNNEL_DATA_DIR, 'update-install-pending.json') }),
        undefined,
        err => log(`[updater] relaunch guard failed to start (the update itself continues): ${err.message}`)
      )
      log(`[updater] relaunch guard started (pid ${guard.pid}, ${script})`)
    }
  } catch (err) {
    log(`[updater] could not prepare install safety net (continuing anyway): ${(err as Error).message}`)
  }
}

// Windows: the app is closed for ~2-3 minutes while the silent installer works
// (measured 2m25s-2m35s) and nothing of ours is alive to show it, so the only chance
// to say "this is an update, it comes back by itself" is a toast right before
// quitting — it stays in the notification centre afterwards. macOS (Squirrel.Mac)
// swaps the bundle in a few seconds, so it must not promise minutes. No window,
// nothing to click.
//
// A toast that is .show()n and then immediately followed by quit may never reach the
// screen, so the quit waits for the toast's own 'show' event — capped at
// TOAST_WAIT_MS, so a notification stack that never answers costs the update at most
// that much (against a 2+ minute install).
const TOAST_WAIT_MS = 1500
export function installingToastText(platform: string, version: string | null): { title: string; body: string } {
  const v = version ? ` v${version}` : ''
  return platform === 'win32'
    ? { title: 'Tunnel Manager กำลังอัปเดต', body: `กำลังติดตั้ง${v} — แอปจะปิดประมาณ 2-3 นาที แล้วเปิดกลับมาเองโดยไม่ต้องทำอะไร` }
    : { title: 'Tunnel Manager กำลังอัปเดต', body: `กำลังติดตั้ง${v} — แอปจะปิดไม่กี่วินาที แล้วเปิดกลับมาเองโดยไม่ต้องทำอะไร` }
}
async function announceInstalling(): Promise<void> {
  const { title, body } = installingToastText(process.platform, downloadedVersion)
  const t0 = Date.now()
  const shown = await showToastAndWait(title, body, TOAST_WAIT_MS)
  log(`[updater] installing toast ${shown ? `shown after ${Date.now() - t0}ms` : `not confirmed within ${TOAST_WAIT_MS}ms — quitting anyway`}`)
}

// The install did not go ahead: drop the marker so the guard stands down.
function abortInstall(): void {
  installInFlight = false
  clearInstallMarker(TUNNEL_DATA_DIR)
}

function armForceExit(): void {
  if (process.platform !== 'win32') return
  setTimeout(() => {
    log(`[updater] still running ${FORCE_EXIT_AFTER_MS / 1000}s after the installer was spawned — forcing exit so it can proceed`)
    stopServer()
    app.exit(0)
  }, FORCE_EXIT_AFTER_MS)
}

// True while a boot is parked behind a still-running installer (see below) — main.ts
// uses it to tell a user who opens the app in the meantime what is going on.
let waitingForInstaller = false
export function isWaitingForInstaller(): boolean {
  return waitingForInstaller
}

// Boot-time, before the server starts: an install marker whose installer is still
// running means the app folder is half-written (see waitForInstallerExit).
// `onWait` fires once when that wait begins (main.ts: tray tooltip + toast).
export async function waitForInstallerToFinish(onWait?: () => void): Promise<void> {
  if (process.platform !== 'win32') return
  const tasklist = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe')
  const isRunning = (image: string) =>
    new Promise<boolean>(resolve => {
      execFile(tasklist, ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 15000 }, (err, stdout) => {
        resolve(!err && stdout.toLowerCase().includes(image.toLowerCase()))
      })
    })
  try {
    const r = await waitForInstallerExit(TUNNEL_DATA_DIR, {
      isRunning,
      sleep: (ms: number) => new Promise(res => setTimeout(res, ms)),
      onWait: () => {
        waitingForInstaller = true
        onWait?.()
      },
    })
    if (r.waited) log(`[updater] installer ${r.image} was still running at boot — waited ${Math.round((r.waitedMs ?? 0) / 1000)}s${r.timedOut ? ' (gave up)' : ''}`)
  } catch (err) {
    log(`[updater] installer wait failed (continuing): ${(err as Error).message}`)
  } finally {
    waitingForInstaller = false
  }
}

// Boot-time check for an install that was launched but did not take effect
// (same version as before + marker still there). Called first thing in
// bootstrap — consuming the marker is also what stands the relaunch guard down.
export function reportInterruptedInstall(): 'none' | 'success' | 'failed' {
  const { outcome, marker } = consumeInstallMarker(TUNNEL_DATA_DIR, app.getVersion())
  if (outcome === 'none' || !marker) return 'none'
  if (outcome === 'success') {
    log(`[updater] install verified: v${marker.fromVersion} -> v${app.getVersion()}`)
    writeUpdateStatus(TUNNEL_DATA_DIR, { lastInstallError: null })
    // The window only appears 30-60 s from now (server start-up), so say it now.
    showToast('Tunnel Manager อัปเดตแล้ว', `อัปเดตเป็น v${app.getVersion()} เรียบร้อย — กำลังเปิดแอป อีกสักครู่`)
    return 'success'
  }
  const pending = findPendingInstaller(getAppCacheBase(), app.getName(), process.platform)
  const message =
    `ติดตั้งอัปเดต v${marker.toVersion ?? '?'} ไม่สำเร็จ — ตัวติดตั้งถูกเรียกเมื่อ ${new Date(marker.at).toISOString()} ` +
    `แต่แอปยังเป็น v${app.getVersion()}` +
    (pending ? ` (ไฟล์ตัวติดตั้งยังอยู่: ${pending}) — กด Check for Updates แล้วติดตั้งใหม่` : '')
  log(`[updater] INSTALL DID NOT COMPLETE: ${message}`)
  writeUpdateStatus(TUNNEL_DATA_DIR, { state: 'error', message, lastInstallError: message })
  notify('Tunnel Manager — อัปเดตไม่สำเร็จ', message)
  return 'failed'
}

// Fallback used when electron-updater's own in-memory state doesn't have a
// download to install (this process never ran the download, or its state
// didn't survive a restart) but a previously-downloaded installer is still
// sitting in its on-disk cache. Never quits the app unless a replacement
// installer was actually launched.
function installFromPendingDisk(): void {
  const installerPath = findPendingInstaller(getAppCacheBase(), app.getName(), process.platform)
  if (!installerPath) {
    log('[updater] no pending installer found on disk — giving up')
    setStatus({ state: 'error', message: 'ไม่พบไฟล์ตัวติดตั้งที่ดาวน์โหลดไว้ — กด Check for Updates อีกครั้ง' })
    return
  }
  log(`[updater] found pending installer on disk: ${installerPath}`)

  if (process.platform === 'darwin') {
    // No supported way to silently launch a .dmg/.pkg by hand — retry
    // electron-updater's own install flow, which is what actually knows how.
    try {
      loadAutoUpdater()?.quitAndInstall(true, true)
    } catch (err) {
      log(`[updater] macOS quitAndInstall retry threw: ${(err as Error).message}`)
      setStatus({ state: 'error', message: (err as Error).message })
    }
    return
  }

  prepareInstall(installerPath)
  void announceInstalling().then(() => spawnPendingInstaller(installerPath))
}

function spawnPendingInstaller(installerPath: string): void {
  try {
    const args = buildInstallerArgs(process.platform)
    log(`[updater] spawning pending installer: ${installerPath} ${args.join(' ')}`)
    const child = spawn(installerPath, args, { detached: true, stdio: 'ignore' })
    child.on('error', err => {
      log(`[updater] pending installer failed to start: ${err.message}`)
      abortInstall()
      setStatus({ state: 'error', message: `ติดตั้งอัตโนมัติไม่สำเร็จ: ${err.message}` })
    })
    child.unref()
    log(`[updater] spawned pending installer (pid ${child.pid})`)
    app.quit()
    armForceExit()
  } catch (err) {
    log(`[updater] failed to spawn pending installer: ${(err as Error).message}`)
    abortInstall()
    setStatus({ state: 'error', message: `ติดตั้งอัตโนมัติไม่สำเร็จ: ${(err as Error).message}` })
  }
}

// Re-checks every 6h in addition to the launch-time check, so a long-running
// session still picks up updates without the user opening the tray menu.
export function startPeriodicChecks(): NodeJS.Timeout {
  return setInterval(checkForUpdates, CHECK_INTERVAL_MS)
}

// A toast that is not tied to the tray icon: it works before the tray exists (early
// boot) and keeps living in the notification centre after the process is gone.
// Falls back to the tray balloon where toasts are unsupported. Never throws.
export function showToast(title: string, body: string): void {
  try {
    if (Notification.isSupported()) {
      new Notification({ title, body, silent: true }).show()
      return
    }
    trayRef?.displayBalloon({ title, content: body })
  } catch (err) {
    log(`[updater] toast failed: ${(err as Error).message}`)
  }
}

// Like showToast, but resolves once the OS reported the toast as shown (true) or after
// maxMs / on failure (false). Never rejects. Keeps a reference so the Notification is
// not garbage-collected before it appears.
let liveToast: Notification | null = null
function showToastAndWait(title: string, body: string, maxMs: number): Promise<boolean> {
  return new Promise(resolve => {
    let done = false
    const finish = (shown: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(shown)
    }
    const timer = setTimeout(() => finish(false), maxMs)
    try {
      if (!Notification.isSupported()) {
        trayRef?.displayBalloon({ title, content: body })
        finish(false)
        return
      }
      liveToast = new Notification({ title, body, silent: true })
      liveToast.once('show', () => finish(true))
      liveToast.once('failed', () => finish(false))
      liveToast.show()
    } catch (err) {
      log(`[updater] toast failed: ${(err as Error).message}`)
      finish(false)
    }
  })
}

function notify(title: string, body: string): void {
  if (process.platform === 'win32' && trayRef) {
    trayRef.displayBalloon({ title, content: body })
    return
  }
  if (Notification.isSupported()) {
    new Notification({ title, body }).show()
  }
}

// Polls update-request.json's mtime every ~2s (same rationale as
// settings.ts's watchDesktopSettings: fs.watch is unreliable across the
// atomic rename some writers use) and runs the requested action once per
// write — 'check' triggers a manual check, 'install' quits and installs an
// already-downloaded update. A request older than this process's own start
// time is a leftover from before this launch (the previous app instance
// quit — or was killed — before consuming it) and must never be replayed;
// the request file is removed once handled either way so it doesn't keep
// getting re-evaluated by every future launch.
export function pollUpdateRequests(): NodeJS.Timeout {
  return setInterval(() => {
    const request = readUpdateRequest(TUNNEL_DATA_DIR)
    if (!request || request.at === lastRequestAt) return
    lastRequestAt = request.at

    if (request.at < APP_START_TIME) {
      log(`[updater] ignoring stale update request from before this session: ${JSON.stringify(request)}`)
      clearUpdateRequest(TUNNEL_DATA_DIR)
      return
    }

    if (request.action === 'check') {
      checkForUpdatesManual()
    } else if (request.action === 'install') {
      installUpdate()
    }
    clearUpdateRequest(TUNNEL_DATA_DIR)
  }, POLL_INTERVAL_MS)
}
