import test from 'node:test';
import assert from 'node:assert/strict';
import { assistantConversation, assistantProposal, assistantReference, awaitingReply } from './assistantConversation.js';

const tea = { _itemId: 'tea', _category: 'Drinks', productName: 'Mango Tea', _sizeName: 'Medium', unit: 'units' };
const launch = 'Create a product then add 6 more then make it available';

// Echo exact preview fields so the real handlers still check the operation and receipt.
function chat(inventory = [tea]) {
  const calls = [];
  let preview;
  const transport = domain => async (action, body) => {
    calls.push([domain, action, body]);
    if (action === 'cancel') return { status: 200, data: { ...body, cancelled: true } };
    if (action === 'confirm') {
      assert.deepEqual(body, { adjustmentId: preview.adjustmentId, confirmed: true });
      return { status: 200, data: { ...preview, duplicate: false } };
    }
    const before = body.operation === 'create' ? null : { price: 95, available: false };
    preview = { ...body, itemId: 'tea', adjustmentId: crypto.randomUUID(), expiresAt: Date.now() + 300000,
      ...(domain === 'stock' ? { before: 0, after: body.amount } :
        { before, after: { price: body.price ?? 95, available: body.available ?? false } }) };
    return { status: 200, data: preview };
  };
  const request = (text, prior, options) => ({ text, state: prior?.state, preferences: prior?.preferences,
    inventory, inventoryLoaded: true, categories: ['Drinks'], enabled: true, branchLabel: 'Main',
    logsLoaded: true, logs: [{ orderNumber: 'ABCDEFFF', timestamp: 42, items: [{ name: 'Cake', quantity: 1 }] }],
    transports: { catalog: transport('catalog'), stock: transport('stock') }, ...options });
  const send = (...args) => assistantConversation(request(...args));
  const propose = (text, hints, history = [], prior, options) => assistantProposal(request(text, prior, options), hints, history);
  return { send, propose, calls };
}

test('complete peso-priced creations go directly to one cancellable preview on the first menu', async () => {
  for (const text of ['add iced tea to drinks for 75 pesos',
    'create menu item iced tea in new category drinks at 75 pesos',
    'use drinks as the new category for iced tea at 75 pesos']) {
    const { send, calls } = chat([]);
    const preview = await send(text, null, { categories: [] });
    assert.ok(preview.state.preview);
    assert.deepEqual(calls, [['catalog', 'preview', { operation: 'create', categoryId: 'drinks',
      productName: 'iced tea', price: 75, createCategory: true }]]);
    await send('Cancel', preview);
    assert.deepEqual(calls.map(c => c[1]), ['preview', 'cancel']);
  }
});

test('only complete, unambiguous creations bypass chat and existing categories are reused', async () => {
  const { send, calls } = chat([]);
  const command = 'add iced tea to drinks for ₱75';
  for (const text of ['add 5 iced tea to drinks for ₱75', 'should I ' + command, command + ' if possible',
    'add tea and cake to drinks for 75 pesos', 'add tea to drinks for ₱75.001', 'add stock to drinks for ₱75']) {
    assert.equal(await send(text), null, text);
  }
  assert.equal(await send(command, null, { enabled: false }), null);
  assert.equal(await send(command, null, { inventoryLoaded: false }), null);
  assert.equal(calls.length, 0);
  await send(command);
  assert.deepEqual(calls, [['catalog', 'preview', { operation: 'create', categoryId: 'Drinks', productName: 'iced tea', price: 75 }]]);
});

test('a guided creation asks for details and carries only the saved identity between domains', async () => {
  const inventory = [];
  const { send, calls } = chat(inventory);
  const first = await send(launch);
  assert.match(first.text, /Step 1 of 3.*call/);
  const product = await send('Mango Tea', first);
  assert.deepEqual(product.state.choices, ['Drinks']);
  const priced = await send('Drinks', product);
  assert.equal(calls.length, 0);
  const create = await send('95', priced);
  assert.equal(create.state.preview.operation, 'create');
  const created = await send('yes', create);
  assert.deepEqual(created.state.choices, ['Next step']);
  assert.equal((await send('yes', created)).state, created.state);
  assert.equal(calls.length, 2);
  inventory.push(tea);
  const stock = await send('Next step', created);
  assert.match(stock.text, /Step 2 of 3.*6 units/);
  assert.equal(calls[2][2].itemId, 'tea');
  const stocked = await send('Confirm stock change', stock);
  assert.equal(calls.length, 4);
  const availability = await send('continue', stocked);
  assert.match(availability.text, /Step 3 of 3.*available/);
  assert.deepEqual(calls[4][2], { categoryId: 'Drinks', itemId: 'tea', productName: 'Mango Tea', operation: 'availability', available: true });
  const done = await send('confirm', availability);
  assert.equal(awaitingReply(done.state), false);
  assert.match(done.text, /last step/);
  assert.deepEqual(calls.map(([domain, action]) => `${domain}:${action}`),
    ['catalog:preview', 'catalog:confirm', 'stock:preview', 'stock:confirm', 'catalog:preview', 'catalog:confirm']);
});

