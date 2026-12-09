'use strict';
// Single source of truth for container image pins (security iron rule A2: no
// floating tags). Bump here, then keep nginx/docker-compose.yml and
// web/Dockerfile in step (scripts/__tests__/images.test.js checks they match).
// Versions read from the registries 2026-12-09:
//   nginx 1.30.8-alpine   - latest patch of the stable line (fixes CVE-2026-132779 + the 1.30.7 overflow)
//   node 24.23.0-alpine   - Node 24 "Krypton" LTS, latest patch (supported to 2028-04)
//   cloudflared 2026.11.2 - ~2 weeks old at pin time, not the newest tag
const NGINX = 'nginx:1.30.8-alpine';
const NODE = 'node:24.23.0-alpine';
const CLOUDFLARED = 'cloudflare/cloudflared:2026.11.2';

module.exports = { NGINX, NODE, CLOUDFLARED };
