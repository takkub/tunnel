import { app, BrowserWindow, Menu, Tray, Notification, dialog, shell } from 'electron'
import path from 'path'
import { startServer, stopServer, TUNNEL_DATA_DIR } from './server'
import { startAllTunnels, stopAllTunnels } from './tunnels'
import { runAutostartTunnels, formatAutostartSummary, AutostartSummary, restartAuthGateProxy } from './autostart'
import { readDesktopSettings, applyLoginItemSettings, watchDesktopSettings } from './settings'
import {
  initUpdater,
  checkForUpdatesManual,
  checkForUpdates,
  pollUpdateRequests,
  installUpdate,
  startPeriodicChecks,
  reportInterruptedInstall,
  waitForInstallerToFinish,
  isWaitingForInstaller,
  showToast,
} from './updater'
import { appendLog } from './log'

function log(line: string): void {
  console.log(line)
  appendLog(TUNNEL_DATA_DIR, line)
}

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let serverUrl = ''
let quitting = false
let downloadedUpdateVersion: string | null = null
let autostartRetryTimer: NodeJS.Timeout | null = null
// Someone opened the app (double-click / shortcut) while it was still starting or
// waiting for the installer: no window exists yet, so remember to show it.
let showWindowWhenReady = false
let lastStartingToastAt = 0
// False until bootstrap has waited out any running installer and started the server.
// The tray exists earlier (so there is a tooltip to read), but its action items stay
// disabled meanwhile: Start/Stop/Autostart tunnels while the installer is still writing
// the app folder would run half-written scripts and pop an error dialog on failure.
let bootstrapReady = false

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  // Silent exit used to leave no trace: after an update, an installer/guard-launched
  // instance losing the lock to a still-alive old one looked like "app never came back".
  log('[main] another instance holds the single-instance lock — exiting')
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
      return
    }
    // No window yet (waiting for a running installer, or the server is still
    // starting): used to do nothing at all, so the user saw nothing and double-
    // clicked again. One toast per click burst, no dialog, nothing to dismiss.
    showWindowWhenReady = true
    if (Date.now() - lastStartingToastAt > 10_000) {
      lastStartingToastAt = Date.now()
      log(`[main] second instance opened before the window exists (waitingForInstaller=${isWaitingForInstaller()}) — showing a toast, window will open when ready`)
      showToast(
        'Tunnel Manager',
        isWaitingForInstaller()
          ? 'กำลังติดตั้งอัปเดตอยู่ — รอสักครู่ แอปจะเปิดเองเมื่อติดตั้งเสร็จ'
          : 'กำลังเริ่มต้นแอป — รอสักครู่ หน้าต่างจะเปิดเองเมื่อพร้อม'
      )
    }
  })

  app.whenReady().then(bootstrap)

  app.on('window-all-closed', () => {
    // keep running in the tray — quitting is only via the tray menu
  })

  app.on('before-quit', () => {
    quitting = true
    if (autostartRetryTimer) clearTimeout(autostartRetryTimer)
    stopServer()
  })
}

