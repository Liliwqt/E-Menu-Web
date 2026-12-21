import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { checkAppDownloads } from './check-app-download.mjs';

const pin = filename => ({
  verified: true,
  url: `https://github.com/Liliwqt/E-Menu/releases/download/v1.2.0/E-Menu-1.2.0${filename}`,
  sha256: createHash('sha256').update(filename).digest('hex'),
});
const catalog = { android: pin('.apk'), windows: pin('-windows-x64.msi'), linux: pin('-linux-amd64.deb') };
const build = { 'assets/main.js': JSON.stringify(catalog) };
const attachment = body => new Response(body, { headers: { 'Content-Disposition': 'attachment' } });
const download = async url => attachment(url.split('E-Menu-1.2.0')[1]);

test('predeploy checks the actual attachment bytes on every platform', async () => {
  await checkAppDownloads(build, catalog, download);
  for (const asset of Object.values(catalog)) {
    const replaced = url => url === asset.url ? attachment('replaced') : download(url);
    await assert.rejects(checkAppDownloads(build, catalog, replaced), /SHA-256/);
  }
});

test('predeploy rejects missing, extra, stale, and unverified pins', async () => {
  const androidOnly = { android: catalog.android, linux: null, windows: null };
  await checkAppDownloads({ 'main.js': JSON.stringify(androidOnly) }, androidOnly, download);
  await assert.rejects(checkAppDownloads(build, androidOnly, download), /unlisted/i);
  await assert.rejects(checkAppDownloads({}, catalog, download), /rebuild/i);
  await assert.rejects(checkAppDownloads({ 'main.js': Object.values(catalog).map(o => o.url).join(' ') }, catalog, download), /rebuild/i);
  await assert.rejects(checkAppDownloads(build, { ...catalog, android: null }, download), /android/i);
  await assert.rejects(checkAppDownloads(build, { ...catalog, linux: { ...catalog.linux, verified: false } }, download), /linux/i);
});

test('predeploy blocks local installers and non-attachment responses', async () => {
  for (const name of ['a.apk', 'downloads/file.MSI', 'asset.deb', 'windows.exe']) {
    await assert.rejects(checkAppDownloads({ ...build, [name]: '' }, catalog, download), /hosting/i);
  }
  await assert.rejects(checkAppDownloads(build, catalog, async () => new Response('sign in')), /attachment/);
});
