'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  getMarkerPath,
  writeInstallMarker,
  clearInstallMarker,
  consumeInstallMarker,
  buildGuardScript,
  guardEnv,
  writeGuardScript,
  GUARD_SPAWN_OPTIONS,
  guardSpawnArgs,
  spawnGuard,
  waitForInstallerExit,
} = require('../install-guard');
const { spawn } = require('child_process');

// Every dir a test makes is removed afterwards (they used to pile up in %TEMP%).
const madeDirs = [];
function tmpDir(prefix = 'tunnel-install-guard-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  madeDirs.push(d);
  return d;
}
// fs.rmSync({recursive}) silently left dirs named with `& % ^ !` and Thai letters
// behind on Windows, so walk the tree by hand. Guards from the executed tests may
// still hold their cwd for a few seconds: keep retrying.
function removeTree(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return; }
  if (st.isDirectory()) {
    for (const e of fs.readdirSync(p)) removeTree(path.join(p, e));
    fs.rmdirSync(p);
  } else {
    fs.unlinkSync(p);
  }
}
test.after(async () => {
  for (const d of madeDirs) {
    for (let i = 0; i < 40 && fs.existsSync(d); i++) {
      try { removeTree(d); } catch { await new Promise(r => setTimeout(r, 300)); }
    }
  }
});

test('consumeInstallMarker: no marker -> none', () => {
  assert.deepEqual(consumeInstallMarker(tmpDir(), '1.1.16'), { outcome: 'none', marker: null });
});

test('consumeInstallMarker: same version as before the install -> failed (marker consumed)', () => {
  const dir = tmpDir();
  writeInstallMarker(dir, { fromVersion: '1.1.16', toVersion: '1.1.17', installerPath: 'x.exe' });
  const r = consumeInstallMarker(dir, '1.1.16');
  assert.equal(r.outcome, 'failed');
  assert.equal(r.marker.toVersion, '1.1.17');
  // consuming removes the marker — that is what tells the relaunch guard to stand down
  assert.equal(fs.existsSync(getMarkerPath(dir)), false);
  assert.equal(consumeInstallMarker(dir, '1.1.16').outcome, 'none');
});

test('consumeInstallMarker: version changed -> success', () => {
  const dir = tmpDir();
  writeInstallMarker(dir, { fromVersion: '1.1.16', toVersion: '1.1.17', installerPath: null });
  assert.equal(consumeInstallMarker(dir, '1.1.17').outcome, 'success');
});

test('consumeInstallMarker: corrupt marker is ignored without throwing', () => {
  const dir = tmpDir();
  fs.writeFileSync(getMarkerPath(dir), '{not json');
  assert.equal(consumeInstallMarker(dir, '1.1.16').outcome, 'none');
});

test('clearInstallMarker: removes the marker, tolerates absence', () => {
  const dir = tmpDir();
  writeInstallMarker(dir, { fromVersion: 'a', toVersion: 'b', installerPath: null });
  clearInstallMarker(dir);
  clearInstallMarker(dir);
  assert.equal(fs.existsSync(getMarkerPath(dir)), false);
});

test('buildGuardScript: waits on marker + installer, relaunches via explorer only while marker remains, never kills the installer', () => {
  const script = buildGuardScript();
  assert.match(script, /^@echo off\r\n/);
  assert.match(script, /if not exist "%TUNNEL_GUARD_MARKER%" exit \/b 0/);
  assert.match(script, /tasklist\.exe \/FI "IMAGENAME eq %TUNNEL_GUARD_IMAGE%"/);
  // every external command is a %SystemRoot% full path — a bare `find` resolved to Git's GNU find and hung the guard
  for (const line of script.split('\r\n')) {
    assert.doesNotMatch(line, /(^|[|&] *)(find|ping|tasklist|explorer)(\.exe)? /i, line);
  }
  assert.match(script, /set "TUNNEL_GUARD_LAUNCHER=%SystemRoot%\\explorer\.exe"/);
  assert.match(script, /^%TUNNEL_GUARD_LAUNCHER% "%TUNNEL_GUARD_EXE%"$/m);
  assert.doesNotMatch(script, /taskkill/);
  // no `a | b` pipelines: they hung forever under a detached, console-less cmd.exe
  assert.doesNotMatch(script, /\|/);
  // the marker is re-checked right before the relaunch
  const relaunchAt = script.indexOf('%TUNNEL_GUARD_LAUNCHER% "');
  assert.ok(script.lastIndexOf('if not exist', relaunchAt) > script.indexOf(':installerdone'));
});

