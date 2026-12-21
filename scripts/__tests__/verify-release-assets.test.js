'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkAssets } = require('../verify-release-assets');

// The asset list of the real v1.1.23 release (win blockmap lost to a draft-release race).
const V1123 = ['latest-mac.yml', 'latest.yml', 'tunnel-1.1.23-mac-arm64.dmg', 'tunnel-1.1.23-mac-arm64.dmg.blockmap', 'tunnel-1.1.23-mac-x64.dmg', 'tunnel-1.1.23-win-x64.exe'];

test('checkAssets: flags the missing Windows blockmap of v1.1.23', () => {
  const r = checkAssets('1.1.23', V1123);
  assert.deepEqual(r.missing, ['tunnel-1.1.23-win-x64.exe.blockmap']);
  assert.deepEqual(r.missingAdvisory, ['tunnel-1.1.23-mac-x64.dmg.blockmap']);
});

test('checkAssets: complete release passes', () => {
  const r = checkAssets('1.1.23', [...V1123, 'tunnel-1.1.23-win-x64.exe.blockmap', 'tunnel-1.1.23-mac-x64.dmg.blockmap']);
  assert.deepEqual(r, { missing: [], missingAdvisory: [] });
});
