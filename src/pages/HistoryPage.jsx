import { useMemo, useState } from 'react';
import { History, Search, EyeOff, Eye, Info } from 'lucide-react';
import { useBranchData } from '../context/BranchDataContext';
import { useAuth } from '../context/AuthContext';
import { excludeOrderFromAnalytics, includeOrderInAnalytics } from '../lib/analyticsApi';
import { clearAnalysisCache } from '../lib/aiAnalystService';
import { formatCurrency } from '../lib/statisticsUtils';
import { CAP } from '../lib/permissions';
import { orderPayment } from '../lib/orderPayment';
import { getItems, orderTotal } from './OrdersPage';
import '../styles/orders.css';

const peso = (v) => formatCurrency(v);

const CORRECTION_REASONS = [
  'Duplicate order',
  'Wrong quantity',
  'Testing order',
  'Staff training order',
  'Incorrect transaction',
  'Manual analytics correction',
];

function ts(log) { return log.timestamp || log.createdAt || 0; }

/**
 * Order History — every recorded order (active + archived) with
 * include/exclude analytics corrections. Fully responsive: table on
 * desktop, cards on mobile (V1's mobile deletion bug class is gone).
 */
export default function HistoryPage() {
  const { branchId, logs, deletedLogs } = useBranchData();
  const { can } = useAuth();
  // Correcting the ledger rewrites every analytics total, so it is a management
  // action. Reading the ledger is not, and the route is open to any member.
  const canCorrect = can(CAP.CORRECT_ANALYTICS);
  const [search, setSearch] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [reason, setReason] = useState(CORRECTION_REASONS[0]);
  const [busyId, setBusyId] = useState('');
  const [message, setMessage] = useState('');

  const allOrders = useMemo(() => ([
    ...logs.map((l) => ({ ...l, archiveStatus: 'Active' })),
    ...deletedLogs.map((l) => ({ ...l, archiveStatus: 'Archived' })),
  ].sort((a, b) => ts(b) - ts(a))), [logs, deletedLogs]);

  const invalidRange = Boolean(dateFrom && dateTo && dateFrom > dateTo);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const fromMs = dateFrom ? new Date(`${dateFrom}T00:00:00`).getTime() : null;
    const toMs = dateTo ? new Date(`${dateTo}T23:59:59`).getTime() : null;
    return allOrders.filter((log) => {
      const t = ts(log);
      if (fromMs && t < fromMs) return false;
      if (toMs && t > toMs) return false;
      if (!q) return true;
      return String(log.orderNum).toLowerCase().includes(q)
        || String(log.orderNumber || '').toLowerCase().includes(q)
        || String(log.customerName || '').toLowerCase().includes(q)
        || getItems(log).some((it) => String(it.name || '').toLowerCase().includes(q));
    });
  }, [allOrders, search, dateFrom, dateTo]);

  const includedTotal = filtered.filter((l) => l.analyticsExcluded !== true).reduce((s, l) => s + orderTotal(l), 0);

  async function toggle(log) {
    if (!canCorrect) return;
    // Keyed by orderId, the uuid. The list key is `orderNum`, which is the uuid
    // while an order is live and the short order number once it has been moved to
    // the bin — flagging by that would lose the flag the moment an order is
    // trashed, which is exactly when someone is likely to be correcting things.
    const orderId = log.orderId;
    if (!orderId) {
      setMessage(`Order #${log.orderNum} has no order id recorded, so it cannot be corrected.`);
      return;
    }
    setBusyId(log.orderNum);
    setMessage('');
    try {
      if (log.analyticsExcluded === true) {
        await includeOrderInAnalytics(branchId, orderId);
        setMessage(`Order #${log.orderNum} restored to analytics. Totals rebuilt.`);
      } else {
        await excludeOrderFromAnalytics(branchId, orderId, reason);
        setMessage(`Order #${log.orderNum} excluded (${reason}). Totals rebuilt.`);
      }
      clearAnalysisCache(branchId);
    } catch (e) {
      setMessage(`Correction failed: ${e.message || 'unknown error'}`);
    } finally {
      setBusyId('');
    }
  }

  return (
    <>
      <section className="card card--pad rise" style={{ marginBottom: 'var(--sp-4)' }}>
        <div className="flex gap-2" style={{ alignItems: 'flex-start' }}>
          <Info size={16} style={{ color: 'var(--primary)', flexShrink: 0, marginTop: 3 }} />
          <p className="card-sub" style={{ margin: 0 }}>
            Order value includes unpaid and unverified orders. Excluding an order changes analytics, not its payment status.{' '}
            {canCorrect
              ? 'Choose a reason to exclude an order. You can restore it later.'
              : 'Your role can read it, but corrections are made by a branch manager or the business owner.'}
          </p>
        </div>
      </section>

      <div className="ledger__filters rise-1">
        <div className="inv__search" style={{ minWidth: 220 }}>
          <span className="inv__searchIcon"><Search size={16} /></span>
          <input className="input" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search orders…" aria-label="Search ledger" />
        </div>
        <div>
          <label className="field-label" htmlFor="ledger-from">From</label>
          <input id="ledger-from" type="date" className="input" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
        </div>
        <div>
          <label className="field-label" htmlFor="ledger-to">To</label>
          <input id="ledger-to" type="date" className="input" aria-invalid={invalidRange}
            aria-describedby={invalidRange ? 'ledger-date-error' : undefined} value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
        </div>
        {canCorrect && (
          <div>
            <label className="field-label" htmlFor="ledger-reason">Exclusion reason</label>
            <select id="ledger-reason" className="select" value={reason} onChange={(e) => setReason(e.target.value)}>
              {CORRECTION_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </div>
        )}
      </div>

      {message && (
        <div className="login__success rise" role="status" style={{ marginBottom: 'var(--sp-4)' }}>{message}</div>
      )}

      {invalidRange ? (
        <p className="workflow-error" id="ledger-date-error" role="alert">The end date must be on or after the start date.</p>
      ) : (
        <div className="flex-between rise-2" style={{ marginBottom: 'var(--sp-3)', flexWrap: 'wrap' }}>
          <span className="card-sub" role="status">{filtered.length} order{filtered.length === 1 ? '' : 's'} shown</span>
          <span className="pill pill--brand num">Included order value: {peso(includedTotal)}</span>
        </div>
      )}

      {invalidRange ? null : filtered.length === 0 ? (
        <div className="empty">
          <span className="empty__icon"><History size={24} /></span>
          <div className="empty__title">No orders in this view</div>
          <p>Adjust the search or date range.</p>
        </div>
      ) : (
        <div className="card table-wrap rise-3">
          <table className="table">
            <thead>
              <tr>
                <th>Order</th>
                <th>When</th>
                <th>Items</th>
                <th>Total</th>
                <th>Payment</th>
                <th>Record</th>
                <th>Analytics</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((log) => {
                const payment = orderPayment(log);
                const excluded = log.analyticsExcluded === true;
                return (
                  <tr key={`${log.archiveStatus}-${log.orderNum}`} className={excluded ? 'ledger__excluded' : ''}>
                    <td className="num" style={{ fontWeight: 700, color: 'var(--text-1)' }}>#{log.orderNumber || log.orderNum}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {ts(log) ? new Date(ts(log)).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—'}
                    </td>
                    <td style={{ maxWidth: 260 }}>
                      <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {getItems(log).map((it) => `${it.quantity || 1}× ${it.name}`).join(', ') || '—'}
                      </span>
                    </td>
                    <td className="num" style={{ fontWeight: 650 }}>{peso(orderTotal(log))}</td>
                    <td className="ledger__payment"><span className={`pill pill--${payment.tone}`}>{payment.label}</span></td>
                    <td>{log.archiveStatus}</td>
                    <td>
                      {!canCorrect ? (
                        <span className="muted">{excluded ? 'Excluded' : 'Counted'}</span>
                      ) : (
                        <button
                          className={`btn btn--sm ${excluded ? 'btn--secondary' : 'btn--ghost'}`}
                          onClick={() => toggle(log)}
                          disabled={busyId === log.orderNum}
                          title={excluded
                            ? `Excluded: ${log.analyticsExcludedReason || 'manual correction'}`
                            : 'Exclude from analytics'}
                        >
                          {busyId === log.orderNum ? (
                            <span className="spinner" style={{ width: 14, height: 14 }} />
                          ) : excluded ? (
                            <><Eye size={14} /> Restore</>
                          ) : (
                            <><EyeOff size={14} /> Exclude</>
                          )}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
