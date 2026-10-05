import test from 'node:test';
import assert from 'node:assert/strict';
import { validMerchantInvitation } from './merchantInvitation.js';

const invitation = 'https://dashboard.paymongo.com/signup?email=merchant%2Bshop%40example.test&invitation_code=lr_demo';
test('invitation accepts the documented URL and preserves encoded plus in email', () => {
  const result = validMerchantInvitation(invitation);
  assert.equal(new URL(result).searchParams.get('email'), 'merchant+shop@example.test');
});
test('invitation rejects foreign origins, credentials, parameters and malformed identifiers', () => {
  for (const value of [undefined, '', invitation.replace('https:', 'http:'),
    invitation.replace('.com/', '.com.evil/'), invitation.replace('dashboard', 'attacker@dashboard'),
    invitation.replace('.com/', '.com:444/'), invitation.replace('/signup', '/payments'),
    `${invitation}&redirect=https://evil.test`, `${invitation}&email=other%40example.test`,
    `${invitation}#fragment`, invitation.replace('lr_demo', 'org_child'), invitation.replace('%2B', '+')]) {
    assert.equal(validMerchantInvitation(value), null, String(value));
  }
});