async function bootstrap() {
  log(`[main] bootstrap starting — app v${app.getVersion()}, packaged=${app.isPackaged}`)
  // The tray comes first so there is something to see (tooltip) while we wait for a
  // running installer or for the server — it used to appear only after both.
  createTray()
  tray?.setToolTip('Tunnel Manager — กำลังเริ่มต้น…')
  await waitForInstallerToFinish(() => {
    tray?.setToolTip('Tunnel Manager — กำลังติดตั้งอัปเดต แอปจะเปิดเองเมื่อเสร็จ')
    // The installer's own --force-run launch (--updated) needs no explanation.
    if (!process.argv.includes('--updated')) {
      showToast('Tunnel Manager', 'กำลังติดตั้งอัปเดตอยู่ — แอปจะเปิดเองเมื่อติดตั้งเสร็จ ไม่ต้องทำอะไร')
    }
  })
  const installOutcome = reportInterruptedInstall()
  try {
    const { url } = await startServer()
    serverUrl = url
    log(`[main] server started at ${url}`)
  } catch (err) {
    log(`[main] failed to start the local server: ${(err as Error).message}`)
    dialog.showErrorBox('Tunnel Manager', `Failed to start the local server:\n${(err as Error).message}`)
    app.quit()
    return
  }

  applyLoginItemSettings(readDesktopSettings())
  watchDesktopSettings(settings => applyLoginItemSettings(settings))

  createWindow(shouldStartHidden() && !showWindowWhenReady)
  bootstrapReady = true
  rebuildTrayMenu()
  tray?.setToolTip('Tunnel Manager')
  initUpdater(tray, version => {
    downloadedUpdateVersion = version
    rebuildTrayMenu()
  })
  pollUpdateRequests()
  startPeriodicChecks()
  // Right after a verified update the detached auth-gate proxy is still the OLD code
  // (it outlives the app and the installer): swap it before autostart, which would
  // otherwise just report "already running". Once per update — the install marker
  // that says "success" is consumed above and never seen again.
  if (installOutcome === 'success') await restartGateAfterUpdate()
  autostartTunnelsIfEnabled()
  checkForUpdates()
}

const GATE_RESTART_RETRY_MS = 30_000
const GATE_RESTART_MAX_RETRIES = 5

// A failed restart leaves gated tunnels answering 502 (never open — their ingress points
// at the gate port), so keep trying for a while and say so if it never works.
async function restartGateAfterUpdate(attempt = 0): Promise<void> {
  try {
    const r = await restartAuthGateProxy()
    log(`[main] auth gate after update: ${r.restarted ? `restarted (pid ${r.oldPid ?? '-'} -> ${r.newPid ?? '?'})` : `not needed (${r.reason})`}`)
  } catch (err) {
    log(`[main] auth gate restart after update failed (attempt ${attempt + 1}/${GATE_RESTART_MAX_RETRIES + 1}): ${(err as Error).message}`)
    if (attempt >= GATE_RESTART_MAX_RETRIES) {
      showToast('Tunnel Manager', 'เริ่ม Auth gate ใหม่หลังอัปเดตไม่สำเร็จ — เว็บที่ตั้งรหัสผ่านจะตอบ error จนกว่าจะแก้ (ดู desktop.log)')
      return
    }
    if (quitting) return
    setTimeout(() => void restartGateAfterUpdate(attempt + 1), GATE_RESTART_RETRY_MS)
  }
}

// --hidden is how we relaunch ourselves as a Windows/Linux login item (passed
// via setLoginItemSettings' `args`); wasOpenedAtLogin is macOS's equivalent
// (Electron 44 removed openAsHidden/wasOpenedAsHidden, macOS 12 and below only).
function shouldStartHidden(): boolean {
  if (process.argv.includes('--hidden')) return true
  return Boolean(app.getLoginItemSettings().wasOpenedAtLogin)
}

function createWindow(hidden: boolean) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    show: !hidden,
    // Without this a window that starts in the tray still reports itself visible, so the web UI keeps polling.
    paintWhenInitiallyHidden: false,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  mainWindow.loadURL(serverUrl)

  mainWindow.on('close', event => {
    if (!quitting) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })
}

function createTray() {
  tray = new Tray(path.join(__dirname, '..', 'build', 'tray.png'))
  tray.setToolTip('Tunnel Manager')
  rebuildTrayMenu()
  tray.on('click', showMainWindow)
}

// Before the window exists (still waiting for the installer / starting the server)
// there is nothing to show yet: remember the wish, createWindow honours it.
function showMainWindow() {
  if (!mainWindow) {
    showWindowWhenReady = true
    return
  }
  mainWindow.show()
  mainWindow.focus()
}

