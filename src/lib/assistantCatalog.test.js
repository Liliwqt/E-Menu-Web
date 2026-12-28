import test from 'node:test';
import assert from 'node:assert/strict';
import { assistantCatalog } from './assistantCatalog.js';

const inventory = { c: { _category: 'Drinks', _itemId: 'coffee', productName: 'Coffee', _sizeName: 'Medium', _menuPrice: 888 } };
const target = { categoryId: 'Drinks', itemId: 'coffee', productName: 'Coffee' };
const adjustmentId = crypto.randomUUID();
const before = { price: 80, available: true };
const preview = { ...target, operation: 'price', adjustmentId, expiresAt: Date.now() + 300000, before, after: { ...before, price: 95 } };
const create = { ...preview, operation: 'create', itemId: 'item-new', productName: 'Mango Tea', before: null, after: { price: 95, available: false } };
const availability = { ...preview, operation: 'availability', after: { ...before, available: false } };
const lookup = { ...preview, operation: 'lookup', after: before, expiresAt: null, adjustmentId: null };
const receipt = { ...preview, duplicate: false };
const priceCommand = 'Set the price of Coffee to 95';
const createCommand = 'Add Mango Tea to the menu in Drinks for 95';
const ok = data => ({ status: 200, data });
const cancelled = ok({ cancelled: true, adjustmentId });
function chat(...responses) {
  const calls = [];
  const post = async (action, body) => {
    calls.push([action, body]);
    assert.ok(responses.length, `Unexpected call: ${action}`);
    return responses.shift();
  };
  const send = (text, previous, overrides) => assistantCatalog({ text, state: previous?.state, inventory, categories: ['Drinks', 'Desserts'],
    branchLabel: 'Main', inventoryLoaded: true, enabled: true, post, ...overrides });
  return { calls, send };
}

test('create asks for literal name, category and price, then waits for separate consent', async () => {
  const { calls, send } = chat(ok(create), ok({ ...create, duplicate: false }));
  const name = await send('Create a product');
  const stillWaiting = await send('yes', name);
  assert.equal(stillWaiting.state, name.state);
  const category = await send('Mango Tea', stillWaiting);
  assert.deepEqual(category.state.choices, ['Drinks', 'Desserts']);
  const price = await send('Drinks', category);
  assert.match(price.text, /base price/);
  assert.deepEqual(calls, []);
  const proposed = await send('95', price);
  assert.match(proposed.text, /Mango Tea.*Drinks.*Main.*₱95.00.*Medium.*0 units.*unavailable/);
  assert.equal(proposed.saved, undefined);
  assert.deepEqual(calls, [['preview', { operation: 'create', productName: 'Mango Tea', categoryId: 'Drinks', price: 95 }]]);
  const saved = await send('Confirm menu change', proposed);
  assert.deepEqual(calls[1], ['confirm', { adjustmentId, confirmed: true }]);
  assert.equal(saved.saved, true);
  assert.deepEqual(saved.state, { context: { branchLabel: 'Main', productName: 'Mango Tea', categoryId: 'Drinks', itemId: 'item-new' } });
  assert.equal(await send('yes', saved), null);
  assert.equal(await send('Actually 100', saved), null);
  assert.equal(await send('Cancel', saved), null);
});

test('lookup uses server price and status, then changes only explicit availability for that item', async () => {
  const { calls, send } = chat(ok(lookup), ok(availability), ok({ ...availability, duplicate: false }),
    { status: 409, data: { detail: 'Add stock before making this item available.' } });
  const found = await send('How much is Coffee?');
  assert.match(found.text, /₱80.00.*available/);
  assert.equal(found.state.preview, undefined);
  for (const text of ['Cancel', 'yes', 'How many coffees are left?', 'Add 5 more', 'How are sales?']) assert.equal(await send(text, found), null);
  const proposed = await send('Make it unavailable', found);
  assert.match(proposed.text, /Make Coffee.*unavailable/);
  const saved = await send('Opo', proposed);
  assert.equal(saved.saved, true);
  const blocked = await send('Make it available', saved);
  assert.match(blocked.text, /Add stock/);
  assert.equal(blocked.state.preview, undefined);
  assert.deepEqual(calls, [['preview', { ...target, operation: 'lookup' }], ['preview', { ...target, operation: 'availability', available: false }],
    ['confirm', { adjustmentId, confirmed: true }], ['preview', { ...target, operation: 'availability', available: true }]]);
});

