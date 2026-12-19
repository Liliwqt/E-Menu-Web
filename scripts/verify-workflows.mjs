/** Isolated UI verification. Requires the demo-menu-kiosk database emulator on
 * 127.0.0.1:9000, the stock_browser_server.py fixture on 127.0.0.1:8842,
 * and PLAYWRIGHT_MODULE pointing to an installed playwright module.
 * Runs actual routes/pages/providers/APIs with a test AuthContext and emulator
 * identities; never signs in to or writes production. No native WebView claim.
 */
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'vite';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.UX_ARTIFACTS || '/tmp/e-menu-ux';
await mkdir(out, { recursive: true });
const company = 'company-ux';
const branch = 'branch-ux-main';
const second = 'branch-ux-second';
const root = `http://127.0.0.1:9000`;
const api = async (path = '', method = 'GET', body) => {
  const response = await fetch(`${root}/${path}.json?ns=demo-menu-kiosk`, { method, headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.ok(response.ok, `${method} emulator ${path}: ${response.status}`);
  return response.json();
};
const roles = ['owner', 'manager', 'staff'];
const users = Object.fromEntries(roles.map(role => [role, { uid: role, role, companyRole: role, companyId: company, email: `${role}@example.test`, branchIds: { [branch]: true } }]));
const membership = Object.fromEntries(roles.map(role => [role, { uid: role, role }]));
function fixture(id, name) {
  return {
    branchProfile: { branchId: id, branchName: name, companyId: company, ownerUid: 'owner', managerUid: 'manager' },
    users: membership,
    categories: { Drinks: { coffee: { name: 'Coffee', price: 100, available: true }, tea: { name: 'Tea', price: 80, available: false, manualUnavailable: true } } },
    inventory: { Drinks: { coffee: { sizes: { Medium: { stock: 18, currentStock: 18 } } }, tea: { sizes: { Medium: { stock: 3, currentStock: 3 } } } } },
    logs: { '123E4567': { orderNumber: '123E4567', customerName: 'Alex', timestamp: new Date(2026, 8, 20, 12).getTime(), total: 100, orderSource: 'android_kiosk', inventoryDeducted: true, items: [{ name: 'Coffee', price: 100, quantity: 1, subtotal: 100 }] }, '234E5678': { orderNumber: '234E5678', customerName: 'Sam', timestamp: new Date(2026, 8, 19, 12).getTime(), total: 80, orderSource: 'android_kiosk', inventoryDeducted: true, items: [{ name: 'Tea', price: 80, quantity: 1, subtotal: 80 }] } },
    analytics: { summary: { totalOrders: 2, totalRevenue: 180 } },
  };
}
const rules = await readFile('database.rules.json', 'utf8');
const rulesResponse = await fetch(`${root}/.settings/rules.json?ns=demo-menu-kiosk`, {method:'PUT', headers:{Authorization:'Bearer owner'},body:rules});
assert.ok(rulesResponse.ok, 'Install current rules in isolated namespace');
const secondFixture = fixture(second, 'Second');
secondFixture.categories = {Food:{toast:{name:'Toast',price:50,available:true}}};
secondFixture.inventory = {Food:{toast:{sizes:{Medium:{stock:20}}}}};
await api('', 'PUT', {billingEntitlements:{[company]:{[branch]:{companyId:company,branchId:branch,ownerUid:'owner',plan:'basic',subscriptionStatus:'active',periodStartAt:Date.now(),periodEndAt:Date.now()+86400000},[second]:{companyId:company,branchId:second,ownerUid:'owner',plan:'basic',subscriptionStatus:'active',periodStartAt:Date.now(),periodEndAt:Date.now()+86400000}}},[company]:{
 companyProfile:{companyId:company,companyName:'UX Cafe',ownerUids:{owner:true}},
 users, branches:{[branch]:fixture(branch,'Main'),[second]:secondFixture},
}});

const baseline = await api(`${company}/branches/${branch}`);
const authSource = `import React, { createContext, useContext, useState } from 'react';
import { can as allowed } from '../lib/permissions';
const Context = createContext(null);
export function AuthProvider({children}) {
 const [role, setRole] = useState(window.__uxRole === undefined ? 'staff' : window.__uxRole);
 window.__uxSetRole = setRole;
 const workspace = {companyId:'${company}',companyName:'UX Cafe',branchId:'${branch}',branchName:'Main',onboardingComplete:true,branches:{'${branch}':{branchId:'${branch}',name:'Main'},'${second}':{branchId:'${second}',name:'Second'}}};
 return <Context.Provider value={{user:role ? {uid:role,email:role+'@example.test'} : null,workspace,workspaceLoaded:true,workspaceStatus:'ready',initialLoading:false,isAuthenticated:!!role,role,can:(cap)=>allowed(role,cap),nickname:role,isOwner:role==='owner',isManager:role==='manager',isStaff:role==='staff',setWorkspaceFromProps:()=>{},logout:()=>setRole(null)}}>{children}</Context.Provider>;
}
export const useAuth=()=>useContext(Context);`;
const server = await createServer({
  configFile: false, root: process.cwd(), server: { host: '127.0.0.1', port: 5188, strictPort: true },
  plugins: [
    { name: 'isolated-workflow-fixture', enforce: 'pre', transform(code, id) {
      if (id.endsWith('/src/context/AuthContext.jsx')) return authSource;
      if (id.endsWith('/src/lib/backendFetch.js')) return code.replace('auth.currentUser?.getIdToken()', 'Promise.resolve(window.__uxRole)');
    if (id.endsWith('/src/lib/lifecycleApi.js')) return code.replace(/export async function reauthenticateLifecycle[\s\S]*?(?=export const recordBranchActivity)/, 'export async function reauthenticateLifecycle(password) { if (password !== "fixture-password") throw new Error("Incorrect password"); }\n');
      if (id.endsWith('/src/lib/menuApi.js')) return code.replace(
        'export function onCategoriesChange(branchId, callback, onError) {',
        'export function onCategoriesChange(branchId, callback, onError) { const originalCallback = callback; const delay = window.__uxDelay || 0; callback = (...args) => setTimeout(() => originalCallback(...args), delay);'
      );
      if (id.endsWith('/src/lib/firebase.js')) return code
        .replace("import { getDatabase }", "import { getDatabase, connectDatabaseEmulator }")
        .replace('export const database = getDatabase(firebaseApp);', `export const database = getDatabase(firebaseApp); connectDatabaseEmulator(database, '127.0.0.1', 9000, { mockUserToken: {sub:window.__uxRole || 'staff', user_id:window.__uxRole || 'staff'} });`)
        .replace('const token = await auth.currentUser?.getIdToken();', 'const token = await Promise.resolve(window.__uxToken);')
        // The loopback FastAPI fixture accepts roles independently of emulator authentication.
        .replace('getToken: () => auth.currentUser?.getIdToken()', 'getToken: () => Promise.resolve(window.__uxRole)')
        .replace('const rtdb = databaseURL ? new URL(databaseURL) : null;', 'const rtdb = new URL("http://127.0.0.1:9000/");')
        .replace('url.startsWith(databaseURL)', 'url.startsWith("http://127.0.0.1:9000/")')
        .replace('`${databaseURL}/${encoded}.json`', '`http://127.0.0.1:9000/${encoded}.json?ns=demo-menu-kiosk`');
    } },
    (await import('@vitejs/plugin-react')).default(),
  ],
  define: Object.fromEntries(Object.entries({ VITE_API_BASE_URL: 'http://127.0.0.1:8842', VITE_FIREBASE_API_KEY: 'fake-api-key', VITE_FIREBASE_PROJECT_ID: 'demo-menu-kiosk', VITE_FIREBASE_DATABASE_URL: 'https://demo-menu-kiosk.firebaseio.com', VITE_FIREBASE_AUTH_DOMAIN: 'demo-menu-kiosk.firebaseapp.com', VITE_FIREBASE_APP_ID: 'demo-app' }).map(([k,v])=>[`import.meta.env.${k}`,JSON.stringify(v)])),
});
await server.listen();
let browser;
const pageErrors = [];
try {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH || '/snap/brave/current/opt/brave.com/brave/brave', headless: true, args: ['--no-sandbox', '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,LocalNetworkAccessChecksWebTransport'] });
  const publicContext = await browser.newContext();
  await publicContext.addInitScript(() => { window.__uxRole = null; });
  await publicContext.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const publicPage = await publicContext.newPage();
  publicPage.on('pageerror', error => pageErrors.push(`public: ${error.message}`));
  for (const path of ['about', 'pricing', 'contact', 'terms', 'privacy', 'refund-policy']) {
    await publicPage.goto(`http://127.0.0.1:5188/${path}`);
    await publicPage.getByRole('heading', { level: 1 }).waitFor();
    await publicPage.getByRole('status').filter({ hasText: 'Draft for review' }).waitFor();
    if (path === 'contact') {
      await publicPage.getByText('Monday–Friday, 8:00 AM–9:00 PM Philippine time (Asia/Manila)', { exact: true }).waitFor();
      assert.equal(await publicPage.getByRole('link', { name: 'touch.support1@gmail.com' }).getAttribute('href'), 'mailto:touch.support1@gmail.com');
    }
    for (const width of [390, 768, 1280]) {
      await publicPage.setViewportSize({ width, height: 900 });
      for (const theme of ['light', 'dark']) {
        await publicPage.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
        assert.ok(await publicPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${path} overflow ${width}/${theme}`);
        await publicPage.screenshot({ path: `${out}/public-${path}-${width}-${theme}.png`, fullPage: true });
      }
    }
  }
  await publicContext.close();
  console.log('PASS public: anonymous draft pages, contact/hours, responsive light/dark themes');
  for (const role of roles) {
    const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 900 } });
    const payload = { iss: 'https://securetoken.google.com/demo-menu-kiosk', aud: 'demo-menu-kiosk', iat: 0, exp: 4102444800, auth_time: 0, sub: role, user_id: role, firebase: { sign_in_provider: 'custom', identities: {} } };
    const token = `${Buffer.from(JSON.stringify({alg:'none',typ:'JWT'})).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.`;
    await context.addInitScript(({role,token}) => { window.__uxRole=role; window.__uxToken=token; }, {role,token});
    // This test may only contact local services; Firebase production traffic is refused.
    await context.route('**/*', async route => {
      if (process.env.LIFECYCLE_FIXTURE_URL && new URL(route.request().url()).pathname.startsWith('/api/lifecycle')) {
        const target = process.env.LIFECYCLE_FIXTURE_URL + new URL(route.request().url()).pathname;
        const response = await context.request.fetch(target, {method:route.request().method(),
          data:route.request().postData() || undefined, headers:{'Content-Type':'application/json', Authorization:`Bearer ${role}`}});
        return route.fulfill({response});
      }
      const host = new URL(route.request().url()).hostname;
      return ['127.0.0.1','localhost'].includes(host) ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on('console', msg => { if (msg.type() === 'error') console.log('BROWSER',msg.text()); });
    page.on('pageerror', e => (console.log('PAGE ERROR', e.message),pageErrors.push(`${role}: ${e.message}`)));
    await page.goto('http://127.0.0.1:5188/subscription/main');
    await page.getByRole('heading', { name: 'Subscription', exact: true }).waitFor();
    await page.getByText('Basic plan active', { exact: true }).waitFor();
    const cancellation = page.getByRole('button', { name: 'Cancel branch subscription', exact: true });
    assert.equal(await cancellation.count(), role === 'owner' ? 1 : 0);
    if (role === 'owner') {
      const before = await api(`billingEntitlements/${company}`);
      await cancellation.click();
      await page.getByRole('dialog', { name: 'Cancel subscription', exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Confirm', exact: true }).isDisabled(), true);
      await page.getByRole('button', { name: 'Keep current access', exact: true }).click();
      await page.reload();
      await page.getByText('Basic plan active', { exact: true }).waitFor();
      assert.deepEqual(await api(`billingEntitlements/${company}`), before);
    }
    await page.goto('http://127.0.0.1:5188/menu/main');
    await page.getByRole('button',{name:'Mark Coffee sold out',exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:'Edit Coffee',exact:true}).count(), role === 'staff' ? 0 : 1);
    assert.equal(await page.getByRole('button',{name:'Delete Coffee',exact:true}).count(), role === 'staff' ? 0 : 1);
    await page.getByLabel('Search menu').fill('tea');
    assert.equal(await page.getByRole('button',{name:'Mark Coffee sold out',exact:true}).count(),0);
    await page.getByLabel('Availability',{exact:true}).selectOption('available');
    await page.getByText('No menu items match',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Clear filters',exact:true}).first().click();
    if (role === 'owner') {
      // Use the real portal + authenticated catalog service for structure.
      // Browser stock/category structure writes are denied by the installed rules.
      await page.getByText('Add category',{exact:true}).click();
      await page.getByLabel('New category name').fill('Browser fixture');
      await page.getByRole('button',{name:'Create category',exact:true}).click();
      const created = page.locator('.menu__cat').filter({hasText:'Browser fixture'});
      await created.waitFor();
      await page.getByRole('button',{name:'Add item',exact:true}).click();
      const item = page.getByRole('dialog',{name:'Add menu item'});
      await item.getByLabel('Name *',{exact:true}).fill('Local fixture item');
      await item.getByLabel('Base Price (₱) *',{exact:true}).fill('75');
      await item.getByLabel('Category *',{exact:true}).selectOption('Browser fixture');
      await item.getByRole('button',{name:'Add item',exact:true}).click();
      await item.waitFor({state:'hidden'});
      await page.getByRole('button',{name:'Edit Local fixture item',exact:true}).waitFor();
      const branchPath=company+'/branches/'+branch;
      assert.equal((await api(branchPath+'/inventory/Browser%20fixture/local_fixture_item/sizes/Medium')).stock,1);
      await created.getByRole('button',{name:'Rename',exact:true}).click();
      await created.getByLabel('New name for Browser fixture').fill('Renamed fixture');
      await created.getByRole('button',{name:'Save',exact:true}).click();
      const renamed = page.locator('.menu__cat').filter({hasText:'Renamed fixture'});
      await renamed.waitFor();
      assert.equal(await api(branchPath+'/inventory/Browser%20fixture'),null);
      assert.equal((await api(branchPath+'/inventory/Renamed%20fixture/local_fixture_item/sizes/Medium')).stock,1);
      await renamed.getByRole('button',{name:'Delete Local fixture item',exact:true}).click();
      await page.getByRole('dialog').getByRole('button',{name:'Delete permanently',exact:true}).click();
      await page.getByRole('dialog').waitFor({state:'hidden'});
      assert.equal(await api(branchPath+'/inventory/Renamed%20fixture/local_fixture_item'),null);
      await renamed.getByRole('button',{name:'Delete',exact:true}).click();
      await page.getByRole('dialog').getByRole('button',{name:'Delete permanently',exact:true}).click();
      await page.getByRole('dialog').waitFor({state:'hidden'});
      assert.equal(await api(branchPath+'/categories/Renamed%20fixture'),null);
      assert.equal(Object.keys(await api(branchPath+'/catalogStockOperations')).length,5);
      console.log('PASS owner: server catalog create, stock initialization, rename and delete');
    }
    if (role === 'staff') {
      // Hold a rejected REST write long enough to exercise pending/double clicks.
      let writes=0;
      await page.route('**/categories/Drinks/coffee.json*', async route => {
        if(route.request().method() !== 'PATCH') return route.fallback();
        writes++;
        await new Promise(resolve=>setTimeout(resolve,350));
        await route.fulfill({status:403,contentType:'application/json',body:'{"error":"Permission denied"}'});
      });
      const toggle=page.getByRole('button',{name:'Mark Coffee sold out',exact:true});
      await toggle.evaluate(button=>{button.click();button.click();});
      await page.getByRole('alert').filter({hasText:/permission|denied|failed|403/i}).waitFor();
      assert.equal(writes,1);
      assert.equal((await api(`${company}/branches/${branch}/categories/Drinks/coffee`)).available,true);
      await page.unroute('**/categories/Drinks/coffee.json*');
      await toggle.click();
      await page.getByRole('button',{name:'Mark Coffee available',exact:true}).waitFor();
      assert.equal((await api(`${company}/branches/${branch}/categories/Drinks/coffee`)).manualUnavailable,true);
      await page.reload();
      await page.getByRole('button',{name:'Mark Coffee available',exact:true}).click();
      await page.getByRole('button',{name:'Mark Coffee sold out',exact:true}).waitFor();
    }
    for (const width of [390,768,1280]) {
      await page.setViewportSize({width,height:900});
      for(const theme of ['light','dark']) {
        await page.evaluate(theme=>document.documentElement.setAttribute('data-theme',theme),theme);
        await page.screenshot({path:`${out}/${role}-menu-${width}-${theme}.png`,fullPage:true});
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`${role} menu overflow ${width}`);
      }
    }
    await page.setViewportSize({width:1280,height:900});
    await page.goto('http://127.0.0.1:5188/inventory/main?status=critical');
    await page.getByRole('button',{name:'Adjust stock for Tea Medium',exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:'Adjust stock for Coffee Medium',exact:true}).count(),0);
    await page.getByRole('button',{name:'Clear filters',exact:true}).click();
    const stockButton=page.getByRole('button',{name:'Adjust stock for Coffee Medium',exact:true});
    await stockButton.click();
    await page.getByLabel('Stock quantity').fill('20');
    await page.getByLabel('Note (optional)').fill('UX verification');
    const dialog=page.getByRole('dialog');
    assert.match(await dialog.innerText(),/When opened.*18 units/s);
    assert.match(await dialog.innerText(),/Counted stock.*20 units/s);
    if (role === 'staff') {
      // A sale after opening the form changes the count. The stale recount must
      // stay in the dialog and leave both inventory and the audit trail alone.
      const beforeStock = await api(`${company}/branches/${branch}/stockAdjustments`);
      await api(`${company}/branches/${branch}/inventory/Drinks/coffee/sizes/Medium`,'PATCH',{stock:17,currentStock:17});
      await page.getByRole('button',{name:'Save changes',exact:true}).click();
      await dialog.getByRole('alert').filter({hasText:'Stock changed'}).waitFor();
      assert.equal(await page.getByLabel('Stock quantity').inputValue(),'20');
      assert.equal(await page.getByLabel('Note (optional)').inputValue(),'UX verification');
      assert.equal((await api(`${company}/branches/${branch}/inventory/Drinks/coffee/sizes/Medium`)).stock,17);
      assert.deepEqual(await api(`${company}/branches/${branch}/stockAdjustments`), beforeStock);

      // Lose only the receipt for a committed restock; reopening count data is
      // not required to recover, and the retry must not add those units twice.
      await page.getByLabel('Adjustment type').selectOption('restock');
      await page.getByLabel('Stock quantity').fill('3');
      let calls=0, original;
      const interceptStock = async route => {
        if (route.request().method() !== 'POST') return route.fallback();
        calls++;
        const data=route.request().postDataJSON();
        if(calls===1) original=data;
        else assert.deepEqual(data,original);
        const res=await context.request.post('http://127.0.0.1:8842/api/inventory/adjustments', {
          data, headers:{Authorization:'Bearer staff',Origin:'http://127.0.0.1:5188'},
        });
        assert.ok(res.ok());
        if(calls===1) await route.fulfill({status:503,body:'Unavailable',headers:{'Access-Control-Allow-Origin':'http://127.0.0.1:5188'}});
        else await route.fulfill({response:res});
      };
      await page.route('**/api/inventory/adjustments', interceptStock);
      await page.getByRole('button',{name:'Save changes',exact:true}).click();
      await dialog.getByRole('alert').filter({hasText:'Save not confirmed'}).waitFor();
      assert.equal((await api(`${company}/branches/${branch}/inventory/Drinks/coffee/sizes/Medium`)).stock,20);
      await page.getByRole('button',{name:'Retry same stock save',exact:true}).click();
      await dialog.waitFor({state:'hidden'});
      assert.equal(calls,2);
      await page.unroute('**/api/inventory/adjustments',interceptStock);
    } else {
      await page.getByRole('button',{name:'Save changes',exact:true}).click();
      await dialog.waitFor({state:'hidden'});
    }
    assert.equal((await api(`${company}/branches/${branch}/inventory/Drinks/coffee/sizes/Medium`)).stock,20);
    assert.equal((await api(`${company}/branches/${branch}/inventory/Drinks/coffee/sizes/Medium`)).lastModifiedBy, role);
    await stockButton.click();
    await page.keyboard.press('Shift+Tab');
    assert.ok(await dialog.evaluate(el=>el.contains(document.activeElement)));
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    assert.equal(await stockButton.evaluate(el=>el===document.activeElement),true);
    await api(`${company}/branches/${branch}/inventory/Drinks/coffee/sizes/Medium`,'PATCH',{stock:18,currentStock:18});
    for (const width of [390,768,1280]) {
      await page.setViewportSize({width,height:900});
      for (const theme of ['light','dark']) {
        await page.evaluate(theme=>document.documentElement.setAttribute('data-theme',theme),theme);
        await page.screenshot({path:`${out}/${role}-inventory-${width}-${theme}.png`,fullPage:true});
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`inventory overflow ${width}`);
      }
    }
    await page.goto('http://127.0.0.1:5188/orders/main');
    await page.getByText('Order #123E4567',{exact:true}).waitFor();
    await page.getByLabel('From',{exact:true}).fill('2026-09-20');
    await page.getByLabel('Through',{exact:true}).fill('2026-09-20');
    assert.equal(await page.getByText('Order #234E5678',{exact:true}).count(),0);
    await page.getByLabel('Search orders').fill('Alex');
    await page.getByText('Order #123E4567',{exact:true}).click();
    await page.getByRole('dialog').waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'Clear filters',exact:true}).click();
    await page.getByText('Order #234E5678',{exact:true}).waitFor();
    for (const width of [390,768,1280]) {
      await page.setViewportSize({width,height:900});
      for (const theme of ['light','dark']) {
        await page.evaluate(theme=>document.documentElement.setAttribute('data-theme',theme),theme);
        await page.screenshot({path:`${out}/${role}-orders-${width}-${theme}.png`,fullPage:true});
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`orders overflow ${width}`);
      }
    }
    await page.goto('http://127.0.0.1:5188/home/main');
    await page.getByRole('button',{name:'Menu & availability',exact:true}).waitFor();
    await page.getByRole('button',{name:'1 critical stock entry',exact:true}).click();
    await page.getByRole('button',{name:'Adjust stock for Tea Medium',exact:true}).waitFor();
    await page.goto('http://127.0.0.1:5188/menu/main');
    await page.getByLabel('Search menu').fill('Coffee');
    // Client navigation, not a reload, verifies the BranchScope key resets filters.
    await page.evaluate(()=>{window.__uxDelay=700;history.pushState({},'', '/menu/second');dispatchEvent(new PopStateEvent('popstate'));});
    await page.getByRole('status',{name:'Loading menu',exact:true}).waitFor();
    assert.equal(await page.getByText('Coffee',{exact:true}).count(),0);
    await page.getByRole('button',{name:'Mark Toast sold out',exact:true}).waitFor();
    assert.equal(await page.getByLabel('Search menu').inputValue(),'');
    assert.equal(await page.getByText('Coffee',{exact:true}).count(),0);
    await page.evaluate(()=>{window.__uxDelay=0;});
    if (role === 'staff') {
      const deniedRead = rules.replace(/"\.read"\s*:\s*"[^"]*"/g, '".read": false');
      await fetch(`${root}/.settings/rules.json?ns=demo-menu-kiosk`, {method:'PUT',headers:{Authorization:'Bearer owner'},body:deniedRead});
      await page.goto('http://127.0.0.1:5188/menu/main');
      await page.getByRole('button',{name:'Retry menu',exact:true}).waitFor();
      assert.equal(await page.getByText('Your menu starts here',{exact:true}).count(),0);
      await fetch(`${root}/.settings/rules.json?ns=demo-menu-kiosk`, {method:'PUT',headers:{Authorization:'Bearer owner'},body:rules});
      await page.getByRole('button',{name:'Retry menu',exact:true}).click();
      await page.getByRole('button',{name:'Mark Coffee sold out',exact:true}).waitFor();
    }
    if (role === 'owner') {
      await page.setViewportSize({width:390,height:900});
      await page.getByRole('button',{name:'More',exact:true}).click();
      await page.getByRole('dialog',{name:'More navigation'}).waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('dialog',{name:'More navigation'}).waitFor({state:'hidden'});
      await page.setViewportSize({width:1280,height:900});
      await page.getByLabel('Search menu').fill('draft-filter');
      await page.evaluate(()=>window.__uxSetRole('manager'));
      await page.getByRole('button',{name:'Mark Toast sold out',exact:true}).waitFor();
      assert.equal(await page.getByLabel('Search menu').inputValue(),'');
      await page.evaluate(()=>window.__uxSetRole(null));
      await page.waitForURL('http://127.0.0.1:5188/');
      assert.equal(await page.getByText('Toast',{exact:true}).count(),0);
    }
    if (role === 'staff') {
      const original = await api(`${company}/branches/${second}/categories`);
      await api(`${company}/branches/${second}/categories`, 'DELETE');
      await page.goto('http://127.0.0.1:5188/menu/second');
      await page.getByText('Your manager can add items to this branch.',{exact:true}).waitFor();
      await api(`${company}/branches/${second}/categories`, 'PUT', original);
    }
    await context.close();
    console.log(`PASS ${role}: real routes, filters, stock preview/save, focus, branch reset, responsive themes`);
  }
  if (process.env.LIFECYCLE_FIXTURE_URL) {
    const sessions = [];
    for (const role of ['owner','manager']) {
      const context = await browser.newContext({viewport:{width:390,height:844},acceptDownloads:true});
      await context.addInitScript(role => { window.__uxRole=role; }, role);
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.pathname.startsWith('/api/lifecycle')) {
          const response = await context.request.fetch(process.env.LIFECYCLE_FIXTURE_URL + url.pathname, {
            method:route.request().method(), data:route.request().postData() || undefined,
            headers:{'Content-Type':'application/json',Authorization:`Bearer ${role}`},
          });
          return route.fulfill({response});
        }
        return ['localhost','127.0.0.1'].includes(url.hostname) ? route.continue() : route.abort();
      });
      const page = await context.newPage();
      page.on('pageerror', e => pageErrors.push(`lifecycle ${role}: ${e.message}`));
      await page.goto('http://127.0.0.1:5188/subscription/main');
      await page.getByText('Basic plan active',{exact:true}).waitFor();
      sessions.push({context,page});
    }
    const [ownerSession, managerSession] = sessions;
    const ownerPage = ownerSession.page;
    const subscriptionBefore = await api(`billingEntitlements/${company}`);
    await ownerPage.getByRole('button',{name:'Download this branch',exact:true}).click();
    const exportDialog = ownerPage.getByRole('dialog',{name:'Confirm sign-in to download records',exact:true});
    const confirmExport = exportDialog.getByRole('button',{name:'Confirm and download',exact:true});
    assert.equal(await confirmExport.isDisabled(), true);
    await exportDialog.getByLabel('Confirm your password').fill('fixture-password');
    const downloadEvent = ownerPage.waitForEvent('download');
    await confirmExport.click();
    assert.equal((await downloadEvent).suggestedFilename(), 'touch-business-export.zip');
    await ownerPage.getByText('Download ready.',{exact:true}).waitFor();
    await ownerPage.getByRole('button',{name:'Cancel branch subscription',exact:true}).click();
    await ownerPage.getByLabel('Confirm your password').fill('fixture-password');
    await ownerPage.getByRole('button',{name:'Confirm',exact:true}).click();
    await managerSession.page.getByText('Subscription cancelled — read-only',{exact:true}).waitFor();
    await managerSession.page.goto('http://127.0.0.1:5188/menu/main');
    await managerSession.page.getByText('Coffee',{exact:true}).waitFor();
    assert.equal(await managerSession.page.getByRole('button',{name:/Rename|Delete|Add category/}).count(),0);
    await managerSession.page.goto('http://127.0.0.1:5188/subscription/main');
    await managerSession.page.getByText('Subscription cancelled — read-only',{exact:true}).waitFor();
    await api(`billingEntitlements/${company}`,'PUT',subscriptionBefore);
    await api(`${company}/branches/${branch}/lifecycle/billingBlocked`,'PUT',false);
    await ownerPage.getByText('Basic plan active',{exact:true}).waitFor();
    await ownerPage.getByRole('button',{name:'Close business',exact:true}).click();
    await ownerPage.getByLabel('Confirm your password').fill('fixture-password');
    await ownerPage.getByRole('button',{name:'Confirm',exact:true}).click();
    await managerSession.page.getByText('Access paused — read-only',{exact:true}).waitFor();
    await ownerPage.screenshot({path:`${out}/lifecycle-closing-phone.png`,fullPage:true});
    await ownerPage.getByRole('button',{name:'Recover access',exact:true}).click();
    await ownerPage.getByLabel('Confirm your password').fill('fixture-password');
    await ownerPage.getByRole('button',{name:'Confirm',exact:true}).click();
    await managerSession.page.getByText('Basic plan active',{exact:true}).waitFor();
    assert.deepEqual(await api(`billingEntitlements/${company}`), subscriptionBefore);
    const state = await api(`${company}/branches/${branch}/lifecycle`);
    await api(`${company}/branches/${branch}/lifecycle`,'PUT', {...state,status:'inactivity_grace',warningAcceptedAt:Date.now(),deleteAt:Date.now()+86400000});
    await ownerPage.getByText(/Deadline:.*Philippine time/).waitFor();
    await ownerPage.screenshot({path:`${out}/lifecycle-inactivity-phone.png`,fullPage:true});
    await ownerPage.getByRole('button',{name:'Recover access',exact:true}).click();
    await ownerPage.getByLabel('Confirm your password').fill('fixture-password');
    await ownerPage.getByRole('button',{name:'Confirm',exact:true}).click();
    await ownerPage.getByText('Recovery confirmed. Subscription expiry is unchanged.',{exact:true}).waitFor();
    assert.equal((await api(`${company}/branches/${branch}/lifecycle`)).status,'active');
    for (const session of sessions) await session.context.close();
    console.log('PASS lifecycle: real backend export, owner cancellation, live manager access gates, business closure and recovery');
  }
  const after=await api(`${company}/branches/${branch}`);
  assert.deepEqual(after.logs,baseline.logs);
  assert.deepEqual(after.users,baseline.users);
  assert.deepEqual(after.branchProfile,baseline.branchProfile);
  assert.equal(after.inventory.Drinks.coffee.sizes.Medium.stock,18);
  assert.equal(after.inventory.Drinks.tea.sizes.Medium.stock,3);
  for (const [category, items] of Object.entries(after.inventory)) {
    for (const key of Object.keys(items)) assert.ok(after.categories[category]?.[key], `orphan stock ${category}/${key}`);
  }
  console.log('Inventory rows with no matching menu item: (none)');
  assert.deepEqual(pageErrors,[]);
  console.log(`PASS: ledger, membership, Basic plan and stock preserved; screenshots ${out}`);
} finally { await browser?.close(); await server.close(); }
