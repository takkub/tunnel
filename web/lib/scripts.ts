import { spawn } from 'child_process'
import path from 'path'
import { TUNNEL_ROOT, TUNNEL_DATA_DIR } from './paths'

// Electron packs its own Node runtime — when running under it, `node` isn't
// necessarily on PATH, so spawn the current executable in "run as Node" mode instead.
const UNDER_ELECTRON = Boolean(process.env.ELECTRON_RUN_AS_NODE || process.versions.electron)
const NODE_BIN = UNDER_ELECTRON ? process.execPath : 'node'

function childEnv() {
  return {
    ...process.env,
    CI: '1',
    TUNNEL_ROOT,
    TUNNEL_DATA_DIR,
    // Required alongside process.execPath: without it, the Electron binary
    // launches as a full Electron app instead of running the script as plain Node.
    ...(UNDER_ELECTRON ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  }
}

// scripts/exit-marker.js emits this on stdout+stderr from the child's 'exit'
// event (see that file for why). Matches "\n\x01TUNNEL_EXIT:<code>\n".
const EXIT_MARKER = /\n\u0001TUNNEL_EXIT:(-?\d+)\n/

export function runScript(scriptName: string, args: string[] = [], opts: { timeoutMs?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(TUNNEL_ROOT, 'scripts', scriptName)
    const preload = UNDER_ELECTRON ? ['-r', path.join(TUNNEL_ROOT, 'scripts', 'exit-marker.js')] : []
    const proc = spawn(NODE_BIN, [...preload, scriptPath, ...args], { cwd: TUNNEL_DATA_DIR, env: childEnv() })
    let out = ''
    let err = ''
    let timedOut = false
    let settled = false
    let outCode: number | null = null
    let errSeen = false
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (timedOut) { reject(new Error(`${scriptName} timed out after ${opts.timeoutMs}ms`)); return }
      if (code === 0) resolve(out)
      else reject(new Error(err || out || `Exit ${code}`))
    }
    // Resolve as soon as both streams carry the marker instead of waiting for
    // 'close' (process teardown can lag the script by 5-60s on Windows).
    const strip = (s: string) => s.replace(EXIT_MARKER, '')
    const maybeDone = () => { if (outCode !== null && errSeen) finish(outCode) }
    // Last-resort safety net: every individual step inside these scripts is
    // meant to be bounded on its own (see delete-tunnel.js's DOCKER_TIMEOUT_MS
    // / CLOUDFLARED_TIMEOUT_MS), but this catches anything that isn't —
    // without it, an API route awaiting this promise would hang right along
    // with the child instead of returning a clear error.
    const timer = opts.timeoutMs
      ? setTimeout(() => { timedOut = true; proc.kill('SIGKILL') }, opts.timeoutMs)
      : null
    proc.stdout.on('data', (d: Buffer) => {
      out += d.toString()
      const m = EXIT_MARKER.exec(out)
      if (m) { outCode = Number(m[1]); out = strip(out); maybeDone() }
    })
    proc.stderr.on('data', (d: Buffer) => {
      err += d.toString()
      if (EXIT_MARKER.test(err)) { errSeen = true; err = strip(err); maybeDone() }
    })
    // Fallback when no marker arrived (child killed, crashed, or run without the preload).
    proc.on('close', code => finish(code))
  })
}

export function streamScript(scriptName: string, args: string[] = [], onData: (line: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(TUNNEL_ROOT, 'scripts', scriptName)
    const proc = spawn(NODE_BIN, [scriptPath, ...args], { cwd: TUNNEL_DATA_DIR, env: childEnv() })
    proc.stdout.on('data', (d: Buffer) => { d.toString().split('\n').filter(Boolean).forEach(onData) })
    proc.stderr.on('data', (d: Buffer) => { d.toString().split('\n').filter(Boolean).forEach(onData) })
    proc.on('close', code => { code === 0 ? resolve() : reject(new Error(`Exit ${code}`)) })
  })
}
