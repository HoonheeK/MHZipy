import React, { useState, useEffect, useRef, useLayoutEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  ExternalLink,
  ArrowRight,
  Copy,
  Check,
  Pencil,
  Trash2,
  X,
  Globe,
  Link as LinkIcon,
  Folder,
  Mail,
  Save,
} from 'lucide-react';

export interface LinkMenuProps {
  href: string;
  linkText: string;
  anchorEl: HTMLElement;
  pos: { top: number; left: number; bottom?: number; right?: number };
  onClose: () => void;
  onOpen: (href: string) => void;
  onEdit?: (newText: string, newHref: string) => void;
  onUnlink?: () => void;
}

export const LinkMenu: React.FC<LinkMenuProps> = ({
  href,
  linkText,
  anchorEl,
  pos,
  onClose,
  onOpen,
  onEdit,
  onUnlink,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(linkText);
  const [editHref, setEditHref] = useState(href);

  const linkInfo = useMemo(() => {
    const raw = href.trim();
    if (raw.startsWith('#')) {
      return { type: 'anchor' as const, label: raw };
    }
    if (/^https?:\/\//i.test(raw) || /^www\./i.test(raw)) {
      return { type: 'web' as const, label: 'Web Link' };
    }
    if (/^mailto:/i.test(raw)) {
      return { type: 'mail' as const, label: 'Email' };
    }
    return { type: 'file' as const, label: 'Local File / Path' };
  }, [href]);

  useLayoutEffect(() => {
    if (!menuRef.current || !pos) return;
    const el = menuRef.current;
    const rect = el.getBoundingClientRect();
    const margin = 12;
    let top = pos.top + 6;
    let left = pos.left;

    if (top + rect.height > window.innerHeight - margin) {
      if (pos.bottom !== undefined && pos.bottom - rect.height - 6 >= margin) {
        top = pos.bottom - rect.height - 6;
      } else {
        top = Math.max(margin, window.innerHeight - rect.height - margin);
      }
    }

    if (left + rect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - rect.width - margin);
    }
    if (left < margin) {
      left = margin;
    }

    el.style.top = `${top}px`;
    el.style.left = `${left}px`;
  }, [pos, isEditing]);

  useEffect(() => {
    const handleMouseDown = (e: MouseEvent) => {
      if (
        menuRef.current &&
        !menuRef.current.contains(e.target as Node) &&
        !anchorEl.contains(e.target as Node)
      ) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };

    document.addEventListener('mousedown', handleMouseDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [onClose, anchorEl]);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(href);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const handleOpen = (e: React.MouseEvent) => {
    e.stopPropagation();
    onOpen(href);
    onClose();
  };

  const handleSaveEdit = (e: React.FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const trimmedHref = editHref.trim();
    if (!trimmedHref) return;
    if (onEdit) {
      onEdit(editTitle.trim() || trimmedHref, trimmedHref);
    }
    setIsEditing(false);
    onClose();
  };

  return createPortal(
    <div
      ref={menuRef}
      className="mhz-md-link-menu"
      style={{ top: pos.top + 6, left: pos.left }}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="mhz-md-link-menu-header">
        <div className="mhz-md-link-menu-title">
          {linkInfo.type === 'anchor' && <LinkIcon size={13} color="#34d399" />}
          {linkInfo.type === 'web' && <Globe size={13} color="#60a5fa" />}
          {linkInfo.type === 'file' && <Folder size={13} color="#fbbf24" />}
          {linkInfo.type === 'mail' && <Mail size={13} color="#c084fc" />}
          <span className="mhz-md-link-menu-label">{linkInfo.label}</span>
        </div>
        <button
          type="button"
          className="mhz-md-link-menu-close"
          onClick={onClose}
          title="Close (Esc)"
        >
          <X size={13} />
        </button>
      </div>

      {isEditing ? (
        <form onSubmit={handleSaveEdit} className="mhz-md-link-menu-form">
          <div className="mhz-md-link-menu-field">
            <label>Text</label>
            <input
              type="text"
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              autoFocus
            />
          </div>
          <div className="mhz-md-link-menu-field">
            <label>URL / Target</label>
            <input
              type="text"
              value={editHref}
              onChange={(e) => setEditHref(e.target.value)}
              className="mono"
            />
          </div>
          <div className="mhz-md-link-menu-form-actions">
            <button
              type="button"
              className="mhz-md-link-btn"
              onClick={() => setIsEditing(false)}
            >
              Cancel
            </button>
            <button type="submit" className="mhz-md-link-btn primary">
              <Save size={12} />
              <span>Save</span>
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className="mhz-md-link-menu-url" title={href}>
            {href}
          </div>
          <div className="mhz-md-link-menu-actions">
            <button
              type="button"
              className="mhz-md-link-btn primary"
              onClick={handleOpen}
              title="Open link (Ctrl+Click directly)"
            >
              {linkInfo.type === 'anchor' ? <ArrowRight size={13} /> : <ExternalLink size={13} />}
              <span>Open</span>
            </button>

            <button
              type="button"
              className="mhz-md-link-btn"
              onClick={handleCopy}
              title="Copy link target"
            >
              {copied ? <Check size={13} color="#34d399" /> : <Copy size={13} />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>

            {onEdit && (
              <button
                type="button"
                className="mhz-md-link-btn"
                onClick={() => setIsEditing(true)}
                title="Edit link"
              >
                <Pencil size={13} />
                <span>Edit</span>
              </button>
            )}

            {onUnlink && (
              <button
                type="button"
                className="mhz-md-link-btn danger"
                onClick={() => {
                  onUnlink();
                  onClose();
                }}
                title="Remove link (keep text)"
                style={{ marginLeft: 'auto' }}
              >
                <Trash2 size={13} />
                <span>Unlink</span>
              </button>
            )}
          </div>
        </>
      )}
    </div>,
    document.body
  );
};

export default LinkMenu;
