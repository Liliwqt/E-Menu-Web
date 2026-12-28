import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { auth } from '../lib/firebase';
import { API_BASE } from '../lib/apiBase';
import { createBackendTransport } from '../lib/backendTransport';
import { reauthenticateBusinessExport } from '../lib/lifecycleApi';
import SubscriberDashboard from '../components/admin/SubscriberDashboard';
import LoginPage from './LoginPage';
import '../styles/admin-access.css';

async function request(uid, body, signal) {
  const transport = createBackendTransport({ base: API_BASE, getToken: () => {
    const user = auth.currentUser;
    if (user?.uid !== uid) throw new Error('Account changed.');
    return user.getIdToken();
  } });
  const options = body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : {};
  const response = await transport(body ? '/api/admin/subscriptions' : '/api/admin/subscribers', { ...options, signal });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    const message = response.status === 409 && typeof result?.detail === 'string' ? result.detail
      : response.status === 422 ? 'Check your entries and the current price before confirming.' : 'Service unavailable.';
    throw Object.assign(new Error(message), { status: response.status });
  }
  return result;
}

export default function AdminPage() {
  const { user, initialLoading } = useAuth();
  if (initialLoading) return <p role="status">Checking sign-in…</p>;
  if (!user) return <LoginPage redirectAfterLogin={false} />;
  // Discard all subscriber data and drafts when the Firebase identity changes.
  return <AdminSession user={user} key={user.uid} />;
}

function AdminSession({ user }) {
  const { logout } = useAuth();
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [state, setState] = useState('loading');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const current = useRef(null);
  const uid = user.uid;

  const lock = useCallback((next, message = '') => {
    current.current?.abort();
    current.current = null;
    setData(null);
    setBusy(false);
    setNotice(message);
    setState(next);
  }, []);

  const run = useCallback(async (body = null) => {
    if (current.current) throw new Error('Wait for the current request to finish.');
    const controller = new AbortController();
    current.current = controller;
    const active = () => !controller.signal.aborted && auth.currentUser?.uid === uid;
    setBusy(true);
    let saved = false;
    try {
      if (body) {
        await request(uid, body, controller.signal);
        saved = true;
      }
      const report = await request(uid, null, controller.signal);
      if (active()) {
        setData(report);
        setState('ready');
        setNotice('');
      }
    } catch (error) {
      if (!active()) return;
      if (error.status === 403) lock('denied');
      else if (error.status === 401) lock('verify', saved ? 'Change saved. Confirm your identity to see the updated subscription.' : '');
      else if (body && !saved && [409, 422].includes(error.status)) throw error;
      else lock('error', saved ? 'Change saved. Reload to see the updated subscription.'
        : body ? 'The result is uncertain. Reload and check activity before submitting again.'
          : 'Subscriber records could not be loaded. Try again.');
    } finally {
      if (active()) {
        current.current = null;
        setBusy(false);
      }
    }
  }, [lock, uid]);

  useEffect(() => {
    run();
    return () => { current.current?.abort(); current.current = null; };
  }, [run]);

  useEffect(() => {
    if (!data) return;
    const expire = () => lock('verify', busy ? 'Check activity before repeating a recent change.' : '');
    const check = () => { if (Date.now() >= data.expiresAt) expire(); };
    const timeout = setTimeout(expire, Math.max(0, data.expiresAt - Date.now()));
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', check);
    return () => {
      clearTimeout(timeout);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pageshow', check);
    };
  }, [data, busy, lock]);

  async function verify(event) {
    event.preventDefault();
    const password = new FormData(event.currentTarget).get('password');
    event.currentTarget.reset();
    setBusy(true);
    setNotice('');
    try {
      if (auth.currentUser?.uid !== uid) return;
      await reauthenticateBusinessExport(password, user.provider);
      if (auth.currentUser?.uid === uid) await run();
    } catch {
      setNotice('Could not verify your identity. Try again with the same account.');
      setBusy(false);
    }
  }

  if (data) return <SubscriberDashboard data={data} busy={busy} onChange={run}
    onRefresh={() => run()} onExit={() => navigate('/')} onSignOut={() => { lock('verify'); logout(); }} />;

  return <main className="admin-access">
    <section aria-labelledby="admin-title">
      <h1 id="admin-title">Subscriber administration</h1>
      {state === 'loading' && <p role="status">Checking access…</p>}
      {state === 'denied' && <p role="alert">This account doesn’t have administrator access.</p>}
      {notice && <p role="alert">{notice}</p>}
      {state === 'error' && <button type="button" className="btn btn--primary" disabled={busy} onClick={() => run()}>Reload</button>}
      {state === 'verify' && <form onSubmit={verify}>
        <p>Confirm your identity to unlock subscriber records for five minutes.</p>
        {user.provider !== 'google' && <label>Password for {user.email}
          <input required className="input" type="password" name="password" autoComplete="current-password" />
        </label>}
        <button className="btn btn--primary" disabled={busy}>{user.provider === 'google' ? 'Confirm with Google' : 'Confirm identity'}</button>
      </form>}
      <footer><Link to="/">Back to portal</Link><button type="button" className="btn btn--secondary" onClick={logout}>Sign out</button></footer>
    </section>
  </main>;
}
