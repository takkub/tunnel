// Resolves the absolute origin a client actually reached this server through,
// so a redirect Location doesn't leak the internal bind address (e.g.
// http://localhost:8888) when the request came in via a reverse proxy or a
// cloudflared tunnel that preserves the public Host header.
//
// Deliberately ignores x-forwarded-proto: Next's own standalone server (see
// web-serve.js) fills that header in from the *raw local connection's*
// protocol whenever a request arrives without one already set — confirmed
// empirically — and since cloudflared always proxies to this origin over
// plain HTTP (TLS is terminated at Cloudflare's edge, not here), that default
// is 'http' for tunneled traffic too, defeating the whole point. host is the
// only signal that survives intact end-to-end (also confirmed empirically).
//
// req.nextUrl.host is *not* a reliable "did this come through a proxy" signal
// either — in a real request it's rewritten to this server's own bind
// address regardless of the incoming Host header, so it's useless for
// detecting a proxy; loopback-ness of the *resolved* host is what we use
// instead (this app only ever binds to localhost/127.0.0.1 for direct use —
// anything else reached us through the tunnel, which is always TLS).
function isLoopbackHost(host) {
  // Strict allow-list, not a parser: the whole value must be exactly
  // localhost / 127.0.0.1 / [::1] with an optional :port. Anything else —
  // 'localhost.', '127.1', 'localhost:1@evil.com', a comma list, whitespace —
  // is "not loopback" (default-deny); this feeds an auth bypass, so a
  // lenient parse that splits on ':' and ignores the tail is a hole.
  // (bare '::1' is kept for resolveOrigin's internal-host fallback ONLY —
  // the DESKTOP_MODE gate has its own stricter allow-list in desktop-gate.js.)
  if (typeof host !== 'string') return false
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host) || host === '::1'
}

// The public-facing host a client says it reached this server through. Only
// for building redirect URLs (resolveOrigin) — x-forwarded-host is whatever
// the client sent, so it must NEVER feed an access decision; the DESKTOP_MODE
// gate uses desktop-gate.js's isDirectLoopbackRequest() on the raw Host.
function resolveHost(headers, internalHost) {
  return headers.get('x-forwarded-host') || headers.get('host') || internalHost
}

function resolveOrigin(headers, internalHost, internalProtocol) {
  const host = resolveHost(headers, internalHost)
  const proto = isLoopbackHost(host) ? internalProtocol.replace(':', '') : 'https'
  return `${proto}://${host}`
}

module.exports = { resolveOrigin, resolveHost, isLoopbackHost }
