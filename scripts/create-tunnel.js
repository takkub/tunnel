const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { IMAGES } = require('./runtime');
const { TUNNELS_DIR, getEffectiveMode, generateLaunchers } = require('./runtime');
const { findCloudflared } = require('./cloudflared-bin');
const { createTunnelForHostname, describeRollback } = require('./tunnel-account');
const { planCreate, acquireCreateLock, TAG } = require('./tunnel-guard');
const { readMeta, writeMeta } = require('./tunnel-meta');

// requestedName = what the user typed (displayName). The tunnel's id — folder name, Cloudflare
// tunnel name, docker container — equals it unless it is already used on another domain.
const [requestedName, hostname, port] = process.argv.slice(2);

if (!requestedName || !hostname || !port) {
  process.stderr.write('Usage: node create-tunnel.js <tunnelName> <hostname> <port>\n');
  process.exit(1);
}

if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(requestedName)) {
  process.stderr.write('Invalid tunnel name\n');
  process.exit(1);
}

const cloudflaredHome = path.join(os.homedir(), '.cloudflared');
const mode = getEffectiveMode(); // 'docker' | 'native'

function parseTunnelId(output) {
  for (const line of output.split('\n')) {
    const m = line.match(/Created tunnel .+ with id ([a-f0-9-]{36})/i);
    if (m) return m[1];
    const m2 = line.match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
    if (m2) return m2[1];
  }
  return null;
}

(async () => {
// planCreate is check-then-act → hold the lock until the folder is written (released on exit).
try {
  await acquireCreateLock(TUNNELS_DIR);
} catch (e) {
  process.stderr.write(`Error: ${e.message}\n`);
  process.exit(1);
}
// Refuse before ANY side effect (Cloudflare API, cloudflared, mkdir): creating over an
// existing tunnel overwrites its config.yml/launchers and repoints its DNS.
const plan = planCreate(requestedName, hostname, TUNNELS_DIR);
if (!plan.ok) {
  process.stderr.write(`Error: ${TAG} ${plan.message}\n`);
  process.exit(1);
}
const tunnelName = plan.id;
if (tunnelName !== requestedName) {
  process.stderr.write(`Note: "${requestedName}" is already used on another domain — creating it as "${tunnelName}" (shown as "${requestedName}")\n`);
}

let viaApi = null;
const configDir = path.join(TUNNELS_DIR, tunnelName);
// Failure after this point removes the folder only if THIS run created it — a folder that
// existed before (leftover or case-variant of the same name) is never touched.
const dirExistedBefore = fs.existsSync(configDir);
const removeNewDir = () => {
  if (dirExistedBefore) return;
  try { fs.rmSync(configDir, { recursive: true, force: true }); } catch { /* best effort */ }
};
try {

  // A domain with its own Cloudflare token may live in another account than
  // cert.pem's — create the tunnel there via the API (the CNAME only works
  // inside the tunnel's own account). No own token → cloudflared CLI, as before.
  // Credentials file mode: native 0600 (holds TunnelSecret); docker 0644 — the
  // container (user 0:0) reads it through the bind mount, as before.
  viaApi = await createTunnelForHostname(tunnelName, hostname, configDir, { credMode: mode === 'docker' ? 0o644 : 0o600 });
  if (!viaApi.ok) {
    removeNewDir(); // createTunnelForHostname may have mkdir'd before failing to save credentials
    process.stderr.write(`Error: ${viaApi.error}\n`);
    process.exit(1);
  }

  let tunnelId;
  if (viaApi.via === 'api') {
    tunnelId = viaApi.tunnelId;
  } else {
  const bin = findCloudflared();
  if (!bin) throw new Error('cloudflared not found. Run "npm run login" first to download it.');

  let out;
  try {
    out = execFileSync(bin, ['tunnel', 'create', tunnelName], {
      stdio: 'pipe', encoding: 'utf8', env: { ...process.env, CI: '1' }
    });
  } catch (e) {
    out = ((e.stdout || '') + (e.stderr || ''));
    if (!out) throw e;
  }

  tunnelId = parseTunnelId(out);
  if (!tunnelId) {
    removeNewDir();
    process.stderr.write(`Could not extract tunnel ID from output:\n${out}\n`);
    process.exit(1);
  }
  }

  fs.mkdirSync(configDir, { recursive: true });

  // cert.pem from ~/.cloudflared (CLI-created tunnels only — API-created ones
  // are in another account and manage nothing through cert.pem)
  const certSrc = path.join(cloudflaredHome, 'cert.pem');
  if (viaApi.via === 'cli' && fs.existsSync(certSrc)) {
    const certDest = path.join(configDir, 'cert.pem');
    fs.copyFileSync(certSrc, certDest);
    try { fs.chmodSync(certDest, 0o644); } catch {}
  }

  // credentials JSON — cloudflared writes to ~/.cloudflared/<uuid>.json
  const credFile = `${tunnelId}.json`;
  const credSrc = path.join(cloudflaredHome, credFile);
  let credDest = null;
  if (viaApi.via === 'api') {
    credDest = viaApi.credFile;
  } else if (fs.existsSync(credSrc)) {
    credDest = path.join(configDir, credFile);
    fs.copyFileSync(credSrc, credDest);
    try { fs.chmodSync(credDest, 0o644); } catch {}
  } else {
    process.stderr.write(`Warning: credentials not found at ${credSrc}\n`);
  }

  // config.yml — Docker mode routes to the app via the host gateway and
  // reads credentials from the bind-mounted /etc/cloudflared path; native
  // mode talks to localhost directly and points at the real credentials file.
  const credentialsPathConfig = mode === 'docker'
    ? `/etc/cloudflared/${tunnelId}.json`
    : (credDest || path.join(configDir, credFile)).replace(/\\/g, '/');
  const serviceUrl = mode === 'docker'
    ? `http://host.docker.internal:${port}`
    : `http://localhost:${port}`;

  const configDest = path.join(configDir, 'config.yml');
  fs.writeFileSync(configDest, `tunnel: ${tunnelId}
credentials-file: ${credentialsPathConfig}

protocol: auto

ingress:
  - hostname: ${hostname}
    service: ${serviceUrl}
  - service: http_status:404
`);
  try { fs.chmodSync(configDest, 0o644); } catch {}

  // displayName only when it differs from the id (legacy tunnels have none = id).
  const meta = readMeta(tunnelName);
  if (plan.displayName !== tunnelName) meta.displayName = plan.displayName;
  else delete meta.displayName; // stale value from a leftover folder
  writeMeta(tunnelName, meta);

  if (mode === 'docker') {
    // docker-compose inside tunnel folder (volume . = this folder)
    fs.writeFileSync(path.join(configDir, 'docker-compose.yml'), `version: '3.8'
services:
  cloudflared-${tunnelName}:
    image: ${IMAGES.CLOUDFLARED}
    container_name: cloudflared-tunnel-${tunnelName}
    restart: unless-stopped
    user: "0:0"
    command: tunnel --config /etc/cloudflared/config.yml run
    volumes:
      - .:/etc/cloudflared
    extra_hosts:
      - "host.docker.internal:host-gateway"
`);
  }

  generateLaunchers(tunnelName);

  process.stdout.write(`CREATED:${tunnelId}\nNAME:${tunnelName}\n`);
} catch (err) {
  let message = err.message;
  // A tunnel already created in the domain's Cloudflare account must not be
  // left behind when a later local step (config.yml, launchers…) fails.
  if (viaApi && viaApi.via === 'api') {
    const rb = await viaApi.rollback();
    message += ` — ${describeRollback(viaApi, rb)}`;
  }
  removeNewDir();
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}
})();
