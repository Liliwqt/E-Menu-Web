import test from 'node:test';
import assert from 'node:assert/strict';
import { orderPayment, paymentReview } from './orderPayment.js';

test('review counts each filtered order once and keeps order values separate by payment state', () => {
  const reported = { paymentMethod: 'MANUAL_QR', paymentStatus: 'CUSTOMER_REPORTED_PAID' };
  const rows = paymentReview([
    { ...reported, total: 0.10 }, { ...reported, total: '0.20' },
    { paymentMethod: 'QRPH', paymentStatus: 'REFUNDED', total: 100 },
    { status: 'completed', total: 125 },
  ]);
  assert.deepEqual(rows.map(({key, count, value}) => [key, count, value]), [
    ['reported', 2, 0.30], ['refunded', 1, 100], ['unknown', 1, 125],
  ]);
  assert.deepEqual(paymentReview([]), []);
});

test('an incomplete group never looks like a zero or partial total', () => {
  for (const total of [null, undefined, '', true, [50], '1.001', -1, Infinity, NaN, Number.MAX_SAFE_INTEGER]) {
    const [group] = paymentReview([{total: 50}, {total}, {total: 5}]);
    assert.equal(group.value, null);
    assert.equal(group.count, 3);
  }
  assert.equal(paymentReview([{total: 0}])[0].value, 0);
});

test('a completed order is not proof of payment, even with a misleading status', () => {
  for (const log of [{}, { status: 'completed' }, { status: 'PAID_CONFIRMED', paymentMethod: 'QRPH' },
    { paymentStatus: 'paid' }, { paymentStatus: 'unverified' }, { paymentStatus: 'PAID_CONFIRMED' },
    { paymentMethod: 'MANUAL_QR', paymentStatus: 'PAID_CONFIRMED' },
    { paymentMethod: 'COUNTER', paymentStatus: 'REFUNDED' }]) {
    assert.equal(orderPayment(log).key, 'unknown');
    assert.equal(orderPayment(log).tone, 'neutral');
  }
});

test('customer reports and counter orders direct staff to different checks', () => {
  for (const paymentMethod of ['MANUAL_QR', 'QR_CODE', undefined]) {
    const report = orderPayment({ paymentMethod, paymentStatus: 'CUSTOMER_REPORTED_PAID' });
    assert.equal(report.key, 'reported');
    assert.match(report.label, /unverified/);
    assert.match(report.guidance, /merchant/i);
  }
  const counter = orderPayment({ paymentMethod: 'COUNTER', paymentStatus: 'PAY_AT_COUNTER' });
  assert.equal(counter.key, 'counter');
  assert.match(counter.label, /unpaid/i);
  assert.match(counter.guidance, /counter/i);
});

test('only confirmed QR Ph is successful; pending and completed refunds stay separate', () => {
  const qr = paymentStatus => orderPayment({ paymentMethod: 'QRPH', paymentStatus });
  assert.equal(qr('PAID_CONFIRMED').tone, 'success');
  assert.equal(qr('REFUND_PENDING').key, 'pending');
  assert.equal(qr('REFUNDED').key, 'refunded');
  assert.notEqual(qr('REFUND_PENDING').tone, 'success');
  assert.notEqual(qr('REFUNDED').tone, 'success');
});
