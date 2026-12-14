async (page) => {
  const checks = [], errors = [];
  const assert = (condition, message) => { if (!condition) throw Error(message); };
  const png = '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';
  let record = { enabled: false, revision: null }, saves = 0, removals = 0, rejectSave = false;
  const revision = '11111111-1111-4111-8111-111111111111';
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return route.abort();
    if (url.pathname !== '/api/payments/manual-qr') return route.continue();
    const request = route.request();
    const reply = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (request.method() === 'GET') return reply(url.searchParams.get('branchId') === 'branch-second' ? { enabled: false, revision: null } : record);
    const body = request.postDataJSON();
    assert(body.companyId === 'company-fixture' && body.branchId === 'branch-main', 'wrong branch mutation');
    if (rejectSave) return reply({ detail: 'The QR was changed by another user. Reload before making changes.' }, 409);
    if (request.method() === 'PUT') {
      saves++; record = { enabled: true, revision, imageData: body.imageData, label: body.label }; return reply(record);
    }
    removals++; record = { enabled: false, revision }; return reply(record);
  });
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('http://127.0.0.1:5191/manual-qr/branch-main');
  await page.getByLabel('Upload QR image', { exact: true }).waitFor();
  await page.addStyleTag({content:'*,*::before,*::after{transition:none!important;animation:none!important}'});
  assert(await page.getByRole('button', { name: 'Review and save QR' }).isDisabled(), 'empty upload should be disabled');
  await page.evaluate(() => window.__manualFixture.setRole('manager'));
  await page.getByLabel('Upload QR image', { exact: true }).waitFor();
  await page.getByLabel('Upload QR image', { exact: true }).setInputFiles({ name: 'not-a-qr.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') });
  await page.getByRole('alert').filter({ hasText: 'Choose a PNG or JPEG' }).waitFor();
  checks.push('manager can open uploader; SVG rejected');
  await page.getByLabel('Upload QR image', { exact: true }).setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.getByLabel('Recipient / payment label', { exact: true }).fill('GCash · Main branch');
  await page.getByLabel('I scanned this QR and checked that it belongs to the correct merchant.').check();
  const saveButton = page.getByRole('button', {name:'Review and save QR'});
  await saveButton.hover();
  assert(await saveButton.evaluate(element => getComputedStyle(element).boxShadow === 'none'), 'primary hover should not add a floating shadow');
  await page.mouse.down();
  assert(await saveButton.evaluate(element => getComputedStyle(element).transform === 'none'), 'press should not scale the primary action');
  await page.mouse.move(1, 1);
  await page.mouse.up();
  checks.push('primary hover and press retain a plain, stationary control');
  await page.getByRole('button', { name: 'Review and save QR' }).click();
  const dialog = page.getByRole('dialog');
  assert(await dialog.getByRole('button', { name: 'Save QR for branch' }).isDisabled(), 'password required');
  const dialogStyle = await dialog.evaluate(element => {
    const style = getComputedStyle(element);
    return { radius: parseFloat(style.borderRadius), shadow: style.boxShadow, background: style.backgroundColor };
  });
  assert(dialogStyle.radius <= 12, 'confirmation should have restrained corners');
  assert(await dialog.getByRole('button', {name:'Close dialog'}).evaluate(element => element.getBoundingClientRect().height >= 48 && element.getBoundingClientRect().width >= 48), 'close target below 48px');
  await dialog.getByRole('button', {name:'Keep current setup'}).focus();
  await page.keyboard.press('Tab');
  assert(await dialog.getByRole('button', {name:'Close dialog'}).evaluate(element => element === document.activeElement), 'dialog should retain keyboard focus');
  checks.push('plain confirmation, 48px close target and keyboard focus trap');
  await dialog.getByLabel('Confirm your password').fill('wrong');
  await dialog.getByRole('button', { name: 'Save QR for branch' }).click();
  await dialog.getByRole('alert').filter({ hasText: 'Incorrect password' }).waitFor();
  assert(saves === 0, 'wrong password must not upload');
  await dialog.getByLabel('Confirm your password').fill('fixture-password');
  await dialog.getByRole('button', { name: 'Save QR for branch' }).click();
  await page.getByRole('status').filter({ hasText: 'QR saved for this branch' }).waitFor();
  assert(saves === 1, 'exactly one upload'); checks.push('password confirmation; manager saves branch QR once');
  for (const width of [320, 390, 1280]) for (const theme of ['light', 'dark']) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${width}/${theme} overflow`);
    const ui = await page.evaluate(() => {
      const panel = document.querySelector('.manual-qr__panel'), preview = document.querySelector('.manual-qr__preview');
      const buttons = [...document.querySelectorAll('.manual-qr button')];
      const contrast = element => {
        const rgb = value => (value.match(/[\d.]+/g) || []).map(Number);
        const compose = (front, back) => {
          const alpha = front[3] ?? 1;
          return front.slice(0,3).map((channel,index) => channel*alpha + back[index]*(1-alpha));
        };
        const parents = []; for(let node=element; node; node=node.parentElement) parents.unshift(node);
        let background = [255,255,255];
        for(const node of parents) background = compose(rgb(getComputedStyle(node).backgroundColor), background);
        const luminance = channels => channels.map(channel => { const n=channel/255; return n<=.04045?n/12.92:((n+.055)/1.055)**2.4; }).reduce((sum,n,index)=>sum+n*[.2126,.7152,.0722][index],0);
        const text = luminance(rgb(getComputedStyle(element).color)), back = luminance(background);
        return (Math.max(text,back)+.05)/(Math.min(text,back)+.05);
      };
      return { panelRadius: parseFloat(getComputedStyle(panel).borderRadius), previewWidth: preview.getBoundingClientRect().width,
        controls: buttons.map(element => ({ height:element.getBoundingClientRect().height, transform:getComputedStyle(element).transform, contrast:contrast(element) })),
        helpContrast: contrast(document.querySelector('.manual-qr__help')) };
    });
    assert(ui.panelRadius <= 12 && ui.previewWidth <= 241, `${width}/${theme}: surface or preview oversized`);
    assert(ui.controls.every(button => button.height >= 48 && button.transform === 'none' && button.contrast >= 4.5), `${width}/${theme}: control size/contrast/motion failed ${JSON.stringify(ui)}`);
    assert(ui.helpContrast >= 4.5, `${width}/${theme}: helper text contrast`);

    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: `/tmp/manual-qr-${width}-${theme}.png`, fullPage: true });
    checks.push(`${width}px/${theme}: no overflow, restrained surfaces, 48px controls and readable text`);
  }
  await page.getByLabel('Recipient / payment label', {exact:true}).fill('Unsaved label edit');
  assert(await page.getByRole('img', {name:'Current manual payment QR for GCash · Main branch', exact:true}).count() === 1, 'saved QR alternative text must retain its saved recipient');
  await page.getByLabel('Recipient / payment label', {exact:true}).fill('GCash · Main branch');
  checks.push('saved image alternative text retains the actual saved recipient');
  await page.setViewportSize({width:320,height:900});
  await page.evaluate(() => document.documentElement.style.fontSize='200%');
  assert(await page.evaluate(() => document.documentElement.scrollWidth<=innerWidth+1), '2x text overflow');
  checks.push('320px at 2x text: no horizontal overflow');
  await page.evaluate(() => document.documentElement.style.fontSize='');
  await page.getByLabel('Replace QR image', { exact: true }).setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.getByLabel('I scanned this QR and checked that it belongs to the correct merchant.').check();
  await page.getByRole('button', { name: 'Review and save QR' }).click();
  await dialog.getByLabel('Confirm your password').fill('fixture-password');
  rejectSave = true;
  await dialog.getByRole('button', { name: 'Save QR for branch' }).click();
  await dialog.getByRole('alert').filter({ hasText: 'changed by another user' }).waitFor();
  assert(saves === 1, 'stale upload should not save');
  await dialog.getByRole('button', { name: 'Keep current setup' }).click();
  assert(await page.getByRole('button', {name:'Review and save QR'}).evaluate(element => element === document.activeElement), 'confirmation should restore focus');
  checks.push('stale-write conflict preserves draft and restores keyboard focus');
  rejectSave = false;
  await page.getByRole('button', { name: 'Remove current QR' }).click();
  await dialog.getByLabel('Confirm your password').fill('fixture-password');
  await dialog.getByRole('button', { name: 'Confirm removal' }).click();
  await page.getByRole('status').filter({ hasText: 'Manual QR removed' }).waitFor();
  assert(removals === 1, 'one removal'); checks.push('manager removal with confirmation');
  await page.evaluate(() => window.__manualFixture.setBranch('branch-second'));
  await page.getByText('Second branch · Owner and branch manager settings', { exact: true }).waitFor();
  assert(await page.getByLabel('Recipient / payment label', { exact: true }).inputValue() === '', 'branch change clears destination');
  checks.push('branch switch clears destination and draft');
  await page.evaluate(() => window.__manualFixture.setRole('staff'));
  await page.getByText('Access denied', { exact: true }).waitFor();
  assert(await page.locator('input[type=file]').count() === 0, 'staff uploader must not exist');
  checks.push('staff denied management');
  assert(errors.length === 0, errors.join('\n'));
  return { checks, count: checks.length, saves, removals, pageErrors: errors, emulator: false };
}
