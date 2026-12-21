import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import './MessageDialog.css';

interface MessageDialogProps {
  open: boolean;
  title: string;
  message: string;
  onClose: () => void;
}

export default function MessageDialog({ open, title, message, onClose }: MessageDialogProps) {
  const okButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef<boolean>(false);

  useEffect(() => {
    if (open) {
      if (!wasOpenRef.current) {
        const active = document.activeElement as HTMLElement | null;
        if (active && active !== document.body && !active.closest('.message-dialog-overlay')) {
          previousFocusRef.current = active;
        }
      }
      wasOpenRef.current = true;
      if (okButtonRef.current) {
        okButtonRef.current.focus();
      }
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      const targetToRestore = previousFocusRef.current;
      previousFocusRef.current = null;
      requestAnimationFrame(() => {
        const current = document.activeElement as HTMLElement | null;
        if (current && current !== document.body && current.closest('.message-dialog-overlay, [role="dialog"]')) {
          return;
        }
        if (targetToRestore && targetToRestore.isConnected) {
          targetToRestore.focus({ preventScroll: true });
        } else {
          const fallback = document.querySelector('.mhz-explorer__files [tabindex="0"]') as HTMLElement | null;
          fallback?.focus({ preventScroll: true });
        }
      });
    }

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };

    if (open) {
      window.addEventListener('keydown', handleGlobalKeyDown);
    }
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="message-dialog-overlay"
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Tab') {
          e.preventDefault();
          okButtonRef.current?.focus();
        }
      }}
    >
      <div className="message-dialog" onClick={e => e.stopPropagation()}>
        <div className="message-dialog-header">{title}</div>
        <div className="message-dialog-body">{message}</div>
        <div className="message-dialog-footer">
          <button type="button" ref={okButtonRef} onClick={onClose} className="message-dialog-button">OK</button>
        </div>
      </div>
    </div>,
    document.body
  );
}
