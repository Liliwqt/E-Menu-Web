import { fetchWithAppCheck } from './firebase';
import { API_BASE } from './apiBase';
export { reauthenticateLifecycle as reauthenticatePaymentSetup } from './lifecycleApi';

async function paymentRequest(path, options = {}) {
  const response = await fetchWithAppCheck(`${API_BASE}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof payload.detail === 'string' ? payload.detail : `Payment service unavailable (${response.status})`);
  return payload;
}

export function loadMerchantStatus(companyId, branchId, options = {}) {
  const query = new URLSearchParams({ companyId, branchId });
  return paymentRequest(`/api/payments/merchant/status?${query}`, { ...options, cache: 'no-store' });
}

export function requestMerchantOnboarding({ companyId, branchId, email }, options = {}) {
  return paymentRequest('/api/payments/merchant/onboarding', {
    ...options, method: 'POST', body: JSON.stringify({ companyId, branchId, email, confirm: true }),
  });
}

export function refreshMerchantConnection(companyId, branchId, options = {}) {
  return paymentRequest('/api/payments/merchant/refresh', {
    ...options, method: 'POST', body: JSON.stringify({ companyId, branchId }),
  });
}

export function cancelMerchantInvitation(companyId, branchId, options = {}) {
  return paymentRequest('/api/payments/merchant/cancel', {
    ...options, method: 'POST', body: JSON.stringify({ companyId, branchId, confirm: true }),
  });
}

export function refundQrOrder({ companyId, branchId, orderId, reason = 'requested_by_customer' }, options = {}) {
  return paymentRequest('/api/payments/refunds', {
    ...options, method: 'POST', body: JSON.stringify({ companyId, branchId, orderId, reason }),
  });
}
