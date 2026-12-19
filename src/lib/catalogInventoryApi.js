import { backendFetch } from './backendFetch';
import { branchCompanyId } from './firebase';

export async function catalogInventoryOperation(branchId, intent) {
  const companyId = branchCompanyId(branchId);
  if (!companyId) throw new Error('Select an active branch before changing the menu.');
  const operationId = crypto.randomUUID();
  const options = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...intent, companyId, branchId, operationId }),
  };
  // A transport failure is ambiguous. Reuse this exact operation once; never
  // try an old Firebase write or generate a second ID after a lost response.
  for (let attempt = 0; attempt < 2; attempt++) {
    let response;
    try {
      response = await backendFetch('/api/inventory/catalog', options);
    } catch {
      continue;
    }
    if (response.status >= 500) continue;
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(typeof payload?.detail === 'string' ? payload.detail : 'The catalog change was refused.');
    }
    if (payload?.operationId === operationId && typeof payload.duplicate === 'boolean'
        && Number.isInteger(payload.initialized)) return payload;
  }
  throw new Error('The change was not confirmed. Reload the menu and check before trying again.');
}