test('stop, stale and uncertain outcomes never silently advance a plan', async () => {
  const { send, calls } = chat();
  const start = () => send('add 3 Mango Tea then set its price to 100');
  const stopped = await send('cancel', await start());
  assert.deepEqual(stopped.state, {});
  assert.equal(calls[1][1], 'cancel');
  const fail = status => ({ transports: { stock: async () => ({ status }) } });
  const stale = await send('yes', await start(), fail(409));
  assert.match(stale.text, /stopped the sequence/);
  assert.deepEqual(stale.state, {});
  const unknown = await send('confirm', await start(), fail(0));
  assert.ok(unknown.state.uncertain);
  assert.ok((await send('continue', unknown)).state.uncertain);
  const recovered = await send('Retry same save', unknown, { retry: true });
  assert.equal(calls.at(-1)[2].adjustmentId, unknown.state.preview.adjustmentId);
  assert.ok(recovered.state.next);
  assert.deepEqual((await send('cancel', recovered)).state, {});
  assert.ok(calls.every(([domain]) => domain === 'stock'));
});

test('rejects malformed sequences and keeps an unfinished request local', async () => {
  const { send, calls } = chat();
  for (const suffix of ['then yes', 'then', 'then cancel', 'then confirm', 'then A then B then C']) {
    assert.match((await send(`add 4 Mango Tea ${suffix}`)).text, /up to three/);
  }
  assert.match((await send('x'.repeat(2001))).text, /2,000/);
  const pending = await send('add Mango Tea then make it available');
  assert.ok(awaitingReply(pending.state));
  assert.ok(awaitingReply((await send('yes', pending)).state));
  assert.equal((await send('confirm', pending, { hint: { operation: 'add' } })).state, pending.state);
  assert.deepEqual((await send('stop', pending)).state, {});
  assert.equal(await send('How are sales?'), null);
  assert.equal(calls.length, 0);
});

test('ordinary messages and incomplete requests go to the model, not a local script', async () => {
  const { send, calls } = chat();
  const prefs = await send('keep it short', await send('Call me Jo'));
  assert.deepEqual(prefs.preferences, { name: 'Jo', brief: true });
  for (const text of ['test', 'hello', 'thanks', 'salamat', 'help', 'add item', 'add 3 Mango Tea', 'latest order', 'yes', 'how are sales?']) {
    assert.equal(await send(text, prefs), null, text);
  }
  assert.deepEqual((await send('reset preferences', prefs)).preferences, {});
  assert.deepEqual(calls, []);
});

const user = text => ({ role: 'user', text });
const ai = text => ({ role: 'assistant', text });
const create = { operation: 'create', product: 'Tea', category: 'Drinks', createCategory: true, price: 75, available: null };
const delivery = { operation: 'add', product: 'Mango Tea', size: 'Medium', unit: 'units', amount: 6 };

test('consent to a suggested category is only a preview; confirm verifies the category receipt', async () => {
  const { send, propose, calls } = chat([]);
  const history = [user('add item'), ai('What name?'), user('Tea for 75'), ai('Create Drinks for it?')];
  const pending = await propose('yes', { catalogIntent: create }, history, null, { categories: [] });
  assert.match(pending.text, /category.*Drinks.*Tea.*75.00.*0 units/);
  assert.deepEqual(calls, [['catalog', 'preview', {operation:'create', productName:'Tea', categoryId:'Drinks', price:75, createCategory:true}]]);
  assert.equal((await propose('yes', { stockIntent: delivery }, [], pending)).state, pending.state);
  const mismatch = await send('yes', pending, { transports: { catalog: async () => ({status:200, data: { ...pending.state.preview, createCategory:undefined, duplicate:false }}) } });
  assert.ok(mismatch.state.uncertain);
  const saved = await send('Retry same save', mismatch, {retry:true});
  assert.match(saved.text, /Saved.*category.*Drinks.*Tea/);
  assert.equal(calls.length, 2);
});

