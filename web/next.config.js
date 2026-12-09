/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  // Pin the tracing/workspace root to web/. The repo root has its own
  // package-lock.json, so without this Next 16 treats the repo root as the
  // project root and nests the standalone output (standalone/web/server.js),
  // which desktop/scripts/copy-standalone.js does not expect.
  outputFileTracingRoot: __dirname,
  turbopack: { root: __dirname },
}
module.exports = nextConfig
