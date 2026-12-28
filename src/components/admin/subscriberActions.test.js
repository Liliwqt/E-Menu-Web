import test from 'node:test';
import assert from 'node:assert/strict';
import { canChange, matchesSearch, reviewChange } from './subscriberActions.js';

const prices = { basic: 750, starter: 1100, premium: 1750 };
const scope = { companyId: 'company-tides', branchId: 'branch-pier', revision: 'a'.repeat(64) };
const row = { ...scope, companyName: 'Tides Café', branchName: 'Cebu', status: 'trialing', canPay: true, canExtend: true };
const payment = { plan: 'basic', amountPhp: '750', reference: '  Ref-01 ', evidence: 'Bank\nrecord ' };

test('payment review retains the selected branch and revision; no confirmation or unrelated values', () => {
  for (const [plan, amount] of Object.entries(prices)) {
    const fields = { ...payment, plan, amountPhp: String(amount), confirmed: true, branchId: 'other', revision: 'other', days: 3 };
    assert.deepEqual(reviewChange(row, 'payment', fields, prices), {
      change: { ...scope, action: 'payment', plan, amountPhp: amount, reference: 'Ref-01', evidence: 'Bank record' },
    });
  }
});

test('payment requires an entered whole amount matching the reported price and printable proof', () => {
  for (const amountPhp of ['', '749', '750.0', '750.1', '+750', '7.5e2', '1100', '₱750', undefined]) {
    assert.ok(reviewChange(row, 'payment', { ...payment, amountPhp }, prices).error);
  }
  assert.ok(reviewChange(row, 'payment', payment, { ...prices, basic: 801 }).error);
  assert.ok(reviewChange(row, 'payment', { ...payment, plan: 'free' }, prices).error);
  for (const key of ['evidence', 'reference']) {
    for (const value of ['  ', 'x'.repeat(161), 'abc\u0000', 'abc\u202e', null]) {
      assert.ok(reviewChange(row, 'payment', { ...payment, [key]: value }, prices).error);
    }
    assert.ok(reviewChange(row, 'payment', { ...payment, [key]: 'x'.repeat(160) }, prices).change);
  }
});

test('trial review accepts 1–30 whole days and a reason without payment fields', () => {
  for (const days of ['1', '30']) {
    const fields = { ...payment, days, reason: '  Equipment repair  ' };
    assert.deepEqual(reviewChange(row, 'extendTrial', fields, prices), {
      change: { ...scope, action: 'extendTrial', days: Number(days), reason: 'Equipment repair' },
    });
  }
  for (const days of ['0', '-1', '31', '1.2', '1e1', '', undefined]) {
    assert.ok(reviewChange(row, 'extendTrial', { days, reason: 'Test' }, prices).error);
  }
  for (const reason of ['', ' ', 'x'.repeat(161)]) {
    assert.ok(reviewChange(row, 'extendTrial', { days: '1', reason }, prices).error);
  }
});

test('unavailable and unsupported actions cannot reach review', () => {
  assert.equal(canChange(null, 'payment'), false);
  assert.equal(canChange(row, 'cancel'), false);
  assert.equal(canChange({ ...row, canPay: false }, 'payment'), false);
  assert.equal(canChange({ ...row, canExtend: false }, 'extendTrial'), false);
  assert.ok(reviewChange({ ...row, status: 'blocked' }, 'payment', payment, prices).error);
});

test('directory and activity searches match names, compound IDs and actors, not revisions', () => {
  assert.ok(matchesSearch(row, '  CEBU café '));
  assert.ok(matchesSearch(row, 'company-tides Branch-pier'));
  assert.ok(matchesSearch({ ...scope, actorUid: 'Operator-1' }, 'pier Operator-1'));
  assert.equal(matchesSearch(row, 'Cebu missing'), false);
  assert.equal(matchesSearch(row, scope.revision), false);
});
