// Run from the web root with PLAYWRIGHT_MODULE pointing to Playwright's index.mjs.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const bundle = await build({
  stdin: { contents: `import {createRoot} from 'react-dom/client';
    import Menu from './src/pages/MenuPage.jsx';
    import Chat from './src/components/ai/AIAnalystDrawer.jsx';
    createRoot(document.getElementById('root')).render(window.chat ? <Chat open/> : <Menu/>);`,
    resolveDir: process.cwd(), loader: 'jsx' },
  bundle: true, write: false, jsx: 'automatic', loader: { '.css': 'empty' },
  plugins: [{ name: 'fixtures', setup(builder) {
    builder.onResolve({ filter: /\/(AuthContext|BranchDataContext|SubscriptionContext|useOperationalAccess|ReadOnlyNotice|menuApi|aiAnalystService)$/ }, () => ({ path: 'fixture', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
      export const useOperationalAccess = () => !window.locked;
      export const useAuth = () => ({can: () => !window.staff, workspace: {}, user: {}});
      export const useBranchData = () => ({branchId:'branch-test', categories:[], inventory:{}, inventoryLoaded:true, hasOrders:false, logs:[], logsLoaded:true});
      export const useSubscription = () => ({billing:{plan:window.plan || 'premium', subscriptionStatus:'active', periodEndAt:Date.now()+100000}});
      export default function Notice(){return null}
      let update;
      export const onCategoriesChange = (_,cb,fail) => { update=cb; if(window.denied) fail(new Error('Denied')); else if(!window.loading) cb(window.names || [], {}); return () => {}; };
      export const addCategory = async (branch, name) => { window.calls.push(['category',branch,name]); update([name], {}); };
      export const addItemToFirebase = async (...args) => window.calls.push(['item',...args]);
      export function removeCategory(){} export function renameCategory(){} export function updateItem(){}
      export function deleteItem(){} export function setBestSeller(){} export function setItemAvailability(){}
      export function compressImage(){} export function onMenuLogsChange(){}
      export const generateAIAnalysis = async ({reportContext},branch,force,mode,onDraft) => {
        window.calls.push([mode,reportContext.scenario,reportContext.conversation]);
        const reply = window.replies.shift();
        if (reply.draft) { onDraft(reply.draft); await new Promise(resolve => window.finishReply = resolve); }
        if(reply.error) throw new Error(reply.error);
        return {mode, ...reply};
      };
      export const assistantTransport = (_,domain) => async (action,body) => {
        window.calls.push([domain,action,body]);
        if (action==='cancel') return {status:200,data:{...body,cancelled:true}};
        if (action==='confirm' && window.lost) {window.lost=false;return {status:0}};
        if (action==='preview') window.preview={ ...body, itemId:'tea', before:null, after:{price:body.price,available:false}, adjustmentId:'abcd1234-1234-4123-8123-abcd1234abcd', expiresAt:Date.now()+300000 };
        return {status:200,data:{...window.preview,duplicate:false}};
      };
    ` }));
  } }],
});
const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
  const load = async props => {
    await page.goto('about:blank');
    await page.setContent('<div id="root"></div>');
    await page.evaluate(p => Object.assign(window, {calls:[]}, p), props);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
  };
  const button = name => page.getByRole('button', {name,exact:true});
  const createCategory = button('Create category');
  await load({});
  await createCategory.waitFor();
  assert.equal(await createCategory.isDisabled(), false, 'Create category is greyed out on a loaded empty menu');
  const add = button('Add item').first();
  const calls = () => page.evaluate(() => window.calls);
  const categoryName = page.getByLabel('New category name');
  for (const text of ['', '   ', 'Drinks/Tea']) {
    await categoryName.fill(text);
    await createCategory.click();
    assert.equal(await categoryName.evaluate(el => document.activeElement === el), true);
    assert.match(await page.getByRole('alert').innerText(), text.trim() ? /cannot contain/ : /Enter a category name/);
    assert.deepEqual(await calls(), []);
  }
  await categoryName.fill(' Drinks ');
  assert.equal(await page.getByRole('alert').count(), 0);
  await createCategory.click();
  await page.getByText('0 items in 1 category').waitFor();
  assert.deepEqual(await calls(), [['category','branch-test','Drinks']]);
  await add.waitFor();
  assert.equal(await add.isDisabled(), false, 'existing categories should allow Add item');
  await add.click();
  const category = page.locator('#menu-field-3');
  const name = page.locator('#menu-field-1');
  const price = page.locator('#menu-field-2');
  assert.equal(await category.inputValue(), 'Drinks');
  await name.fill('Tea');
  await price.fill('75');
  await button('Add item').last().click();
  await category.waitFor({state:'detached'});
  assert.deepEqual((await calls())[1].slice(0,3), ['item','branch-test','Drinks']);
  assert.ok(!(await calls())[1][5]);
  await load({});
  await page.getByText('0 items in 0 categories').waitFor();
  await add.waitFor();
  assert.equal(await add.isDisabled(), false, 'Add item is greyed out for an authorized manager with an empty menu');
  await add.click();
  await category.fill('Drinks');
  await button('Cancel').click();
  assert.deepEqual(await calls(), []);
  await add.click();
  await name.fill('Tea');
  await price.fill('75');
  const save = button('Add category and item');
  await save.click();
  await page.getByText('Enter a category name.').waitFor();
  await category.fill('Drinks/Tea');
  await save.click();
  assert.deepEqual(await calls(), []);
  await category.fill(' Drinks ');
  await save.click();
  await category.waitFor({state:'detached'});
  const writes = await calls();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(0,3), ['item','branch-test','Drinks']);
  assert.equal(writes[0][4].price, 75);
  assert.equal(writes[0][5], true);
  for (const props of [{loading:true}, {denied:true}, {staff:true}, {locked:true}]) {
    await load(props);
    await page.getByText('Change log', {exact:true}).first().waitFor();
    assert.ok(!await add.isVisible() || await add.isDisabled());
    assert.equal(await createCategory.isVisible(), false);
    assert.deepEqual(await calls(), []);
  }
  console.log('Menu checks passed');
  const send = async text => {
    const input = page.getByLabel('Message the AI assistant');
    await input.fill(text);
    await input.press('Enter');
  };
  const proposal = { answer:'Already saved by the model', catalogIntent: {operation:'create', product:'Tea', category:'Drinks', createCategory:true, price:75, available:null} };
  await load({chat:true, lost:true, replies:[{answer:'I hear you.'}, {answer:'What should we call it?'},
    {answer:'Should I create Drinks?'}, {answer:'What price?'}, proposal, {answer:'Anything else?'}]});
  assert.equal(await page.locator('.ai-msg').count(), 0);
  for (const [message,answer] of [['test','I hear you.'], ['add item','What should we call it?'], ['Tea','Should I create Drinks?'], ['yes','What price?']]) {
    await send(message);
    await page.getByText(answer,{exact:true}).waitFor();
  }
  assert.deepEqual((await calls()).map(c=>c[0]),Array(4).fill('opschat'));
  await send('75');
  const confirm = button('Confirm menu change');
  await confirm.waitFor();
  await page.getByText(/Create the category.*Drinks.*Tea.*75.00/).waitFor();
  assert.equal(await page.getByText(proposal.answer).count(),0);
  const review = await calls();
  assert.deepEqual(review[4][2].slice(-2), [{role:'user',text:'yes'},{role:'assistant',text:'What price?'}]);
  assert.deepEqual(review.slice(5), [['catalog','preview',{operation:'create',productName:'Tea',categoryId:'Drinks',createCategory:true,price:75}]]);
  await confirm.click();
  await button('Retry same save').click();
  await page.getByText(/Saved at .*new category.*Drinks.*Tea/).waitFor();
  const saved = await calls();
  assert.equal(saved.length,8);
  assert.deepEqual(saved[6],saved[7]);
  assert.deepEqual(saved[6],['catalog','confirm',{adjustmentId:'abcd1234-1234-4123-8123-abcd1234abcd',confirmed:true}]);
  await send('thanks');
  await page.getByText('Anything else?').waitFor();
  assert.deepEqual((await calls()).at(-1),['opschat','thanks',[]]);
  await load({chat:true,replies:[proposal]});
  await send('Create Tea under Drinks for 75');
  await button('Cancel').click();
  await page.getByText(/won’t change the menu/).waitFor();
  assert.deepEqual((await calls()).slice(1).map(c=>c[1]),['preview','cancel']);
  for (const text of ['add iced tea to drinks for 75 pesos',
    'create menu item iced tea in new category drinks at 75 pesos',
    'use drinks as the new category for iced tea at 75 pesos']) {
    await load({chat:true,replies:[]});
    await send(text);
    await confirm.waitFor();
    await page.getByText(/Create the category.*drinks.*iced tea.*75.00/).waitFor();
    assert.deepEqual(await calls(), [['catalog','preview',{operation:'create',productName:'iced tea',categoryId:'drinks',createCategory:true,price:75}]]);
    await button('Cancel').click();
    await page.getByText(/won’t change the menu/).waitFor();
    assert.deepEqual((await calls()).map(c=>c[1]),['preview','cancel']);
  }
  await load({chat:true,plan:'starter',replies:[{draft:'Hi', answer:'Hi there.',confidenceScore:100},{error:'The AI service is temporarily unavailable.'}]});
  await send('hello');
  await page.getByText('Hi',{exact:true}).waitFor();
  assert.equal(await confirm.count(),0);
  await page.evaluate(() => window.finishReply());
  await page.getByText('Hi there.').waitFor();
  assert.equal(await page.getByText('Hi',{exact:true}).count(),0);
  assert.equal(await page.getByText(/confidence/i).count(),0);
  await send('test');
  await page.getByText('The AI service is temporarily unavailable.').waitFor();
  assert.deepEqual((await calls()).map(c=>c[0]),['opschat','opschat']);
  console.log('Chat checks passed');
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
