import test from 'node:test';
import assert from 'node:assert/strict';
import { assistantConversation, awaitingReply } from './assistantConversation.js';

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
  const send = (text, prior, options) => assistantConversation({ text, state: prior?.state, preferences: prior?.preferences,
    inventory, inventoryLoaded: true, categories: ['Drinks'], enabled: true, branchLabel: 'Main',
    logsLoaded: true, logs: [{ orderNumber: 'ABCDEFFF', timestamp: 42, items: [{ name: 'Cake', quantity: 1 }] }],
    transports: { catalog: transport('catalog'), stock: transport('stock') }, ...options });
  return { send, calls };
}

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
  const pending = await send('add Mango Tea');
  assert.ok(awaitingReply(pending.state));
  assert.ok(awaitingReply((await send('yes', pending)).state));
  assert.equal((await send('confirm', pending, { hint: { operation: 'add' } })).state, pending.state);
  assert.deepEqual((await send('stop', pending)).state, {});
  assert.equal(await send('How are sales?'), null);
  assert.equal(calls.length, 0);
});

test('local preferences, individual orders and read-only refusals need no transport', async () => {
  const { send, calls } = chat();
  const prefs = await send('keep it short', await send('Call me Jo'));
  assert.deepEqual(prefs.preferences, { name: 'Jo', brief: true });
  assert.match((await send('hello', prefs)).text, /Hi, Jo/);
  const order = await send('latest order', prefs);
  assert.doesNotMatch(order.text, /Cake/);
  assert.match((await send('items', order, { preferences: prefs.preferences })).text, /Cake/);
  assert.match((await send('refund it', order)).text, /can’t edit/);
  assert.deepEqual((await send('reset preferences', prefs)).preferences, {});
  assert.equal(calls.length, 0);
  assert.equal((await send('add 3 Mango Tea', order)).state.domain, 'stock');
});
