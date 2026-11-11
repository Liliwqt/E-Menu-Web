/** Run with the local web-design-preview.mjs service through Playwright's code runner.
 * Visits actual portal components with isolated adapters. It does not submit forms.
 */
async (page) => {
  const dir='/home/jhonryl-pamaybay/AndroidStudioProjects/verification/whole-web-design-2026-11-11';
  await page.unrouteAll({behavior:'wait'});
  const blocked=[];
  await page.route('**/*',r=>{
    const u=new URL(r.request().url());
    if(u.hostname==='127.0.0.1'&&u.port==='5192') return r.continue();
    blocked.push(u.origin);return r.abort();
  });
  const cases=[], errors=[];
  const onError=e=>errors.push(e.message);page.on('pageerror',onError);
  const review=new URL(page.url()).searchParams.get('review');
  if(!page.url().startsWith('http://127.0.0.1:5192')) await page.goto('http://127.0.0.1:5192/');
  await page.waitForFunction(()=>window.__designFixture);
  const manualQrAvailable=await page.evaluate(()=>window.__designFixture.manualQrAvailable);
  const routes=['home','orders','menu','inventory','analytics','reports','analytics-history','team','devices','subscription','payments',...(manualQrAvailable?['manual-qr']:[])].map(p=>'/'+p+'/main-branch');
  const publicRoutes=['/','/setup','/about','/pricing','/contact','/help','/terms','/privacy','/cookies','/acceptable-use','/refund-policy'];
  if(review==='public') routes.splice(0,routes.length,...publicRoutes);
  if(review==='enlarged') routes.push(...publicRoutes);
  for(const width of (review==='enlarged'?[320]:[390,1280])) for(const theme of ['light','dark']) for(const route of routes){
    await page.setViewportSize({width,height:900});
    const before=errors.length;
    await page.goto('http://127.0.0.1:5192'+route);
    await page.waitForTimeout(180);
    await page.evaluate(({theme,enlarged})=>{document.documentElement.dataset.theme=theme;document.documentElement.style.fontSize=enlarged?'200%':''},{theme,enlarged:review==='enlarged'});
    await page.waitForTimeout(220);
    await page.locator('h1:visible').first().waitFor({timeout:10000}).catch(()=>{});
    const result=await page.evaluate(()=>{
      const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'};
      return {width:innerWidth,scrollWidth:document.documentElement.scrollWidth,heading:[...document.querySelectorAll('h1')].filter(visible).map(e=>e.textContent),text:document.body.innerText.slice(0,300),writes:window.__fixtureWrites||0,smallButtons:[...document.querySelectorAll('button')].filter(visible).filter(e=>e.getBoundingClientRect().height<47).map(e=>({label:e.ariaLabel||e.textContent.slice(0,60),height:e.getBoundingClientRect().height})),overflow:[...document.querySelectorAll('body *')].filter(visible).filter(e=>{const r=e.getBoundingClientRect();return r.right>innerWidth+2&&!e.closest('.table-wrap,.sub__featureMatrix')}).slice(0,5).map(e=>String(e.className))};
    });
    const entry={route,width,theme,...result,errors:errors.slice(before)};
    entry.pass=result.scrollWidth<=width+1&&result.heading.length===1&&!entry.errors.length&&result.writes===0;
    cases.push(entry);
    if((width===390&&theme==='dark')||(width===1280&&theme==='light')) await page.screenshot({path:dir+'/'+route.replaceAll('/','_')+'-'+width+'-'+theme+'.png',fullPage:false});
  }
  page.off('pageerror',onError);

  return {review,cases,checks:cases.length,pass:cases.filter(c=>c.pass).length,issues:cases.filter(c=>!c.pass||c.smallButtons.length).map(({route,width,theme,scrollWidth,heading,errors,smallButtons})=>({route,width,theme,scrollWidth,heading,errors,smallButtons})),blocked};
}