test('an explicit category resolves against the live menu without an empty or repeated choice', async () => {
  for (const categories of [[], ['Drinks']]) {
    const { propose, calls } = chat([]);
    const catalogIntent = { ...create, createCategory: !!categories.length };
    const review = await propose('Add Tea to Drinks for 75', { catalogIntent }, [], null, { categories });
    assert.equal(review.state.preview?.categoryId, 'Drinks');
    assert.equal(review.state.preview.createCategory, categories.length ? undefined : true);
    assert.deepEqual(calls.map(([, action]) => action), ['preview']);
  }
});

test('a numbered product or category is not a second price or a source of invented prices', async () => {
  const { propose, calls } = chat([]);
  const catalogIntent = { ...create, product: 'Combo 1', category: 'Meals 2' };
  const run = (text, price = 75) => propose(text, { catalogIntent: { ...catalogIntent, price } }, [], null, { categories: [] });
  for (const [text, price] of [['Create Combo 1 under Meals 2', 1], ['Create Combo 1 under Meals 2', 2],
    ['Create Combo 1 under Meals 2 for 75 or 80', 75], ['Create Combo 1 under Meals 2 for -75', 75]]) {
    assert.ok(!(await run(text, price)).state.preview);
  }
  assert.equal((await run('Create Combo 1 under Meals 2 for ₱75')).state.preview?.after.price, 75);
  assert.deepEqual(calls.map(([, action]) => action), ['preview']);
});

test('stale numbers, invalid prices and qualified replies cannot complete an item proposal', async () => {
  const { propose, calls } = chat([]);
  const options = { categories: [] };
  const hint = { catalogIntent: { ...create, createCategory: false } };
  await propose('Add Tea under Drinks', hint, [user('We served 75 customers'), ai('Great!')], null, options);
  await propose('Yes, but not there', hint, [user('Add Tea at 75'), ai('Create Drinks?')], null, options);
  for (const text of ['-75', '₱-75', '75%', '75 or -90', '75 to .50']) {
    await propose(text, hint, [user('Add Tea under Drinks for 75'), ai('What price?')], null, options);
  }
  assert.deepEqual(calls, []);
});

test('a clear go-ahead confirms only an already verified review, never a correction or AI question', async () => {
  for (const [text, hints] of [['Add 6 Mango Tea', { stockIntent: delivery }], ['Create Tea in Drinks for ₱75', { catalogIntent: create }]]) {
    const { propose, send, calls } = chat([tea]);
    assert.equal(await send('Yes, go ahead!'), null);
    const review = () => propose(text, hints, [], null, { categories: [] });
    const correction = await send('yes, but change it', await review());
    assert.ok(!correction.saved);
    const saved = await send('Yes, go ahead!', await review());
    assert.ok(saved.saved);
    assert.deepEqual(calls.map(([, action]) => action), ['preview', 'cancel', 'preview', 'confirm']);
  }
});

test('an explicit follow-up uses only the live identity from a verified result, never its verb or count', async () => {
  const { send, propose, calls } = chat();
  const saved = await send('confirm', await propose('Add 6 Mango Tea', { stockIntent: delivery }));
  const catalogIntent = { ...create, operation: 'availability', product: 'Mango Tea', createCategory: false, price: null, available: true };
  const review = await propose('Make it available', { catalogIntent }, [], saved);
  assert.equal(review.state.preview?.operation, 'availability');
  const available = await send('confirm', review);
  const again = await propose('Add 9 more', { stockIntent: { ...delivery, amount: 9 } }, [], available);
  assert.equal(again.state.preview?.after, 9);
  assert.deepEqual(calls.map(([, action]) => action), ['preview', 'confirm', 'preview', 'confirm', 'preview']);
});

