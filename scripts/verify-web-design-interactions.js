/** Local visual fixture only. Exercises navigation and forms without submitting changes. */
async (page) => {
  const checks=[];
  const record=(name,pass,detail)=>checks.push({name,pass:!!pass,detail});
  const base='http://127.0.0.1:5192';
  const visit=async route=>{await page.goto(base+route);await page.waitForTimeout(220)};
  const inside=()=>page.evaluate(()=>{const d=document.querySelector('[role=dialog][aria-modal=true]');return !!d&&d.contains(document.activeElement)});
  await page.setViewportSize({width:390,height:844});
  await visit('/home/main-branch');
  const manualQrAvailable=await page.evaluate(()=>window.__designFixture.manualQrAvailable);
  await page.getByRole('button',{name:'More',exact:true}).click();
  record('Owner More navigation includes payment settings',await page.getByRole('dialog').getByRole('button',{name:'Customer payments',exact:true}).count()===1);
  await page.getByRole('button',{name:'Help & support',exact:true}).click();
  record('Help receives focus',await inside());
  await page.keyboard.press('Shift+Tab');record('Help traps focus',await inside());
  await page.keyboard.press('Escape');record('Help closes and restores scrolling',await page.getByRole('dialog').count()===0&&await page.evaluate(()=>document.body.style.overflow!=='hidden'));
  const account=page.getByRole('button',{name:'Account settings',exact:true}).filter({visible:true});
  await account.click();await page.keyboard.press('Shift+Tab');record('Account traps focus',await inside());
  await page.keyboard.press('Escape');record('Account returns focus',await page.evaluate(()=>document.activeElement.ariaLabel==='Account settings'));
  await page.getByRole('button',{name:'Switch branch',exact:true}).filter({visible:true}).click();
  record('Branch selector opens without overflow',await page.locator('.branch-switcher__menu--compact').isVisible()&&await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await visit('/menu/main-branch');
  await page.getByRole('button',{name:'Add item',exact:true}).click();
  record('Item editor receives focus',await inside());
  record('Empty item photo uses a compact target',await page.getByRole('button',{name:'Upload item photo'}).evaluate(e=>e.getBoundingClientRect().height<=120));
  await page.getByRole('button',{name:'Add size',exact:true}).click();
  await page.setViewportSize({width:320,height:844});
  await page.evaluate(()=>document.documentElement.style.fontSize='200%');
  record('Item editor reflows at 320px and 2x text',await page.getByRole('dialog').evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  await page.screenshot({path:'/home/jhonryl-pamaybay/AndroidStudioProjects/verification/whole-web-design-2026-11-11/item-editor-320-2x.png'});
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:390,height:844});
  await visit('/inventory/main-branch');await page.locator('.inv-item').first().click();
  record('Stock editor receives focus',await inside());await page.keyboard.press('Escape');
  await visit('/subscription/main-branch');await page.getByRole('button',{name:'Cancel branch subscription',exact:true}).click();
  record('Cancellation requires a password',await page.getByRole('dialog').getByRole('button',{name:'Confirm',exact:true}).isDisabled());
  await page.keyboard.press('Escape');
  await visit('/team/main-branch');await page.getByRole('button',{name:'Add account',exact:true}).click();
  record('Team dialog receives focus',await inside());
  record('Selected role has an accessible state',await page.getByRole('dialog').locator('button[aria-pressed=true]').count()===1);
  await page.keyboard.press('Shift+Tab');record('Team dialog traps focus',await inside());
  await page.keyboard.press('Escape');record('Team dialog returns focus',await page.getByRole('button',{name:'Add account',exact:true}).evaluate(e=>e===document.activeElement));
  for(const role of ['manager','staff']){
    await visit('/home/main-branch');await page.evaluate(r=>window.__designFixture.setRole(r),role);await page.waitForTimeout(120);
    await page.getByRole('button',{name:'More',exact:true}).click();
    const dialog=page.getByRole('dialog');
    record(role+' cannot see owner payment settings',await dialog.getByRole('button',{name:'Customer payments',exact:true}).count()===0);
    record(role+' manual QR capability stays correct',await dialog.getByRole('button',{name:'Manual payment QR',exact:true}).count()===(role==='manager'&&manualQrAvailable?1:0));
    if(role==='staff') record('Staff cannot open AI',await dialog.getByRole('button',{name:'AI Analyst',exact:true}).count()===0);
    await page.keyboard.press('Escape');
  }
  await visit('/');await page.getByRole('button',{name:'Need help?',exact:true}).click();
  record('Sign-in help receives focus',await inside());await page.keyboard.press('Escape');
  for(const width of [390,1280]) for(const theme of ['light','dark']){
    await page.setViewportSize({width,height:900});await visit('/analytics/main-branch');
    await page.evaluate(t=>document.documentElement.dataset.theme=t,theme);await page.waitForTimeout(200);
    record('Analytics metric spacing '+width+' '+theme,await page.locator('.ana__metric').first().evaluate(e=>parseInt(getComputedStyle(e).padding)>=16));
    await page.screenshot({path:'/home/jhonryl-pamaybay/AndroidStudioProjects/verification/whole-web-design-2026-11-11/analytics-final-'+width+'-'+theme+'.png'});
  }
  record('No fixture mutation attempted',await page.evaluate(()=>(window.__fixtureWrites||0)===0));
  return {checks,passed:checks.filter(c=>c.pass).length,total:checks.length,failures:checks.filter(c=>!c.pass)};
}
