import { useOperationalAccess } from '../hooks/useOperationalAccess';
import ReadOnlyNotice from '../components/ui/ReadOnlyNotice';
import { useMemo, useRef, useState } from 'react';
import { ReceiptText, Trash2, Search, RotateCcw, Clock3 } from 'lucide-react';
import ReadState from '../components/ui/ReadState';
import { orderInDateRange } from '../lib/orderFilters';
import { orderPayment, paymentReview, paymentStates } from '../lib/orderPayment';
import Modal from '../components/ui/Modal';
import { useBranchData } from '../context/BranchDataContext';
import { useAuth } from '../context/AuthContext';
import { deleteLogToBin, clearDeletedLogs } from '../lib/menuApi';
import { CAP } from '../lib/permissions';
import { formatCurrency } from '../lib/statisticsUtils';
import '../styles/orders.css';

const peso = (v) => formatCurrency(v);

export function getItems(log) {
  if (!log?.items) return [];
  return Array.isArray(log.items) ? log.items : Object.values(log.items);
}

export function orderTotal(log) {
  if (log.total !== undefined && log.total !== null) return Number(log.total) || 0;
  return getItems(log).reduce((s, it) => s + Number(it.subtotal || (Number(it.price || 0) * Number(it.quantity || 1)) || 0), 0);
}