test('follow-up context exposes only verified labels, with no stale targets or inferred quantities', async () => {
  const { send, propose, calls } = chat();
  const first = await propose('Add 6 Mango Tea', { stockIntent: delivery });
  const ref = (prior, text = 'Add 8 more', inventory = [tea], branch = 'Main') =>
    assistantReference(prior.state, text, ['Drinks'], inventory, branch);
  assert.equal(ref(first), null);
  const saved = await send('confirm', first);
  const labels = { product: 'Mango Tea', category: 'Drinks' };
  assert.deepEqual(ref(saved), labels);
  assert.deepEqual(ref(saved, 'Change its price to 80'), labels);
  for (const text of ['hello', '8', 'yes', 'How much more did we sell?', 'add 8 more Coffee', 'add 8 more at Uptown']) {
    assert.equal(ref(saved, text), null, text);
  }
  assert.equal(ref(saved, 'Make it available', [tea], 'Other'), null);
  assert.equal(ref(saved, 'Make it available', [{ ...tea, _itemId: 'replacement' }]), null);
  assert.equal(ref(saved, 'Add 8 more', [tea, { ...tea, _sizeName: 'Large' }]), null);
  for (const patch of [{ amount: 6 }, { product: 'Coffee' }, { size: 'Large' }, { operation: 'remove' }]) {
    const result = await propose('Add 8 more', { stockIntent: { ...delivery, amount: 8, ...patch } }, [], saved);
    assert.ok(!result.state.preview);
  }
  assert.deepEqual(calls.map(([, action]) => action), ['preview', 'confirm']);
});

test('stock interpretation uses recent operator facts and local keys only', async () => {
  const { propose, calls, send } = chat();
  const review = await propose('anim na units po', { stockIntent: { ...delivery, itemId:'untrusted' } }, [user('May delivery para sa Mango Tea'), ai('Ilan?')]);
  assert.deepEqual(calls, [['stock', 'preview', {operation:'add', amount:6, unit:'units', size:'Medium', productName:'Mango Tea', categoryId:'Drinks', itemId:'tea'}]]);
  assert.equal(review.state.preview.after, 6);
  await send('cancel', review);
  assert.equal(calls[1][1], 'cancel');
  for (const text of ['add 8 Mango Tea', 'add 6 kg Mango Tea', 'add 6 Large Mango Tea', 'remove 6 Mango Tea', 'add -6 Mango Tea', 'add 6', 'do not add 6 Mango Tea']) {
    assert.ok(!(await propose(text, {stockIntent:delivery})).state.preview, text);
  }
  for (const text of ['Add Mango Tea for 6 pesos', 'Add Mango Tea at PHP 6', 'Add Mango Tea at ₱6']) {
    assert.ok(!(await propose(text, { stockIntent: delivery })).state.preview, text);
  }
  assert.equal(calls.length, 2);
});

test('a fresh stock request does not inherit numbers or restrictions from unrelated turns', async () => {
  const { propose, calls } = chat();
  const past = [user('What if I sold 6 units?'), ai('That depends on the price.')];
  const review = await propose('Add 6 Mango Tea', { stockIntent: delivery }, past);
  assert.equal(review.state.preview.after, 6);
  await propose('Add Mango Tea', { stockIntent: delivery }, [user('We sold 6 yesterday'), ai('Got it.')]);
  assert.equal(calls.length, 1);
});

test('no invented prices, categories, product names, ambiguous targets, or multiple actions', async () => {
  const { propose, calls } = chat([tea, {...tea, _category:'Specials'}]);
  for (const text of ['Tea 75', 'Tea 70 Drinks', 'Drinks 75', 'Tea in Drinks -75']) {
    await propose(text, { catalogIntent:create }, [ai('Try Tea under Drinks for 75')], null, {categories:[]});
  }
  await propose('Add 6 Mango Tea', {stockIntent:delivery});
  await propose('Add 6 Mango Tea', {stockIntent:delivery, catalogIntent:create});
  await propose('Add 6 Mango Tea', {stockIntent:delivery}, [], null, {enabled:false, inventory:[tea]});
  await propose('add Tea in Drinks 75', {catalogIntent:create}, [], null, {inventoryLoaded:false, categories:[]});
  assert.deepEqual(calls, []);
});

test('read-only orders stay local after interpretation, with exact user numbers and fresh follow-ups', async () => {
  const { propose, calls } = chat();
  const latest = await propose('Pinakahuling resibo?', {orderIntent:{target:'latest', number:null, brief:true}});
  assert.match(latest.text, /ABCDEFFF/);
  assert.doesNotMatch(latest.text, /Cake/);
  const previous = {orderIntent:{target:'previous',number:null,brief:false}};
  assert.match((await propose('Ano laman nito?', previous, [], latest)).text, /Cake/);
  assert.match((await propose('refund it', previous, [], latest)).text, /can’t edit/);
  const byNumber = {orderIntent:{target:'number',number:'ABCDEFFF',brief:false}};
  assert.doesNotMatch((await propose('check receipt', byNumber, [ai('ABCDEFFF')])).text, /Cake/);
  assert.match((await propose('check #abcdefff', byNumber)).text, /Cake/);
  assert.deepEqual(calls, []);
});