function rebuildTrayMenu(actionBusy = false) {
  if (!tray) return
  const busy = actionBusy || !bootstrapReady
  const menu = Menu.buildFromTemplate([
    {
      label: 'Show Tunnel Manager',
      click: showMainWindow,
    },
    {
      label: 'Check for Updates…',
      enabled: !busy,
      click: () => checkForUpdatesManual(),
    },
    ...(downloadedUpdateVersion
      ? [
          {
            label: `ติดตั้งอัปเดต v${downloadedUpdateVersion}`,
            enabled: !busy,
            click: () => installUpdate(),
          },
        ]
      : []),
    { type: 'separator' },
    {
      label: 'Start All Tunnels',
      enabled: !busy,
      click: () => runTrayAction('Start All Tunnels', startAllTunnels),
    },
    {
      label: 'Stop All Tunnels',
      enabled: !busy,
      click: () => runTrayAction('Stop All Tunnels', stopAllTunnels),
    },
    {
      label: 'Autostart Tunnels Now',
      enabled: !busy,
      click: () =>
        runTrayAction('Autostart Tunnels Now', async () => {
          const summary = await runAutostartTunnels()
          showAutostartNotification(summary)
        }),
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        quitting = true
        app.quit()
      },
    },
  ])
  tray.setContextMenu(menu)
}

async function runTrayAction(label: string, action: () => Promise<void>) {
  if (!bootstrapReady) return
  rebuildTrayMenu(true)
  try {
    await action()
    mainWindow?.webContents.reload()
  } catch (err) {
    dialog.showErrorBox(label, (err as Error).message)
  } finally {
    rebuildTrayMenu(false)
  }
}

// Booting with no internet makes cloudflared exit right away, so one
// fire-and-forget run would leave every flagged tunnel dead for good. While the
// run reports offline, poll (cheap DNS check inside autostart.js) until the
// network is back; real failures get a bounded number of retries. Re-running is
// idempotent — autostart.js skips tunnels already running and nativeStart
// refuses a double-start.
const AUTOSTART_RETRY_MS = 30_000
const AUTOSTART_MAX_FAILURE_RETRIES = 5

// Fire-and-forget: never blocks window/tray creation on the autostart run.
function autostartTunnelsIfEnabled(failedAttempts = 0, firstRun = true) {
  autostartRetryTimer = null
  if (readDesktopSettings().autostartTunnelsOnLaunch === false) return
  const retry = (nextFailed: number) => {
    if (quitting) return
    autostartRetryTimer = setTimeout(() => autostartTunnelsIfEnabled(nextFailed, false), AUTOSTART_RETRY_MS)
  }
  runAutostartTunnels()
    .then(summary => {
      log(`[autostart] ${formatAutostartSummary(summary)}`)
      // Stay quiet while waiting for the network — notify on the first run and whenever a retry actually started something.
      if (!summary.offline && (firstRun || summary.started.length)) showAutostartNotification(summary)
      if (summary.offline) retry(failedAttempts)
      else if (summary.failed.length && failedAttempts < AUTOSTART_MAX_FAILURE_RETRIES) retry(failedAttempts + 1)
    })
    .catch(err => {
      log(`[autostart] failed: ${(err as Error).message}`)
      if (firstRun && Notification.isSupported()) {
        new Notification({ title: 'Autostart Tunnels — failed', body: (err as Error).message }).show()
      }
      if (failedAttempts < AUTOSTART_MAX_FAILURE_RETRIES) retry(failedAttempts + 1)
    })
}

function showAutostartNotification(summary: AutostartSummary) {
  const body = formatAutostartSummary(summary)
  const title = summary.failed.length ? 'Autostart Tunnels — issues' : 'Autostart Tunnels'
  if (process.platform === 'win32' && tray) {
    tray.displayBalloon({ title, content: body })
    return
  }
  if (Notification.isSupported()) {
    new Notification({ title, body }).show()
  }
}
