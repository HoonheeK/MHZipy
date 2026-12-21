import React, { useEffect, useState, useRef, useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { X, Copy, Check, FolderOpen, Lock, EyeOff, ListTree, Fingerprint } from 'lucide-react';
import FileIcon from '../FileExplorer/FileIcon';

interface BasicPropertiesInfo {
  isMulti: boolean;
  name: string;
  isDir: boolean;
  itemType: string;
  location: string;
  fullPath: string;
  size: number;
  needsSizeCalc: boolean;
  createdMs: number | null;
  modifiedMs: number | null;
  accessedMs: number | null;
  readonly: boolean;
  hidden: boolean;
  itemCount: number;
}

interface PathsSizeSummary {
  totalSize: number;
  fileCount: number;
  folderCount: number;
}

interface FolderTreeResult {
  text: string;
  folderCount: number;
  fileCount: number;
  truncated: boolean;
}

interface FileHashResult {
  sha256: string;
  size: number;
  elapsedMs: number;
}

interface PropertiesWindowProps {
  initialPaths: string[];
}

function formatReadableSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${units[i]}`;
}

function formatBytesWithCommas(bytes: number): string {
  return `${bytes.toLocaleString()} bytes`;
}

function formatDateTime(ms: number | null): string {
  if (!ms) return '-';
  try {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '-';
    return d.toLocaleString();
  } catch {
    return '-';
  }
}

export const PropertiesWindow: React.FC<PropertiesWindowProps> = ({ initialPaths }) => {
  const [info, setInfo] = useState<BasicPropertiesInfo | null>(null);
  const [sizeSummary, setSizeSummary] = useState<PathsSizeSummary | null>(null);
  const [calculatingSize, setCalculatingSize] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<boolean>(false);
  const [treeModalOpen, setTreeModalOpen] = useState<boolean>(false);
  const [treeIncludeFiles, setTreeIncludeFiles] = useState<boolean>(true);
  const [treeLoading, setTreeLoading] = useState<boolean>(false);
  const [treeResult, setTreeResult] = useState<FolderTreeResult | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [copiedTree, setCopiedTree] = useState<boolean>(false);
  const [hashModalOpen, setHashModalOpen] = useState<boolean>(false);
  const [hashLoading, setHashLoading] = useState<boolean>(false);
  const [hashResult, setHashResult] = useState<FileHashResult | null>(null);
  const [hashError, setHashError] = useState<string | null>(null);
  const [copiedHash, setCopiedHash] = useState<boolean>(false);
  const [hashUppercase, setHashUppercase] = useState<boolean>(false);
  const [compareHash, setCompareHash] = useState<string>('');
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const handleClose = useCallback(() => {
    invoke('close_window').catch(() => getCurrentWindow().close());
  }, []);

  // Load basic properties immediately, then calculate recursive folder size asynchronously
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!initialPaths || initialPaths.length === 0) {
        setErrorMsg('No file or folder selected.');
        return;
      }
      try {
        const basic = await invoke<BasicPropertiesInfo>('get_basic_properties', { paths: initialPaths });
        if (cancelled) return;
        setInfo(basic);

        if (basic.needsSizeCalc) {
          setCalculatingSize(true);
          try {
            const summary = await invoke<PathsSizeSummary>('calculate_paths_size', { paths: initialPaths });
            if (!cancelled) setSizeSummary(summary);
          } catch (err) {
            console.warn('Folder size calculation error:', err);
          } finally {
            if (!cancelled) setCalculatingSize(false);
          }
        }
      } catch (err) {
        if (!cancelled) setErrorMsg(String(err));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [initialPaths]);

  const loadFolderTree = useCallback(async (targetPath: string, includeFiles: boolean) => {
    setTreeLoading(true);
    setTreeError(null);
    try {
      const res = await invoke<FolderTreeResult>('get_folder_tree_text', {
        path: targetPath,
        includeFiles,
      });
      setTreeResult(res);
    } catch (err) {
      setTreeError(String(err));
      setTreeResult(null);
    } finally {
      setTreeLoading(false);
    }
  }, []);

  const handleOpenFolderTree = useCallback(() => {
    if (!info || info.isMulti || !info.isDir) return;
    setTreeModalOpen(true);
    loadFolderTree(info.fullPath, treeIncludeFiles);
  }, [info, treeIncludeFiles, loadFolderTree]);

  const handleToggleTreeIncludeFiles = (checked: boolean) => {
    setTreeIncludeFiles(checked);
    if (info && !info.isMulti && info.isDir) {
      loadFolderTree(info.fullPath, checked);
    }
  };

  const handleCopyTree = async () => {
    if (!treeResult?.text) return;
    try {
      await navigator.clipboard.writeText(treeResult.text);
      setCopiedTree(true);
      setTimeout(() => setCopiedTree(false), 1600);
    } catch {}
  };

  const loadFileHash = useCallback(async (targetPath: string) => {
    setHashLoading(true);
    setHashError(null);
    setHashResult(null);
    try {
      const res = await invoke<FileHashResult>('calculate_file_sha256', { path: targetPath });
      setHashResult(res);
    } catch (err) {
      setHashError(String(err));
      setHashResult(null);
    } finally {
      setHashLoading(false);
    }
  }, []);

  const handleOpenHashDialog = useCallback(() => {
    if (!info || info.isMulti || info.isDir) return;
    setCompareHash('');
    setCopiedHash(false);
    setHashModalOpen(true);
    loadFileHash(info.fullPath);
  }, [info, loadFileHash]);

  const handleCopyHash = async () => {
    if (!hashResult?.sha256) return;
    const text = hashUppercase ? hashResult.sha256.toUpperCase() : hashResult.sha256;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedHash(true);
      setTimeout(() => setCopiedHash(false), 1600);
    } catch {}
  };

  // Focus Close button & bind Enter / Escape to close window
  useEffect(() => {
    closeBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (hashModalOpen) {
          setHashModalOpen(false);
        } else if (treeModalOpen) {
          setTreeModalOpen(false);
        } else {
          handleClose();
        }
      } else if (e.key === 'Enter' && !treeModalOpen && !hashModalOpen) {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleClose, treeModalOpen, hashModalOpen]);

  const handleCopyPath = async () => {
    const text = info?.isMulti ? info.location : (info?.fullPath || '');
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1600);
    } catch {}
  };

  const displaySizeBytes = info?.needsSizeCalc ? (sizeSummary?.totalSize ?? 0) : (info?.size ?? 0);

  return (
    <div
      style={{
        width: '100vw',
        height: '100vh',
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: '#0b1120',
        color: '#f1f5f9',
        fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        overflow: 'hidden',
        userSelect: 'none',
        border: '1px solid rgba(148, 163, 184, 0.2)',
        boxSizing: 'border-box',
      }}
    >
      {/* Frameless Titlebar */}
      <header
        data-tauri-drag-region
        onMouseDown={(e) => {
          if (e.button === 0 && (e.target as HTMLElement).closest('button') === null) {
            getCurrentWindow().startDragging().catch(() => {});
          }
        }}
        style={{
          height: '38px',
          backgroundColor: '#111827',
          borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 8px 0 14px',
          flexShrink: 0,
        }}
      >
        <span
          style={{
            fontSize: '13px',
            fontWeight: 600,
            color: '#e2e8f0',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
          }}
        >
          {info ? `${info.name} — Properties` : 'Properties'}
        </span>
        <button
          type="button"
          onClick={handleClose}
          title="Close (Esc / Enter)"
          style={{
            width: '28px',
            height: '26px',
            border: 'none',
            background: 'transparent',
            color: '#94a3b8',
            cursor: 'pointer',
            borderRadius: '5px',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <X size={15} />
        </button>
      </header>

      {/* Body */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
        {errorMsg ? (
          <div style={{ color: '#f87171', fontSize: '13px', padding: '20px 0', textAlign: 'center' }}>
            {errorMsg}
          </div>
        ) : !info ? (
          <div style={{ color: '#94a3b8', fontSize: '13px', padding: '20px 0', textAlign: 'center' }}>
            Loading properties...
          </div>
        ) : (
          <>
            {/* Icon + Name Header */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <div
                style={{
                  width: '44px',
                  height: '44px',
                  borderRadius: '10px',
                  backgroundColor: 'rgba(30, 41, 59, 0.85)',
                  border: '1px solid rgba(148, 163, 184, 0.2)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <FileIcon
                  name={info.name}
                  path={info.isMulti ? undefined : info.fullPath}
                  isDirectory={info.isDir}
                  style={{ width: 28, height: 28, marginRight: 0 }}
                />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  title={info.name}
                  style={{
                    fontSize: '14.5px',
                    fontWeight: 700,
                    color: '#f8fafc',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    userSelect: 'text',
                  }}
                >
                  {info.name}
                </div>
                <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: '2px' }}>
                  {info.itemType}
                </div>
              </div>
            </div>

            <div style={{ height: '1px', backgroundColor: 'rgba(255, 255, 255, 0.08)' }} />

            {/* Core Info Grid */}
            <div style={{ display: 'grid', gridTemplateColumns: '92px 1fr', rowGap: '10px', columnGap: '10px', fontSize: '12.5px' }}>
              <span style={{ color: '#94a3b8', fontWeight: 500 }}>Type:</span>
              <span style={{ color: '#e2e8f0' }}>{info.itemType}</span>

              <span style={{ color: '#94a3b8', fontWeight: 500 }}>Location:</span>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '6px', minWidth: 0 }}>
                <span
                  title={info.location || info.fullPath}
                  style={{
                    color: '#e2e8f0',
                    wordBreak: 'break-all',
                    userSelect: 'text',
                    flex: 1,
                    lineHeight: 1.4,
                  }}
                >
                  {info.location || info.fullPath}
                </span>
                <button
                  type="button"
                  onClick={handleCopyPath}
                  title="Copy Path"
                  style={{
                    border: '1px solid rgba(148, 163, 184, 0.25)',
                    background: 'rgba(30, 41, 59, 0.7)',
                    color: copiedPath ? '#4ade80' : '#94a3b8',
                    borderRadius: '4px',
                    padding: '3px 5px',
                    cursor: 'pointer',
                    flexShrink: 0,
                    display: 'inline-flex',
                    alignItems: 'center',
                  }}
                >
                  {copiedPath ? <Check size={12} /> : <Copy size={12} />}
                </button>
              </div>

              <span style={{ color: '#94a3b8', fontWeight: 500 }}>Size:</span>
              <span style={{ color: '#f8fafc', fontWeight: 600, fontVariantNumeric: 'tabular-nums', userSelect: 'text' }}>
                {calculatingSize ? (
                  <span style={{ color: '#38bdf8', fontWeight: 500 }}>Calculating...</span>
                ) : (
                  <>
                    {formatReadableSize(displaySizeBytes)}{' '}
                    <span style={{ color: '#94a3b8', fontWeight: 400, fontSize: '11.5px' }}>
                      ({formatBytesWithCommas(displaySizeBytes)})
                    </span>
                  </>
                )}
              </span>

              {(info.isDir || info.isMulti) && (
                <>
                  <span style={{ color: '#94a3b8', fontWeight: 500 }}>Contains:</span>
                  <span style={{ color: '#e2e8f0', fontVariantNumeric: 'tabular-nums' }}>
                    {calculatingSize ? (
                      <span style={{ color: '#64748b' }}>Counting files and folders...</span>
                    ) : sizeSummary ? (
                      `${sizeSummary.fileCount.toLocaleString()} Files, ${sizeSummary.folderCount.toLocaleString()} Folders`
                    ) : (
                      '-'
                    )}
                  </span>
                </>
              )}
            </div>

            {/* Timestamps (single item) */}
            {!info.isMulti && (
              <>
                <div style={{ height: '1px', backgroundColor: 'rgba(255, 255, 255, 0.08)' }} />
                <div style={{ display: 'grid', gridTemplateColumns: '92px 1fr', rowGap: '8px', columnGap: '10px', fontSize: '12.5px' }}>
                  <span style={{ color: '#94a3b8', fontWeight: 500 }}>Created:</span>
                  <span style={{ color: '#cbd5e1', fontVariantNumeric: 'tabular-nums' }}>
                    {formatDateTime(info.createdMs)}
                  </span>

                  <span style={{ color: '#94a3b8', fontWeight: 500 }}>Modified:</span>
                  <span style={{ color: '#cbd5e1', fontVariantNumeric: 'tabular-nums' }}>
                    {formatDateTime(info.modifiedMs)}
                  </span>

                  <span style={{ color: '#94a3b8', fontWeight: 500 }}>Accessed:</span>
                  <span style={{ color: '#cbd5e1', fontVariantNumeric: 'tabular-nums' }}>
                    {formatDateTime(info.accessedMs)}
                  </span>
                </div>

                <div style={{ height: '1px', backgroundColor: 'rgba(255, 255, 255, 0.08)' }} />

                {/* Attributes */}
                <div style={{ display: 'grid', gridTemplateColumns: '92px 1fr', columnGap: '10px', alignItems: 'center', fontSize: '12.5px' }}>
                  <span style={{ color: '#94a3b8', fontWeight: 500 }}>Attributes:</span>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        padding: '2px 8px',
                        borderRadius: '4px',
                        fontSize: '11.5px',
                        backgroundColor: info.readonly ? 'rgba(245, 158, 11, 0.16)' : 'rgba(148, 163, 184, 0.1)',
                        border: info.readonly ? '1px solid rgba(245, 158, 11, 0.4)' : '1px solid rgba(148, 163, 184, 0.2)',
                        color: info.readonly ? '#fbbf24' : '#64748b',
                      }}
                    >
                      <Lock size={11} />
                      <span>Read-only: {info.readonly ? 'Yes' : 'No'}</span>
                    </span>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        padding: '2px 8px',
                        borderRadius: '4px',
                        fontSize: '11.5px',
                        backgroundColor: info.hidden ? 'rgba(168, 85, 247, 0.16)' : 'rgba(148, 163, 184, 0.1)',
                        border: info.hidden ? '1px solid rgba(168, 85, 247, 0.4)' : '1px solid rgba(148, 163, 184, 0.2)',
                        color: info.hidden ? '#c084fc' : '#64748b',
                      }}
                    >
                      <EyeOff size={11} />
                      <span>Hidden: {info.hidden ? 'Yes' : 'No'}</span>
                    </span>
                  </div>
                </div>
              </>
            )}
          </>
        )}
      </div>

      {/* Footer with Enter-activated Close Button */}
      <footer
        style={{
          padding: '10px 16px',
          borderTop: '1px solid rgba(255, 255, 255, 0.08)',
          backgroundColor: '#0f172a',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {info && !info.isMulti && (
            <button
              type="button"
              onClick={() => invoke('open_in_explorer', { path: info.fullPath }).catch(() => {})}
              style={{
                padding: '6px 10px',
                fontSize: '12px',
                backgroundColor: 'rgba(255, 255, 255, 0.06)',
                color: '#cbd5e1',
                border: '1px solid rgba(255, 255, 255, 0.12)',
                borderRadius: '5px',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
              }}
            >
              <FolderOpen size={13} />
              <span>Show in Explorer</span>
            </button>
          )}
          {info && !info.isMulti && info.isDir && (
            <button
              type="button"
              onClick={handleOpenFolderTree}
              title="Show folder & file tree structure (DOS tree /f)"
              style={{
                padding: '6px 10px',
                fontSize: '12px',
                backgroundColor: 'rgba(56, 189, 248, 0.12)',
                color: '#7dd3fc',
                border: '1px solid rgba(56, 189, 248, 0.3)',
                borderRadius: '5px',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
              }}
            >
              <ListTree size={13} />
              <span>Folder Tree</span>
            </button>
          )}
          {info && !info.isMulti && !info.isDir && (
            <button
              type="button"
              onClick={handleOpenHashDialog}
              title="Calculate and verify file SHA-256 unique hash"
              style={{
                padding: '6px 10px',
                fontSize: '12px',
                backgroundColor: 'rgba(56, 189, 248, 0.12)',
                color: '#7dd3fc',
                border: '1px solid rgba(56, 189, 248, 0.3)',
                borderRadius: '5px',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
              }}
            >
              <Fingerprint size={13} />
              <span>SHA-256</span>
            </button>
          )}
        </div>
        <button
          ref={closeBtnRef}
          type="button"
          autoFocus
          onClick={handleClose}
          style={{
            padding: '6px 20px',
            fontSize: '12.5px',
            fontWeight: 600,
            backgroundColor: '#2563eb',
            color: '#ffffff',
            border: '1px solid #3b82f6',
            borderRadius: '6px',
            cursor: 'pointer',
            outline: 'none',
            boxShadow: '0 0 0 2px rgba(56, 189, 248, 0.35)',
          }}
        >
          Close (Enter)
        </button>
      </footer>

      {/* Folder Tree Overlay (DOS tree /f style) */}
      {treeModalOpen && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: '#0b1120',
            zIndex: 50,
            display: 'flex',
            flexDirection: 'column',
            border: '1px solid rgba(148, 163, 184, 0.2)',
            boxSizing: 'border-box',
          }}
        >
          <div
            data-tauri-drag-region
            onMouseDown={(e) => {
              if (e.button === 0 && (e.target as HTMLElement).closest('button, label, input') === null) {
                getCurrentWindow().startDragging().catch(() => {});
              }
            }}
            style={{
              height: '38px',
              backgroundColor: '#111827',
              borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '0 8px 0 14px',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
              <ListTree size={14} color="#38bdf8" />
              <span
                style={{
                  fontSize: '13px',
                  fontWeight: 600,
                  color: '#e2e8f0',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {info?.name ? `${info.name} — Folder Tree` : 'Folder Tree'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setTreeModalOpen(false)}
              title="Back to Properties (Esc)"
              style={{
                width: '28px',
                height: '26px',
                border: 'none',
                background: 'transparent',
                color: '#94a3b8',
                cursor: 'pointer',
                borderRadius: '5px',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <X size={15} />
            </button>
          </div>

          <div
            style={{
              padding: '8px 14px',
              borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
              backgroundColor: '#0f172a',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              fontSize: '12px',
              flexShrink: 0,
            }}
          >
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', color: '#cbd5e1', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={treeIncludeFiles}
                onChange={(e) => handleToggleTreeIncludeFiles(e.target.checked)}
              />
              <span>Include files (tree /f)</span>
            </label>
            <span style={{ color: '#94a3b8', fontVariantNumeric: 'tabular-nums' }}>
              {treeLoading
                ? 'Scanning...'
                : treeResult
                  ? `${treeResult.folderCount.toLocaleString()} folders${treeIncludeFiles ? `, ${treeResult.fileCount.toLocaleString()} files` : ''}${treeResult.truncated ? ' (truncated)' : ''}`
                  : ''}
            </span>
          </div>

          <div style={{ flex: 1, minHeight: 0, padding: '10px 14px', display: 'flex', flexDirection: 'column' }}>
            {treeLoading ? (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#38bdf8', fontSize: '13px' }}>
                Building folder tree...
              </div>
            ) : treeError ? (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#f87171', fontSize: '13px' }}>
                {treeError}
              </div>
            ) : (
              <pre
                style={{
                  flex: 1,
                  margin: 0,
                  padding: '10px 12px',
                  backgroundColor: '#020617',
                  border: '1px solid rgba(148, 163, 184, 0.2)',
                  borderRadius: '6px',
                  color: '#e2e8f0',
                  fontFamily: 'Consolas, "Cascadia Mono", "Courier New", monospace',
                  fontSize: '12px',
                  lineHeight: 1.45,
                  overflow: 'auto',
                  userSelect: 'text',
                  whiteSpace: 'pre',
                }}
              >
                {treeResult?.text || ''}
              </pre>
            )}
          </div>

          <div
            style={{
              padding: '10px 16px',
              borderTop: '1px solid rgba(255, 255, 255, 0.08)',
              backgroundColor: '#0f172a',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={handleCopyTree}
              disabled={!treeResult?.text || treeLoading}
              style={{
                padding: '6px 12px',
                fontSize: '12px',
                backgroundColor: copiedTree ? 'rgba(34, 197, 94, 0.16)' : 'rgba(56, 189, 248, 0.14)',
                color: copiedTree ? '#4ade80' : '#7dd3fc',
                border: copiedTree ? '1px solid rgba(34, 197, 94, 0.4)' : '1px solid rgba(56, 189, 248, 0.35)',
                borderRadius: '5px',
                cursor: !treeResult?.text || treeLoading ? 'not-allowed' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                opacity: !treeResult?.text || treeLoading ? 0.5 : 1,
              }}
            >
              {copiedTree ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedTree ? 'Copied!' : 'Copy Tree'}</span>
            </button>
            <button
              type="button"
              onClick={() => setTreeModalOpen(false)}
              style={{
                padding: '6px 16px',
                fontSize: '12.5px',
                fontWeight: 600,
                backgroundColor: 'rgba(255, 255, 255, 0.08)',
                color: '#e2e8f0',
                border: '1px solid rgba(255, 255, 255, 0.15)',
                borderRadius: '6px',
                cursor: 'pointer',
              }}
            >
              Back (Esc)
            </button>
          </div>
        </div>
      )}

      {/* SHA-256 Hash Overlay Dialog */}
      {hashModalOpen && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: '#0b1120',
            zIndex: 60,
            display: 'flex',
            flexDirection: 'column',
            border: '1px solid rgba(148, 163, 184, 0.2)',
            boxSizing: 'border-box',
          }}
        >
          <div
            data-tauri-drag-region
            onMouseDown={(e) => {
              if (e.button === 0 && (e.target as HTMLElement).closest('button, label, input') === null) {
                getCurrentWindow().startDragging().catch(() => {});
              }
            }}
            style={{
              height: '38px',
              backgroundColor: '#111827',
              borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '0 8px 0 14px',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
              <Fingerprint size={14} color="#38bdf8" />
              <span
                style={{
                  fontSize: '13px',
                  fontWeight: 600,
                  color: '#e2e8f0',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {info?.name ? `${info.name} — SHA-256` : 'SHA-256'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setHashModalOpen(false)}
              title="Back to Properties (Esc)"
              style={{
                width: '28px',
                height: '26px',
                border: 'none',
                background: 'transparent',
                color: '#94a3b8',
                cursor: 'pointer',
                borderRadius: '5px',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <X size={15} />
            </button>
          </div>

          <div
            style={{
              flex: 1,
              overflowY: 'auto',
              padding: '16px 18px',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
            }}
          >
            <div style={{ fontSize: '12px', color: '#94a3b8', wordBreak: 'break-all', userSelect: 'text' }}>
              <span style={{ color: '#cbd5e1', fontWeight: 600 }}>{info?.name}</span>
              {hashResult && (
                <span style={{ marginLeft: '8px', color: '#64748b' }}>
                  ({formatReadableSize(hashResult.size)} · {hashResult.elapsedMs} ms)
                </span>
              )}
            </div>

            {hashLoading ? (
              <div
                style={{
                  padding: '28px 12px',
                  textAlign: 'center',
                  color: '#38bdf8',
                  fontSize: '13px',
                  backgroundColor: '#020617',
                  borderRadius: '8px',
                  border: '1px solid rgba(56, 189, 248, 0.25)',
                }}
              >
                Calculating SHA-256 hash...
              </div>
            ) : hashError ? (
              <div
                style={{
                  padding: '16px 12px',
                  color: '#f87171',
                  fontSize: '12.5px',
                  backgroundColor: 'rgba(239, 68, 68, 0.08)',
                  borderRadius: '8px',
                  border: '1px solid rgba(239, 68, 68, 0.3)',
                }}
              >
                {hashError}
              </div>
            ) : hashResult ? (
              <>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: '11.5px', fontWeight: 600, color: '#94a3b8', letterSpacing: '0.04em' }}>
                      SHA-256 DIGEST
                    </span>
                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                        fontSize: '11.5px',
                        color: '#94a3b8',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={hashUppercase}
                        onChange={(e) => setHashUppercase(e.target.checked)}
                      />
                      <span>Uppercase</span>
                    </label>
                  </div>
                  <div
                    style={{
                      padding: '12px',
                      backgroundColor: '#020617',
                      border: '1px solid rgba(148, 163, 184, 0.25)',
                      borderRadius: '8px',
                      fontFamily: 'Consolas, "Cascadia Mono", "Courier New", monospace',
                      fontSize: '12.5px',
                      lineHeight: 1.55,
                      color: '#e2e8f0',
                      wordBreak: 'break-all',
                      userSelect: 'all',
                    }}
                  >
                    {hashUppercase ? hashResult.sha256.toUpperCase() : hashResult.sha256}
                  </div>
                </div>

                {/* Optional Hash Verification / Comparison */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <span style={{ fontSize: '11.5px', fontWeight: 600, color: '#94a3b8', letterSpacing: '0.04em' }}>
                    VERIFY / COMPARE SHA-256
                  </span>
                  <input
                    type="text"
                    value={compareHash}
                    onChange={(e) => setCompareHash(e.target.value)}
                    placeholder="Paste expected SHA-256 hash to verify..."
                    spellCheck={false}
                    style={{
                      width: '100%',
                      boxSizing: 'border-box',
                      padding: '8px 10px',
                      backgroundColor: '#0f172a',
                      border: '1px solid rgba(148, 163, 184, 0.25)',
                      borderRadius: '6px',
                      color: '#f1f5f9',
                      fontFamily: 'Consolas, "Cascadia Mono", "Courier New", monospace',
                      fontSize: '12px',
                      outline: 'none',
                    }}
                  />
                  {compareHash.trim().length > 0 && (() => {
                    const normalized = compareHash.trim().replace(/\s+/g, '').toLowerCase();
                    const matched = normalized === hashResult.sha256.toLowerCase();
                    return (
                      <div
                        style={{
                          padding: '6px 10px',
                          borderRadius: '6px',
                          fontSize: '12px',
                          fontWeight: 600,
                          backgroundColor: matched ? 'rgba(34, 197, 94, 0.14)' : 'rgba(239, 68, 68, 0.14)',
                          border: matched ? '1px solid rgba(34, 197, 94, 0.4)' : '1px solid rgba(239, 68, 68, 0.4)',
                          color: matched ? '#4ade80' : '#f87171',
                        }}
                      >
                        {matched ? '✓ Match — Identical SHA-256' : '✗ Mismatch — Different SHA-256'}
                      </div>
                    );
                  })()}
                </div>
              </>
            ) : null}
          </div>

          <div
            style={{
              padding: '10px 16px',
              borderTop: '1px solid rgba(255, 255, 255, 0.08)',
              backgroundColor: '#0f172a',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={handleCopyHash}
              disabled={!hashResult?.sha256 || hashLoading}
              style={{
                padding: '6px 12px',
                fontSize: '12px',
                backgroundColor: copiedHash ? 'rgba(34, 197, 94, 0.16)' : 'rgba(56, 189, 248, 0.14)',
                color: copiedHash ? '#4ade80' : '#7dd3fc',
                border: copiedHash ? '1px solid rgba(34, 197, 94, 0.4)' : '1px solid rgba(56, 189, 248, 0.35)',
                borderRadius: '5px',
                cursor: !hashResult?.sha256 || hashLoading ? 'not-allowed' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                opacity: !hashResult?.sha256 || hashLoading ? 0.5 : 1,
              }}
            >
              {copiedHash ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedHash ? 'Copied!' : 'Copy SHA-256'}</span>
            </button>
            <button
              type="button"
              onClick={() => setHashModalOpen(false)}
              style={{
                padding: '6px 16px',
                fontSize: '12.5px',
                fontWeight: 600,
                backgroundColor: 'rgba(255, 255, 255, 0.08)',
                color: '#e2e8f0',
                border: '1px solid rgba(255, 255, 255, 0.15)',
                borderRadius: '6px',
                cursor: 'pointer',
              }}
            >
              Back (Esc)
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default PropertiesWindow;