test('buildGuardScript: static ASCII — no path is ever written into the script (cmd parses & % ^ ! and OEM code pages)', () => {
  const script = buildGuardScript();
  assert.match(script, /^[\x00-\x7f]*$/);
  assert.doesNotMatch(script, /[A-Za-z]:\\/); // no drive-letter path (only %SystemRoot%-relative ones)
  const env = guardEnv({ exePath: 'C:\\Users\\a&b %x%\\App.exe', installerImage: 'i.exe', markerFile: 'C:\\d\\m.json' });
  assert.deepEqual(env, { TUNNEL_GUARD_EXE: 'C:\\Users\\a&b %x%\\App.exe', TUNNEL_GUARD_IMAGE: 'i.exe', TUNNEL_GUARD_MARKER: 'C:\\d\\m.json' });
  assert.equal(guardEnv({ exePath: 'e', installerImage: 'i', markerFile: 'm', relaunchWith: 'call' }).TUNNEL_GUARD_LAUNCHER, 'call');
});

test('writeGuardScript: writes under <dataDir>/runtime', () => {
  const dir = tmpDir();
  const file = writeGuardScript(dir);
  assert.equal(file, path.join(dir, 'runtime', 'relaunch-guard.cmd'));
  assert.ok(fs.readFileSync(file, 'utf8').includes('explorer.exe'));
});

// ---- no-window guard (v1.1.21 -> v1.1.22 incident, 2026-12-21) ----------------
// A `detached` cmd.exe has no console, so each console child (ping/tasklist/find)
// opened its own visible Windows Terminal window, ignored the script's `>nul`
// (tasklist file stayed 0 bytes => guard thought the installer was gone and
// relaunched the app while the installer was still writing files).

test('GUARD_SPAWN_OPTIONS: hidden, never detached (detached = console-less cmd = a window per ping)', () => {
  assert.equal(GUARD_SPAWN_OPTIONS.windowsHide, true);
  assert.equal(GUARD_SPAWN_OPTIONS.stdio, 'ignore');
  assert.ok(!GUARD_SPAWN_OPTIONS.detached);
});

test('guardSpawnArgs: stage-1 cmd launches the real guard through `start /b` (survives the kill-on-close job)', () => {
  assert.deepEqual(guardSpawnArgs('g.cmd', 'cmd.exe'), ['/c', 'start', '', '/b', 'cmd.exe', '/c', '.\\g.cmd']);
});

test('spawnGuard: bare script name on the command line, folder via cwd, paths via env, shared options, unref', () => {
  const calls = [];
  const child = { unref: () => calls.push('unref'), on: (ev, fn) => calls.push(['on', ev, fn]) };
  const dir = 'C:\\Users\\a&b %x% (y)\\runtime';
  const r = spawnGuard(path.win32.join(dir, 'g.cmd'), { TUNNEL_GUARD_EXE: 'e' }, (...a) => { calls.push(a); return child; });
  assert.equal(r, child);
  const [, args, opts] = calls[0];
  assert.deepEqual(args.slice(-2), ['/c', '.\\g.cmd']); // no path on the command line
  assert.ok(!args.some(a => /[&%]/.test(a)), 'special characters leaked into argv');
  assert.equal(opts.cwd, dir);
  assert.equal(opts.env.TUNNEL_GUARD_EXE, 'e');
  assert.equal(opts.windowsHide, GUARD_SPAWN_OPTIONS.windowsHide);
  assert.equal(opts.stdio, GUARD_SPAWN_OPTIONS.stdio);
  assert.equal(calls[1][0], 'on');
  assert.equal(calls[1][1], 'error', 'a child without an error listener is an uncaught exception in the Electron main process');
  assert.equal(calls[2], 'unref');
});

test('spawnGuard: an async spawn failure goes to onError instead of throwing', async () => {
  const { EventEmitter } = require('events');
  const child = Object.assign(new EventEmitter(), { unref() {} });
  const seen = [];
  spawnGuard('C:\\x\\g.cmd', {}, () => child, e => seen.push(e.message));
  assert.doesNotThrow(() => child.emit('error', new Error('spawn cmd.exe ENOENT')));
  assert.deepEqual(seen, ['spawn cmd.exe ENOENT']);
  // and without a handler it must still not throw (logs to stderr)
  const bare = Object.assign(new EventEmitter(), { unref() {} });
  spawnGuard('C:\\x\\g.cmd', {}, () => bare);
  assert.doesNotThrow(() => bare.emit('error', new Error('boom')));
});

