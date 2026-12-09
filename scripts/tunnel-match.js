// Exact-identity matching for the delete/cleanup CLIs.
// A tunnel id is a folder name and ids may be prefixes of each other
// (huy / huy-novaonehub), so NOTHING here may use substring matching:
// docker `--filter name=` and String#includes both match "huy" inside
// "cloudflared-tunnel-huy-novaonehub" / "huy-novaonehub" and would stop,
// delete or un-route a different tunnel.
'use strict';
const path = require('path');
const { ingressHostnames } = require('./tunnel-guard');

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const isUuid = v => typeof v === 'string' && new RegExp(`^${UUID_RE.source}$`, 'i').test(v);

const containerName = name => `cloudflared-tunnel-${name}`;

/** `docker ps -a --format "{{.ID}} {{.Names}}"` output → ids of containers named EXACTLY cloudflared-tunnel-<name>. */
function exactContainerIds(psOutput, name) {
  const want = containerName(name);
  const ids = [];
  for (const line of String(psOutput || '').split('\n')) {
    const [id, ...names] = line.trim().split(/\s+/);
    if (id && names.includes(want)) ids.push(id);
  }
  return ids;
}

/** `cloudflared tunnel list` output → { id, name } of the tunnel whose NAME equals `name`, else null. */
function findTunnelInList(listOutput, name) {
  const re = new RegExp(`(${UUID_RE.source})\\s+(\\S+)`, 'i');
  for (const line of String(listOutput || '').split('\n')) {
    const m = line.match(re);
    if (m && m[2] === name) return { id: m[1], name: m[2] };
  }
  return null;
}

/** Hostnames in <tunnelsDir>/<name>/config.yml (this tunnel's own ingress). */
function configHostnames(tunnelsDir, name) {
  return ingressHostnames(path.join(tunnelsDir, name, 'config.yml'));
}

/**
 * `cloudflared tunnel route dns list` output → hostnames that belong to THIS tunnel.
 * A line counts only when it carries the tunnel's UUID, or is exactly one of the
 * hostnames in the tunnel's own config.yml — never because it contains the tunnel NAME.
 */
function routeHostnamesFor(routeOutput, tunnelId, knownHostnames = []) {
  const known = new Set(knownHostnames.map(h => h.toLowerCase()));
  const id = isUuid(tunnelId) ? tunnelId.toLowerCase() : null;
  const out = [];
  for (const line of String(routeOutput || '').split('\n')) {
    const tokens = line.split(/\s+/).filter(Boolean);
    const hosts = tokens.filter(t => /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(t) && !/\.cfargotunnel\.com$/i.test(t));
    // a line naming ANOTHER tunnel's uuid is that tunnel's route, whatever hostname it shows
    const otherId = (line.match(new RegExp(UUID_RE.source, 'gi')) || []).some(u => u.toLowerCase() !== id);
    const viaConfig = otherId ? null : hosts.find(h => known.has(h.toLowerCase()));
    const viaId = id && line.toLowerCase().includes(id) ? hosts[0] : null;
    const host = viaConfig || viaId;
    if (host && !out.includes(host)) out.push(host);
  }
  return out;
}

module.exports = { isUuid, containerName, exactContainerIds, findTunnelInList, configHostnames, routeHostnamesFor };
