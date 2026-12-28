import { useMemo, useRef, useState } from 'react';
import { ArrowLeft, RefreshCw, Search } from 'lucide-react';
import SubscriptionChange from './SubscriptionChange';
import { canChange, matchesSearch } from './subscriberActions';
import { Identity, pesos, planName, statuses, Subscription, Timestamp } from './subscriberDisplay';
import '../../styles/admin.css';

function branchKey({ companyId, branchId }) {
  return JSON.stringify([companyId, branchId]);
}

function count(n, one, many) {
  return `${n.toLocaleString('en-PH')} ${n === 1 ? one : many}`;
}

function StatusFilters({ rows, status, onFilter }) {
  const counts = { all: rows.length };
  for (const { status } of rows) counts[status] = (counts[status] ?? 0) + 1;
  const choices = [['all', 'All'], ...Object.entries(statuses).map(([key, [label]]) => [key, label])];
  return (
    <>
      <div role="group" aria-label="Filter by status" className="sd-statuses">
        {choices.map(([key, label]) => (
          <button key={key} type="button" aria-pressed={status === key} onClick={() => onFilter(key)}>
            {label} <span>{counts[key] ?? 0}</span>
          </button>
        ))}
      </div>
      <label className="sd-filter">
        <span>Status</span>
        <select className="select" value={status} onChange={event => onFilter(event.target.value)}>
          {choices.map(([key, label]) => <option key={key} value={key}>{label} ({counts[key] ?? 0})</option>)}
        </select>
      </label>
    </>
  );
}

function BranchCells({ row }) {
  return (
    <>
      <td><span className="sd-caption">Company</span><Identity name={row.companyName} id={row.companyId} /></td>
      <td><span className="sd-caption">Branch</span><Identity name={row.branchName} id={row.branchId} /></td>
    </>
  );
}

