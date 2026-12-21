import test from 'node:test';
import assert from 'node:assert/strict';
import { selectDownloads } from './appDownloads.js';
import { apkUrl } from './androidRelease.js';
import { releases } from './appReleases.js';

const windows = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:137.0) Gecko/20100101 Firefox/137.0' };

test('Windows without a released MSI offers the APK only as an explicit choice', async () => {
  const { direct, options } = await selectDownloads(windows, { android: releases.android });
  assert.equal(direct, null);
  assert.deepEqual(options.map(o => o.url), [apkUrl]);
});

test('Android 9+ browsers get the APK in one click, including Linux-based UAs', async () => {
  const { direct } = await selectDownloads({ userAgent: 'Mozilla/5.0 (Linux; Android 9; tablet)' });
  assert.equal(direct?.url, apkUrl);
  for (const userAgent of ['Linux; Android 8.1', 'Android', 'Windows Phone 10.0; Android 10.0', 'iPhone', 'Macintosh', '']) {
    assert.equal((await selectDownloads({ userAgent })).direct, null, userAgent);
  }
});

const root = 'https://github.com/Liliwqt/E-Menu/releases/download/v1.2.0/';
const desktop = {
  windows: { url: root + 'E-Menu-1.2.0-windows-x64.msi', sha256: 'a'.repeat(64), verified: true },
  linux: { url: root + 'E-Menu-1.2.0-linux-amd64.deb', sha256: 'b'.repeat(64), verified: true },
};

test('with reviewed releases, only Windows 10/11 x64 gets a direct MSI; alternatives stay accessible', async () => {
  const { direct, options } = await selectDownloads(windows, desktop);
  assert.equal(direct?.url, desktop.windows.url);
  assert.ok(options.some(o => o.url === desktop.linux.url));
  for (const userAgent of ['Windows NT 10.0', 'Windows NT 10.0; ARM64', 'Windows NT 6.1; Win64; x64', 'Windows NT 10.0; WOW64']) {
    assert.equal((await selectDownloads({ userAgent }, desktop)).direct, null, userAgent);
  }
});

test('only identified Ubuntu 24.04 amd64 gets a direct DEB; ambiguous Linux versions require selection', async () => {
  for (const userAgent of ['X11; Ubuntu 24.04; Linux x86_64', 'X11; Linux amd64; Ubuntu/24.04.4']) {
    const { direct } = await selectDownloads({ userAgent }, desktop);
    assert.equal(direct?.url, desktop.linux.url, userAgent);
    assert.equal(direct.label, 'Ubuntu 24.04 amd64 · DEB');
  }
  for (const userAgent of ['X11; Linux x86_64', 'X11; Ubuntu; Linux x86_64', 'X11; Ubuntu 22.04; Linux x86_64',
    'Debian; Linux amd64', 'Linux x86_64; Fedora', 'Ubuntu 24.04; Linux aarch64', 'Ubuntu 24.04; Linux i686', 'CrOS x86_64']) {
    const { direct, options } = await selectDownloads({ userAgent }, desktop);
    assert.equal(direct, null, userAgent);
    assert.ok(options.some(o => o.url === desktop.linux.url));
  }
});

test('client hints resolve reduced Windows UAs and veto mismatched or unknown architecture', async () => {
  const hints = (architecture, bitness) => ({ platform: 'Windows', getHighEntropyValues: async () => ({ architecture, bitness }) });
  for (const userAgentData of [hints('arm', '64'), hints('x86', '32'), hints('', ''), { platform: 'macOS' },
    { platform: 'Windows', getHighEntropyValues: async () => { throw Error('denied'); } }]) {
    assert.equal((await selectDownloads({ ...windows, userAgentData }, desktop)).direct, null);
  }
  const reduced = { userAgent: 'Windows NT 10.0', userAgentData: hints('x86', '64') };
  assert.equal((await selectDownloads(reduced, desktop)).direct?.url, desktop.windows.url);
});

test('unreviewed, malformed, cross-platform and unpinned releases are never options', async () => {
  for (const invalid of [
    { verified: false }, { verified: 'true' }, { sha256: 'pending' }, { sha256: '0'.repeat(64) },
    { url: desktop.linux.url }, { url: desktop.windows.url + '?redirect' },
    { url: desktop.windows.url.replace('github.com', 'mirror.invalid') },
    { url: desktop.windows.url.replace('x64', 'arm64') },
    { url: desktop.windows.url.replace('v1.2.0', 'latest') },
  ]) {
    const catalog = { windows: { ...desktop.windows, ...invalid }, mac: desktop.linux };
    assert.deepEqual(await selectDownloads(windows, catalog), { direct: null, options: [] });
  }
});
