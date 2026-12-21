// Decision for proxy.ts's DESKTOP_MODE gate, kept here (plain CommonJS, no
// next/server) so scripts/__tests__ can drive the real logic.
//
// 'continue' — fall through to the normal session-cookie gate
// 'bypass'   — desktop app, no admin password, request arrived over loopback
// 'forbid'   — desktop app, no admin password, request arrived via the tunnel
//              (or the password could not be read — fail closed)
//
// The password is read through getEnvValue() (process.env first, then the
// mtime-cached <dataDir>/.env), not process.env alone: a password set at
// runtime via PUT /api/settings must open the gate on the next request without
// restarting the app. That only works because proxy.ts runs on the Node.js
// runtime — the old Edge-runtime middleware.ts saw a frozen process.env
// snapshot and had no fs, so a first-time password stayed invisible to it and
// every tunnel request kept getting 403 until the app was restarted.
'use strict';
const { getEnvValue } = require('./env-file');
const { isLoopbackHost } = require('./redirect-origin');

function evaluateDesktopGate({ desktopMode, host, dataDir }) {
  if (!desktopMode) return 'continue';
  let configured;
  try {
    configured = getEnvValue(dataDir, 'ADMIN_PASSWORD');
  } catch {
    return 'forbid';
  }
  if (configured) return 'continue';
  return isLoopbackHost(host) ? 'bypass' : 'forbid';
}

module.exports = { evaluateDesktopGate };