function Directory({ rows, busy, onOpen }) {
  return (
    <table className="sd-table" aria-label="Branch subscriptions">
      <thead>
        <tr>
          <th scope="col">Company</th><th scope="col">Branch</th>
          <th scope="col">Plan & status</th><th scope="col">Period end</th>
          <th scope="col">AI requests</th><th scope="col">Est. AI cost</th><th scope="col">Actions</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(row => {
          const pay = canChange(row, 'payment');
          const extend = canChange(row, 'extendTrial');
          const target = `${row.companyName}, ${row.branchName} (${row.companyId}, ${row.branchId})`;
          return (
            <tr key={branchKey(row)}>
              <BranchCells row={row} />
              <td><span className="sd-caption">Plan & status</span><Subscription row={row} /></td>
              <td><span className="sd-caption">Period end</span><Timestamp at={row.periodEndAt} /></td>
              <td>
                <span className="sd-caption">AI requests</span>
                {row.aiLimit ? <>
                  {row.aiUsed == null ? 'Unknown' : row.aiUsed.toLocaleString('en-PH')}
                  <span className="sd-secondary"> / {row.aiLimit.toLocaleString('en-PH')}</span>
                </> : <span className="sd-secondary">No allowance</span>}
              </td>
              <td>
                <span className="sd-caption">Est. AI cost</span>
                {row.aiCostPhp == null ? <span className="sd-secondary">{row.aiUsed == null ? 'Unavailable' : 'Not configured'}</span> : pesos(row.aiCostPhp)}
              </td>
              <td className="sd-operations">
                <div className="sd-actions">
                  {pay && <button type="button" className="btn btn--sm btn--secondary" disabled={busy}
                    aria-label={`Verify payment for ${target}`} onClick={() => onOpen(row, 'payment')}>Verify payment</button>}
                  {extend && <button type="button" className="btn btn--sm btn--ghost" disabled={busy}
                    aria-label={`Extend trial for ${target}`} onClick={() => onOpen(row, 'extendTrial')}>Extend trial</button>}
                  {!pay && !extend && <span className="sd-secondary">Read only</span>}
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Activity({ events }) {
  return (
    <table className="sd-table sd-history" aria-label="Subscription activity history">
      <thead>
        <tr>
          <th scope="col">Company</th><th scope="col">Branch</th><th scope="col">Change</th>
          <th scope="col">Period end</th><th scope="col">Actor UID</th><th scope="col">When</th>
        </tr>
      </thead>
      <tbody>
        {events.map((event, index) => (
          <tr key={`${branchKey(event)}-${event.at}-${index}`}>
            <BranchCells row={event} />
            <td>
              <span className="sd-caption">Change</span>
              <strong className="sd-name">{event.action === 'admin_payment' ? 'Payment verified'
                : event.action === 'admin_extendTrial' ? 'Trial extended' : 'Subscription cancelled'}</strong>
              {[event.plan && planName(event.plan), event.amountPhp != null && pesos(event.amountPhp),
                event.days != null && count(event.days, 'day', 'days')].filter(Boolean).join(' · ')}
            </td>
            <td><span className="sd-caption">Period end</span><Timestamp at={event.periodEndAt} /></td>
            <td><span className="sd-caption">Actor UID</span><bdi className="sd-id">{event.actorUid}</bdi></td>
            <td><span className="sd-caption">When</span><Timestamp at={event.at} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function SubscriberDashboard({ data, onChange, onRefresh, onExit, onSignOut, busy }) {
  const [history, setHistory] = useState(false);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');
  const [editing, setEditing] = useState(null);
  const [notice, setNotice] = useState('');
  const search = useRef(null);
  const { rows, companyCount, mrrPhp, activity } = data;
  const items = useMemo(() => {
    if (!history) return rows;
    const byBranch = new Map(rows.map(row => [branchKey(row), row]));
    return activity.map(event => {
      const branch = byBranch.get(branchKey(event));
      return { ...event, companyName: branch?.companyName, branchName: branch?.branchName };
    });
  }, [rows, activity, history]);
  const matches = query.trim() ? items.filter(item => matchesSearch(item, query)) : items;
  const visible = history || status === 'all' ? matches : matches.filter(row => row.status === status);

  function reset() {
    setQuery('');
    setStatus('all');
    search.current?.focus();
  }

  function open(row, action) {
    setNotice('');
    setEditing({ row, action });
  }

  function saved() {
    const { action, row } = editing;
    setNotice(`${action === 'payment' ? 'Payment verified' : 'Trial extended'} for ${row.companyName}, ${row.branchName}.`);
    setEditing(null);
  }

  return (
    <main className="sd">
      <header className="sd-header">
        <div className="flex-between">
          <button type="button" className="btn btn--sm btn--ghost" onClick={onExit}>
            <ArrowLeft size={18} aria-hidden="true" /> Back to portal
          </button>
          <div className="sd-sync">
            <span>Updated <Timestamp at={data.asOf} /></span>
            <button type="button" className="btn btn--sm btn--secondary" disabled={busy}
              onClick={() => { setNotice(''); onRefresh(); }}>
              <RefreshCw size={16} aria-hidden="true" /> Refresh
            </button>
            <button type="button" className="btn btn--sm btn--ghost" disabled={busy} onClick={onSignOut}>Sign out</button>
          </div>
        </div>
        <div className="flex-between">
          <div>
            <h1>Subscribers</h1>
            <p>{count(companyCount, 'company', 'companies')} · {count(rows.length, 'branch', 'branches')}</p>
          </div>
          <p className="sd-revenue"><strong>{pesos(mrrPhp)}</strong> MRR <span>· Active branches only</span></p>
        </div>
      </header>
      <p role="status" className="sd-success">{notice}</p>
      <section className="sd-list" aria-label="Subscriber records" aria-busy={busy}>
        <div className="sd-toolbar">
          <div role="group" aria-label="View" className="sd-views">
            <button type="button" aria-pressed={!history} onClick={() => setHistory(false)}>Branches</button>
            <button type="button" aria-pressed={history} onClick={() => setHistory(true)}>Activity history</button>
          </div>
          <label className="sd-search">
            <Search aria-hidden="true" size={18} />
            <input className="input" type="search" value={query} ref={search} onChange={event => setQuery(event.target.value)}
              aria-label={history ? 'Search history by name, ID or actor UID' : 'Search by company, branch or ID'}
              placeholder={history ? 'Name, ID or actor UID' : 'Company, branch or ID'} />
          </label>
        </div>
        {!history && <StatusFilters rows={matches} status={status} onFilter={setStatus} />}
        <div className="sd-meta">
          <span role="status">{history ? count(visible.length, 'event', 'events') : count(visible.length, 'branch', 'branches')}</span>
          <span>{history ? 'Latest 100 changes across all branches.' : 'AI usage covers the current allowance period. Estimated cost uses the configured rate per request.'}</span>
        </div>
        {visible.length ? (history ? <Activity events={visible} /> : <Directory rows={visible} busy={busy} onOpen={open} />) : (
          <div className="sd-empty">
            {items.length ? <>
              <strong>No {history ? 'changes' : 'branches'} match these filters.</strong>
              <button type="button" className="btn btn--secondary btn--sm" onClick={reset}>Clear filters</button>
            </> : <strong>{history ? 'No subscription activity yet.' : 'No branches yet.'}</strong>}
          </div>
        )}
      </section>
      {editing && <SubscriptionChange {...editing} data={data} busy={busy} onChange={onChange}
        onClose={() => setEditing(null)} onSaved={saved} />}
    </main>
  );
}
