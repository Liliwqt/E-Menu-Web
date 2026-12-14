/** Actual portal/API verification. Requires isolated demo RTDB on :9000 and
 * tests.integration.paymongo_browser_server on :8006. No real provider calls.
 * PLAYWRIGHT_MODULE must point to a locally installed Playwright entry file.
 */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'vite';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
const out = process.env.PAYMONGO_ARTIFACTS || '/tmp/e-menu-paymongo-ui';
await mkdir(out, { recursive:true });
const company='company-checkout', branch='branch-checkout', other='company-other', second='branch-other';
const owner='owner-one';
assert.ok((await fetch('http://127.0.0.1:8006/_fixture/reset',{method:'POST'})).ok);
const api=async (path='', method='GET', body) => {
  const response=await fetch(`http://127.0.0.1:9000/${path}.json?ns=demo-menu-kiosk`, {
    method,headers:{Authorization:'Bearer owner','Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),
  });
  assert.ok(response.ok, `Emulator ${method} ${path}: ${response.status}`); return response.json();
};
const profiles=(c,b,name) => ({
 companyProfile:{companyId:c,companyName:name,ownerUids:{[owner]:true}},
 users:{[owner]:{uid:owner,role:'owner',companyRole:'owner',companyId:c,branchIds:{[b]:true}},
   manager:{uid:'manager',role:'manager',companyId:c,branchIds:{[b]:true}},staff:{uid:'staff',role:'staff',companyId:c,branchIds:{[b]:true}}},
 branches:{[b]:{
   branchProfile:{companyId:c,branchId:b,branchName:'Main',ownerUid:owner},
   users:{[owner]:{role:'owner'},manager:{role:'manager'},staff:{role:'staff'}},
   categories:{Drinks:{coffee:{name:'Coffee',price:100,available:true}}},
   inventory:{Drinks:{coffee:{sizes:{Medium:{stock:2,productName:'Coffee'}}}}},
 }},
});
await api('', 'PUT', {[company]:profiles(company,branch,'Fixture Business'),[other]:profiles(other,second,'Other Business')});
const rules=await readFile('database.rules.json','utf8');
assert.ok((await fetch('http://127.0.0.1:9000/.settings/rules.json?ns=demo-menu-kiosk',{
  method:'PUT',headers:{Authorization:'Bearer owner'},body:rules,
})).ok);
const baseline=await api(`${company}/branches/${branch}`);
const authSource=`import React,{createContext,useContext,useState} from 'react';
import {can as allowed} from '../lib/permissions';
const Context=createContext(null);
export function AuthProvider({children}) {
 const [role,setRole]=useState('owner'); const [business,setBusiness]=useState('${company}');
 window.__payRole=setRole; window.__payBusiness=setBusiness;
 const b=business==='${company}'?'${branch}':'${second}';
 const uid=role==='owner'?'${owner}':role;
 const workspace={companyId:business,companyName:'Fixture Business',branchId:b,branchName:'Main',onboardingComplete:true,branches:{[b]:{branchId:b,name:'Main'}}};
 return <Context.Provider value={{user:role?{uid,email:role+'@example.test'}:null,workspace,workspaceLoaded:true,workspaceStatus:'ready',initialLoading:false,isAuthenticated:!!role,role,can:cap=>allowed(role,cap),canAccessBranch:id=>id===b,nickname:role,isOwner:role==='owner',isManager:role==='manager',isStaff:role==='staff',setWorkspaceFromProps:()=>{},logout:()=>setRole(null)}}>{children}</Context.Provider>;
}
export const useAuth=()=>useContext(Context);`;
const server=await createServer({configFile:false,root:process.cwd(),server:{host:'127.0.0.1',port:5189,strictPort:true},
 plugins:[{name:'isolated-paymongo-fixtures',enforce:'pre',transform(code,id){
   if(id.endsWith('/src/context/AuthContext.jsx')) return authSource;
   if(id.endsWith('/src/lib/lifecycleApi.js')) return code.replace(/export async function reauthenticateLifecycle[\s\S]*?(?=export const recordBranchActivity)/,
     'export async function reauthenticateLifecycle(password) { if(password!=="fixture-password") throw new Error("Incorrect password"); }\n');
   if(id.endsWith('/src/lib/firebase.js')) return code
     .replace('import { getDatabase }','import { getDatabase, connectDatabaseEmulator }')
     .replace('export const database = getDatabase(firebaseApp);',`export const database = getDatabase(firebaseApp); connectDatabaseEmulator(database,'127.0.0.1',9000,{mockUserToken:{sub:'${owner}',user_id:'${owner}'}});`)
     .replace('auth.currentUser?.getIdToken()', 'Promise.resolve("owner")')
     .replace('getToken: () => auth.currentUser?.getIdToken()', 'getToken: () => Promise.resolve("owner")');
 }},(await import('@vitejs/plugin-react')).default()],
 define:Object.fromEntries(Object.entries({VITE_API_BASE_URL:'http://127.0.0.1:8006',VITE_FIREBASE_API_KEY:'fake-api-key',VITE_FIREBASE_PROJECT_ID:'demo-menu-kiosk',
   VITE_FIREBASE_DATABASE_URL:'https://demo-menu-kiosk.firebaseio.com',VITE_FIREBASE_AUTH_DOMAIN:'demo-menu-kiosk.firebaseapp.com',VITE_FIREBASE_APP_ID:'demo-app'})
   .map(([k,v])=>[`import.meta.env.${k}`,JSON.stringify(v)])),
});
await server.listen();
let browser;
const errors=[], checks=[];
const fixture=async action => { const res=await fetch(`http://127.0.0.1:8006/_fixture/${action}`,{method:'POST'}); assert.ok(res.ok); return res.json(); };
const check=(name)=>checks.push(name);
try {
 browser=await chromium.launch({executablePath:process.env.BROWSER_PATH || '/snap/brave/current/opt/brave.com/brave/brave',headless:true,args:['--no-sandbox','--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets']});
 const context=await browser.newContext({viewport:{width:390,height:844}});
 await context.route('**/*', route => {
   const url=new URL(route.request().url());
   if(['127.0.0.1','localhost'].includes(url.hostname)) return route.continue();
   return route.abort(); // Never contact production Firebase, PayMongo or mail services.
 });
 const page=await context.newPage(); page.on('pageerror',error=>errors.push(error.message));
 await page.goto(`http://127.0.0.1:5189/payments/${branch}`);
 await page.getByRole('button',{name:'Connect PayMongo',exact:true}).waitFor();
 await page.getByLabel('Yes, connect an existing account').check();
 assert.ok(await page.getByText('Existing accounts need operator-assisted linking.',{exact:false}).isVisible()); check('Existing account assistance');
 await page.getByLabel('No, create a merchant invitation').check();
 await page.getByLabel('Merchant email',{exact:true}).fill('merchant+branch@example.test');
 await page.getByRole('button',{name:'Connect PayMongo',exact:true}).click();
 const dialog=page.getByRole('dialog');
 assert.ok(await dialog.isVisible());
 assert.equal(await dialog.getByRole('button',{name:'Create invitation'}).isDisabled(),true);
 await dialog.getByLabel('I confirm this merchant email and the requested permissions.').check();
 await dialog.getByLabel('Confirm your password').fill('wrong');
 await dialog.getByRole('button',{name:'Create invitation'}).click();
 await dialog.getByRole('alert').filter({hasText:'Incorrect password'}).waitFor(); check('Recent-authentication error preserves input');
 await dialog.getByLabel('Confirm your password').fill('fixture-password');
 await dialog.getByRole('button',{name:'Create invitation'}).click();
 await page.getByRole('link',{name:'Continue on PayMongo'}).waitFor();
 await page.getByRole('img',{name:/PayMongo merchant signup/}).waitFor();
 const link=await page.getByRole('link',{name:'Continue on PayMongo'}).getAttribute('href');
 assert.equal(new URL(link).searchParams.get('email'),'merchant+branch@example.test');
 assert.match(await page.getByRole('img',{name:/PayMongo merchant signup/}).getAttribute('src'),/^data:image\/png;base64,/);
 assert.equal(await page.getByRole('link',{name:'Continue on PayMongo'}).getAttribute('referrerpolicy'),'no-referrer');
 check('Real API returns locally generated QR and safe encoded link');
 await page.getByRole('button',{name:'Copy invitation link'}).click();
 assert.equal(await page.getByLabel('Invitation link').inputValue(),link); check('Copy-link fallback remains available');
 for(const width of [320,390,1280]) for(const theme of ['light','dark']) {
   await page.setViewportSize({width,height:900});
   await page.evaluate(theme=>document.documentElement.setAttribute('data-theme',theme),theme);
   await page.waitForTimeout(350); // Allow the existing theme transition to finish.
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
   assert.equal(await page.locator('.pay-settings .sub__trial').evaluate(el=>getComputedStyle(el).display),'grid');
   assert.equal(await page.locator('.pay-settings .sub__subtitle').first().evaluate(el=>getComputedStyle(el).color),
     theme==='dark'?'rgb(206, 212, 218)':'rgb(73, 80, 87)');
   await page.screenshot({path:`${out}/invitation-${width}-${theme}.png`,fullPage:true});
   check(`${width}px ${theme} invitation layout`);
 }
 await page.getByRole('link',{name:'Continue on PayMongo'}).focus();
 await page.keyboard.press('Tab');
 assert.ok(await page.getByRole('button',{name:'Copy invitation link'}).evaluate(el=>el===document.activeElement && getComputedStyle(el).outlineStyle==='solid' && el.getBoundingClientRect().height>=48));
 check('Keyboard focus and minimum action size');
 await page.setViewportSize({width:390,height:844});
 await page.evaluate(()=>document.documentElement.style.fontSize='200%');
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
 await page.getByRole('button',{name:'Cancel invitation',exact:true}).click();
 await page.getByRole('dialog').getByLabel('Confirm your password').fill('fixture-password');
 await page.getByRole('dialog').getByRole('button',{name:'Confirm cancellation'}).click();
 await page.getByText('Invitation cancelled.',{exact:false}).waitFor(); check('Cancellation through real backend at enlarged text');
 await page.evaluate(()=>document.documentElement.style.fontSize='');
 await fixture('unavailable');
 await page.getByLabel('Merchant email',{exact:true}).fill('second@example.test');
 await page.getByRole('button',{name:'Connect PayMongo',exact:true}).click();
 await page.getByRole('dialog').getByLabel('I confirm this merchant email and the requested permissions.').check();
 await page.getByRole('dialog').getByLabel('Confirm your password').fill('fixture-password');
 await page.getByRole('dialog').getByRole('button',{name:'Create invitation'}).click();
 await page.getByText('Setup unavailable',{exact:true}).waitFor(); check('Provider unavailable stays retryable');
 await fixture('available'); await page.getByRole('button',{name:'Check status',exact:true}).click();
 await page.getByRole('link',{name:'Continue on PayMongo'}).waitFor();
 await fixture('accept'); await page.getByRole('button',{name:'Check status',exact:true}).click();
 await page.getByText('Connected',{exact:true}).waitFor();
 assert.equal(await page.getByRole('link',{name:'Continue on PayMongo'}).count(),0);
 assert.ok(await page.getByText('Live QR Ph checkout disabled',{exact:true}).isVisible()); check('Accepted merchant connected without live checkout rollout');
 const counts=await (await fetch('http://127.0.0.1:8006/_fixture/counts')).json(); assert.equal(counts.hooks,1);
 let polls=0; page.on('request',req=>{if(req.url().includes('/merchant/status')) polls++;});
 await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'));});
 const hiddenPolls=polls; await page.waitForTimeout(16000); assert.equal(polls,hiddenPolls);
 await page.evaluate(()=>{delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'));});
 await page.waitForTimeout(300); assert.ok(polls>hiddenPolls); check('Status polling pauses while hidden');
 await page.evaluate(()=>window.__payRole('manager'));
 await page.waitForURL(/\/home\//);
 assert.equal(await page.getByRole('button',{name:'Connect PayMongo',exact:true}).count(),0); check('Manager route is denied');
 await page.evaluate(()=>window.__payRole('owner'));
 await page.goto(`http://127.0.0.1:5189/payments/${branch}`); await page.getByText('Connected',{exact:true}).waitFor();
 let delayed;
 await page.route('**/api/payments/merchant/refresh',async route=>{
   const response=await route.fetch(); delayed=true;
   await new Promise(resolve=>setTimeout(resolve,600)); await route.fulfill({response});
 });
 await page.getByRole('button',{name:'Check status',exact:true}).click();
 while(!delayed) await new Promise(resolve=>setTimeout(resolve,20));
 await page.evaluate(()=>window.__payBusiness('company-other'));
 // Both workspaces use the same readable branch alias. The component must
 // reset on company identity even when React Router keeps the URL unchanged.
 await page.getByText('Not connected',{exact:true}).waitFor();
 await page.waitForTimeout(800);
 assert.equal(await page.getByText('Connected',{exact:true}).count(),0);
 assert.equal(await page.getByRole('link',{name:'Continue on PayMongo'}).count(),0);
 check('Late response cannot replace another workspace payment state');
 assert.deepEqual((await api(`${company}/branches/${branch}`)).logs,baseline.logs);
 assert.deepEqual((await api(`${company}/branches/${branch}`)).inventory,baseline.inventory);
 await page.unroute('**/api/payments/merchant/refresh');
 await page.evaluate(()=>window.__payBusiness('company-checkout'));
 await fixture('refund-ready');
 await page.goto(`http://127.0.0.1:5189/payments/${branch}`);
 await page.getByRole('button',{name:'Review full refund'}).waitFor();
 await page.getByLabel('Order ID',{exact:true}).fill('11111111-1111-4111-8111-111111111111');
 await page.getByRole('button',{name:'Review full refund'}).click();
 const refundDialog=page.getByRole('dialog');
 assert.ok(await refundDialog.getByText('Confirm full refund',{exact:true}).isVisible());
 assert.equal(await refundDialog.getByRole('button',{name:'Request full refund'}).isDisabled(),true);
 for(const width of [390,1280]) for(const theme of ['light','dark']) {
   await page.setViewportSize({width,height:900});
   await page.evaluate(value=>document.documentElement.setAttribute('data-theme',value),theme);
   await page.waitForTimeout(350);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
   assert.ok(await refundDialog.evaluate(panel=>{
     const rgb=value=>value.match(/[\d.]+/g).slice(0,3).map(Number);
     const light=color=>rgb(color).map(x=>{const s=x/255;return s<=.04045?s/12.92:((s+.055)/1.055)**2.4;})
       .reduce((total,v,i)=>total+v*[.2126,.7152,.0722][i],0);
     const contrast=(a,b)=>(Math.max(light(a),light(b))+.05)/(Math.min(light(a),light(b))+.05);
     const background=getComputedStyle(panel).backgroundColor;
     const words=[...panel.querySelectorAll('.pay-settings__form p,.pay-settings__form label')];
     const close=panel.querySelector('[aria-label="Close dialog"]').getBoundingClientRect();
     const disabled=panel.querySelector('button[type="submit"]'); const style=getComputedStyle(disabled);
     return close.width>=48 && close.height>=48 && words.every(el=>contrast(getComputedStyle(el).color,background)>=4.5)
       && contrast(style.color,style.backgroundColor)>=3;
   }), `${theme} refund dialog contrast and 48px close target`);
   await page.screenshot({path:`${out}/refund-${width}-${theme}.png`,fullPage:true});
 }
 await refundDialog.getByLabel('Confirm your password').fill('wrong');
 await refundDialog.getByRole('button',{name:'Request full refund'}).click();
 await refundDialog.getByRole('alert').filter({hasText:'Incorrect password'}).waitFor();
 assert.equal((await(await fetch('http://127.0.0.1:8006/_fixture/counts')).json()).refunds,0);
 await refundDialog.getByLabel('Confirm your password').fill('fixture-password');
 await refundDialog.getByRole('button',{name:'Request full refund'}).click();
 await page.getByText('PayMongo reports that the refund failed.',{exact:false}).waitFor();
 assert.equal(await page.getByLabel('Order ID',{exact:true}).inputValue(),'11111111-1111-4111-8111-111111111111');
 assert.equal((await api(`${company}/branches/${branch}/logs/11111111-1111-4111-8111-111111111111`)).paymentStatus,'PAID_CONFIRMED');
 check('Refund needs owner password confirmation; failed result preserves order ID and paid status');
 await fixture('refund-cleanup');
 assert.deepEqual((await api(`${company}/branches/${branch}`)).logs,baseline.logs);
 assert.deepEqual((await api(`${company}/branches/${branch}`)).inventory,baseline.inventory);
 assert.equal(errors.length,0,JSON.stringify(errors));
 await writeFile(`${out}/results.json`,JSON.stringify({checks,errors,providerCalls:'simulated only',checkoutEnabled:false},null,2));
 console.log(`${checks.length} browser checks passed; artifacts: ${out}`);
} finally { await browser?.close(); await server.close(); }
