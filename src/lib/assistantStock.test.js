import test from 'node:test';
import assert from 'node:assert/strict';
import { assistantStock } from './assistantStock.js';

const inventory = [{ _category: 'Pantry', _itemId: 'beans', productName: 'Coffee Beans',
  _sizeName: 'Regular', unit: 'cups', currentStock: 999 }];
const adjustmentId = '51228a91-9997-437a-9f6b-abac2b374108';
const preview = { productName: 'Coffee Beans', size: 'Regular', unit: 'cups', operation: 'add',
  before: 6, after: 26, adjustmentId, expiresAt: Date.now() + 300000 };
const receipt = { adjustmentId, before: 6, after: 26, duplicate: false };
const delivery = 'We just received 20 more cups of coffee beans';
const ok = data => ({ status: 200, data });
function chat(...responses) {
  const calls = [];
  const post = async (action, body) => {
    calls.push([action, body]);
    assert.ok(responses.length, `Unexpected stock request: ${action}`);
    return responses.shift();
  };
  const send = (text, previous, options) => assistantStock({ text, state: previous?.state, inventory,
    branchLabel: 'Market', enabled: true, inventoryLoaded: true, post, ...options });
  return { calls, send };
}

test('clarifies, previews server counts and accepts only a separate confirmation', async () => {
  const { calls, send } = chat(ok(preview), ok(receipt));
  const first = await send('add coffee beans');
  assert.match(first.text, /How many cups/);
  const proposed = await send('20', first);
  assert.match(proposed.text, /Market has 6 cups.*26 cups/);
  assert.deepEqual(calls, [['preview', { categoryId: 'Pantry', itemId: 'beans', productName: 'Coffee Beans',
    size: 'Regular', unit: 'cups', amount: 20, operation: 'add' }]]);
  const saved = await send('Yes, please!', proposed);
  assert.match(saved.text, /Saved at Market: Coffee Beans .*6 to 26 cups/);
  assert.deepEqual(calls[1], ['confirm', { adjustmentId, confirmed: true }]);
  assert.equal(saved.state.preview, undefined);
  assert.match((await send('yes', saved)).text, /no stock change/);
  assert.deepEqual((await send('Actually 3', saved)).state.choices, ['Add', 'Set total', 'Remove']);
});

test('a correction revokes the old ID first; failed cancellation does not issue a new preview', async () => {
  const { calls, send } = chat(ok(preview), ok({ adjustmentId, cancelled: true }),
    ok({ ...preview, after: 9, adjustmentId: crypto.randomUUID() }), { status: 0 });
  const revised = await send('actually 3', await send(delivery));
  assert.match(revised.text, /9 cups/);
  assert.deepEqual(calls[1], ['cancel', { adjustmentId }]);
  const closed = await send('yes but make it 4', revised);
  assert.match(closed.text, /couldn’t verify cancellation/);
  assert.deepEqual(closed.state, {});
  assert.deepEqual(calls.map(([action]) => action), ['preview', 'cancel', 'preview', 'cancel']);
});

test('invalid or mismatched preview cannot produce a confirmation', async () => {
  for (const invalid of [{ after: 20 }, { before: '6' }, { size: 'Small' }, { unit: 'bags' },
    { operation: 'set' }, { productName: 'Tea' }, { adjustmentId: 'not-an-id' }, { expiresAt: null }]) {
    const { send } = chat(ok({ ...preview, ...invalid }));
    const reply = await send(delivery);
    assert.equal(reply.state.preview, undefined);
    assert.doesNotMatch(reply.text, /26 cups/);
  }
});

test('a preview cannot be confirmed in a different branch or after expiry', async () => {
  const { send } = chat(ok(preview));
  const pending = await send(delivery);
  assert.match((await send('yes', pending, { branchLabel: 'Elsewhere' })).text, /permissions/);
  pending.state.preview = { ...preview, expiresAt: 1 };
  assert.match((await send('yes', pending)).text, /expired/);
});

test('a lost response or inconsistent receipt only permits an explicit same-ID retry', async () => {
  for (const response of [{ status: 0 }, { status: 503 }, ok({ ...receipt, after: 100 }),
    ok({ ...receipt, adjustmentId: crypto.randomUUID() }), ok({ ...receipt, duplicate: 1 })]) {
    const { calls, send } = chat(ok(preview), response, ok({ ...receipt, duplicate: true }));
    const pending = await send('sige', await send(delivery));
    assert.equal(pending.state.uncertain, true);
    for (const text of ['yes', 'cancel', delivery]) assert.equal((await send(text, pending)).state, pending.state);
    assert.equal(calls.length, 2);
    const verified = await send('Retry same save', pending, { retry: true });
    assert.match(verified.text, /Already saved/);
    assert.deepEqual(calls[1], calls[2]);
  }
});

test('definitive refusals clear the preview, but a denied retry cannot erase uncertainty', async () => {
  for (const status of [401, 403, 409, 422]) {
    const { send } = chat(ok(preview), { status }, ok(preview), { status: 0 }, { status });
    const denied = await send('confirm', await send(delivery));
    assert.match(denied.text, /didn’t apply/);
    assert.deepEqual(denied.state, {});
    const unknown = await send('confirm', await send(delivery));
    const retry = await send('Retry same save', unknown, { retry: true });
    assert.match(retry.text, /check the stock history/i);
    assert.doesNotMatch(retry.text, /didn’t apply/);
  }
});

test('no inventory transport on missing permission, missing data or a model-generated yes', async () => {
  const { send } = chat();
  assert.match((await send(delivery, null, { enabled: false })).text, /Use Inventory/);
  assert.match((await send(delivery, null, { inventoryLoaded: false })).text, /loaded/);
  assert.match((await send('yes', null, { hint: { operation: 'confirm' } })).text, /finish the current request/);
  for (const text of ['delete the menu', 'Add a new item', 'Change Coffee Beans price to 22',
    'Mark Coffee Beans sold out', 'Make Coffee Beans unavailable', 'Add Coffee Beans to the menu']) {
    assert.match((await send(text)).text, /can’t make that change/, text);
  }
  assert.equal(await send('What can you do?'), null);
  assert.equal(await send('How are sales?'), null);
  assert.equal(await send('yes'), null); // normal follow-up to an analysis question
});
