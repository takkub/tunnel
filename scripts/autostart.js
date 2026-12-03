// Non-interactive: start every tunnel with autostart=true that isn't already
// running. Respects docker/native mode per tunnel-ctrl.js's start path.
// Usage: node autostart.js [--json]
'use strict';
const fs = require('fs');
const path = require('path');
const {
  getEffectiveMode, getRuntimeDir,
  getTunnelNames, getDockerTunnelNames,
  dockerStart, dockerStatus,
  nativeStart, nativeRunning,
  getCloudflaredProcesses,
  isAlive, sleepSync, checkConnectivity,
} = require('./runtime');
const { getAutostart } = require('./tunnel-meta');
const authGate = require('./auth-gate');

function listCandidateNames(mode) {
  // Union of native + docker tunnel folders so a flagged tunnel is picked up
  // regardless of which one it was created under.
  const names = new Set([...getTunnelNames(), ...getDockerTunnelNames()]);
  return [...names].sort();
}

// The auth-gate proxy/container is a single shared process fronting every
// gate-enabled tunnel, independent of each tunnel's own autostart flag — a
// tunnel that never stopped across an app restart (native tunnels are
// WMI-detached and outlive the app) still needs its gate back, so this checks
// every candidate name's auth-gate.json, not just the ones this run started.
function ensureGateForEnabledTunnels(mode, allNames) {
  const tunnels = allNames.filter(name => {
    try { return authGate.readState(name).enabled; } catch { return false; }
  });
  if (!tunnels.length) return { needed: false, started: false, tunnels: [] };

  const wasRunning = mode === 'native' ? authGate.nativeGateRunning() : authGate.isGateRunning();
  try {
    if (mode === 'native') authGate.ensureNativeGateRunning();
    else authGate.ensureGateRunning();
    return { needed: true, started: !wasRunning, tunnels };
  } catch (err) {
    return { needed: true, started: false, error: err.message, tunnels };
  }
}

// cloudflared with no DNS (offline at boot) exits ~1s after launch instead of
// retrying — so a "started" native tunnel is only really started if its pid is
// still alive after this window. One shared wait for all tunnels started in a run.
const SETTLE_MS = 3000;

function tailLog(name) {
  try {
    const lines = fs.readFileSync(path.join(getRuntimeDir(name), '.log'), 'utf8').trim().split('\n');
    return lines[lines.length - 1].trim().slice(0, 200);
  } catch { return ''; }
}

// opts.online === false: the caller already found no connectivity — don't spawn
// anything (it would just die), report the flagged-but-not-running tunnels as
// `pending` so the caller can retry once the network is back. Undefined = assume online.
function run({ online, settleMs = SETTLE_MS } = {}) {
  const mode = getEffectiveMode();
  const allNames = listCandidateNames(mode);
  const names = allNames.filter(getAutostart);

  const nativeProcesses = getCloudflaredProcesses();
  const started = [];
  const skipped = [];
  const failed = [];
  const pending = [];
  const startedPids = new Map();

  for (const name of names) {
    const isDocker = dockerStatus(name);
    const isNative = !isDocker && nativeRunning(name, nativeProcesses);
    if (isDocker || isNative) {
      skipped.push(name);
      continue;
    }
    if (online === false) {
      pending.push(name);
      continue;
    }
    try {
      if (mode === 'native') startedPids.set(name, nativeStart(name));
      else dockerStart(name);
      started.push(name);
    } catch (err) {
      failed.push({ name, error: err.message });
    }
  }

  if (startedPids.size && settleMs > 0) {
    const deadline = Date.now() + settleMs;
    while (Date.now() < deadline && [...startedPids.values()].every(isAlive)) sleepSync(200);
    for (const [name, pid] of startedPids) {
      if (isAlive(pid)) continue;
      started.splice(started.indexOf(name), 1);
      const last = tailLog(name);
      failed.push({ name, error: `exited right after start${last ? ` (${last})` : ''}` });
    }
  }

  const gate = ensureGateForEnabledTunnels(mode, allNames);

  return { mode, started, skipped, failed, gate, ...(online === false ? { offline: true, pending } : {}) };
}

async function main() {
  const jsonOutput = process.argv.includes('--json');
  let summary;
  try {
    const online = await checkConnectivity();
    summary = run({ online });
  } catch (err) {
    process.stderr.write(`Fatal: ${err.message}\n`);
    process.exit(1);
    return;
  }

  if (jsonOutput) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`Mode: ${summary.mode}`);
    console.log(`Started: ${summary.started.length ? summary.started.join(', ') : '(none)'}`);
    console.log(`Skipped (already running): ${summary.skipped.length ? summary.skipped.join(', ') : '(none)'}`);
    if (summary.offline) console.log(`Offline — waiting to start: ${summary.pending.length ? summary.pending.join(', ') : '(none)'}`);
    if (summary.failed.length) {
      console.log(`Failed: ${summary.failed.map(f => `${f.name} (${f.error})`).join(', ')}`);
    }
    if (summary.gate.needed) {
      const gateNote = summary.gate.error
        ? `error (${summary.gate.error})`
        : summary.gate.started ? 'started' : 'already running';
      console.log(`Auth gate: ${gateNote} — for ${summary.gate.tunnels.join(', ')}`);
    }
  }
  process.exit(0);
}

if (require.main === module) main();

module.exports = { run };
