// Runs scripts/autostart.js the same way tunnels.ts runs start-all.js /
// stop-all.js — shells out with ELECTRON_RUN_AS_NODE + CI=1 — but captures
// stdout to parse the --json summary instead of just resolving on exit 0.
import { spawn } from 'child_process'
import path from 'path'
import { TUNNEL_ROOT, TUNNEL_DATA_DIR } from './server'
import { buildSpawnEnv } from './dotenv-env'

export interface AutostartSummary {
  mode: string
  started: string[]
  skipped: string[]
  failed: { name: string; error: string }[]
  gate: { needed: boolean; started: boolean; tunnels: string[]; error?: string }
  // Set when there was no connectivity: nothing was started, `pending` are the flagged tunnels waiting for it.
  offline?: boolean
  pending?: string[]
}

export function runAutostartTunnels(): Promise<AutostartSummary> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(TUNNEL_ROOT, 'scripts', 'autostart.js')
    const proc = spawn(process.execPath, [scriptPath, '--json'], {
      cwd: TUNNEL_DATA_DIR,
      env: buildSpawnEnv(TUNNEL_DATA_DIR, { CI: '1', TUNNEL_ROOT, TUNNEL_DATA_DIR, ELECTRON_RUN_AS_NODE: '1' }),
    })

    let stdout = ''
    let stderr = ''
    proc.stdout?.on('data', d => (stdout += d.toString()))
    proc.stderr?.on('data', d => (stderr += d.toString()))
    proc.on('error', reject)
    proc.on('close', code => {
      if (code !== 0) {
        reject(new Error(`autostart.js exited ${code}: ${stderr.trim() || '(no stderr)'}`))
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch (err) {
        reject(new Error(`Failed to parse autostart.js output: ${(err as Error).message}`))
      }
    })
  })
}

export function formatAutostartSummary(summary: AutostartSummary): string {
  const parts: string[] = []
  if (summary.offline) parts.push(`Offline — waiting to start: ${(summary.pending ?? []).join(', ') || '(none)'}`)
  if (summary.started.length) parts.push(`Started: ${summary.started.join(', ')}`)
  if (summary.skipped.length) parts.push(`Already running: ${summary.skipped.join(', ')}`)
  if (summary.failed.length) parts.push(`Failed: ${summary.failed.map(f => f.name).join(', ')}`)
  if (summary.gate?.needed) {
    parts.push(
      summary.gate.error
        ? `Auth gate error: ${summary.gate.error}`
        : `Auth gate: ${summary.gate.started ? 'started' : 'already running'}`
    )
  }
  return parts.length ? parts.join(' · ') : 'No autostart tunnels configured'
}

export interface GateRestartResult {
  restarted: boolean
  reason?: string
  oldPid?: number | null
  newPid?: number | null
  error?: string
}

// After an update: replace the detached auth-gate proxy (it survives the app and the
// installer, so it keeps running the old code) — see restartNativeGate in
// scripts/auth-gate.js for the safety rules. Rejects with the script's message on failure.
export function restartAuthGateProxy(): Promise<GateRestartResult> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(TUNNEL_ROOT, 'scripts', 'auth-gate.js')
    const proc = spawn(process.execPath, [scriptPath, 'restart-native-gate'], {
      cwd: TUNNEL_DATA_DIR,
      env: buildSpawnEnv(TUNNEL_DATA_DIR, { CI: '1', TUNNEL_ROOT, TUNNEL_DATA_DIR, ELECTRON_RUN_AS_NODE: '1' }),
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    proc.stdout?.on('data', d => (stdout += d.toString()))
    proc.stderr?.on('data', d => (stderr += d.toString()))
    proc.on('error', reject)
    proc.on('close', code => {
      if (code !== 0) {
        reject(new Error(`auth-gate restart exited ${code}: ${(stderr || stdout).trim() || '(no output)'}`))
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch (err) {
        reject(new Error(`Failed to parse auth-gate restart output: ${(err as Error).message}`))
      }
    })
  })
}
