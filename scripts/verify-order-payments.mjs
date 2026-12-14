/** Run with Playwright available to Node and web-design-preview.mjs already running. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const base = 'http://127.0.0.1:5192';
const browser = await chromium.launch();
const errors = [];
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.routeWebSocket('**/*', socket => {
    if (new URL(socket.url()).origin === 'ws://127.0.0.1:5192') socket.connectToServer();
    else socket.close();
  });
  const checkLayout = async () => {
    const issues = await page.evaluate(() => {
      const nodes = [document.documentElement, ...document.querySelectorAll('.ord-card,.ord-review,.ord-review dd,.workflow-toolbar,[role=dialog],.modal__body')];
      return nodes.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className || el.tagName);
    });
    assert.deepEqual(issues, [], 'horizontal overflow: ' + issues.join(', '));
    assert.equal(await page.evaluate(() => window.__fixtureWrites || 0), 0);
  };
  const labels = { reported: 'QR payment reported · unverified', counter: 'Pay at counter · unpaid',
    confirmed: 'QR Ph payment · confirmed', pending: 'QR Ph refund · pending', refunded: 'QR Ph payment · refunded', unknown: 'Payment unknown' };
  for (const [width, theme, role] of [[390,'light','staff'], [320,'dark','manager'], [1280,'light','owner']]) {
    await page.setViewportSize({ width, height: 880 });
    const visit = async route => {
      await page.goto(`${base}/${route}/main-branch`);
      await page.waitForFunction(() => window.__designFixture);
      await page.evaluate(({theme, width, role}) => {
        window.__designFixture.setRole(role);
        document.documentElement.dataset.theme = theme;
        document.documentElement.style.fontSize = width === 320 ? '200%' : '';
      }, { theme, width, role });
    };
    await visit('orders');
    const cards = page.locator('.ord-card');
    await cards.first().waitFor();
    assert.equal(await cards.count(), 30);
    if (width < 600) {
      const nav = page.getByRole('navigation', { name: 'Primary' });
      const buttons = nav.getByRole('button');
      assert.equal(await buttons.count(), 5);
      assert.deepEqual(await buttons.evaluateAll(items => items.filter(el => {
        const box = el.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el.lastChild);
        return box.width < 48 || box.height < 48 || box.right > innerWidth || box.bottom > innerHeight
          || el.scrollWidth > el.clientWidth + 1 || range.getClientRects().length !== 1;
      }).map(el => el.innerText)), [], 'nav labels must fit on a single line');
      await nav.getByRole('button', {name:'More'}).click();
      const more = page.getByRole('dialog', {name:'More navigation'});
      await more.getByRole('button', {name:'Help & support'}).waitFor();
      assert.equal(await more.getByRole('button', {name:'Manual payment QR'}).count(), role === 'manager' ? 1 : 0);
      assert.equal(await more.getByRole('button', {name:'Customer payments'}).count(), 0);
      await checkLayout();
      await page.keyboard.press('Escape');
      await more.waitFor({state:'hidden'});
    }
    assert.equal(await cards.locator('.pill--success').count(), 5, 'only confirmed QR Ph should appear successful');
    const review = page.locator('.ord-review');
    const toggle = review.locator('summary');
    assert.equal(await toggle.count(), 1, 'Orders needs a payment review');
    assert.ok(await toggle.evaluate(el => el.getBoundingClientRect().height >= 48));
    await toggle.focus();
    await page.keyboard.press('Enter');
    const rows = review.locator('dl > div');
    assert.equal(await rows.count(), 6);
    assert.ok(await rows.first().evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 0.93 * parseFloat(getComputedStyle(document.documentElement).fontSize)), 'review text respects root text scale');
    assert.match(await review.innerText(), /not payments received/i);
    for (const label of Object.values(labels)) assert.match(await rows.filter({hasText:label}).innerText(), /5 orders/);
    assert.equal(await review.locator('button,input,select').count(), 0, 'payment review is read-only');
    await checkLayout();
    const select = page.getByRole('combobox', {name: 'Payment'});
    assert.ok(await select.evaluate(el => el.getBoundingClientRect().height >= 48));
    for (const [key, label] of Object.entries(labels)) {
      await select.selectOption(key);
      assert.equal(await rows.count(), 1);
      assert.equal(await rows.locator('dt').innerText(), label);
      assert.equal(await cards.count(), 5);
      assert.equal(await cards.filter({hasText: label}).count(), 5);
      await checkLayout();
    }
    await select.selectOption('reported');
    await page.getByLabel('Search orders').fill('cafe0000');
    assert.equal(await cards.count(), 1);
    assert.equal(await rows.locator('strong').innerText(), '₱100.00');
    assert.equal(await rows.locator('span').innerText(), '1 order');
    await page.getByLabel('From', {exact:true}).fill('2099-01-01');
    await page.getByText('No orders match').waitFor();
    assert.equal(await review.count(), 0);
    await page.getByRole('button',{name:'Clear filters'}).click();
    assert.equal(await cards.count(), 30);
    assert.equal(await select.inputValue(), '');
    const dialog = page.getByRole('dialog');
    await cards.first().click();
    await dialog.getByText('Order #CAFE0000', {exact:true}).waitFor();
    await dialog.getByText(/Check the merchant account/).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /trash|mark as paid/i);
    await checkLayout();
    if (process.env.ORDER_SCREENSHOTS) await page.screenshot({animations:'disabled',path:`${process.env.ORDER_SCREENSHOTS}/detail-${width}.png`});
    await page.keyboard.press('Escape');
    await cards.nth(2).click();
    await dialog.getByText(labels.confirmed).waitFor();
    await page.evaluate(() => window.simulateRefund('cafe0002-1111-4444-8888-111111111111'));
    await dialog.getByText(labels.pending).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /provider confirmed this payment/i);
    await page.keyboard.press('Escape');
    await checkLayout();
    if (process.env.ORDER_SCREENSHOTS) await page.screenshot({animations:'disabled',path:`${process.env.ORDER_SCREENSHOTS}/orders-${width}.png`});
    await toggle.click();
    const changed = rows.filter({hasText:labels.confirmed});
    assert.equal(await changed.locator('span').innerText(), '4 orders');
    assert.equal(await changed.locator('strong').innerText(), '₱600.00');
    assert.equal(await rows.filter({hasText:labels.pending}).locator('span').innerText(), '6 orders');
    await checkLayout();
    if (process.env.ORDER_SCREENSHOTS) {
      await toggle.evaluate(el => {
        const top = Math.max(...[...document.querySelectorAll('.shell__topbar,.shell__mobileHeader')]
          .map(header => header.getBoundingClientRect().bottom));
        window.scrollBy({top:el.getBoundingClientRect().top - top - 12, behavior:'instant'});
      });
      await page.screenshot({animations:'disabled',path:`${process.env.ORDER_SCREENSHOTS}/review-${width}.png`});
    }
    if (role !== 'staff') {
      await visit('analytics-history');
      await page.getByText(/Included order value:/).waitFor();
      for (const label of Object.values(labels)) assert.equal(await page.locator('tbody tr').filter({hasText:label}).count(), 5);
      await checkLayout();
      await visit('home');
      await page.getByText("Today's Order Value", {exact:true}).waitFor();
      await page.getByText(/not payments received/i).waitFor();
      assert.doesNotMatch(await page.locator('.dash__summary').innerText(), /estimated profit/i);
      await checkLayout();
    }
    console.log(`Passed: ${width}px ${theme} ${role}, ${width === 320 ? 200 : 100}% text`);
  }
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
