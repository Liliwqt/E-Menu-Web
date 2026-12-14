import { useEffect, useRef, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useBranchData } from '../context/BranchDataContext';
import { loadManualQr, saveManualQr, removeManualQr } from '../lib/manualQrApi';
import { readManualQrFile, safeManualQrImage } from '../lib/manualQr';
import { reauthenticatePaymentSetup } from '../lib/paymentApi';
import Modal from '../components/ui/Modal';
import '../styles/manualQr.css';

export default function ManualQrPage() {
  const navigate = useNavigate();
  const { user, workspace } = useAuth();
  const { branchId } = useBranchData();
  const companyId = workspace?.companyId;
  const scopeKey = `${user?.uid}/${companyId}/${branchId}`;
  const session = useRef(null);
  const [view, setView] = useState({ scope: null, loading: true, record: null, error: '' });
  const [image, setImage] = useState('');
  const [label, setLabel] = useState('');
  const [checked, setChecked] = useState(false);
  const [dialog, setDialog] = useState(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  const fileInput = useRef(null);

  useEffect(() => {
    const ticket = { controller: new AbortController(), pending: false, file: 0 };
    session.current = ticket;
    setView({ scope: scopeKey, loading: true, record: null, error: '' });
    setImage(''); setLabel(''); setChecked(false); setDialog(null); setPassword(''); setBusy(false); setMessage('');
    if (fileInput.current) fileInput.current.value = '';
    loadManualQr({ companyId, branchId }, { signal: ticket.controller.signal }).then(record => {
      if (session.current !== ticket) return;
      setView({ scope: scopeKey, loading: false, record, error: '' }); setLabel(record.label || '');
    }).catch(error => {
      if (session.current === ticket && error.name !== 'AbortError') setView({ scope: scopeKey, loading: false, record: null, error: error.message });
    });
    return () => { ticket.controller.abort(); if (session.current === ticket) session.current = null; };
  }, [scopeKey, reload]);

  async function chooseFile(file) {
    const ticket = session.current;
    if (!ticket || ticket.pending) return;
    const sequence = ++ticket.file;
    setImage(''); setChecked(false); setMessage(''); setView(current => ({ ...current, error: '' }));
    if (!file) return;
    try {
      const next = await readManualQrFile(file);
      if (session.current === ticket && ticket.file === sequence) setImage(next);
    } catch (error) {
      if (session.current === ticket && ticket.file === sequence) setView(current => ({ ...current, error: error.message }));
    }
  }

  async function confirm(event) {
    event.preventDefault();
    const ticket = session.current;
    if (!ticket || ticket.pending || view.scope !== scopeKey) return;
    ticket.pending = true; setBusy(true); setView(current => ({ ...current, error: '' }));
    try {
      await reauthenticatePaymentSetup(password);
      if (session.current !== ticket) return;
      const scope = { companyId, branchId }, options = { signal: ticket.controller.signal };
      const revision = view.record?.revision || null;
      const record = dialog === 'remove' ? await removeManualQr(scope, revision, options)
        : await saveManualQr(scope, { imageData: image, label: label.trim(), expectedRevision: revision }, options);
      if (session.current !== ticket) return;
      setView({ scope: scopeKey, loading: false, record, error: '' });
      setImage(''); setLabel(record.label || ''); setChecked(false); setDialog(null); setPassword('');
      if (fileInput.current) fileInput.current.value = '';
      setMessage(record.enabled ? 'QR saved for this branch. Connected Android devices receive the update when online.'
        : 'Manual QR removed. It is no longer offered to new Android checkouts when devices receive the update.');
    } catch (error) {
      if (session.current === ticket && error.name !== 'AbortError') setView(current => ({ ...current, error: error.message }));
    } finally {
      if (session.current === ticket) { ticket.pending = false; setBusy(false); }
    }
  }

  if (view.scope !== scopeKey) return <p role="status">Loading manual QR…</p>;
  const current = view.record?.enabled && safeManualQrImage(view.record.imageData);
  const preview = image || current;
  const previewLabel = image ? label.trim() : view.record?.label;
  return <main className="manual-qr">
    <header className="manual-qr__header">
      <button type="button" className="manual-qr__back" onClick={() => navigate(`/home/${branchId}`)}><ChevronLeft size={18} aria-hidden="true" /> Back to dashboard</button>
      <h1>Manual payment QR</h1>
      <p className="manual-qr__meta">{workspace?.branchName || 'Selected branch'} · Owner and branch manager settings</p>
    </header>

    <aside className="manual-qr__notice" aria-labelledby="manual-qr-notice-heading">
      <h2 id="manual-qr-notice-heading">Staff must verify every payment</h2>
      <p>This QR is separate from PayMongo. E-Menu cannot confirm payments, match amounts, or issue automatic refunds for it. Customers must check the recipient and enter the exact total.</p>
    </aside>

    <section className="manual-qr__panel" aria-labelledby="manual-qr-heading" aria-busy={view.loading || busy}>
      <div className="manual-qr__section-header">
        <div>
          <h2 id="manual-qr-heading">QR shown on Android</h2>
          <p className="manual-qr__meta">{view.loading ? 'Checking saved QR…' : current ? 'Available for this branch. Changes apply only to this branch.' : 'No QR saved for this branch.'}</p>
        </div>
        <button type="button" className="btn btn--ghost" disabled={busy || view.loading} onClick={() => setReload(value => value + 1)}>Reload saved QR</button>
      </div>
      {view.loading ? <p role="status">Loading branch QR…</p> : <>
        <form className="manual-qr__form" onSubmit={event => { event.preventDefault(); setPassword(''); setDialog('save'); }}>
          <div className="manual-qr__layout">
            <div className="manual-qr__fields">
              <div className="manual-qr__field">
                <label htmlFor="manual-qr-file">{current ? 'Replace QR image' : 'Upload QR image'}</label>
                <input ref={fileInput} id="manual-qr-file" type="file" accept="image/png,image/jpeg" disabled={busy || !view.record} onChange={event => chooseFile(event.target.files?.[0])} aria-describedby="manual-qr-file-help" />
                <p id="manual-qr-file-help" className="manual-qr__help">PNG or JPEG, under 500 KB. Each side must be 64–2048 pixels. Include the full white margin.</p>
              </div>
              <div className="manual-qr__field">
                <label htmlFor="manual-qr-label">Recipient / payment label</label>
                <input id="manual-qr-label" value={label} maxLength={80} onChange={event => { setLabel(event.target.value); setChecked(false); }} required disabled={busy || !view.record} placeholder="e.g. GCash · Main branch" />
              </div>
              <p className="manual-qr__help">Images are processed by E-Menu. No external image service is used.</p>
            </div>
            <figure className="manual-qr__preview">
              <figcaption>{image ? 'Unsaved preview' : current ? 'Current QR' : 'QR preview'}</figcaption>
              <div className={`manual-qr__image ${preview ? '' : 'manual-qr__image--empty'}`}>
                {preview ? <img src={preview} alt={`${image ? 'Preview of selected' : 'Current'} manual payment QR${previewLabel ? ` for ${previewLabel}` : ''}`} /> : <p>No QR uploaded</p>}
              </div>
              <p className="manual-qr__help">{image ? 'Scan this preview before saving.' : current ? view.record.label : 'Your image will appear here.'}</p>
            </figure>
          </div>
          <label className="manual-qr__consent"><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} disabled={busy || !image} /> <span>I scanned this QR and checked that it belongs to the correct merchant.</span></label>
          <div className="manual-qr__actions">
            <button type="submit" className="btn btn--primary" disabled={busy || !image || !checked || !label.trim()}>Review and save QR</button>
            {current && <button type="button" className="btn btn--secondary manual-qr__remove" disabled={busy} onClick={() => { setPassword(''); setDialog('remove'); }}>Remove current QR</button>}
          </div>
        </form>
      </>}
      {view.error && !dialog && <p role="alert" className="manual-qr__error">{view.error}</p>}
      {message && <p className="manual-qr__message" role="status" aria-live="polite">{message}</p>}
    </section>

    {dialog && <Modal open title={dialog === 'remove' ? 'Remove branch QR?' : 'Save branch QR?'} onClose={() => { if (!busy) { setDialog(null); setPassword(''); } }}>
      <form className="manual-qr__form manual-qr__confirmation" aria-busy={busy} onSubmit={confirm}>
        <p>{dialog === 'remove' ? 'Stop offering this manual QR for new checkouts on this branch’s Android devices.' : `Show this QR for ${label.trim()} on this branch’s Android devices. You are responsible for checking the recipient and verifying payments.`}</p>
        <div className="manual-qr__field">
          <label htmlFor="manual-qr-password">Confirm your password</label>
          <input id="manual-qr-password" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required disabled={busy} />
        </div>
        {view.error && <p role="alert" className="manual-qr__error">{view.error}</p>}
        <div className="manual-qr__actions">
          <button type="submit" className="btn btn--primary" disabled={busy || !password}>{busy ? dialog === 'remove' ? 'Removing…' : 'Saving…' : dialog === 'remove' ? 'Confirm removal' : 'Save QR for branch'}</button>
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => { setDialog(null); setPassword(''); }}>Keep current setup</button>
        </div>
      </form>
    </Modal>}
  </main>;
}
