import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ExternalLink, ShieldCheck } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import QRCode from 'qrcode';
import { useAuth } from '../context/AuthContext';
import { useBranchData } from '../context/BranchDataContext';
import Modal from '../components/ui/Modal';
import { loadMerchantStatus, refundQrOrder, requestMerchantOnboarding, refreshMerchantConnection,
  cancelMerchantInvitation, reauthenticatePaymentSetup } from '../lib/paymentApi';
import { validMerchantInvitation, MERCHANT_LABELS } from '../lib/merchantInvitation';
import '../styles/subscription.css';
import '../styles/paymentSettings.css';

export default function PaymentSettingsPage() {
  const navigate = useNavigate();
  const { user, workspace } = useAuth();
  const { branchId } = useBranchData();
  const companyId = workspace?.companyId;
  const scope = `${user?.uid}/${companyId}/${branchId}`;
  const session = useRef(null);
  const pending = useRef(false);
  const sequence = useRef(0);
  const [viewScope, setViewScope] = useState(scope);
  const [status, setStatus] = useState(null);
  const [email, setEmail] = useState(user?.email || '');
  const [accountKind, setAccountKind] = useState('new');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [action, setAction] = useState(null);
  const [password, setPassword] = useState('');
  const [consent, setConsent] = useState(false);
  const [refundOrderId, setRefundOrderId] = useState('');
  const [qr, setQr] = useState('');
  const [qrError, setQrError] = useState('');
  const linkInput = useRef(null);
  const invitation = validMerchantInvitation(status?.invitationUrl);

  useEffect(() => {
    const ticket = { scope, controller: new AbortController() };
    session.current = ticket; pending.current = false; sequence.current++;
    setViewScope(scope); setStatus(null); setEmail(user?.email || ''); setAccountKind('new');
    setLoading(true); setBusy(false); setMessage(''); setError(''); setAction(null);
    setPassword(''); setConsent(false); setRefundOrderId(''); setQr(''); setQrError('');
    let timer;
    async function poll() {
      if (document.visibilityState !== 'visible' || !user?.uid || !companyId || !branchId || pending.current) return;
      const requestId = ++sequence.current;
      try {
        const next = await loadMerchantStatus(companyId, branchId, { signal: ticket.controller.signal });
        if (session.current === ticket && requestId === sequence.current) {
          setStatus(next);
          if (!ticket.loaded) { ticket.loaded = true; if (next.email) setEmail(next.email); }
        }
      } catch (err) {
        if (session.current === ticket && err.name !== 'AbortError' && requestId === sequence.current) setError(err.message);
      } finally { if (session.current === ticket) setLoading(false); }
    }
    const visibility = () => { if (document.visibilityState === 'visible') poll(); };
    poll(); timer = setInterval(poll, 15000);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      clearInterval(timer); document.removeEventListener('visibilitychange', visibility);
      ticket.controller.abort(); if (session.current === ticket) session.current = null;
    };
  }, [scope]);

  useEffect(() => {
    let current = true; setQr(''); setQrError('');
    if (invitation) QRCode.toDataURL(invitation, { width: 256, margin: 4, errorCorrectionLevel: 'M' })
      .then(value => { if (current) setQr(value); })
      .catch(() => { if (current) setQrError('QR unavailable. Continue on PayMongo or copy the invitation link.'); });
    return () => { current = false; };
  }, [invitation, scope]);

  async function run(kind) {
    if (pending.current || session.current?.scope !== scope) return;
    const ticket = session.current;
    const requestId = ++sequence.current;
    pending.current = true; setBusy(true); setError(''); setMessage('');
    try {
      if (kind === 'connect' || kind === 'cancel' || kind === 'refund') await reauthenticatePaymentSetup(password);
      if (session.current !== ticket) return;
      let next;
      const options = { signal: ticket.controller.signal };
      if (kind === 'connect') next = await requestMerchantOnboarding({ companyId, branchId, email: email.trim() }, options);
      else if (kind === 'cancel') next = await cancelMerchantInvitation(companyId, branchId, options);
      else if (kind === 'refund') {
        const result = await refundQrOrder({ companyId, branchId, orderId: refundOrderId.trim() }, options);
        if (session.current !== ticket) return;
        setMessage(result.status === 'succeeded' ? 'Refund confirmed by PayMongo.'
          : result.status === 'failed' ? 'PayMongo reports that the refund failed. The payment remains recorded; review it in PayMongo.'
          : result.providerRefundId ? 'Refund accepted by PayMongo; confirmation is pending.'
          : 'Refund submission is being verified. Keep this order ID and check its status before trying another refund.');
        if (result.status === 'succeeded') setRefundOrderId('');
      } else next = status && status.status !== 'not_connected'
        ? await refreshMerchantConnection(companyId, branchId, options)
        : await loadMerchantStatus(companyId, branchId, options);
      if (session.current !== ticket || requestId !== sequence.current) return;
      if (next) setStatus(next);
      setAction(null); setPassword(''); setConsent(false);
    } catch (err) {
      if (session.current === ticket && err.name !== 'AbortError') setError(err.message);
    } finally {
      if (session.current === ticket) { pending.current = false; setBusy(false); setLoading(false); }
    }
  }

  async function copyLink() {
    const ticket = session.current;
    try {
      if (!navigator.clipboard?.writeText) throw new Error();
      await navigator.clipboard.writeText(invitation);
      if (session.current === ticket) setMessage('Invitation link copied. Share it only with the merchant being invited.');
    } catch {
      if (session.current === ticket) {
        linkInput.current?.focus(); linkInput.current?.select();
        setMessage('Select and copy the invitation link below.');
      }
    }
  }

  if (viewScope !== scope || !user?.uid || !companyId || !branchId) return <p role="status">Loading payment setup…</p>;
  const connected = status?.connected === true;
  const checkout = status?.checkoutAvailable === true;
  const openDialog = kind => { setAction(kind); setPassword(''); setConsent(false); setError(''); };
  return <div className="sub pay-settings">
    <header className="sub__header">
      <button type="button" className="sub__back" onClick={() => navigate(`/home/${branchId}`)}>
        <ChevronLeft size={18} aria-hidden="true" /> Back to dashboard
      </button>
      <div><h1 className="sub__title">Customer payments</h1>
        <p className="sub__subtitle">One PayMongo merchant connection serves all branches of this business.</p></div>
    </header>
    {status && <div className={`sub__trial ${checkout ? '' : 'is-ending'}`} role="status" aria-live="polite">
      <strong>{checkout ? 'Live QR Ph checkout enabled' : 'Live QR Ph checkout disabled'}</strong>
      <span>{connected ? ' Your merchant is connected.' : ' A verified merchant connection is required.'}
        {status?.mode === 'test' && ' This is a test connection.'}</span>
      {status?.checkoutBlockedReason && <p>{status.checkoutBlockedReason}</p>}
    </div>}
    <section className="sub__plan pay-settings__panel" aria-labelledby="merchant-heading" aria-busy={loading || busy}>
      <h2 id="merchant-heading">PayMongo merchant account</h2>
      <p role="status" aria-live="polite"><strong>{loading ? 'Checking connection…' : !status ? 'Connection status unknown' : MERCHANT_LABELS[status.status] || 'Not connected'}</strong></p>
      {status?.message && <p className="sub__subtitle">{status.message}</p>}
      {!connected && !invitation && status?.canStart && status.onboardingAvailable && accountKind === 'new' && <ol className="pay-settings__steps">
        <li>Create your merchant invitation.</li>
        <li>Continue on PayMongo to finish signup and verification.</li>
        <li>E-Menu verifies the connection and configures payment notifications.</li>
      </ol>}
      {invitation && <div className="pay-settings__invitation">
        <div>
          <p>Invited email: <strong>{status.email}</strong></p>
          <p>Sign up with this exact email. PayMongo checks identity and business information in your browser.</p>
          <a className="btn btn--primary" href={invitation} rel="noreferrer" referrerPolicy="no-referrer">
            Continue on PayMongo <ExternalLink size={16} aria-hidden="true" />
          </a>
          <button type="button" className="btn btn--secondary" onClick={copyLink}>Copy invitation link</button>
          <label htmlFor="invitation-link">Invitation link</label>
          <input id="invitation-link" ref={linkInput} readOnly value={invitation} onFocus={e => e.target.select()} />
          <p className="sub__subtitle">Use Continue on this phone, or scan the invitation on another device. Keep this link private.</p>
        </div>
        <figure>{qr && <img src={qr} width="256" height="256" alt="PayMongo merchant signup invitation. The same link is available with Continue on PayMongo." />}
          <figcaption>{qrError || 'Merchant signup invitation · not a payment QR'}</figcaption>
        </figure>
      </div>}
      {!connected && !invitation && status?.canStart && <form className="pay-settings__form" onSubmit={e => { e.preventDefault(); openDialog('connect'); }}>
        <fieldset disabled={busy || loading}>
          <legend>Do you already have a PayMongo account?</legend>
          <label><input type="radio" name="merchant-kind" value="new" checked={accountKind === 'new'} onChange={() => setAccountKind('new')} /> No, create a merchant invitation</label>
          <label><input type="radio" name="merchant-kind" value="existing" checked={accountKind === 'existing'} onChange={() => setAccountKind('existing')} /> Yes, connect an existing account</label>
        </fieldset>
        {accountKind === 'new' ? <>
          <label htmlFor="merchant-email">Merchant email</label>
          <input id="merchant-email" type="email" maxLength={160} value={email} onChange={e => setEmail(e.target.value)} required disabled={busy || loading} />
          <button className="btn btn--primary" type="submit" disabled={!status.onboardingAvailable || busy || loading}>Connect PayMongo</button>
        </> : <p>Existing accounts need operator-assisted linking. <Link to="/contact">Contact Touch support</Link> with your business and PayMongo email. Do not send passwords, API keys or identity documents. Do not create a duplicate account.</p>}
      </form>}
      {status && !status.onboardingAvailable && !status.message && !connected && !invitation && <p>Automatic setup is unavailable. Check status again later.</p>}
      <div className="pay-settings__actions">
        <button className="btn btn--secondary" type="button" disabled={busy || loading} onClick={() => run('refresh')}>{busy ? 'Working…' : 'Check status'}</button>
        {status?.canCancel && <button className="btn btn--secondary" type="button" disabled={busy} onClick={() => openDialog('cancel')}>Cancel invitation</button>}
      </div>
      {message && <p role="status" aria-live="polite">{message}</p>}
      {error && !action && <p className="pay-settings__error" role="alert">{error}</p>}
    </section>
    <p className="pay-settings__note"><ShieldCheck size={18} aria-hidden="true" /> Payment amounts and settlement status are checked by the server. A signup invitation does not confirm a customer payment.</p>
    {checkout && <section className="sub__plan pay-settings__panel" aria-labelledby="refund-heading">
      <h2 id="refund-heading">Refund a confirmed QR Ph order</h2>
      <form className="pay-settings__form" onSubmit={e => { e.preventDefault(); setPassword(''); setError(''); setAction('refund'); }}>
        <label htmlFor="refund-order-id">Order ID</label>
        <input id="refund-order-id" value={refundOrderId} onChange={e => setRefundOrderId(e.target.value)} required pattern="[0-9a-fA-F-]{36}" placeholder="Full order UUID" disabled={busy} />
        <button className="btn btn--secondary" type="submit" disabled={busy}>Review full refund</button>
      </form>
      <p className="sub__subtitle">Only the owner can request a full refund. Check the order in PayMongo before retrying an unclear result.</p>
    </section>}
    {action && <Modal open title={action === 'connect' ? 'Confirm merchant invitation' : action === 'refund' ? 'Confirm full refund' : 'Cancel pending invitation'} onClose={() => { if (!busy) { setAction(null); setPassword(''); setError(''); } }}>
      <form className="pay-settings__form" onSubmit={e => { e.preventDefault(); run(action); }}>
        {action === 'connect' ? <>
          <p>Invite <strong>{email.trim()}</strong> for all branches of this business.</p>
          <p>E-Menu requests permission to create, view and refund payments it creates, and manage payment webhooks. Webhook access can include events from other merchant transactions; E-Menu discards events that do not match its own orders. It does not request wallet, transfer, payout or account ownership access.</p>
          <label className="pay-settings__consent"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} required disabled={busy} /> I confirm this merchant email and the requested permissions.</label>
        </> : action === 'refund' ? <p>Request a full refund of order <strong>{refundOrderId.trim()}</strong> to its original payment method. Refund approval and arrival depend on PayMongo. This does not cancel a subscription or restore sold inventory.</p>
          : <p>Cancel the invitation for <strong>{status?.email}</strong>. This does not cancel a subscription, close your business, or refund orders. If PayMongo has already accepted it, the connection will be checked instead.</p>}
        <label htmlFor="payment-password">Confirm your password</label>
        <input id="payment-password" type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} disabled={busy} />
        {error && <p className="pay-settings__error" role="alert">{error}</p>}
        <button type="submit" className="btn btn--primary" disabled={busy || !password || (action === 'connect' && !consent)}>{busy ? 'Working…' : action === 'connect' ? 'Create invitation' : action === 'refund' ? 'Request full refund' : 'Confirm cancellation'}</button>
        <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => { setAction(null); setPassword(''); setError(''); }}>Keep current setup</button>
      </form>
    </Modal>}
  </div>;
}
