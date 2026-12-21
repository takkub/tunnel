#!/usr/bin/env node
// Fails (exit 1) when a published GitHub release is missing assets the desktop
// auto-updater / installers need. v1.1.23 shipped without
// tunnel-1.1.23-win-x64.exe.blockmap and the release job was still green.
// Usage: node scripts/verify-release-assets.js vX.Y.Z[-pre]   (needs `gh` + GH_TOKEN/GH_REPO in CI)
'use strict';
const { execFileSync } = require('child_process');

// electron-builder names the update feed after the prerelease part of the version
// (1.2.0-rc.1 -> rc.yml / rc-mac.yml, 1.2.0 -> latest.yml / latest-mac.yml).
function channelOf(version) {
  const pre = version.split('-')[1];
  return pre ? pre.split('.')[0] : 'latest';
}

// name patterns for a version; `required` fails the job, `advisory` only warns
function expectedAssets(version) {
  const channel = channelOf(version);
  return {
    required: [
      `${channel}.yml`,
      `${channel}-mac.yml`,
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
  // the workflow triggers on `v*`, so prerelease tags (v1.2.0-rc.1) reach this check too
  if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/.test(tag || '')) {
    console.error('usage: verify-release-assets.js vX.Y.Z[-prerelease]');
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
module.exports = { expectedAssets, checkAssets, channelOf };
