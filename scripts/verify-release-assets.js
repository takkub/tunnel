#!/usr/bin/env node
// Fails (exit 1) when a published GitHub release is missing assets the desktop
// auto-updater / installers need. v1.1.23 shipped without
// tunnel-1.1.23-win-x64.exe.blockmap and the release job was still green.
// Usage: node scripts/verify-release-assets.js vX.Y.Z   (needs `gh` + GH_TOKEN/GH_REPO in CI)
'use strict';
const { execFileSync } = require('child_process');

// name patterns for a version; `required` fails the job, `advisory` only warns
function expectedAssets(version) {
  return {
    required: [
      'latest.yml',
      'latest-mac.yml',
      `tunnel-${version}-win-x64.exe`,
      `tunnel-${version}-win-x64.exe.blockmap`, // electron-updater differential download
      `tunnel-${version}-mac-arm64.dmg`,
      `tunnel-${version}-mac-x64.dmg`,
    ],
    advisory: [`tunnel-${version}-mac-arm64.dmg.blockmap`, `tunnel-${version}-mac-x64.dmg.blockmap`],
  };
}

function checkAssets(version, assetNames) {
  const exp = expectedAssets(version);
  const have = new Set(assetNames);
  return {
    missing: exp.required.filter(n => !have.has(n)),
    missingAdvisory: exp.advisory.filter(n => !have.has(n)),
  };
}

function main(tag) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag || '')) {
    console.error('usage: verify-release-assets.js vX.Y.Z');
    return 2;
  }
  const out = execFileSync('gh', ['release', 'view', tag, '--json', 'assets,isDraft'], { encoding: 'utf8' });
  const rel = JSON.parse(out);
  const { missing, missingAdvisory } = checkAssets(tag.slice(1), rel.assets.map(a => a.name));
  for (const n of missingAdvisory) console.log(`::warning::release ${tag} has no ${n}`);
  if (missing.length) {
    for (const n of missing) console.log(`::error::release ${tag} is missing required asset ${n}`);
    return 1;
  }
  console.log(`release ${tag}: all ${expectedAssets(tag.slice(1)).required.length} required assets present`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv[2]));
module.exports = { expectedAssets, checkAssets };
