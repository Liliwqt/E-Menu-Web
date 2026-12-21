import { apkUrl, apkSha256 } from './androidRelease.js';

// Only add reviewed, published assets here. Null means no download, including in the picker.
export const releases = {
  android: { url: apkUrl, sha256: apkSha256, verified: true },
  linux: { url: 'https://github.com/Liliwqt/E-Menu/releases/download/v1.2.1/E-Menu-1.2.1-linux-amd64.deb', sha256: '01f706f863f8417e21884e47ffe643b964f73f5e5687f954c971d2f7939eb35f', verified: true },
  windows: null,
};

export function isVerified(platform, asset) {
  if (asset?.verified !== true || !/^[a-f0-9]{64}$/.test(asset.sha256) || /^0+$/.test(asset.sha256)) return false;
  const match = /^https:\/\/github\.com\/Liliwqt\/E-Menu\/releases\/download\/v(\d+\.\d+\.\d+)\/E-Menu-([^/]+)$/.exec(asset.url);
  if (!match) return false;
  const [, version, filename] = match;
  switch (platform) {
    case 'android': return filename === `${version}.apk` || filename === `${version.replace(/\.0$/, '')}.apk`;
    case 'windows': return filename === `${version}-windows-x64.msi`;
    case 'linux': return filename === `${version}-linux-amd64.deb`;
    default: return false;
  }
}
