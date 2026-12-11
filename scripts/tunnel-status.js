const fs = require('fs');
const path = require('path');
const { getDockerContainerNames, lazyCloudflaredProcesses, nativeRunning, TUNNELS_DIR } = require('./runtime');
const { readState: readAuthGateState } = require('./auth-gate');
const { readMeta } = require('./tunnel-meta');


function getHostnameFromConfig(tunnelName) {
  try {
    const configPath = path.join(TUNNELS_DIR, tunnelName, 'config.yml');
    if (!fs.existsSync(configPath)) return null;
    const content = fs.readFileSync(configPath, 'utf8');
    const match = content.match(/hostname:\s*(\S+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function getPortFromConfig(tunnelName) {
  try {
    const configPath = path.join(TUNNELS_DIR, tunnelName, 'config.yml');
    if (!fs.existsSync(configPath)) return null;
    const content = fs.readFileSync(configPath, 'utf8');
    const match = content.match(/service:\s*https?:\/\/[^:]+:(\d+)/);
    return match ? parseInt(match[1], 10) : null;
  } catch {
    return null;
  }
}

function getTunnelFolders() {
  if (!fs.existsSync(TUNNELS_DIR)) return [];
  return fs.readdirSync(TUNNELS_DIR).filter(f =>
    fs.statSync(path.join(TUNNELS_DIR, f)).isDirectory()
  );
}

// Exported so web-status.js can reuse the same tunnel list (docker/native
// port + hostname detection) without spawning a nested subprocess.
function listTunnels(filterName) {
  const folders = getTunnelFolders().filter(n => !filterName || n === filterName);

  // Gather state once (reused for all tunnels, no per-tunnel subprocess spawning)
  const dockerContainers = getDockerContainerNames();
  const nativeProcesses = lazyCloudflaredProcesses();

  return folders.map(name => {
    const meta = readMeta(name);
    return {
      name,
      // What the user typed; differs from `name` (the id) only for a name reused on another domain.
      displayName: typeof meta.displayName === 'string' && meta.displayName.trim() ? meta.displayName.trim() : name,
      running: dockerContainers.has(`cloudflared-tunnel-${name}`) || nativeRunning(name, nativeProcesses),
      hostname: getHostnameFromConfig(name),
      port: getPortFromConfig(name),
      authGate: { enabled: !!readAuthGateState(name).enabled },
      autostart: meta.autostart === true,
    };
  });
}

if (require.main === module) {
  const filterName = process.argv[2] || null;
  console.log(JSON.stringify({ tunnels: listTunnels(filterName) }, null, 2));
}

module.exports = { listTunnels, getHostnameFromConfig, getPortFromConfig };
