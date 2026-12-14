import { fetchWithAppCheck } from './firebase';
import { API_BASE } from './apiBase';

async function request(scope, method, data, options = {}) {
  const query = new URLSearchParams(scope);
  const response = await fetchWithAppCheck(`${API_BASE}/api/payments/manual-qr${method === 'GET' ? `?${query}` : ''}`, {
    ...options, method, cache: 'no-store', headers: { 'Content-Type': 'application/json' },
    ...(method !== 'GET' ? { body: JSON.stringify({ ...scope, ...data }) } : {}),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : `Manual QR service unavailable (${response.status}). Try again.`);
  return result;
}

export const loadManualQr = (scope, options) => request(scope, 'GET', null, options);
export const saveManualQr = (scope, data, options) => request(scope, 'PUT', data, options);
export const removeManualQr = (scope, expectedRevision, options) => request(scope, 'DELETE', { expectedRevision }, options);
