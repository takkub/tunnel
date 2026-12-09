'use strict';
// Guard for security iron rule A2: no floating image tags anywhere images are
// referenced, and the hand-written files agree with scripts/runtime.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const IMAGES = require('../runtime').IMAGES;

const ROOT = path.resolve(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

test('every pinned image has a full version tag', () => {
  for (const [k, v] of Object.entries(IMAGES)) {
    assert.match(v, /:\d+(\.\d+)+(-alpine)?$/, `${k} must be pinned to a specific version, got ${v}`);
  }
});

test('no script references a floating image tag', () => {
  const dir = path.join(ROOT, 'scripts');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    const src = read('scripts', f);
    assert.doesNotMatch(src, /cloudflare\/cloudflared:latest|\bnginx:alpine\b|\bnode:alpine\b/, `${f} has a floating image tag`);
  }
});

test('nginx/docker-compose.yml and web/Dockerfile match the pins', () => {
  assert.ok(read('nginx', 'docker-compose.yml').includes(`image: ${IMAGES.NGINX}`));
  assert.ok(read('web', 'Dockerfile').startsWith(`FROM ${IMAGES.NODE}`));
});
