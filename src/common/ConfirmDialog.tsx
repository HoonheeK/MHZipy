import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import './MessageDialog.css';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  onConfirm: () => void;
  onCancel: () => void;
  okLabel?: string;
  cancelLabel?: string;
}

export default function ConfirmDialog({ open, title, message, onConfirm, onCancel, okLabel = 'OK', cancelLabel = 'Cancel' }: ConfirmDialogProps) {
  const okButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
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
        // Only restore if focus wasn't already moved into another dialog or input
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
  }, [open]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    } else if (e.key === 'Tab' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      if (document.activeElement === cancelButtonRef.current) {
        okButtonRef.current?.focus();
      } else {
        cancelButtonRef.current?.focus();
      }
    }
  };

  return createPortal(
    <div
      className="message-dialog-overlay"
      role="dialog"
      aria-modal="true"
      onClick={onCancel}
      onKeyDown={handleKeyDown}
    >
      <div className="message-dialog" onClick={e => e.stopPropagation()}>
        <div className="message-dialog-header">{title}</div>
        <div className="message-dialog-body">{message}</div>
        <div className="message-dialog-footer">
          <button type="button" ref={cancelButtonRef} onClick={onCancel} className="message-dialog-button cancel">{cancelLabel}</button>
          <button type="button" ref={okButtonRef} onClick={onConfirm} className="message-dialog-button ok">{okLabel}</button>
        </div>
      </div>
    </div>,
    document.body
  );
}