import { useEffect, useEffectEvent, useRef } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';

export function MeetingPanel({ open, compact, onClose, children }: {
  open: boolean; compact: boolean; onClose: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeFromKeyboard = useEffectEvent(onClose);
  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const previous = compact ? document.activeElement : null;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing) return;
      // Let the topmost dialog, menu or native fullscreen handle Escape first.
      if (document.fullscreenElement || document.querySelector(
        'dialog[open]:not(.meeting-panel-drawer), [role="dialog"]:not([hidden]), [role="menu"]:not([hidden]), #meeting-more-options:not([hidden])'
      )) return;
      event.preventDefault();
      closeFromKeyboard();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open, compact]);
  const content = <><button className="meeting-panel-close" type="button" aria-label="Tutup panel rapat" onClick={onClose}><X size={18} /></button>{children}</>;
  return compact ? <dialog ref={dialog} open={open} className="call-side-panel meeting-panel-drawer" aria-label="Chat/Transkrip dan peserta"
    onCancel={event => { event.preventDefault(); onClose(); }}>{content}</dialog> : <aside className="call-side-panel" aria-label="Chat/Transkrip dan peserta" hidden={!open}>{content}</aside>;
}
