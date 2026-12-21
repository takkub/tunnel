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
  writeGuardScript,
  GUARD_SPAWN_OPTIONS,
  guardSpawnArgs,
  spawnGuard,
  waitForInstallerExit,
} = require('../install-guard');
const { spawn } = require('child_process');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-install-guard-'));
}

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
  const script = buildGuardScript({
    exePath: 'C:\\Users\\a b\\Tunnel Manager.exe',
    installerImage: 'tunnel-1.1.18-win-x64.exe',
    markerFile: 'C:\\data\\update-install-pending.json',
  });
  assert.match(script, /^@echo off\r\n/);
  assert.match(script, /if not exist "C:\\data\\update-install-pending\.json" exit \/b 0/);
  assert.match(script, /tasklist\.exe \/FI "IMAGENAME eq tunnel-1\.1\.18-win-x64\.exe"/);
  // every external command is a %SystemRoot% full path — a bare `find` resolved to Git's GNU find and hung the guard
  for (const line of script.split('\r\n')) {
    assert.doesNotMatch(line, /(^|[|&] *)(find|ping|tasklist|explorer)(\.exe)? /i, line);
  }
  assert.match(script, /explorer\.exe "C:\\Users\\a b\\Tunnel Manager\.exe"/);
  assert.doesNotMatch(script, /taskkill/);
  // no `a | b` pipelines: they hung forever under a detached, console-less cmd.exe
  assert.doesNotMatch(script, /\|/);
  // the marker is re-checked right before the relaunch
  const relaunchAt = script.indexOf('explorer.exe');
  assert.ok(script.lastIndexOf('if not exist', relaunchAt) > script.indexOf(':installerdone'));
});

test('buildGuardScript: strips double quotes from interpolated values (no cmd injection via path)', () => {
  const script = buildGuardScript({ exePath: 'C:\\a"&calc&"\\x.exe', installerImage: 'i.exe', markerFile: 'm.json' });
  assert.doesNotMatch(script, /calc"/);
});

test('writeGuardScript: writes under <dataDir>/runtime', () => {
  const dir = tmpDir();
  const file = writeGuardScript(dir, { exePath: 'e.exe', installerImage: 'i.exe', markerFile: 'm.json' });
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
  assert.deepEqual(guardSpawnArgs('C:\\a b\\g.cmd'), ['/c', 'start', '', '/b', 'cmd.exe', '/c', 'C:\\a b\\g.cmd']);
});

test('spawnGuard: spawns cmd.exe with the shared options and unrefs it', () => {
  const calls = [];
  const child = { unref: () => calls.push('unref') };
  const r = spawnGuard('g.cmd', (...a) => { calls.push(a); return child; });
  assert.equal(r, child);
  assert.deepEqual(calls[0], ['cmd.exe', guardSpawnArgs('g.cmd'), GUARD_SPAWN_OPTIONS]);
  assert.equal(calls[1], 'unref');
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
  const r = await waitForInstallerExit(dir, { isRunning: async () => true, sleep: async () => {}, maxMs: 6000, pollMs: 2000 });
  assert.equal(r.timedOut, true);
  assert.equal(r.waitedMs, 6000);
});

// Executes the real guard script (cmd.exe, tasklist, find, ping). The script text
// alone passed review before and still failed in the field, so these run it.
// The fake "installer" is a copy of ping.exe under a unique image name.
const winOnly = { skip: process.platform !== 'win32' ? 'Windows-only: runs the cmd.exe relaunch guard' : false };

function runGuard({ installerSec, spawnInstaller = true, dropMarkerAfterMs = null, waitAfterMs }) {
  const dir = tmpDir();
  const image = `tunnel-guardtest-${process.pid}-${Math.random().toString(36).slice(2, 8)}.exe`;
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const imagePath = path.join(dir, image);
  const relaunched = path.join(dir, 'relaunched.txt');
  const fakeApp = path.join(dir, 'fakeapp.cmd');
  fs.writeFileSync(fakeApp, `@echo off\r\necho relaunched>"${relaunched}"\r\n`);
  const markerFile = writeInstallMarker(dir, { fromVersion: '1', toVersion: '2', installerPath: imagePath }) && getMarkerPath(dir);
  const script = writeGuardScript(dir, { exePath: fakeApp, installerImage: image, markerFile, firstCheckSec: 1, graceSec: 1, relaunchWith: 'call' });
  let installerExitedAt = null;
  if (spawnInstaller) {
    fs.copyFileSync(path.join(sysRoot, 'System32', 'ping.exe'), imagePath);
    const inst = spawn(imagePath, ['-n', String(installerSec + 1), '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
    inst.on('exit', () => { installerExitedAt = Date.now(); });
  }
  spawnGuard(script);
  if (dropMarkerAfterMs != null) setTimeout(() => clearInstallMarker(dir), dropMarkerAfterMs);
  return new Promise(resolve => setTimeout(() => {
    const did = fs.existsSync(relaunched);
    resolve({ relaunched: did, relaunchedAt: did ? fs.statSync(relaunched).mtimeMs : null, installerExitedAt, dir });
  }, waitAfterMs));
}

test('relaunch guard (executed): installer still running -> guard waits, relaunches only after it exits', winOnly, async () => {
  const r = await runGuard({ installerSec: 8, waitAfterMs: 16000 });
  assert.equal(r.relaunched, true, 'guard never relaunched');
  assert.ok(r.installerExitedAt, 'fake installer never exited');
  assert.ok(r.relaunchedAt > r.installerExitedAt, `relaunched ${r.installerExitedAt - r.relaunchedAt}ms BEFORE the installer exited`);
});

test('relaunch guard (executed): installer already gone, marker present -> relaunches', winOnly, async () => {
  const r = await runGuard({ installerSec: 0, spawnInstaller: false, waitAfterMs: 8000 });
  assert.equal(r.relaunched, true);
});

test('relaunch guard (executed): marker consumed by a new instance -> never relaunches', winOnly, async () => {
  const r = await runGuard({ installerSec: 6, dropMarkerAfterMs: 2000, waitAfterMs: 12000 });
  assert.equal(r.relaunched, false);
});
