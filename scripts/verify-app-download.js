import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { apkUrl, apkSha256 } from '../src/lib/androidRelease.js';
import { releases } from '../src/lib/appReleases.js';

/** Run with the local web-design-preview.mjs fixture and a fresh Playwright page. */
export default async function verifyAppDownload(page) {
  const base = 'http://127.0.0.1:5192';
  const name = apkUrl.split('/').at(-1);
  const link = page.getByRole('link', { name: /Get the app.*Android/i });
  const verify = async (where) => {
    if (await link.count() !== 1 || !await link.isVisible()) throw Error(`Missing or duplicate download on ${where}`);
    const url = page.url();
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
    if (await link.getAttribute('href') !== apkUrl || download.suggestedFilename() !== name) {
      throw Error(`Unexpected download on ${where}`);
    }
    const bytes = await readFile(await download.path());
    if (createHash('sha256').update(bytes).digest('hex') !== apkSha256 || page.url() !== url) throw Error(`Not a direct APK download on ${where}`);
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw Error(`Overflow on ${where}`);
    return { where, bytes: bytes.length };
  };
  const results = [];
  await page.addInitScript(() => {
    const ua = location.search === '?unsupported' ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' : 'Mozilla/5.0 (Linux; Android 14)';
    Object.defineProperty(navigator, 'userAgent', { value: ua });
    Object.defineProperty(navigator, 'userAgentData', { value: undefined });
  });
  await page.setViewportSize({width: 390, height: 844});
  for (const path of ['/', '/home/main-branch']) {
    await page.goto(base + path + '?unsupported');
    const chooser = page.getByRole('button', {name: 'Get the app', exact: true});
    await chooser.click();
    const dialog = page.getByRole('dialog', {name: 'Get the app'});
    const android = dialog.getByRole('link', {name: /Android/});
    if (await android.getAttribute('href') !== apkUrl) throw Error('Android alternative missing');
    const urls = await dialog.getByRole('link').evaluateAll(links => links.map(el => el.href));
    const expected = Object.values(releases).filter(asset => asset?.verified === true).map(asset => asset.url);
    if (urls.sort().join() !== expected.sort().join()) throw Error('Unexpected download choices');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    if (!await chooser.evaluate(el => document.activeElement === el)) throw Error('Lost focus after closing downloads');
    results.push({where:`manual selection ${path}`});
  }
  await page.goto(base + '/');
  await page.getByRole('button', {name: 'Continue with Google'}).waitFor();
  results.push(await verify('Google sign-in'));
  await page.getByRole('button', {name: 'Sign in with email and password'}).click();
  await page.getByLabel('Email', {exact:true}).fill('owner@example.test');
  results.push(await verify('email sign-in'));
  await page.getByRole('button', {name: 'Create an account'}).click();
  results.push(await verify('registration'));
  if (await page.getByLabel('Email', {exact:true}).inputValue() !== 'owner@example.test') throw Error('Lost the email');
  await page.goto(base + '/home/main-branch');
  await page.getByRole('heading', {name:'Dashboard', exact:true}).waitFor();
  for (const width of [320,390,901,1280]) {
    await page.setViewportSize({width, height: 844});
    if (!await link.evaluate(el => !!el.closest('header'))) throw Error('Download missing from header');
    results.push(await verify(`dashboard at ${width}px`));
  }
  for (const [platform, userAgent] of Object.entries({
    linux: 'Mozilla/5.0 (X11; Ubuntu 24.04; Linux x86_64)',
    windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  })) {
    const asset = releases[platform];
    if (!asset) continue;
    const desktop = await page.context().newPage();
    try {
      await desktop.addInitScript(ua => {
        Object.defineProperty(navigator, 'userAgent', { value: ua });
        Object.defineProperty(navigator, 'userAgentData', { value: undefined });
      }, userAgent);
      await desktop.setViewportSize({width: 1280, height: 800});
      const direct = desktop.getByRole('link', { name: /Get the app for (Windows|Ubuntu)/ });
      const check = async where => {
        await direct.waitFor({ state: 'visible' });
        if (await direct.getAttribute('href') !== asset.url) throw Error(`Wrong ${platform} link on ${where}`);
        results.push({where: `${platform} ${where}`});
      };
      await desktop.goto(base + '/');
      await check('sign-in');
      await desktop.getByRole('button', {name: 'Sign in with email and password'}).click();
      await desktop.getByRole('button', {name: 'Create an account'}).click();
      await check('registration');
      await desktop.goto(base + '/home/main-branch');
      await check('dashboard');
      if (!await direct.evaluate(el => !!el.closest('header'))) throw Error('Desktop link outside header');
      const [file] = await Promise.all([desktop.waitForEvent('download', {timeout: 120000}), direct.click()]);
      if (file.suggestedFilename() !== asset.url.split('/').at(-1) ||
          createHash('sha256').update(await readFile(await file.path())).digest('hex') !== asset.sha256) {
        throw Error(`Unexpected ${platform} installer`);
      }
      await file.delete();
    } finally {
      await desktop.close();
    }
  }
  await page.addInitScript(() => { window.AndroidKiosk = {}; });
  for (const path of ['/', '/home/main-branch']) {
    await page.goto(base + path);
    await page.getByRole('heading', {level:1}).first().waitFor();
    if (await page.locator('.app-download').count()) throw Error('Download offered inside the Android app');
  }
  return results;
};
