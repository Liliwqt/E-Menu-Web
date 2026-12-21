import { isVerified, releases } from './appReleases.js';

const labels = {
  android: 'Android 9+ · APK',
  windows: 'Windows 10/11 x64 · MSI',
  linux: 'Ubuntu 24.04 amd64 · DEB',
};

async function detectPlatform({ userAgent: ua = '', userAgentData: hints }, catalog) {
  const os = hints?.platform?.toLowerCase();
  if (/Windows Phone|CrOS|iPhone|iPad|Macintosh/i.test(ua)) return null;
  if (/\bAndroid\b/i.test(ua)) {
    const version = Number(ua.match(/\bAndroid (\d+)/i)?.[1]);
    return (!os || os === 'android') && version >= 9 ? 'android' : null;
  }

  // Generic Linux UAs don't establish package compatibility. Never guess a distro.
  const windows = /Windows NT (10|11)\.0\b/i.test(ua);
  const ubuntu = /\bLinux\b/i.test(ua) && /\bUbuntu[ /]24\.04\b/i.test(ua);
  const platform = windows ? 'windows' : ubuntu ? 'linux' : null;
  if (!catalog[platform] || (os && os !== platform) || /\b(arm\w*|aarch64|i[3-6]86|WOW64)\b/i.test(ua)) return null;

  if (hints?.getHighEntropyValues) {
    try {
      const { architecture, bitness } = await hints.getHighEntropyValues(['architecture', 'bitness']);
      return architecture === 'x86' && bitness === '64' ? platform : null;
    } catch {
      return null; // A denied hint must not silently override the user's choice.
    }
  }
  return /\b(x64|x86_64|amd64)\b/i.test(ua) ? platform : null;
}

export async function selectDownloads(browser, catalog = releases) {
  const options = Object.keys(labels)
    .filter(key => isVerified(key, catalog[key]))
    .map(key => ({ platform: key, label: labels[key], url: catalog[key].url }));
  const platform = await detectPlatform(browser, catalog);
  return { direct: options.find(option => option.platform === platform) ?? null, options };
}
