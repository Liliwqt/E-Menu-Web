import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { hosting } = JSON.parse(readFileSync(new URL('../../firebase.json', import.meta.url)));
const headers = source => Object.fromEntries(hosting.headers.find(rule => rule.source === source)
  .headers.map(({ key, value }) => [key.toLowerCase(), value]));

test('Hosting blocks framing, base changes, plugins and unnecessary browser permissions', () => {
  const all = headers('**');
  const directives = all['content-security-policy']?.split(';').map(rule => rule.trim());
  for (const rule of ["frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'"]) {
    assert.ok(directives?.includes(rule), rule);
  }
  assert.equal(all['x-frame-options'], 'DENY');
  assert.equal(all['x-content-type-options'], 'nosniff');
  assert.equal(all['referrer-policy'], 'strict-origin-when-cross-origin');
  for (const api of ['camera', 'microphone', 'geolocation']) {
    assert.ok(all['permissions-policy'].split(',').map(v => v.trim()).includes(`${api}=()`));
  }
  assert.equal(all['cache-control'], 'no-cache');
  assert.match(headers('/assets/**')['cache-control'], /immutable/);
  assert.ok(hosting.predeploy.includes('npm run check:public-release'));
});