test('corrections revoke the exact previous ID before a new preview; no auto-confirm', async () => {
  const next = { ...preview, adjustmentId: crypto.randomUUID(), after: { ...before, price: 90 } };
  const { calls, send } = chat(ok(preview), cancelled, ok(next), ok({ adjustmentId: next.adjustmentId, cancelled: true }));
  const first = await send(priceCommand);
  assert.match(first.text, /from ₱80.00 to ₱95.00.*Size/);
  const revised = await send('Actually, 90', first);
  assert.match(revised.text, /₱90.00/);
  const closed = await send('Cancel', revised);
  assert.deepEqual(closed.state, {});
  assert.deepEqual(calls, [['preview', { ...target, operation: 'price', price: 95 }], ['cancel', { adjustmentId }],
    ['preview', { ...target, operation: 'price', price: 90 }], ['cancel', { adjustmentId: next.adjustmentId }]]);
  const creation = chat(ok(create), cancelled, ok({ ...create, adjustmentId: crypto.randomUUID(), after: { price: 0, available: false } }));
  const revisedCreate = await creation.send('Actually make that 0', await creation.send(createCommand));
  assert.equal(revisedCreate.state.preview.after.price, 0);
  assert.deepEqual(creation.calls[2], ['preview', { operation: 'create', price: 0, productName: 'Mango Tea', categoryId: 'Drinks' }]);
  for (const response of [{ status: 0 }, ok({ adjustmentId: 'other', cancelled: true }), ok({ adjustmentId, cancelled: false })]) {
    const failed = chat(ok(preview), response);
    const reply = await failed.send('yes but make it 110', await failed.send(priceCommand));
    assert.match(reply.text, /couldn’t verify cancellation/);
    assert.deepEqual(reply.state, {});
    assert.deepEqual(failed.calls.map(([action]) => action), ['preview', 'cancel']);
  }
});

test('mismatched, expired, no-op or malformed server snapshots never become confirmable', async () => {
  for (const [command, p, patches] of [
    [priceCommand, preview, [{ adjustmentId: 'bad' }, { expiresAt: 0 }, { expiresAt: null }, { operation: 'availability' }, { itemId: 'other' },
      { categoryId: 'wrong' }, { productName: 'Tea' }, { before: null }, { before: { ...before, price: -1 } }, { before: preview.after },
      { before: { ...before, price: 12.345 } }, { after: { price: 95, available: false } }, { after: { ...before, price: 96 } }]],
    [createCommand, create, [{ before }, { itemId: '../x' }, { after: preview.after }, { after: { price: 95, available: 0 } }]],
    ['Make Coffee unavailable', availability, [{ after: { price: 79, available: false } }, { after: before }]],
    ['How much is Coffee?', lookup, [{ adjustmentId }, { expiresAt: 1 }, { after: preview.after }, { before: null }]],
  ]) {
    for (const patch of patches) {
      const { send } = chat(ok({ ...p, ...patch }));
      const response = await send(command);
      assert.deepEqual(response.state, {});
      assert.equal(response.saved, undefined);
      assert.equal(await send('yes', response), null);
    }
  }
});

test('uncertain response permits only explicit same-ID retry and verifies the complete receipt', async () => {
  for (const response of [{ status: 0 }, { status: 503 }, ok({ ...receipt, before: null }), ok({ ...receipt, after: before }),
    ok({ ...receipt, itemId: 'other' }), ok({ ...receipt, expiresAt: 1 }), ok({ ...receipt, duplicate: 'false' }), ok({ ...receipt, adjustmentId: crypto.randomUUID() })]) {
    const { calls, send } = chat(ok(preview), response, ok({ ...receipt, duplicate: true }));
    const pending = await send('yes, please', await send(priceCommand));
    assert.equal(pending.state.uncertain, true);
    assert.equal(pending.saved, undefined);
    for (const text of ['yes', 'no', 'Retry same save', 'add 4 medium coffee', 'Cancel', priceCommand]) {
      assert.equal((await send(text, pending)).state, pending.state);
    }
    assert.equal(calls.length, 2);
    const verified = await send('Retry same save', pending, { retry: true });
    assert.equal(verified.saved, true);
    assert.match(verified.text, /Already saved at Main: Coffee.*₱95.00/);
    assert.deepEqual(calls[1], calls[2]);
  }
});

test('branch, permission and server failures never claim a write or guess an uncertain outcome', async () => {
  const { send } = chat(ok(preview));
  assert.equal(await send('Cancel'), null);
  assert.match((await send(priceCommand, null, { enabled: false })).text, /permissions/);
  assert.match((await send(createCommand, null, { inventoryLoaded: false })).text, /loaded/);
  const proposed = await send(priceCommand);
  assert.deepEqual((await send('yes', proposed, { branchLabel: 'West' })).state, {});
  assert.deepEqual((await send('yes', proposed, { enabled: false })).state, {});
  for (const status of [401, 403, 409, 422]) {
    const denied = chat({ status }, { status: 0 }, { status });
    assert.match((await denied.send('confirm', proposed)).text, /didn’t apply/);
    const uncertain = await denied.send('yes', proposed);
    const result = await denied.send('Retry same save', uncertain, { retry: true });
    assert.match(result.text, /menu history/);
    assert.doesNotMatch(result.text, /didn’t apply/);
  }
});
