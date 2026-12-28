import { useEffect, useRef, useState } from 'react';
import Modal from '../ui/Modal';
import { canChange, plans, reviewChange } from './subscriberActions';
import { Identity, pesos, planName, Subscription, Timestamp } from './subscriberDisplay';

function EffectNotice({ row, payment, plan }) {
  if (!payment) return <p className="sd-secondary">Days start from the current trial expiry or now, whichever is later.</p>;
  if (!plan) return null;
  if (row.status === 'active' && row.plan !== plan) {
    return <p className="notice"><strong>{planName(plan)} starts immediately.</strong> It replaces all remaining time on {planName(row.plan)}. No credit or refund will be issued.</p>;
  }
  return (
    <p className="sd-secondary">
      {row.status === 'active'
        ? 'This adds one month to the current period end.'
        : `One month of ${planName(plan)} starts now.${row.status === 'trialing' ? ' This ends the trial.' : ''}`}
    </p>
  );
}

function PaymentFields({ prices, bind }) {
  return (
    <>
      <p className="sd-secondary">Check the transfer in your payment records first. This records a payment already received and does not charge the subscriber.</p>
      <div className="sd-pair">
        <label>
          <span className="field-label">Plan</span>
          <select className="select" required {...bind('plan')}>
            <option value="" disabled>Choose a plan</option>
            {plans.map(plan => <option key={plan} value={plan}>{planName(plan)} · {pesos(prices[plan])}</option>)}
          </select>
        </label>
        <label>
          <span className="field-label">Amount received (PHP)</span>
          <input className="input" inputMode="numeric" required {...bind('amountPhp')} />
        </label>
      </div>
      <label>
        <span className="field-label">Payment reference</span>
        <input className="input" maxLength={160} required {...bind('reference')} />
      </label>
      <label>
        <span className="field-label">Verification evidence</span>
        <textarea className="textarea" rows={2} maxLength={160} required aria-describedby="sd-evidence" {...bind('evidence')} />
      </label>
      <p id="sd-evidence" className="sd-hint">Note where and when you verified receipt. Omit account numbers and other sensitive details.</p>
    </>
  );
}

function TrialFields({ bind }) {
  return (
    <>
      <label>
        <span className="field-label">Days to add (1–30)</span>
        <input className="input" inputMode="numeric" required {...bind('days')} />
      </label>
      <label>
        <span className="field-label">Reason</span>
        <textarea className="textarea" rows={3} maxLength={160} required {...bind('reason')} />
      </label>
    </>
  );
}

function Review({ change }) {
  return (
    <dl className="sd-details">
      {change.action === 'payment' ? <>
        <div><dt>Paid plan</dt><dd>{planName(change.plan)} · {pesos(change.amountPhp)}</dd></div>
        <div><dt>Payment reference</dt><dd>{change.reference}</dd></div>
        <div><dt>Verification evidence</dt><dd>{change.evidence}</dd></div>
      </> : <>
        <div><dt>Trial extension</dt><dd>{change.days} {change.days === 1 ? 'day' : 'days'}</dd></div>
        <div><dt>Reason</dt><dd>{change.reason}</dd></div>
      </>}
    </dl>
  );
}

export default function SubscriptionChange({ row, action, data, busy, onChange, onClose, onSaved }) {
  const payment = action === 'payment';
  const [fields, setFields] = useState({ plan: plans.includes(row.plan) ? row.plan : '' });
  const [change, setChange] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const summary = useRef(null);
  const alert = useRef(null);
  const current = data.rows.find(item => item.companyId === row.companyId && item.branchId === row.branchId);
  const stale = !canChange(current, action) || row.revision !== current.revision
    || (payment && change && change.amountPhp !== data.prices[change.plan]);
  const locked = busy || saving;
  const reviewLabel = payment ? 'Review payment' : 'Review extension';
  const editLabel = payment ? 'Verify payment' : 'Extend trial';

  useEffect(() => { if (change) summary.current?.focus(); }, [change]);
  useEffect(() => { if (error || stale) alert.current?.focus(); }, [error, stale]);

  function bind(name) {
    return {
      name,
      value: fields[name] ?? '',
      onChange(event) {
        setFields({ ...fields, [name]: event.target.value });
        setError('');
      },
    };
  }

  function review(event) {
    event.preventDefault();
    if (locked || stale) return;
    const result = reviewChange(row, action, fields, data.prices);
    if (result.error) return setError(result.error);
    setChange(result.change);
  }

  async function confirm() {
    if (!change || locked || savingRef.current || stale) return;
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      await onChange({ ...change, confirmed: true });
    } catch (err) {
      savingRef.current = false;
      setSaving(false);
      setError(err?.message || 'Could not confirm the change. Refresh and check the branch before trying again.');
      return;
    }
    onSaved();
  }

  return (
    <Modal open title={change ? reviewLabel : editLabel} onClose={() => { if (!savingRef.current && !busy) onClose(); }}>
      <div className="sd-change">
        <dl className="sd-details sd-current" ref={summary} tabIndex={-1} aria-label="Current subscription">
          <div><dt>Company</dt><dd><Identity name={row.companyName} id={row.companyId} /></dd></div>
          <div><dt>Branch</dt><dd><Identity name={row.branchName} id={row.branchId} /></dd></div>
          <div><dt>Current plan</dt><dd><Subscription row={row} /></dd></div>
          <div><dt>Period end</dt><dd><Timestamp at={row.periodEndAt} /></dd></div>
        </dl>
        {change ? <Review change={change} /> : (
          <form id="sd-edit" autoComplete="off" onSubmit={review}>
            {payment ? <PaymentFields prices={data.prices} bind={bind} /> : <TrialFields bind={bind} />}
          </form>
        )}
        <EffectNotice row={row} payment={payment} plan={fields.plan} />
        {(error || stale) && <p className="sd-error" role="alert" ref={alert} tabIndex={-1}>
          {stale ? 'Subscription details changed. Close this dialog and check the latest branch details.' : error}
        </p>}
        <div className="sd-actions" key={change ? 'review' : 'edit'}>
          {change && !stale ? <>
            <button type="button" className="btn btn--secondary" disabled={locked} onClick={() => {
              setChange(null);
              setError('');
              summary.current?.focus();
            }}>Back to edit</button>
            <button type="button" className="btn btn--primary" disabled={locked} onClick={confirm}>
              {saving ? 'Saving…' : payment ? 'Confirm payment' : 'Confirm extension'}
            </button>
          </> : <>
            <button type="button" className="btn btn--secondary" onClick={onClose} disabled={locked}>Close</button>
            {!stale && <button type="submit" form="sd-edit" className="btn btn--primary" disabled={locked}>{reviewLabel}</button>}
          </>}
        </div>
      </div>
    </Modal>
  );
}
