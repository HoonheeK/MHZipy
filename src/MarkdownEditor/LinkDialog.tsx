import React, { useState, useMemo, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { open } from '@tauri-apps/plugin-dialog';
import {
  Link as LinkIcon,
  Globe,
  Hash,
  FolderOpen,
  FileText,
  Search,
  X,
  Check,
} from 'lucide-react';
import { Block } from './markdownBlockUtils';
import { slugifyHeading, stripHtmlAndMarkdown, toRelativePathIfPossible } from './linkUtils';

export interface AnchorOption {
  id: string;
  anchorRef: string;
  title: string;
  badge: string;
}

export interface LinkDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onInsert: (url: string, text?: string) => void;
  initialText?: string;
  initialUrl?: string;
  blocks: Block[];
  markdownContent: string;
  viewMode: 'wysiwyg' | 'edit' | 'split' | 'preview';
  baseDir?: string;
}

export const LinkDialog: React.FC<LinkDialogProps> = ({
  isOpen,
  onClose,
  onInsert,
  initialText = '',
  initialUrl = '',
  blocks,
  markdownContent,
  viewMode,
  baseDir,
}) => {
  const [activeTab, setActiveTab] = useState<'web' | 'anchor' | 'file'>('web');
  const [text, setText] = useState(initialText);
  const [url, setUrl] = useState(initialUrl);
  const [anchorFilter, setAnchorFilter] = useState('');
  const [useRelativePath, setUseRelativePath] = useState(true);
  const urlInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    setText(initialText);
    setUrl(initialUrl);
    setAnchorFilter('');
    if (initialUrl.startsWith('#')) {
      setActiveTab('anchor');
    } else if (
      initialUrl &&
      !/^https?:\/\//i.test(initialUrl) &&
      !/^mailto:/i.test(initialUrl)
    ) {
      setActiveTab('file');
    } else {
      setActiveTab('web');
    }
    window.setTimeout(() => {
      urlInputRef.current?.focus();
    }, 40);
  }, [isOpen, initialText, initialUrl]);

  // Extract headings and custom anchors from current document
  const documentAnchors = useMemo<AnchorOption[]>(() => {
    if (!isOpen) return [];
    const list: AnchorOption[] = [];
    const seen = new Set<string>();

    if (viewMode === 'wysiwyg') {
      for (const b of blocks) {
        const cleanTitle = stripHtmlAndMarkdown(b.html || '');
        if (b.customId && !seen.has(`#${b.customId}`)) {
          seen.add(`#${b.customId}`);
          list.push({
            id: b.customId,
            anchorRef: `#${b.customId}`,
            title: cleanTitle || `#${b.customId}`,
            badge: 'Anchor',
          });
        }
        if (/^h[1-6]$/.test(b.type)) {
          const slug = b.customId || slugifyHeading(cleanTitle);
          if (slug && !seen.has(`#${slug}`)) {
            seen.add(`#${slug}`);
            list.push({
              id: slug,
              anchorRef: `#${slug}`,
              title: cleanTitle || b.type.toUpperCase(),
              badge: b.type.toUpperCase(),
            });
          }
        }
      }
    } else {
      const lines = markdownContent.split('\n');
      let inCodeBlock = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('```')) {
          inCodeBlock = !inCodeBlock;
          continue;
        }
        if (inCodeBlock) continue;
        const customIdMatch = trimmed.match(/\{#([a-zA-Z0-9\-_]+)\}\s*$/);
        const customId = customIdMatch?.[1];
        const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
        if (headingMatch) {
          const level = headingMatch[1].length;
          let headingText = headingMatch[2];
          if (customIdMatch && customIdMatch.index !== undefined) {
            headingText = headingText.slice(0, customIdMatch.index).trim();
          }
          const clean = stripHtmlAndMarkdown(headingText);
          const slug = customId || slugifyHeading(clean);
          if (slug && !seen.has(`#${slug}`)) {
            seen.add(`#${slug}`);
            list.push({
              id: slug,
              anchorRef: `#${slug}`,
              title: clean || `Heading ${level}`,
              badge: `H${level}`,
            });
          }
        } else if (customId && !seen.has(`#${customId}`)) {
          seen.add(`#${customId}`);
          list.push({
            id: customId,
            anchorRef: `#${customId}`,
            title: `#${customId}`,
            badge: 'Anchor',
          });
        }
      }
    }
    return list;
  }, [isOpen, blocks, markdownContent, viewMode]);

  const filteredAnchors = useMemo(() => {
    const q = anchorFilter.trim().toLowerCase();
    if (!q) return documentAnchors;
    return documentAnchors.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.anchorRef.toLowerCase().includes(q) ||
        a.badge.toLowerCase().includes(q)
    );
  }, [documentAnchors, anchorFilter]);

  if (!isOpen) return null;

  const handleBrowseLocal = async (directory: boolean) => {
    try {
      const picked = await open({
        directory,
        multiple: false,
        defaultPath: baseDir || undefined,
        title: directory ? 'Select Folder to Link' : 'Select File to Link',
      });
      if (typeof picked === 'string' && picked.trim()) {
        const formatted = useRelativePath ? toRelativePathIfPossible(picked, baseDir) : picked;
        setUrl(formatted);
        if (!text.trim()) {
          const leaf = picked.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || formatted;
          setText(leaf);
        }
      }
    } catch (e) {
      console.error('[LinkDialog] Failed to browse path:', e);
    }
  };

  const handleSubmit = (overrideUrl?: string, overrideText?: string) => {
    const finalUrl = (overrideUrl !== undefined ? overrideUrl : url).trim();
    const finalText = (overrideText !== undefined ? overrideText : text).trim();
    if (!finalUrl) return;
    onInsert(finalUrl, finalText || undefined);
    onClose();
  };

  return createPortal(
    <div
      className="mhz-md-modal-overlay"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div
        className="mhz-md-link-dialog"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') {
            e.preventDefault();
            handleSubmit();
          } else if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        {/* Header */}
        <div className="mhz-md-link-dialog-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <LinkIcon size={15} color="#38bdf8" />
            <span>Insert Link</span>
          </div>
          <button
            type="button"
            className="mhz-md-link-menu-close"
            onClick={onClose}
            title="Close (Esc)"
          >
            <X size={15} />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="mhz-md-link-dialog-tabs">
          <button
            type="button"
            className={`mhz-md-link-tab ${activeTab === 'web' ? 'active' : ''}`}
            onClick={() => setActiveTab('web')}
          >
            <Globe size={13} />
            <span>Web / URL</span>
          </button>
          <button
            type="button"
            className={`mhz-md-link-tab ${activeTab === 'anchor' ? 'active' : ''}`}
            onClick={() => setActiveTab('anchor')}
          >
            <Hash size={13} />
            <span>Headings / Anchors ({documentAnchors.length})</span>
          </button>
          <button
            type="button"
            className={`mhz-md-link-tab ${activeTab === 'file' ? 'active' : ''}`}
            onClick={() => setActiveTab('file')}
          >
            <FolderOpen size={13} />
            <span>Local File / Folder</span>
          </button>
        </div>

        {/* Body */}
        <div className="mhz-md-link-dialog-body">
          {/* Display Text */}
          <div className="mhz-md-link-dialog-field">
            <label>Display Text</label>
            <input
              type="text"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Text shown in document (optional)"
            />
          </div>

          {/* Target URL / Path */}
          <div className="mhz-md-link-dialog-field">
            <label>
              {activeTab === 'web'
                ? 'URL (https://, mailto:)'
                : activeTab === 'anchor'
                  ? 'Anchor Target (#heading-id)'
                  : 'File or Folder Path'}
            </label>
            <input
              ref={urlInputRef}
              type="text"
              className="mono"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={
                activeTab === 'web'
                  ? 'https://example.com'
                  : activeTab === 'anchor'
                    ? '#section-heading'
                    : './document.md or C:\\path\\to\\file'
              }
            />
          </div>

          {/* Anchor Picker Tab */}
          {activeTab === 'anchor' && (
            <div className="mhz-md-link-anchor-picker">
              <div className="mhz-md-link-anchor-search">
                <Search size={13} color="#64748b" />
                <input
                  type="text"
                  value={anchorFilter}
                  onChange={(e) => setAnchorFilter(e.target.value)}
                  placeholder="Filter headings in this document..."
                />
              </div>
              <div className="mhz-md-link-anchor-list">
                {filteredAnchors.length === 0 ? (
                  <div className="mhz-md-link-anchor-empty">
                    No headings or anchors found in this document.
                  </div>
                ) : (
                  filteredAnchors.map((item) => {
                    const isSelected = url === item.anchorRef;
                    return (
                      <div
                        key={item.anchorRef}
                        className={`mhz-md-link-anchor-item ${isSelected ? 'selected' : ''}`}
                        onClick={() => {
                          setUrl(item.anchorRef);
                          if (!text.trim()) setText(item.title);
                        }}
                        onDoubleClick={() => {
                          handleSubmit(item.anchorRef, text.trim() || item.title);
                        }}
                      >
                        <span className="mhz-md-link-anchor-badge">{item.badge}</span>
                        <span className="mhz-md-link-anchor-title">{item.title}</span>
                        <span className="mhz-md-link-anchor-ref">{item.anchorRef}</span>
                        {isSelected && <Check size={13} color="#38bdf8" />}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* Local File/Folder Picker Tab */}
          {activeTab === 'file' && (
            <div className="mhz-md-link-file-picker">
              <div className="mhz-md-link-file-btns">
                <button
                  type="button"
                  className="mhz-md-link-btn"
                  onClick={() => handleBrowseLocal(false)}
                >
                  <FileText size={13} />
                  <span>Browse File...</span>
                </button>
                <button
                  type="button"
                  className="mhz-md-link-btn"
                  onClick={() => handleBrowseLocal(true)}
                >
                  <FolderOpen size={13} />
                  <span>Browse Folder...</span>
                </button>
              </div>
              {baseDir && (
                <label className="mhz-md-link-rel-toggle">
                  <input
                    type="checkbox"
                    checked={useRelativePath}
                    onChange={(e) => setUseRelativePath(e.target.checked)}
                  />
                  <span>Insert relative path (relative to current document folder)</span>
                </label>
              )}
              <div className="mhz-md-link-file-hint">
                Markdown, PDF, Image, and Video links open directly in MHFiles built-in viewers.
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="mhz-md-link-dialog-footer">
          <button type="button" className="mhz-md-link-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="mhz-md-link-btn primary"
            disabled={!url.trim()}
            onClick={() => handleSubmit()}
          >
            <Check size={13} />
            <span>Insert Link</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};

export default LinkDialog;
