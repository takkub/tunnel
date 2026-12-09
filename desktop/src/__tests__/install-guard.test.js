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
} = require('../install-guard');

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