function formatWhen(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function PaymentReview({ orders }) {
  const groups = useMemo(() => paymentReview(orders), [orders]);
  return (
    <details className="ord-review">
      <summary>Review payments</summary>
      <p>Order values for this branch and current filters, not payments received.</p>
      <dl>
        {groups.map(({ key, label, count, value }) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd>
              <span>{count} {count === 1 ? 'order' : 'orders'}</span>
              <strong>{value === null ? 'Total unavailable' : peso(value)}</strong>
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function OrderDetail({ log, onClose, onDelete, canTrash, working, error }) {
  const items = getItems(log);
  const payment = orderPayment(log);
  return (
    <Modal
      open
      onClose={() => { if (!working) onClose(); }}
      title={`Order #${log.orderNumber || log.orderNum}`}
      subtitle={formatWhen(log.timestamp || log.createdAt)}
      footer={
        <>
          {canTrash && (
            <button className="btn btn--danger" disabled={working} onClick={() => onDelete(log)}>
              <Trash2 size={15} /> {working ? 'Moving…' : 'Move to trash'}
            </button>
          )}
          <button className="btn btn--secondary" onClick={onClose} disabled={working}>Close</button>
        </>
      }
    >
      {error && <p role="alert" className="workflow-error">{error}</p>}
      {canTrash && <p className="card-sub">Moving an order to trash does not exclude it from analytics. Use Order History for analytics corrections.</p>}
      <div className="ord-detail">
        {log.customerName && (
          <div className="flex-between" style={{ fontSize: 'var(--text-sm)' }}>
            <span className="muted">Customer</span>
            <span style={{ fontWeight: 650 }}>{log.customerName}</span>
          </div>
        )}
        <div className="flex-between">
          <span className="muted">Payment</span>
          <span className={`pill pill--${payment.tone}`}>{payment.label}</span>
        </div>
        <p className="card-sub" role="status">{payment.guidance}</p>
        {payment.key === 'reported' && log.manualQrLabel && <p className="card-sub">QR label: {log.manualQrLabel}</p>}
        <div style={{ borderTop: '1px solid var(--border)', paddingTop: 'var(--sp-3)', display: 'grid', gap: 8 }}>
          {items.map((it, i) => (
            <div className="flex-between" key={i} style={{ fontSize: 'var(--text-base)' }}>
              <span style={{ color: 'var(--text-2)' }}>
                <span className="num" style={{ fontWeight: 700, color: 'var(--text-1)' }}>{it.quantity || 1}×</span>{' '}
                {it.name}{it.size && it.size !== 'Medium' ? ` (${it.size})` : ''}
              </span>
              <span className="num" style={{ fontWeight: 650 }}>{peso(it.subtotal || (Number(it.price || 0) * Number(it.quantity || 1)))}</span>
            </div>
          ))}
        </div>
        <div className="flex-between" style={{ borderTop: '1px solid var(--border)', paddingTop: 'var(--sp-3)' }}>
          <span style={{ fontWeight: 700 }}>Total</span>
          <span className="num" style={{ fontWeight: 800, fontSize: 'var(--text-lg)' }}>{peso(orderTotal(log))}</span>
        </div>
      </div>
    </Modal>
  );
}

export default function OrdersPage() {
  const { branchId, logs, logsLoaded, deletedLogs, logsResource, trashResource } = useBranchData();
  const { can } = useAuth();
  const operational = useOperationalAccess();
  // Trashing is reversible (the order moves to the bin), so managers may do it.
  // Emptying the bin destroys the records outright, which stays with the owner.
  const canTrash = operational && can(CAP.TRASH_ORDER);
  const canEmptyTrash = operational && can(CAP.EMPTY_TRASH);
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [paymentFilter, setPaymentFilter] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [moving, setMoving] = useState(false);
  const writeLock = useRef(false);
  const clearFilters = () => { setSearch(''); setFrom(''); setTo(''); setPaymentFilter(''); };
  const [selectedKey, setSelectedKey] = useState(null);
  const selected = logsLoaded && logs.find(log => log.orderNum === selectedKey);
  const [trashOpen, setTrashOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const invalidRange = Boolean(from && to && from > to);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();

    return logs.filter((log) => {
      if (paymentFilter && orderPayment(log).key !== paymentFilter) return false;
      if (!orderInDateRange(log, from, to)) return false;
      return !q || String(log.orderNum).toLowerCase().includes(q)
        || String(log.orderNumber || '').toLowerCase().includes(q)
        || String(log.customerName || '').toLowerCase().includes(q)
        || getItems(log).some((it) => String(it.name || '').toLowerCase().includes(q));
    });
  }, [logs, search, from, to, paymentFilter]);

  async function handleDelete(log) {
    if (!canTrash || writeLock.current || log.orderSource === 'android_kiosk') return;
    writeLock.current = true;
    setMoving(true);
    setError('');
    setNotice('');

    try {
      const { orderNum, ...data } = log;
      await deleteLogToBin(branchId, orderNum, data);
      setSelectedKey(null);
      setNotice('Order copied to trash. It remains in the sales ledger and analytics.');
    } catch (e) {
      setError(e.message || 'Could not move order to trash. Try again.');
    } finally { writeLock.current = false; setMoving(false); }
  }

  async function handleClearTrash() {
    if (!canEmptyTrash || writeLock.current) return;
    writeLock.current = true;
    setError('');
    setClearing(true);
    try {
      await clearDeletedLogs(branchId);
      setNotice('Trash cleared. Sales records and analytics are unchanged.');
    } catch (e) {
      setError(e.message || 'Could not clear trash. Try again.');
    } finally {
      writeLock.current = false;
      setClearing(false);
    }
  }

  return (
    <>
      <ReadOnlyNotice />
      {notice && <p role="status" className="notice">{notice}</p>}
      <div className="inv__toolbar ord__searchRow rise">
        <div className="inv__search">
          <span className="inv__searchIcon"><Search size={16} /></span>
          <input className="input" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search orders" aria-label="Search orders" />
        </div>
        <button className="btn btn--secondary" onClick={() => { setError(''); setTrashOpen(true); }}>
          <Trash2 size={15} /> Trash ({deletedLogs.length})
        </button>
      </div>

      <div className="workflow-toolbar">
        <label>From<input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label>Through<input className="input" type="date" aria-invalid={invalidRange} aria-describedby={invalidRange ? 'order-date-error' : undefined} value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <label>Payment
          <select className="select ord-payment-filter" value={paymentFilter} onChange={e => setPaymentFilter(e.target.value)}>
            <option value="">All payments</option>
            {paymentStates.map(state => <option key={state.key} value={state.key}>{state.label}</option>)}
          </select>
        </label>
        {(search || from || to || paymentFilter) && <button className="btn btn--secondary" onClick={clearFilters}>Clear filters</button>}
      </div>
      {invalidRange && <p className="workflow-error" id="order-date-error" role="alert">The end date must be on or after the start date.</p>}
      {!invalidRange && logsLoaded && logsResource?.status !== 'error' && (
        <>
          <p className="workflow-count" role="status">Date range: {!from && !to ? 'All dates' : `${from || 'Beginning'} through ${to || 'Latest'}`} · {filtered.length} order{filtered.length === 1 ? '' : 's'}</p>
          {filtered.length > 0 && <PaymentReview orders={filtered} />}
        </>
      )}
      {logsResource?.status === 'error' ? <ReadState resource={logsResource} label="orders" /> : !logsLoaded ? (
        <div className="ord__grid" role="status" aria-label="Loading orders">
          {[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="skeleton" style={{ height: 170, borderRadius: 'var(--r-lg)' }} />)}
        </div>
      ) : invalidRange ? null : filtered.length === 0 ? (
        <div className="empty rise-2">
          <span className="empty__icon"><ReceiptText size={24} /></span>
          <div className="empty__title">{logs.length === 0 ? 'No orders yet' : 'No orders match'}</div>
          <p>{logs.length === 0 ? 'Orders from your device appear here in real time.' : 'Change the search, dates or payment filter.'}</p>
        </div>
      ) : (
        <div className="ord__grid">
          {filtered.map((log, idx) => {
            const items = getItems(log);
            const payment = orderPayment(log);
            return (
              <button key={log.orderNum} className={`card card--hover ord-card rise-${Math.min(6, (idx % 6) + 1)}`} onClick={() => { setError(''); setSelectedKey(log.orderNum); }}>
                <div className="ord-card__head">
                  <div style={{ minWidth: 0 }}>
                    {/* Customer name first — staff verify orders by name */}
                    <div className="ord-card__customer">{log.customerName || 'Walk-in'}</div>
                    <div className="ord-card__num">Order #{log.orderNumber || log.orderNum}</div>
                  </div>
                  <div className="ord-card__total num">{peso(orderTotal(log))}</div>
                </div>
                <span className="card-sub">{items.length} line item{items.length === 1 ? '' : 's'} · View details</span>
                <div className="ord-card__foot">
                  <span className={`pill pill--${payment.tone}`}>
                    {payment.label}
                  </span>
                  <span className="ord-card__time">
                    <Clock3 size={14} aria-hidden="true" />
                    {formatWhen(log.timestamp || log.createdAt)}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {selected && <OrderDetail log={selected} onClose={() => setSelectedKey(null)} onDelete={handleDelete} canTrash={canTrash && selected.orderSource !== 'android_kiosk'} working={moving} error={error} />}

      <Modal
        open={trashOpen}
        onClose={() => { if (!clearing) setTrashOpen(false); }}
        title="Trash bin"
        subtitle={`${deletedLogs.length} deleted order${deletedLogs.length === 1 ? '' : 's'} — still counted in analytics unless excluded in Order History`}
        size="lg"
        footer={
          deletedLogs.length > 0 && canEmptyTrash && (
            <button className="btn btn--danger" onClick={handleClearTrash} disabled={clearing}>
              {clearing ? 'Clearing…' : 'Empty trash permanently'}
            </button>
          )
        }
      >
        {error && <p role="alert" className="workflow-error">{error}</p>}
        {trashResource?.status !== 'ready' ? <ReadState resource={trashResource} label="trash" /> : deletedLogs.length === 0 ? (
          <div className="empty" style={{ padding: 'var(--sp-6)' }}>
            <RotateCcw size={22} style={{ color: 'var(--text-3)' }} />
            <p>Trash is empty.</p>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 8 }}>
            {deletedLogs.map((log) => (
              <div className="alert-row" key={log.orderNum}>
                <span className="num" style={{ fontWeight: 700, flexShrink: 0 }}>#{log.orderNum}</span>
                <span style={{ flex: 1, color: 'var(--text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {getItems(log).map((it) => `${it.quantity || 1}× ${it.name}`).join(', ')}
                </span>
                <span className="num" style={{ fontWeight: 650, flexShrink: 0 }}>{peso(orderTotal(log))}</span>
              </div>
            ))}
          </div>
        )}
      </Modal>
    </>
  );
}
