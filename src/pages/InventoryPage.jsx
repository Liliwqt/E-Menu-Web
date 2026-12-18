import { useOperationalAccess } from '../hooks/useOperationalAccess';
import ReadOnlyNotice from '../components/ui/ReadOnlyNotice';
import { useMemo, useRef, useState } from 'react';
import {
  Boxes, Search, Gauge,
  Minus, Plus, History, TimerReset, TrendingDown,
} from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import ReadState from '../components/ui/ReadState';
import Modal from '../components/ui/Modal';
import { useBranchData } from '../context/BranchDataContext';
import { useAuth } from '../context/AuthContext';
import { adjustStock, updateInventoryItem, getInventoryHistory } from '../lib/inventoryApi';
import { getInventoryHealth, forecastStockShortages } from '../lib/executiveMetrics';
import { CAP } from '../lib/permissions';
import '../styles/inventory.css';

function statusOf(item) {
  const stock = Number(item.stock ?? 0);
  const warn = Number(item.warningLevel ?? 10);
  const crit = Number(item.criticalLevel ?? 5);
  if (stock <= crit) return 'critical';
  if (stock <= warn) return 'warning';
  return 'healthy';
}

const STATUS_META = {
  critical: { label: 'Critical', pill: 'pill--danger', bar: 'var(--danger)' },
  warning: { label: 'Low', pill: 'pill--warning', bar: 'var(--warning)' },
  healthy: { label: 'Healthy', pill: 'pill--success', bar: 'var(--success)' },
};

const MAX_STOCK = 1_000_000;