test('waitForInstallerExit: no marker -> does not wait', async () => {
  const r = await waitForInstallerExit(tmpDir(), { isRunning: async () => { throw new Error('must not be asked'); }, sleep: async () => {} });
  assert.equal(r.waited, false);
});

test('waitForInstallerExit: polls the marker\'s installer image until it exits', async () => {
  const dir = tmpDir();
  writeInstallMarker(dir, { fromVersion: '1', toVersion: '2', installerPath: 'C:\\Users\\x\\cache\\tunnel-2-win-x64.exe' });
  let runningFor = 3; const asked = []; let slept = 0;
  const r = await waitForInstallerExit(dir, {
    isRunning: async img => { asked.push(img); return runningFor-- > 0; },
    sleep: async () => { slept++; },
  });
  assert.deepEqual([...new Set(asked)], ['tunnel-2-win-x64.exe']);
  assert.equal(slept, 3);
  assert.equal(r.waited, true);
  assert.equal(r.timedOut, false);
});

test('waitForInstallerExit: gives up after maxMs', async () => {
  const dir = tmpDir();
  writeInstallMarker(dir, { fromVersion: '1', toVersion: '2', installerPath: 'tunnel-2-win-x64.exe' });
  let t = 0;
  const r = await waitForInstallerExit(dir, { isRunning: async () => true, sleep: async ms => { t += ms; }, maxMs: 6000, pollMs: 2000, now: () => t });
  assert.equal(r.timedOut, true);
  assert.equal(r.waitedMs, 6000);
});

test('waitForInstallerExit: counts real elapsed time, including slow isRunning (tasklist) calls', async () => {
  const dir = tmpDir();
  writeInstallMarker(dir, { fromVersion: '1', toVersion: '2', installerPath: 'tunnel-2-win-x64.exe' });
  let t = 0;
  // each poll costs 4s (slow tasklist) on top of the 2s sleep: 6s per round, so 10s budget is gone after 2 rounds
  const r = await waitForInstallerExit(dir, { isRunning: async () => { t += 4000; return true; }, sleep: async ms => { t += ms; }, maxMs: 10000, pollMs: 2000, now: () => t });
  assert.equal(r.timedOut, true);
  assert.ok(r.waitedMs >= 10000 && r.waitedMs < 20000, String(r.waitedMs));
});

test('waitForInstallerExit: onWait fires once, when the installer is first seen running', async () => {
  const dir = tmpDir();
  writeInstallMarker(dir, { fromVersion: '1', toVersion: '2', installerPath: 'tunnel-2-win-x64.exe' });
  let n = 3; const seen = [];
  await waitForInstallerExit(dir, { isRunning: async () => n-- > 0, sleep: async () => {}, onWait: img => seen.push(img) });
  assert.deepEqual(seen, ['tunnel-2-win-x64.exe']);
});

// Executes the real guard script (cmd.exe, tasklist, find, ping). The script text
// alone passed review before and still failed in the field, so these run it.
// The fake "installer" is a copy of ping.exe under a unique image name.
const winOnly = { skip: process.platform !== 'win32' ? 'Windows-only: runs the cmd.exe relaunch guard' : false };

// The guard's own pacing is: 1 s first check, a 6 s poll loop while the installer
// runs, then `graceSec`. Waiting a fixed wall-clock time for that used to be flaky
// on a busy CI box, so `expect` makes the wait follow the guard instead:
//   'relaunch' - poll for relaunched.txt up to CEILING_MS (returns as soon as it
//                appears, a slow box just takes longer instead of failing)
//   'quiet'    - the guard must NOT relaunch: wait for the fake installer to exit
//                (the earliest a wrong relaunch could happen), then a margin of
//                grace + one poll loop + slack. A slow box can only make this
//                pass late, never fail falsely.
const CEILING_MS = 90000;
const QUIET_MARGIN_MS = 1000 + 6000 + 2000;
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

