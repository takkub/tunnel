'use strict'
// Preloaded (`node -r`) into scripts run by web/lib/scripts.ts under
// ELECTRON_RUN_AS_NODE. Tells the parent "the JS has finished" the moment the
// 'exit' event fires, so it need not wait for Windows to tear the Electron
// process down — that teardown stalls for 5-60s while Defender is busy
// (measured 2026-12-09). Marker is written to both stdout and stderr so the
// parent has seen everything either stream carried before it resolves.
// Goes through process.stdout/stderr (not fs.writeSync) so it stays ordered
// after any output still buffered in the stream; if it were ever dropped the
// parent just falls back to waiting for 'close'.
process.on('exit', (code) => {
  const marker = '\n\u0001TUNNEL_EXIT:' + code + '\n'
  try { process.stdout.write(marker) } catch {}
  try { process.stderr.write(marker) } catch {}
})
