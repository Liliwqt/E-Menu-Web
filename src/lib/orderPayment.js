// Display only. A generic order status (even “completed”) is never a payment signal.
const unknown = {
  key: 'unknown', label: 'Payment unknown', tone: 'neutral',
  guidance: 'Check the branch payment records before collecting money or handing over the order.',
};

export const paymentStates = [
  {
    key: 'reported', status: 'CUSTOMER_REPORTED_PAID', methods: ['MANUAL_QR', 'QR_CODE', undefined],
    label: 'QR payment reported · unverified', tone: 'warning',
    guidance: 'Check the merchant account for the exact amount and time before handing over the order. A customer screenshot is not proof of payment.',
  },
  {
    key: 'counter', status: 'PAY_AT_COUNTER', methods: ['COUNTER', undefined],
    label: 'Pay at counter · unpaid', tone: 'warning',
    guidance: 'Check the counter receipt first. Collect the total only if it is still due.',
  },
  {
    key: 'confirmed', status: 'PAID_CONFIRMED', methods: ['QRPH'],
    label: 'QR Ph payment · confirmed', tone: 'success',
    guidance: 'The provider confirmed this payment. Do not collect it again.',
  },
  {
    key: 'pending', status: 'REFUND_PENDING', methods: ['QRPH'],
    label: 'QR Ph refund · pending', tone: 'warning',
    guidance: 'Wait for the provider to confirm the refund. Do not issue a second refund.',
  },
  {
    key: 'refunded', status: 'REFUNDED', methods: ['QRPH'],
    label: 'QR Ph payment · refunded', tone: 'neutral',
    guidance: 'The provider confirmed the refund. Do not refund this order again.',
  },
  unknown,
];

export function orderPayment(log) {
  return paymentStates.find(state => state.status === log.paymentStatus && state.methods?.includes(log.paymentMethod)) || unknown;
}

// Sum recorded order values in centavos, never infer receipts from item prices.
export function paymentReview(orders) {
  const groups = new Map(paymentStates.map(({key, label}) => [key, {key, label, count: 0, cents: 0}]));
  for (const order of orders) {
    const group = groups.get(orderPayment(order).key);
    group.count++;
    const { total } = order;
    const valid = (typeof total === 'number' || typeof total === 'string') && /^\d+(?:\.\d{1,2})?$/.test(total);
    if (group.cents === null || !valid) {
      group.cents = null;
      continue;
    }
    const sum = group.cents + Math.round(Number(total) * 100);
    group.cents = Number.isSafeInteger(sum) ? sum : null;
  }
  return [...groups.values()].filter(group => group.count).map(({cents, ...group}) => ({
    ...group, value: cents === null ? null : cents / 100,
  }));
}