async function runGuard({ installerSec, spawnInstaller = true, dropMarkerAfterMs = null, expect = 'relaunch', dirPrefix }) {
  const dir = tmpDir(dirPrefix);
  const image = `tunnel-guardtest-${process.pid}-${Math.random().toString(36).slice(2, 8)}.exe`;
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const imagePath = path.join(dir, image);
  const relaunched = path.join(dir, 'relaunched.txt');
  const fakeApp = path.join(dir, 'fakeapp.js');
  // the stand-in "app" (started as `node <path>`) records that it was started, with the path it received
  fs.writeFileSync(fakeApp, "require('fs').writeFileSync(require('path').join(__dirname, 'relaunched.txt'), process.argv[1])\n");
  const markerFile = writeInstallMarker(dir, { fromVersion: '1', toVersion: '2', installerPath: imagePath }) && getMarkerPath(dir);
  const script = writeGuardScript(dir, { firstCheckSec: 1, graceSec: 1 });
  let installerExitedAt = null;
  if (spawnInstaller) {
    fs.copyFileSync(path.join(sysRoot, 'System32', 'ping.exe'), imagePath);
    const inst = spawn(imagePath, ['-n', String(installerSec + 1), '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
    inst.on('exit', () => { installerExitedAt = Date.now(); });
  }
  // (`call` would re-expand %..% in the path — not what explorer.exe does — so the launcher is node)
  spawnGuard(script, { ...guardEnv({ exePath: fakeApp, installerImage: image, markerFile, relaunchWith: 'node' }), PATH: path.dirname(process.execPath) + ';' + process.env.PATH });
  if (dropMarkerAfterMs != null) setTimeout(() => clearInstallMarker(dir), dropMarkerAfterMs);
  const startedAt = Date.now();
  if (expect === 'relaunch') {
    while (!fs.existsSync(relaunched) && Date.now() - startedAt < CEILING_MS) await sleepMs(250);
  } else {
    while (spawnInstaller && installerExitedAt == null && Date.now() - startedAt < CEILING_MS) await sleepMs(250);
    await sleepMs(QUIET_MARGIN_MS);
  }
  const did = fs.existsSync(relaunched);
  return { relaunched: did, relaunchedAt: did ? fs.statSync(relaunched).mtimeMs : null, receivedPath: did ? fs.readFileSync(relaunched, 'utf8') : null, fakeApp, installerExitedAt, dir };
}

test('relaunch guard (executed): installer still running -> guard waits, relaunches only after it exits', winOnly, async () => {
  const r = await runGuard({ installerSec: 8 });
  assert.equal(r.relaunched, true, 'guard never relaunched');
  assert.ok(r.installerExitedAt, 'fake installer never exited');
  assert.ok(r.relaunchedAt > r.installerExitedAt, `relaunched ${r.installerExitedAt - r.relaunchedAt}ms BEFORE the installer exited`);
});

test('relaunch guard (executed): installer already gone, marker present -> relaunches', winOnly, async () => {
  const r = await runGuard({ installerSec: 0, spawnInstaller: false });
  assert.equal(r.relaunched, true);
});

test('relaunch guard (executed): marker consumed by a new instance -> never relaunches', winOnly, async () => {
  const r = await runGuard({ installerSec: 6, dropMarkerAfterMs: 2000, expect: 'quiet' });
  assert.equal(r.relaunched, false);
});

// A Windows user name (=> %APPDATA%, the data dir) can hold & % ^ ! ( ) spaces and
// non-ASCII letters. cmd.exe broke on `&`/`%` before (the guard silently never ran).
const NASTY = 'tg a&b %PATH% (x) ^ !y! \u0e44\u0e17\u0e22 \u00e9-';
test('relaunch guard (executed): data dir with & % ^ ! ( ) spaces and Thai/accented letters -> still waits for the installer, then relaunches', winOnly, async () => {
  const r = await runGuard({ installerSec: 6, dirPrefix: NASTY });
  assert.ok(/[&%^!()]/.test(r.dir) && /\u0e44/.test(r.dir), r.dir);
  assert.equal(r.relaunched, true, 'guard never relaunched in: ' + r.dir);
  assert.equal(r.receivedPath, r.fakeApp, 'the launcher got a mangled exe path');
  assert.ok(r.relaunchedAt > r.installerExitedAt, `relaunched ${r.installerExitedAt - r.relaunchedAt}ms BEFORE the installer exited`);
});

test('relaunch guard (executed, nasty dir): marker consumed -> never relaunches', winOnly, async () => {
  const r = await runGuard({ installerSec: 6, dropMarkerAfterMs: 2000, expect: 'quiet', dirPrefix: NASTY });
  assert.equal(r.relaunched, false);
});
