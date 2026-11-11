import { useEffect, useRef } from 'react';

let openDialogs = 0;
let previousOverflow = '';


/** Shared keyboard focus, Escape, scroll locking and focus return for modal surfaces. */
export function useDialogFocus(open, onClose) {
  const panelRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return undefined;
    const previousFocus = document.activeElement;
    const panel = panelRef.current;
    const focusable = () => [...panel.querySelectorAll('button, input, select, textarea, a[href], [tabindex="0"]')]
      .filter((el) => !el.matches(':disabled') && el.getClientRects().length > 0);
    const isTop = () => [...document.querySelectorAll('[role=dialog][aria-modal=true]')].at(-1) === panel;
    const onKey = (e) => {
      if (!isTop()) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeRef.current?.(); }
      if (e.key === 'Tab') {
        const nodes = focusable();
        const first = nodes[0];
        const last = nodes.at(-1);
        if (!first) { e.preventDefault(); panel.focus(); }
        else if (e.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
      }
    };
    if (openDialogs++ === 0) { previousOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden'; }
    window.addEventListener('keydown', onKey);
    (focusable()[0] || panel).focus();
    return () => {
      window.removeEventListener('keydown', onKey);
      if (--openDialogs === 0) document.body.style.overflow = previousOverflow;
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [open]);
  return panelRef;
}