function StockModal({ item, allSizes, companyId, branchId, onClose, canSave }) {
  const { can } = useAuth();
  // Restocking is anyone's job; deciding what counts as low stock is not.
  const canEditThresholds = can(CAP.EDIT_THRESHOLDS);
  const [mode, setMode] = useState('recount');
  const initialCounts = Object.fromEntries(allSizes.map((row) => [row.id, Number(row.stock ?? 0)]));
  const [counts, setCounts] = useState(() => initialCounts);
  const [restocks, setRestocks] = useState({});
  const setAmount = (id, newAmount) => (mode === 'restock' ? setRestocks : setCounts)(
    (values) => ({ ...values, [id]: newAmount }),
  );
  const amounts = mode === 'restock' ? restocks : counts;
  const value = amounts[item.id] ?? 0;
  const setValue = (amount) => setAmount(item.id, amount);
  const [note, setNote] = useState('');
  // Per-size stock for every size of this menu item (labels come straight
  // from the menu-driven inventory feed — same relationships as V1).
  const siblings = allSizes.filter((s) => s.id !== item.id);
  const [warnLevel, setWarnLevel] = useState(Number(item.warningLevel ?? 10));
  const [critLevel, setCritLevel] = useState(Number(item.criticalLevel ?? 5));
  const [unit, setUnit] = useState(item.unit || 'units');
  const [saving, setSaving] = useState(false);
  const saveLock = useRef(false);
  const pendingAdjustment = useRef(null);
  const [retryPending, setRetryPending] = useState(false);
  const [stockSaved, setStockSaved] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [error, setError] = useState('');
  const [history, setHistory] = useState(null);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const previous = initialCounts[item.id];
  const delta = mode === 'restock' ? value : value - previous;
  const estimated = (row) => mode === 'restock' ? initialCounts[row.id] + (amounts[row.id] ?? 0) : amounts[row.id];
  const fieldsLocked = retryPending || stockSaved;

  async function loadHistory() {
    setHistoryError('');
    try {
      const data = await getInventoryHistory(branchId, item.id);
      const rows = Object.values(data || {}).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).slice(0, 30);
      setHistory(rows);
    } catch {
      setHistoryError('Could not load adjustment history. Try again.');
    }
  }

  async function save() {
    if (!canSave || saveLock.current) return;
    saveLock.current = true;
    setSaving(true);
    setError('');
    try {
      if (!stockSaved && !pendingAdjustment.current) {
        const changes = [];
        for (const row of allSizes) {
          const original = initialCounts[row.id];
          const amount = amounts[row.id] ?? 0;
          if (amount === (mode === 'restock' ? 0 : original)) continue;
          if (!Number.isInteger(amount) || amount < 0 || amount > MAX_STOCK) {
            throw new Error('Enter a whole number from 0 to 1,000,000.');
          }
          changes.push({
            categoryId: row._category, itemId: row._itemId, size: row._sizeName,
            amount, ...(mode === 'recount' ? { expectedStock: original } : {}),
          });
        }
        if (changes.length) {
          pendingAdjustment.current = {
            companyId, branchId, adjustmentId: crypto.randomUUID(), mode, changes, note: note.trim(),
          };
        }
      }

      let adjustmentConfirmed = stockSaved;
      if (pendingAdjustment.current) {
        try {
          await adjustStock(pendingAdjustment.current);
          pendingAdjustment.current = null;
          adjustmentConfirmed = true;
          setRetryPending(false);
          setStockSaved(true);
        } catch (e) {
          setRetryPending(Boolean(e.retrySameAdjustment));
          if (!e.retrySameAdjustment) pendingAdjustment.current = null;
          throw e;
        }
      }
      const thresholdChanged = warnLevel !== Number(item.warningLevel ?? 10)
        || critLevel !== Number(item.criticalLevel ?? 5)
        || unit !== (item.unit || 'units');
      // A threshold save is separate. If it fails after a stock commit, retry only thresholds.
      if (canEditThresholds && thresholdChanged) {
        try {
          await updateInventoryItem(branchId, item.id, { warningLevel: warnLevel, criticalLevel: critLevel, unit });
        } catch (e) {
          if (adjustmentConfirmed) throw new Error('Stock was saved. Alert thresholds did not save; retry to update thresholds only.');
          throw e;
        }
      }
      onClose();
    } catch (e) {
      setError(e.message || 'Failed to save changes.');
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={() => { if (!saving) onClose(); }}
      title={item.productName}
      subtitle={`${item._category}${item._sizeName && item._sizeName !== 'Medium' ? ` · ${item._sizeName}` : ''}`}
      footer={
        <>
          <button className="btn btn--ghost" onClick={onClose} disabled={saving}>Cancel</button>
          <button className="btn btn--primary" onClick={save} disabled={saving || !canSave}>
            {saving ? <span className="spinner" style={{ borderTopColor: '#fff', borderColor: 'rgba(255,255,255,0.3)' }} /> : retryPending ? 'Retry same stock save' : stockSaved ? 'Save thresholds' : 'Save changes'}
          </button>
        </>
      }
    >
      {error && <div className="login__error" role="alert" style={{ marginBottom: 'var(--sp-4)' }}>{error}</div>}
      {!canSave && <p role="status">This branch is read-only. The owner must renew before saving stock.</p>}

      <fieldset disabled={saving || !canSave} className="workflow-fields" style={{ display: 'grid', gap: 'var(--sp-5)' }}>
        <fieldset disabled={fieldsLocked} style={{ display: 'grid', gap: 'var(--sp-4)', border: 0, padding: 0, margin: 0, minInlineSize: 0 }}>
          <div>
            <label className="field-label" htmlFor="stock-mode">Adjustment type</label>
            <select id="stock-mode" className="input" value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="recount">Set exact count</option>
              <option value="restock">Add stock</option>
            </select>
            <p className="card-sub">{mode === 'restock' ? 'Adds units to the latest stock, even if a sale just went through.' : 'If stock changed since opening this form, reopen it and count again.'}</p>
          </div>
          <div className="stock-preview" role="status">
            <span>When opened <strong>{previous} {unit}</strong></span>
            <span>Change <strong>{delta > 0 ? '+' : ''}{delta}</strong></span>
            <span>{mode === 'restock' ? 'Estimated after save' : 'Counted stock'} <strong>{estimated(item)} {unit}</strong></span>
          </div>
          <div>
            <label className="field-label" style={{ textAlign: 'center', display: 'block' }}>{mode === 'restock' ? 'Units to add' : 'Stock level'}</label>
            <div className="inv__stepper">
              <button className="inv__stepBtn" onClick={() => setValue(Math.max(0, value - 1))} aria-label="Decrease stock"><Minus size={20} /></button>
              <input
                className="inv__stepValue num"
                type="number"
                min="0"
                max={MAX_STOCK}
                step="1"
                value={value}
                onChange={(e) => setValue(Math.max(0, Number(e.target.value) || 0))}
                aria-label="Stock quantity"
              />
              <button className="inv__stepBtn" onClick={() => setValue(Math.min(MAX_STOCK, value + 1))} aria-label="Increase stock"><Plus size={20} /></button>
            </div>
            {delta !== 0 && (
              <p style={{ textAlign: 'center', marginTop: 8, fontSize: 'var(--text-sm)', fontWeight: 650, color: delta > 0 ? 'var(--success)' : 'var(--danger)' }} className="num">
                {delta > 0 ? '+' : ''}{delta} {unit} vs current
              </p>
            )}
          </div>

          {/* ── Per-size stock (labels come from the menu configuration) ── */}
          {allSizes.length > 1 && (
            <div className="inv__sizes">
              <div className="flex-between" style={{ marginBottom: 'var(--sp-2)' }}>
                <label className="field-label" style={{ margin: 0 }}>Sizes</label>
                <span className="pill pill--brand num">
                  Total {allSizes.reduce((sum, row) => sum + estimated(row), 0)} {unit}
                </span>
              </div>
              <div className="inv__sizeRow inv__sizeRow--current">
                <span className="inv__sizeName">{item._sizeName || 'Medium'}<span className="pill pill--neutral" style={{ marginLeft: 8 }}>editing above</span></span>
                <span className="num" style={{ fontWeight: 700 }}>{value}</span>
              </div>
              {siblings.map((s) => (
                <div className="inv__sizeRow" key={s.id}>
                  <span className="inv__sizeName">{s._sizeName || 'Medium'}<small>When opened {initialCounts[s.id]} · {mode === 'restock' ? 'Estimated after save' : 'Counted stock'} {estimated(s)}</small></span>
                  <input
                    className="input num"
                    style={{ minHeight: 38, width: 110, textAlign: 'center' }}
                    type="number"
                    min="0"
                    max={MAX_STOCK}
                    step="1"
                    value={amounts[s.id] ?? 0}
                    onChange={(e) => setAmount(s.id, Math.max(0, Number(e.target.value) || 0))}
                    aria-label={`${mode === 'restock' ? 'Units to add' : 'Stock'} for ${s._sizeName}`}
                  />
                </div>
              ))}
            </div>
          )}

          <div>
            <label className="field-label" htmlFor="stock-note">Note (optional)</label>
            <input id="stock-note" className="input" value={note} maxLength={240} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Weekly delivery, spoilage, recount…" />
          </div>

        </fieldset>

        {canEditThresholds && (
          <>
            <button className="btn btn--ghost btn--sm" style={{ justifySelf: 'start' }} onClick={() => setShowAdvanced((s) => !s)}>
              <Gauge size={14} /> {showAdvanced ? 'Hide thresholds' : 'Alert thresholds & unit'}
            </button>

            {showAdvanced && (
              <div style={{ display: 'grid', gap: 'var(--sp-3)', gridTemplateColumns: '1fr 1fr 1fr' }}>
                <div>
                  <label className="field-label" htmlFor="stock-warn">Warn at</label>
                  <input className="input num" type="number" min="0" id="stock-warn" value={warnLevel} onChange={(e) => setWarnLevel(Number(e.target.value) || 0)} />
                </div>
                <div>
                  <label className="field-label" htmlFor="stock-critical">Critical at</label>
                  <input className="input num" type="number" min="0" id="stock-critical" value={critLevel} onChange={(e) => setCritLevel(Number(e.target.value) || 0)} />
                </div>
                <div>
                  <label className="field-label" htmlFor="stock-unit">Unit</label>
                  <input className="input" id="stock-unit" value={unit} onChange={(e) => setUnit(e.target.value)} />
                </div>
              </div>
            )}
          </>
        )}

        <div>
          {historyError && <p role="alert">{historyError}</p>}
          {history === null ? (
            <button className="btn btn--secondary btn--sm" onClick={loadHistory}>
              <History size={14} /> View adjustment history
            </button>
          ) : history.length === 0 ? (
            <p className="card-sub">No history recorded for this item yet.</p>
          ) : (
            <div className="inv__hist">
              {history.map((h, i) => (
                <div className="inv__histRow" key={i}>
                  <span style={{ color: 'var(--text-2)' }}>
                    <strong style={{ textTransform: 'capitalize' }}>{h.type?.replace('-', ' ')}</strong>
                    {h.note ? ` — ${h.note}` : ''}
                  </span>
                  <span className="num" style={{ color: 'var(--text-3)', flexShrink: 0 }}>
                    → {h.newStock} · {h.timestamp ? new Date(h.timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </fieldset>
    </Modal>
  );
}

export default function InventoryPage() {
  const { branchId, inventory, inventoryLoaded, analytics, inventoryResource } = useBranchData();
  const operational = useOperationalAccess();
  const { workspace, can } = useAuth();
  const canAdjustStock = operational && can(CAP.ADJUST_STOCK) && Boolean(workspace?.companyId);
  const [search, setSearch] = useState('');
  const [params, setParams] = useSearchParams();
  const requestedStatus = params.get('status');
  const statusFilter = ['critical', 'warning', 'healthy'].includes(requestedStatus) ? requestedStatus : 'all';
  const setStatusFilter = (status) => setParams(status === 'all' ? {} : { status }, { replace: true });
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [sortBy, setSortBy] = useState('status');
  const [selected, setSelected] = useState(null);

  const items = useMemo(() => (
    Object.entries(inventory).map(([id, item]) => ({ id, ...item, status: statusOf(item) }))
  ), [inventory]);

  const categories = useMemo(() => (
    [...new Set(items.map((i) => i._category).filter(Boolean))].sort()
  ), [items]);

  const health = useMemo(() => getInventoryHealth(inventory), [inventory]);
  const shortage = useMemo(
    () => forecastStockShortages(inventory, analytics?.products || {}, analytics?.daily || {}),
    [inventory, analytics]
  );

  // Sales velocity per product name → days-of-stock prediction per item.
  const velocity = useMemo(() => {
    const days = Math.max(1, Object.keys(analytics?.daily || {}).length);
    const map = new Map();
    Object.values(analytics?.products || {}).forEach((p) => {
      const key = String(p.name || '').trim().toLowerCase();
      if (key) map.set(key, (p.quantitySold || 0) / days);
    });
    return map;
  }, [analytics]);

  // Status counts preview what each button will show within the current search.
  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter(i => (
      (categoryFilter === 'all' || i._category === categoryFilter)
      && (!q || i.productName?.toLowerCase().includes(q) || i._category?.toLowerCase().includes(q))
    ));
  }, [items, search, categoryFilter]);

  const filtered = useMemo(() => {
    const order = { critical: 0, warning: 1, healthy: 2 };
    return matches
      .filter(i => statusFilter === 'all' || i.status === statusFilter)
      .sort((a, b) => {
        if (sortBy === 'name') return (a.productName || '').localeCompare(b.productName || '');
        if (sortBy === 'stock') return Number(a.stock || 0) - Number(b.stock || 0);
        return order[a.status] - order[b.status] || Number(a.stock || 0) - Number(b.stock || 0);
      });
  }, [matches, statusFilter, sortBy]);

  const clearFilters = () => { setSearch(''); setCategoryFilter('all'); setStatusFilter('all'); setSortBy('status'); };
  if (inventoryResource?.status === 'error') return <><ReadState resource={inventoryResource} label="inventory" /></>;
  if (!inventoryLoaded) {
    return (
      <>
        <div className="inv__summary" role="status" aria-label="Loading inventory">
          {[0, 1, 2, 3].map((i) => <div key={i} className="skeleton" style={{ height: 84, borderRadius: 'var(--r-lg)' }} />)}
        </div>
        <div className="inv__grid">
          {[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="skeleton" style={{ height: 170, borderRadius: 'var(--r-lg)' }} />)}
        </div>
      </>
    );
  }

  const counts = { all: matches.length, critical: 0, warning: 0, healthy: 0 };
  for (const item of matches) counts[item.status]++;

  return (
    <>
      <ReadOnlyNotice />
      <p className="workflow-count">Inventory health: <strong>{health.tracked ? `${health.score}%` : 'Not tracked'}</strong></p>
      <div className="inv__summary" role="group" aria-label="Filter by stock status">
        {['all', 'critical', 'warning', 'healthy'].map(status => (
          <button
            key={status}
            className="inv__summaryCard"
            aria-pressed={statusFilter === status}
            onClick={() => setStatusFilter(status)}
          >
            <span>{status === 'all' ? 'All stock' : status === 'warning' ? 'Low stock' : STATUS_META[status].label}</span>
            <strong className="num">{counts[status]}</strong>
          </button>
        ))}
      </div>

      {/* ── Shortage forecast ── */}
      {shortage?.risks?.length > 0 && (
        <section className="card card--pad rise-2" style={{ marginBottom: 'var(--sp-4)', borderColor: 'var(--warning)' }}>
          <h2 className="card-title" style={{ marginBottom: 'var(--sp-3)' }}>
            <TimerReset size={17} style={{ color: 'var(--warning)' }} />
            Predicted shortages
            <span className="pill pill--brand">AI forecast</span>
          </h2>
          <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' }}>
            {shortage.risks.map((r) => (
              <div className="alert-row" key={r.label}>
                <TrendingDown size={15} style={{ color: 'var(--warning)', flexShrink: 0 }} />
                <span style={{ flex: 1, color: 'var(--text-2)' }}>{r.label}</span>
                <span className="pill pill--warning num">{r.window}</span>
              </div>
            ))}
          </div>
          <p className="card-sub" style={{ marginTop: 'var(--sp-3)' }}>Based on current stock vs. average daily sales velocity. Order ahead to stay covered.</p>
        </section>
      )}

      {/* ── Filters ── */}
      <div className="inv__toolbar rise-3">
        <div className="inv__search">
          <span className="inv__searchIcon"><Search size={16} /></span>
          <input className="input" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search items or categories…" aria-label="Search inventory" />
        </div>
        <select className="select" style={{ width: 'auto', minWidth: 140 }} value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} aria-label="Filter by category">
          <option value="all">All categories</option>
          {categories.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select className="select" style={{ width: 'auto' }} value={sortBy} onChange={(e) => setSortBy(e.target.value)} aria-label="Sort inventory">
          <option value="status">Sort: urgency</option>
          <option value="stock">Sort: stock (low first)</option>
          <option value="name">Sort: name</option>
        </select>
      </div>

      {(search || statusFilter !== 'all' || categoryFilter !== 'all') && <button className="btn btn--secondary" onClick={clearFilters}>Clear filters</button>}
      <p className="workflow-count" role="status">{filtered.length} of {items.length} stock entries</p>
      {/* ── Items ── */}
      {filtered.length === 0 ? (
        <div className="empty">
          <span className="empty__icon"><Boxes size={24} /></span>
          <div className="empty__title">{items.length === 0 ? 'No inventory yet' : 'No items match'}</div>
          <p>{items.length === 0 ? 'Inventory syncs automatically from your menu items.' : 'Try clearing the search or filters.'}</p>
        </div>
      ) : (
        <div className="inv__grid">
          {filtered.map((item, idx) => {
            const meta = STATUS_META[item.status];
            const warn = Number(item.warningLevel ?? 10);
            const capacity = Math.max(warn * 2, Number(item.stock || 0), 1);
            const pct = Math.min(100, (Number(item.stock || 0) / capacity) * 100);
            const vel = velocity.get(String(item.productName || '').trim().toLowerCase()) || 0;
            const daysLeft = vel > 0 ? Number(item.stock || 0) / vel : null;
            return (
              <button
                key={item.id}
                className={`card card--hover inv-item rise-${Math.min(6, (idx % 6) + 1)}`}
                style={{ textAlign: 'left', cursor: 'pointer', border: item.status === 'critical' ? '1px solid var(--danger)' : undefined }}
                onClick={() => {
                  if (canAdjustStock) setSelected({
                    item, branchId, companyId: workspace.companyId,
                    sizes: items.filter((row) => row._itemId === item._itemId && row._category === item._category),
                  });
                }}
                disabled={!canAdjustStock}
                aria-label={`Adjust stock for ${item.productName} ${item._sizeName || 'Medium'}`}
              >
                <div className="inv-item__head">
                  <div>
                    <div className="inv-item__name">{item.productName}</div>
                    <div className="inv-item__meta">
                      {item._category} · {item._sizeName || 'Medium'}
                    </div>
                  </div>
                  <span className={`pill ${meta.pill}`}>{meta.label}</span>
                </div>
                <div className="inv-item__stockRow">
                  <span className="inv-item__stock num">{Number(item.stock || 0)}</span>
                  <span className="inv-item__unit">{item.unit || 'units'} in stock</span>
                </div>
                <div className="inv-item__bar">
                  <div className="inv-item__fill" style={{ width: `${pct}%`, background: meta.bar }} />
                </div>
                <div className="inv-item__foot">
                  <span className="inv-item__pred">
                    {daysLeft !== null ? (
                      <>
                        <TimerReset size={12} />
                        {daysLeft < 1 ? 'Runs out today at current pace' : `~${Math.ceil(daysLeft)} days left at current pace`}
                      </>
                    ) : (
                      <>Warn at {warn} · critical at {Number(item.criticalLevel ?? 5)}</>
                    )}
                  </span>
                  {item.lastUpdated && (
                    <span className="inv-item__pred">
                      Updated {new Date(item.lastUpdated).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {selected && selected.branchId === branchId && selected.companyId === workspace?.companyId && (
        <StockModal
          item={selected.item}
          allSizes={selected.sizes}
          companyId={selected.companyId}
          branchId={selected.branchId}
          canSave={canAdjustStock}
          onClose={() => setSelected(null)}
        />
      )}
    </>
  );
}
