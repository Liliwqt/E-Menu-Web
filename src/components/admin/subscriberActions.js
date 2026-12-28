import { PLAN_BASIC, PLAN_PREMIUM, PLAN_STARTER } from '../../lib/planFeatures.js';

export const plans = [PLAN_BASIC, PLAN_STARTER, PLAN_PREMIUM];

export function canChange(row, action) {
  if (!row || row.status === 'blocked') return false;
  return (action === 'payment' && row.canPay) || (action === 'extendTrial' && row.canExtend);
}

// The API accepts printable, single-line text. Show the normalized note at
// review, but never silently change the inside of a payment reference.
function shortText(value, note = false) {
  if (typeof value !== 'string' || value.length > 160) return '';
  const text = note ? value.trim().replace(/\s/g, ' ') : value.trim();
  return /^(?:[^\p{C}\p{Z}]| )+$/u.test(text) ? text : '';
}

// Keep the reviewed scope and revision together. Never take IDs, prices or the
// confirmation flag from form controls, or substitute a newer revision on save.
export function reviewChange(row, action, fields, prices) {
  if (!canChange(row, action)) return { error: 'This change is not available for this branch.' };
  const { companyId, branchId, revision } = row;
  const base = { companyId, branchId, revision, action };
  if (action === 'payment') {
    const { plan, amountPhp } = fields;
    if (!plans.includes(plan)) return { error: 'Choose a plan.' };
    if (!/^\d+$/.test(amountPhp) || Number(amountPhp) !== prices[plan]) {
      return { error: 'Enter the exact plan price in whole pesos.' };
    }
    const reference = shortText(fields.reference);
    const evidence = shortText(fields.evidence, true);
    if (!reference || !evidence) {
      return { error: 'Enter a payment reference and verification evidence, 1–160 printable characters each.' };
    }
    return { change: { ...base, plan, amountPhp: Number(amountPhp), reference, evidence } };
  }
  const { days } = fields;
  if (!/^\d+$/.test(days) || Number(days) < 1 || Number(days) > 30) {
    return { error: 'Enter a whole number of days from 1 to 30.' };
  }
  const reason = shortText(fields.reason, true);
  if (!reason) return { error: 'Enter a reason, 1–160 printable characters.' };
  return { change: { ...base, days: Number(days), reason } };
}

export function matchesSearch(row, query) {
  const text = [row.companyName, row.companyId, row.branchName, row.branchId, row.actorUid].join(' ').toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(word => text.includes(word));
}
