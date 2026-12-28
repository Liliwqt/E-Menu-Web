import test from 'node:test';
import assert from 'node:assert/strict';
import { assistantOrders } from './assistantOrders.js';

const sale = { orderNumber: 'ABC12345', orderNum: 'secret-key', timestamp: 20, total: '105.50', status: 'completed',
  customerName: 'PRIVATE', paymentMethod: 'MANUAL_QR', paymentStatus: 'CUSTOMER_REPORTED_PAID',
  items: { a: { name: 'Coffee', size: 'Large', quantity: 2 } } };
const logs = [{ orderNum: '031', timestamp: 1 }, sale];
const ask = (text, prior, extra) => assistantOrders({ text, state: prior?.state, logs, logsLoaded: true, branchLabel: 'Main', enabled: true, ...extra });

test('resolves exact order numbers and rechecks payment on each follow-up, without copying a log', () => {
  const first = ask('Show me an order');
  assert.deepEqual(first.state.choices, ['Latest order']);
  const order = ask('abc12345', first);
  assert.match(order.text, /ABC12345 at Main · ₱105.50.*reported · unverified.*not proof.*\n2× Coffee \(Large\)/);
  assert.doesNotMatch(JSON.stringify(order), /PRIVATE|secret-key/);
  assert.deepEqual(ask('Latest order'), order);
  assert.deepEqual(ask('is order #abc12345 paid?'), order);
  assert.match(ask('Is it paid?', order, { logs: [{ ...sale, paymentMethod: 'QRPH', paymentStatus: 'PAID_CONFIRMED' }] }).text, /Do not collect it again/);
  assert.match(ask('order #031').text, /Total unavailable. Payment unknown/);
  assert.match(ask('order #abc12345', null, { logs: [{ ...sale, paymentStatus: undefined }] }).text, /Payment unknown/);
  assert.doesNotMatch(ask('order #abc12345', null, { brief: true }).text, /Coffee/);
  assert.match(ask('items', order, { brief: true }).text, /Coffee/);
});

test('no guessed order, stale reads, mutations or cross-branch lookup', () => {
  for (const text of ['refund order 031','mark #031 paid','cancel order 031','delete all orders','edit it']) {
    assert.match(ask(text, ask('find order')).text, /can’t edit/);
  }
  assert.match(ask('latest order', null, { logs: [sale, sale] }).text, /can’t identify/);
  assert.match(ask('#ABC12345', null, { logs: [sale, sale] }).text, /More than one/);
  assert.match(ask('order #ABC123').text, /couldn’t find/);
  assert.match(ask('order #031 and #123').text, /one order/);
  assert.match(ask('order 031 or 123').text, /one order/);
  assert.match(ask('abcdefab', null, { logs: [{ ...sale, orderNumber: 'ABCDEFAB' }] }).text, /Order #ABCDEFAB/);
  assert.deepEqual(ask('check ABC12345'), ask('order #ABC12345'));
  assert.match(ask('delete it', ask('latest order')).text, /can’t edit/);
  assert.match(ask('order #031 at second branch').text, /Switch branches/);
  assert.match(ask('order #031', null, { enabled: false }).text, /Orders page/);
  assert.match(ask('order #031', null, { logsLoaded: false }).text, /can’t read/);
  assert.match(ask('order #031', null, { logs: [] }).text, /don’t see/);
  assert.equal(ask('How many orders did we have yesterday?'), null);
  assert.equal(ask('What is our average order value?'), null);
  assert.equal(ask('items', ask('order #031'), { branchLabel: 'New' }), null);
});
