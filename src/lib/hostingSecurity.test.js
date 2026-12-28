import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { apkUrl, apkSha256 } from './androidRelease.js';

const { hosting } = JSON.parse(readFileSync(new URL('../../firebase.json', import.meta.url)));
const headers = source => Object.fromEntries(hosting.headers.find(rule => rule.source === source)
  .headers.map(({ key, value }) => [key.toLowerCase(), value]));

test('Hosting verifies a pinned GitHub Android release before deploying', () => {
  assert.match(apkUrl, /^https:\/\/github\.com\/Liliwqt\/E-Menu\/releases\/download\/v[\d.]+\/E-Menu-[\d.]+\.apk$/);
  assert.match(apkSha256, /^[a-f0-9]{64}$/);
  assert.ok(hosting.predeploy.includes('node scripts/check-app-download.mjs'));
});

test('Hosting blocks framing, base changes, plugins and unnecessary browser permissions', () => {
  const all = headers('**');
  const directives = all['content-security-policy']?.split(';').map(rule => rule.trim());
  for (const rule of ["frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'"]) {
    assert.ok(directives?.includes(rule), rule);
  }
  assert.equal(all['x-frame-options'], 'DENY');
  assert.equal(all['x-content-type-options'], 'nosniff');
  assert.equal(all['referrer-policy'], 'strict-origin-when-cross-origin');
  // Dictation is opt-in and may not delegate microphone access to another origin.
  assert.deepEqual(all['permissions-policy'].split(',').map(v => v.trim()).sort(),
    ['camera=()', 'geolocation=()', 'microphone=(self)']);
  assert.equal(all['cache-control'], 'no-cache');
  assert.match(headers('/assets/**')['cache-control'], /immutable/);
  assert.ok(hosting.predeploy.includes('npm run check:public-release'));
});
