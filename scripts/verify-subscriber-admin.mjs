/** Run against a fresh local admin_browser_server and RTDB emulator only. */
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const authSource = `import React, {createContext, useContext, useState} from 'react';
const Context = createContext(null);
export function AuthProvider({children}) {
  const [uid, setUid] = useState(null);
  window.switchAccount = token => {
    window.token = token;
    window.uid = token === 'old' ? 'admin' : token;
    setUid(window.uid);
  };
  return <Context.Provider value={{user: uid && {uid, email:uid+'@example.test',provider:'password'},
    isAuthenticated:!!uid, workspaceLoaded:true, initialLoading:false, can:()=>false,
    loginWithGoogle:()=>window.switchAccount('owner'), logout:()=>window.switchAccount(null)}}>{children}</Context.Provider>;
}
export const useAuth=()=>useContext(Context);`;
const env = {
  VITE_API_BASE_URL: 'http://127.0.0.1:8013', VITE_FIREBASE_API_KEY: 'fake',
  VITE_FIREBASE_PROJECT_ID: 'demo-menu-kiosk', VITE_FIREBASE_DATABASE_URL: 'https://demo-menu-kiosk.firebaseio.com',
  VITE_FIREBASE_AUTH_DOMAIN: 'demo-menu-kiosk.firebaseapp.com', VITE_FIREBASE_APP_ID: 'demo-app',
};
const server = await createServer({ configFile: false, root: process.cwd(),
  server: { host: '127.0.0.1', port: 5193, strictPort: true },
  define: Object.fromEntries(Object.entries(env).map(([k, v]) => [`import.meta.env.${k}`, JSON.stringify(v)])),
  plugins: [{ name: 'local-identities', enforce: 'pre', transform(code, id) {
    if (id.endsWith('/src/context/AuthContext.jsx')) return authSource;
    if (id.endsWith('/src/lib/firebase.js')) return code.replace('export const auth = getAuth(firebaseApp);',
      'export const auth = {get currentUser(){return window.uid ? {uid:window.uid,getIdToken:async()=>window.token}:null;}};');
    if (id.endsWith('/src/lib/lifecycleApi.js')) return code.replace('export async function reauthenticateBusinessExport(password, provider) {',
      `export async function reauthenticateBusinessExport(password, provider) { if (password !== 'mock') throw Error(); window.token='admin'; return;`);
  } }, react()],
});
await server.listen();
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH || '/snap/brave/current/opt/brave.com/brave/brave',
    headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = [], writes = [];
  page.on('pageerror', err => { errors.push(err.message); console.error(err.message); });
  await page.route('**/*', route => {
    const req = route.request();
    if (new URL(req.url()).hostname !== '127.0.0.1') return route.abort();
    if (req.method() === 'POST') writes.push(req.postDataJSON());
    return route.continue();
  });
  const button = name => page.getByRole('button', { name });
  const visible = text => page.getByText(text, { exact: true }).first().waitFor();
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.goto('http://127.0.0.1:5193/admin');
  await button('Continue with Google').click();
  await visible('This account doesn’t have administrator access.');
  assert.equal(await page.getByText('Coffee Shop').count(), 0);
  await page.evaluate(() => window.switchAccount('old'));
  await page.getByLabel(/Password for/).fill('mock');
  await button('Confirm identity').click();
  await visible('Subscribers');
  await visible('₱2,500');
  await fits();
  await button(/^Active 2/).click();
  await page.getByRole('searchbox').fill('gate');
  assert.equal(await page.locator('tbody tr').count(), 1);
  await button(/Verify payment for Coffee Shop, Gate/).click();
  await page.getByRole('combobox', { name: 'Plan' }).selectOption('premium');
  await page.getByLabel(/Amount received/).fill('1750');
  await page.getByLabel('Payment reference').fill('demo-receipt');
  await page.getByLabel('Verification evidence').fill('Checked synthetic transfer');
  await button('Review payment').click();
  await page.getByText(/No credit or refund/).waitFor();
  assert.equal(writes.length, 0);
  await button('Confirm payment').click();
  await visible('Payment verified for Coffee Shop, Gate.');
  await visible('₱3,500');
  await page.getByRole('searchbox').fill('');
  await page.setViewportSize({ width: 320, height: 700 });
  await page.getByRole('combobox', { name: 'Status' }).selectOption('trialing');
  await fits();
  await button(/Extend trial for Coffee Shop, Counter/).click();
  await page.getByLabel(/Days to add/).fill('5');
  await page.getByLabel('Reason').fill('Extra test time');
  await button('Review extension').click();
  await fits();
  assert.equal(writes.length, 1);
  await button('Confirm extension').click();
  await visible('Trial extended for Coffee Shop, Counter.');
  await button('Activity history').click();
  await visible('Trial extended');
  await visible('Payment verified');
  await fits();
  assert.deepEqual(writes.map(w => [w.action, w.confirmed]), [['payment', true], ['extendTrial', true]]);
  await page.evaluate(() => { const now = Date.now(); Date.now = () => now + 301000; window.dispatchEvent(new Event('pageshow')); });
  await button('Confirm identity').waitFor();
  assert.equal(await page.getByText('Coffee Shop').count(), 0);
  await page.evaluate(() => { Date.now = () => new Date().getTime(); });
  await page.getByLabel(/Password for/).fill('mock');
  await button('Confirm identity').click();
  await visible('Subscribers');
  await button('Refresh').click();
  await button('Sign out').click();
  await button('Continue with Google').waitFor();
  assert.equal(writes.length, 2);
  assert.deepEqual(errors, []);
  console.log('PASS: sign-in, owner denial, reauthentication, desktop filters, payment review, MRR, mobile trial review, history, expiry, sign-out');
} finally {
  await browser?.close();
  await server.close();
}
