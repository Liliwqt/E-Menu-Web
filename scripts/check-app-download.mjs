import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isVerified, releases } from '../src/lib/appReleases.js';

export async function checkAppDownloads(build, catalog, download = fetch) {
  if (Object.keys(build).some(file => /\.(apk|msi|deb|exe)$/i.test(file))) {
    throw Error('Keep installers out of Firebase Hosting.');
  }
  if (!catalog.android) throw Error('Missing Android release.');
  const enabled = Object.entries(catalog).filter(([, asset]) => asset !== null);
  const scripts = Object.values(build).join('\n');
  for (const [platform, asset] of enabled) {
    if (!isVerified(platform, asset)) throw Error(`Invalid or unverified ${platform} release.`);
    if (!scripts.includes(asset.url) || !scripts.includes(asset.sha256)) {
      throw Error(`Rebuild the portal with the current ${platform} release.`);
    }
  }
  const links = scripts.match(/https:\/\/github\.com\/Liliwqt\/E-Menu\/releases\/download\/[^\s'"`]+/g) ?? [];
  if (links.some(url => !enabled.some(([, asset]) => asset.url === url))) {
    throw Error('Unlisted release link in the portal build.');
  }
  for (const [platform, asset] of enabled) {
    const response = await download(asset.url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok || !/^attachment\b/i.test(response.headers.get('content-disposition') || '')) {
      throw Error(`Expected a public ${platform} attachment, received HTTP ${response.status}.`);
    }
    const digest = createHash('sha256');
    for await (const chunk of response.body) digest.update(chunk);
    if (digest.digest('hex') !== asset.sha256) throw Error(`${platform} release SHA-256 mismatch.`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = readdirSync('dist', { recursive: true });
  const build = Object.fromEntries(files.map(file => [file, file.endsWith('.js') ? readFileSync(`dist/${file}`, 'utf8') : '']));
  await checkAppDownloads(build, releases);
  console.log('Verified all public E-Menu downloads against their release pins.');
}
