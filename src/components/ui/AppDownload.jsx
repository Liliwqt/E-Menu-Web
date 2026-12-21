import { useEffect, useState } from 'react';
import { ChevronDown, Download } from 'lucide-react';
import { selectDownloads } from '../../lib/appDownloads';
import { isEmbeddedInApp } from '../../lib/deviceBridge';
import Modal from './Modal';

export default function AppDownload({ showDetails = false }) {
  const [open, setOpen] = useState(false);
  const [downloads, setDownloads] = useState(null);
  useEffect(() => {
    if (!isEmbeddedInApp()) selectDownloads(navigator).then(setDownloads);
  }, []);

  if (!downloads?.options.length || isEmbeddedInApp()) return null;
  const { direct, options } = downloads;
  const style = `btn btn--sm ${showDetails ? 'btn--secondary' : 'btn--ghost'}`;
  const caption = <><Download size={18} aria-hidden="true" /><span>Get the app</span></>;
  const picker = { type: 'button', 'aria-haspopup': 'dialog', onClick: () => setOpen(true) };

  return (
    <div className="app-download">
      {direct ? (
        <a className={style} href={direct.url} referrerPolicy="no-referrer"
          aria-label={`Get the app for ${direct.label}`} title={`Download E-Menu for ${direct.label}`}>
          {caption}
          {showDetails && <span className="app-download__details">{direct.label}</span>}
        </a>
      ) : (
        <button {...picker} className={style} aria-label="Get the app" title="Get the app">{caption}</button>
      )}
      {direct && options.length > 1 && (
        <button {...picker} className={`${style} btn--icon`} aria-label="Other downloads" title="Other downloads">
          <ChevronDown size={18} aria-hidden="true" />
        </button>
      )}
      <Modal open={open} onClose={() => setOpen(false)} title="Get the app"
        subtitle={options.length === 1 ? 'Only the Android app is available right now.' : 'Choose the device you want to install E-Menu on.'}>
        <div className="app-download__choices">
          {options.map(({ platform, label, url }) => (
            <a key={platform} className="btn btn--secondary btn--sm" href={url} referrerPolicy="no-referrer">
              <Download size={18} aria-hidden="true" /> {label}
            </a>
          ))}
        </div>
      </Modal>
    </div>
  );
}
