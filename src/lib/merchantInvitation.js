export function validMerchantInvitation(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'dashboard.paymongo.com' || url.port ||
      url.username || url.password || url.pathname !== '/signup' || url.hash || value.length > 2048) return null;
    const keys = [...url.searchParams.keys()];
    const email = url.searchParams.get('email');
    if (keys.length !== 2 || !keys.includes('email') || !keys.includes('invitation_code') ||
      !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email || '') || (email || '').length > 160 ||
      !/^lr_[A-Za-z0-9_-]{1,128}$/.test(url.searchParams.get('invitation_code') || '')) return null;
    return url.href;
  } catch { return null; }
}

export const MERCHANT_LABELS = {
  not_connected: 'Not connected', creating: 'Creating invitation', awaiting_merchant: 'Awaiting merchant',
  verifying: 'Verifying merchant', configuring: 'Configuring connection', ready: 'Connected',
  declined: 'Declined', cancelled: 'Cancelled', unavailable: 'Setup unavailable',
};
