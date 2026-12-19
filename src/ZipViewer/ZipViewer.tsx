import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { dirname, join } from '@tauri-apps/api/path';
import { open, ask } from '@tauri-apps/plugin-dialog';
import { useTranslation } from 'react-i18next';
import { Minus, Square, Copy, X, FolderOpen, Search, Lock, Eye, EyeOff, CheckCircle2 } from 'lucide-react';
import FileIcon from '../FileExplorer/FileIcon';
import { MHZIPY_FILE_ICONS } from '../assets/file-icons';

interface ZipEntry {
  name: string;
  isDir: boolean;
  size: number;
  compressedSize?: number;
  isEncrypted: boolean;
}

interface ZipViewerProps {
  initialFilePath?: string;
}

function formatSize(bytes: number, isDir?: boolean): string {
  if (isDir) return '';
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

export const ZipViewer: React.FC<ZipViewerProps> = ({ initialFilePath = '' }) => {
  const { t } = useTranslation();
  const [zipPath] = useState<string>(initialFilePath);
  const [entries, setEntries] = useState<ZipEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedEntries, setSelectedEntries] = useState<Set<string>>(new Set());
  const [lastSelectedIdx, setLastSelectedIdx] = useState<number | null>(null);
  const [filterText, setFilterText] = useState<string>('');

  const [extractPath, setExtractPath] = useState<string>('');
  const [extractToSubfolder, setExtractToSubfolder] = useState<boolean>(false);
  const [isZipEncrypted, setIsZipEncrypted] = useState<boolean>(false);
  const [extractPassword, setExtractPassword] = useState<string>('');
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [extractError, setExtractError] = useState<string | null>(null);

  const [isExtracting, setIsExtracting] = useState<boolean>(false);
  const [progress, setProgress] = useState<{ current: number; total: number; file: string } | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [lastExtractedDir, setLastExtractedDir] = useState<string | null>(null);

  const [isMaximized, setIsMaximized] = useState<boolean>(false);

  const zipFileName = useMemo(() => {
    if (!zipPath) return 'ZIP Viewer';
    return zipPath.split(/[/\\]/).pop() || zipPath;
  }, [zipPath]);

  const zipBaseName = useMemo(() => {
    const dot = zipFileName.lastIndexOf('.');
    return dot > 0 ? zipFileName.substring(0, dot) : zipFileName;
  }, [zipFileName]);

  // 전용 ZIP 윈도우 앱 아이콘 설정 및 최대화 상태 감지
  useEffect(() => {
    invoke('set_window_icon_by_kind', { kind: 'zip' }).catch(() => {});

    const syncMax = async () => {
      try {
        setIsMaximized(await invoke<boolean>('is_window_maximized'));
      } catch {
        try {
          setIsMaximized(await getCurrentWindow().isMaximized());
        } catch {}
      }
    };
    syncMax();

    let unlistenResize: (() => void) | null = null;
    getCurrentWindow()
      .onResized(() => syncMax())
      .then((fn) => {
        unlistenResize = fn;
      })
      .catch(() => {});

    return () => {
      if (unlistenResize) unlistenResize();
    };
  }, []);

  // ZIP 내용 로드
  useEffect(() => {
    if (!zipPath) {
      setLoading(false);
      setLoadError('No ZIP file specified.');
      return;
    }

    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const parentDir = await dirname(zipPath).catch(() => '');
        if (!cancelled) setExtractPath(parentDir);

        const list = await invoke<ZipEntry[]>('list_zip_contents', { zipPath });
        if (cancelled) return;
        list.sort((a, b) => (a.isDir === b.isDir ? 0 : a.isDir ? -1 : 1) || a.name.localeCompare(b.name));
        setEntries(list);
        setIsZipEncrypted(list.some((e) => e.isEncrypted));
      } catch (err) {
        if (!cancelled) {
          setLoadError(String(err));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [zipPath]);

  // 압축 해제 진행률 수신
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    listen<{ current: number; total: number; file: string }>('extract-progress', (ev) => {
      setProgress(ev.payload);
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const filteredEntries = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [entries, filterText]);

  const stats = useMemo(() => {
    let fileCount = 0;
    let totalSize = 0;
    let totalCompressed = 0;
    let selectedCount = 0;
    let selectedSize = 0;

    for (const e of entries) {
      if (!e.isDir) {
        fileCount += 1;
        totalSize += e.size || 0;
        totalCompressed += e.compressedSize || 0;
      }
      if (selectedEntries.has(e.name)) {
        selectedCount += 1;
        if (!e.isDir) selectedSize += e.size || 0;
      }
    }
    return { fileCount, totalSize, totalCompressed, selectedCount, selectedSize };
  }, [entries, selectedEntries]);

  const handleToggleSubfolder = async (checked: boolean) => {
    setExtractToSubfolder(checked);
    if (!extractPath) return;
    try {
      if (checked) {
        setExtractPath(await join(extractPath, zipBaseName));
      } else if (
        extractPath.endsWith(zipBaseName) ||
        extractPath.endsWith(zipBaseName + '/') ||
        extractPath.endsWith(zipBaseName + '\\')
      ) {
        setExtractPath(await dirname(extractPath));
      }
    } catch {}
  };

  const handleBrowseExtractDir = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        defaultPath: extractPath || undefined,
      });
      if (selected && typeof selected === 'string') {
        if (extractToSubfolder) {
          setExtractPath(await join(selected, zipBaseName));
        } else {
          setExtractPath(selected);
        }
      }
    } catch {}
  };

  const handleEntryClick = (e: React.MouseEvent, entryName: string, idx: number) => {
    if (e.shiftKey && lastSelectedIdx !== null) {
      const start = Math.min(lastSelectedIdx, idx);
      const end = Math.max(lastSelectedIdx, idx);
      const next = new Set(e.ctrlKey || e.metaKey ? selectedEntries : []);
      for (let i = start; i <= end; i++) {
        next.add(filteredEntries[i].name);
      }
      setSelectedEntries(next);
    } else if (e.ctrlKey || e.metaKey) {
      const next = new Set(selectedEntries);
      if (next.has(entryName)) next.delete(entryName);
      else next.add(entryName);
      setSelectedEntries(next);
      setLastSelectedIdx(idx);
    } else {
      setSelectedEntries(new Set([entryName]));
      setLastSelectedIdx(idx);
    }
  };

  const handleToggleSelectAll = () => {
    if (filteredEntries.length === 0) return;
    const allSelected = filteredEntries.every((e) => selectedEntries.has(e.name));
    if (allSelected) {
      setSelectedEntries(new Set());
    } else {
      setSelectedEntries(new Set(filteredEntries.map((e) => e.name)));
    }
  };

  const executeExtraction = useCallback(
    async (files: string[] | null) => {
      if (!zipPath || !extractPath.trim() || isExtracting) return;
      setExtractError(null);
      setStatusMessage(null);
      setLastExtractedDir(null);
      setIsExtracting(true);
      setProgress(null);

      const targetDir = extractPath.trim();
      const pwd = extractPassword || null;

      try {
        await invoke('extract_zip_files', {
          zipPath,
          files,
          targetDir,
          overwrite: false,
          password: pwd,
        });
        setStatusMessage(t('fileList.extractComplete', { defaultValue: 'Extraction completed!' }));
        setLastExtractedDir(targetDir);
      } catch (err) {
        const errStr = String(err);
        if (errStr.startsWith('FILE_EXISTS:')) {
          const existingName = errStr.slice('FILE_EXISTS:'.length).trim();
          const shouldOverwrite = await ask(
            t('fileList.overwriteConfirm', {
              defaultValue: `File already exists: ${existingName}\nDo you want to overwrite existing files?`,
            }),
            { title: 'Overwrite Confirmation', kind: 'warning' }
          );
          if (shouldOverwrite) {
            try {
              await invoke('extract_zip_files', {
                zipPath,
                files,
                targetDir,
                overwrite: true,
                password: pwd,
              });
              setStatusMessage(t('fileList.extractComplete', { defaultValue: 'Extraction completed!' }));
              setLastExtractedDir(targetDir);
            } catch (err2) {
              setExtractError(String(err2));
            }
          }
        } else {
          setExtractError(errStr);
        }
      } finally {
        setIsExtracting(false);
        setProgress(null);
      }
    },
    [zipPath, extractPath, extractPassword, isExtracting, t]
  );

  // 키보드 단축키 (Ctrl+A 전체 선택, Escape 창 닫기)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName?.toLowerCase();
      if (e.key === 'Escape') {
        if (tag === 'input' && filterText) {
          setFilterText('');
          return;
        }
        invoke('close_window').catch(() => getCurrentWindow().close());
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && tag !== 'input') {
        e.preventDefault();
        setSelectedEntries(new Set(filteredEntries.map((f) => f.name)));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [filteredEntries, filterText]);

  const handleMinimize = () => invoke('minimize_window').catch(() => getCurrentWindow().minimize());
  const handleToggleMaximize = async () => {
    try {
      setIsMaximized(await invoke<boolean>('toggle_maximize'));
    } catch {
      const w = getCurrentWindow();
      await w.toggleMaximize();
      setIsMaximized(await w.isMaximized());
    }
  };
  const handleClose = () => invoke('close_window').catch(() => getCurrentWindow().close());

  const allFilteredSelected =
    filteredEntries.length > 0 && filteredEntries.every((e) => selectedEntries.has(e.name));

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
      }}
    >
      {/* Custom Title Bar */}
      <header
        data-tauri-drag-region
        onMouseDown={(e) => {
          if (e.button === 0 && (e.target as HTMLElement).closest('button') === null) {
            getCurrentWindow().startDragging().catch(() => {});
          }
        }}
        onDoubleClick={handleToggleMaximize}
        style={{
          height: '40px',
          backgroundColor: '#111827',
          borderBottom: '1px solid rgba(255, 255, 255, 0.09)',
          display: 'flex',
          alignItems: 'center',
          padding: '0 8px 0 12px',
          gap: '8px',
          flexShrink: 0,
        }}
      >
        <img
          src={MHZIPY_FILE_ICONS.zip}
          alt="ZIP"
          width={18}
          height={18}
          style={{ flexShrink: 0, objectFit: 'contain', pointerEvents: 'none' }}
        />
        <span
          style={{
            fontWeight: 600,
            fontSize: '13px',
            color: '#f8fafc',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
          }}
        >
          {zipFileName}
        </span>
        {!loading && !loadError && (
          <span
            style={{
              fontSize: '11px',
              color: '#fbbf24',
              backgroundColor: 'rgba(245, 158, 11, 0.14)',
              border: '1px solid rgba(245, 158, 11, 0.3)',
              borderRadius: '999px',
              padding: '1px 8px',
              flexShrink: 0,
              pointerEvents: 'none',
            }}
          >
            {stats.fileCount} files · {formatSize(stats.totalSize)}
          </span>
        )}
        <div style={{ flex: 1 }} />
        <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
          <button
            type="button"
            onClick={handleMinimize}
            title="Minimize"
            style={{
              width: '32px',
              height: '28px',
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
            <Minus size={14} />
          </button>
          <button
            type="button"
            onClick={handleToggleMaximize}
            title={isMaximized ? 'Restore Down' : 'Maximize'}
            style={{
              width: '32px',
              height: '28px',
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
            {isMaximized ? <Copy size={12} style={{ transform: 'rotate(180deg)' }} /> : <Square size={12} />}
          </button>
          <button
            type="button"
            onClick={handleClose}
            title="Close (Esc)"
            style={{
              width: '32px',
              height: '28px',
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
      </header>

      {/* Extract Options Panel */}
      <div
        style={{
          padding: '10px 14px',
          backgroundColor: '#162033',
          borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
          flexShrink: 0,
        }}
      >
        {/* Row 1: Extract To */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <label style={{ fontSize: '12.5px', fontWeight: 600, minWidth: '76px', color: '#cbd5e1' }}>
            {t('fileList.extractTo', { defaultValue: 'Extract to:' })}
          </label>
          <input
            type="text"
            value={extractPath}
            onChange={(e) => setExtractPath(e.target.value)}
            style={{
              flex: 1,
              minWidth: 0,
              padding: '6px 9px',
              fontSize: '12.5px',
              backgroundColor: '#0b1120',
              color: '#f8fafc',
              border: '1px solid rgba(255, 255, 255, 0.14)',
              borderRadius: '5px',
              outline: 'none',
            }}
          />
          <button
            type="button"
            onClick={handleBrowseExtractDir}
            title="Browse Folder"
            style={{
              padding: '6px 10px',
              fontSize: '12px',
              backgroundColor: 'rgba(255, 255, 255, 0.07)',
              color: '#e2e8f0',
              border: '1px solid rgba(255, 255, 255, 0.14)',
              borderRadius: '5px',
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              flexShrink: 0,
            }}
          >
            <FolderOpen size={14} />
            <span>Browse</span>
          </button>
          <label
            style={{
              fontSize: '12px',
              display: 'flex',
              alignItems: 'center',
              gap: '5px',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
              color: '#cbd5e1',
              flexShrink: 0,
            }}
          >
            <input
              type="checkbox"
              checked={extractToSubfolder}
              onChange={(e) => handleToggleSubfolder(e.target.checked)}
              style={{ accentColor: '#38bdf8' }}
            />
            {t('fileList.subFolder', { defaultValue: 'Sub-folder' })}
          </label>
        </div>

        {/* Row 2: Password + Filter */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <label style={{ fontSize: '12.5px', fontWeight: 600, minWidth: '76px', color: '#cbd5e1' }}>
            {t('fileList.password', { defaultValue: 'Password:' })}
          </label>
          <div style={{ flex: 1, position: 'relative', display: 'flex', alignItems: 'center' }}>
            <input
              type={showPassword ? 'text' : 'password'}
              value={extractPassword}
              onChange={(e) => setExtractPassword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') executeExtraction(null);
              }}
              disabled={!isZipEncrypted}
              placeholder={
                isZipEncrypted
                  ? t('fileList.enterPassword', { defaultValue: 'Enter password' })
                  : t('fileList.noPassword', { defaultValue: 'No password' })
              }
              style={{
                width: '100%',
                padding: '6px 30px 6px 9px',
                fontSize: '12.5px',
                backgroundColor: isZipEncrypted ? '#0b1120' : '#1e293b',
                color: isZipEncrypted ? '#f8fafc' : '#64748b',
                border: '1px solid rgba(255, 255, 255, 0.14)',
                borderRadius: '5px',
                outline: 'none',
                boxSizing: 'border-box',
              }}
            />
            {isZipEncrypted && (
              <button
                type="button"
                onClick={() => setShowPassword((p) => !p)}
                tabIndex={-1}
                style={{
                  position: 'absolute',
                  right: '6px',
                  border: 'none',
                  background: 'none',
                  color: '#94a3b8',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                }}
              >
                {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            )}
          </div>

          <div style={{ width: '210px', position: 'relative', display: 'flex', alignItems: 'center', flexShrink: 0 }}>
            <Search size={13} style={{ position: 'absolute', left: '9px', color: '#64748b', pointerEvents: 'none' }} />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter files..."
              style={{
                width: '100%',
                padding: '6px 8px 6px 28px',
                fontSize: '12px',
                backgroundColor: '#0b1120',
                color: '#f8fafc',
                border: '1px solid rgba(255, 255, 255, 0.14)',
                borderRadius: '5px',
                outline: 'none',
                boxSizing: 'border-box',
              }}
            />
          </div>
        </div>

        {extractError && (
          <div style={{ color: '#f87171', fontSize: '12px', paddingTop: '2px' }}>{extractError}</div>
        )}
      </div>

      {/* Column Headers */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          padding: '7px 14px',
          backgroundColor: '#0f172a',
          borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
          fontSize: '11.5px',
          fontWeight: 600,
          color: '#94a3b8',
          flexShrink: 0,
        }}
      >
        <input
          type="checkbox"
          checked={allFilteredSelected}
          onChange={handleToggleSelectAll}
          style={{ marginRight: '10px', accentColor: '#38bdf8', cursor: 'pointer', flexShrink: 0 }}
          title="Select All"
        />
        <span style={{ flex: 1, minWidth: 0 }}>Name</span>
        <span style={{ width: '96px', flexShrink: 0, textAlign: 'right', whiteSpace: 'nowrap' }}>Size</span>
        <span style={{ width: '96px', flexShrink: 0, textAlign: 'right', whiteSpace: 'nowrap', marginLeft: '12px' }}>
          Compressed
        </span>
      </div>

      {/* Entries List */}
      <div style={{ flex: 1, overflowY: 'auto', backgroundColor: '#090d16' }}>
        {loading ? (
          <div style={{ padding: '32px', textAlign: 'center', color: '#94a3b8', fontSize: '13px' }}>
            Loading ZIP archive...
          </div>
        ) : loadError ? (
          <div style={{ padding: '32px', textAlign: 'center', color: '#f87171', fontSize: '13px' }}>
            {loadError}
          </div>
        ) : filteredEntries.length === 0 ? (
          <div style={{ padding: '32px', textAlign: 'center', color: '#64748b', fontSize: '13px' }}>
            No matching files.
          </div>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {filteredEntries.map((entry, idx) => {
              const isSelected = selectedEntries.has(entry.name);
              return (
                <li
                  key={entry.name}
                  onClick={(e) => handleEntryClick(e, entry.name, idx)}
                  style={{
                    padding: '7px 14px',
                    borderBottom: '1px solid rgba(255, 255, 255, 0.04)',
                    backgroundColor: isSelected ? 'rgba(56, 189, 248, 0.18)' : 'transparent',
                    color: '#f1f5f9',
                    cursor: 'default',
                    display: 'flex',
                    alignItems: 'center',
                    fontSize: '13px',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => {}}
                    onClick={(e) => {
                      e.stopPropagation();
                      const next = new Set(selectedEntries);
                      if (next.has(entry.name)) next.delete(entry.name);
                      else next.add(entry.name);
                      setSelectedEntries(next);
                      setLastSelectedIdx(idx);
                    }}
                    style={{ marginRight: '10px', accentColor: '#38bdf8', cursor: 'pointer', flexShrink: 0 }}
                  />
                  <FileIcon name={entry.name} isDirectory={entry.isDir} />
                  <span
                    title={entry.name}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {entry.name}
                    </span>
                    {entry.isEncrypted && <Lock size={12} color="#fbbf24" style={{ flexShrink: 0 }} />}
                  </span>
                  <span
                    style={{
                      width: '96px',
                      flexShrink: 0,
                      textAlign: 'right',
                      whiteSpace: 'nowrap',
                      color: '#cbd5e1',
                      fontSize: '12px',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {entry.isDir ? '' : formatSize(entry.size)}
                  </span>
                  <span
                    style={{
                      width: '96px',
                      flexShrink: 0,
                      textAlign: 'right',
                      whiteSpace: 'nowrap',
                      marginLeft: '12px',
                      color: '#64748b',
                      fontSize: '12px',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {entry.isDir ? '' : formatSize(entry.compressedSize ?? 0)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Extraction Progress Bar */}
      {isExtracting && (
        <div
          style={{
            padding: '6px 14px',
            backgroundColor: '#111827',
            borderTop: '1px solid rgba(56, 189, 248, 0.25)',
            fontSize: '12px',
            color: '#7dd3fc',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            flexShrink: 0,
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
            Extracting{progress ? ` (${progress.current}/${progress.total}): ${progress.file}` : '...'}
          </span>
        </div>
      )}

      {/* Footer */}
      <footer
        style={{
          padding: '10px 14px',
          borderTop: '1px solid rgba(255, 255, 255, 0.08)',
          backgroundColor: '#0f172a',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '12px',
          flexShrink: 0,
        }}
      >
        <div style={{ fontSize: '12px', color: '#94a3b8', display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
          {statusMessage ? (
            <>
              <CheckCircle2 size={15} color="#34d399" style={{ flexShrink: 0 }} />
              <span style={{ color: '#6ee7b7', fontWeight: 600 }}>{statusMessage}</span>
              {lastExtractedDir && (
                <button
                  type="button"
                  onClick={() => invoke('open_in_explorer', { path: lastExtractedDir }).catch(() => {})}
                  style={{
                    padding: '3px 8px',
                    fontSize: '11.5px',
                    backgroundColor: 'rgba(56, 189, 248, 0.16)',
                    color: '#7dd3fc',
                    border: '1px solid rgba(56, 189, 248, 0.4)',
                    borderRadius: '4px',
                    cursor: 'pointer',
                  }}
                >
                  Open Folder
                </button>
              )}
            </>
          ) : stats.selectedCount > 0 ? (
            <span>
              <strong style={{ color: '#e2e8f0' }}>{stats.selectedCount}</strong> selected ({formatSize(stats.selectedSize)})
            </span>
          ) : (
            <span>
              Total: <strong style={{ color: '#e2e8f0' }}>{stats.fileCount}</strong> files ·{' '}
              {formatSize(stats.totalSize)} (Compressed: {formatSize(stats.totalCompressed)})
            </span>
          )}
        </div>

        <div style={{ display: 'flex', gap: '8px', flexShrink: 0 }}>
          <button
            type="button"
            disabled={isExtracting || entries.length === 0}
            onClick={() => executeExtraction(null)}
            style={{
              padding: '7px 14px',
              cursor: isExtracting ? 'wait' : 'pointer',
              backgroundColor: '#10b981',
              color: '#ffffff',
              border: 'none',
              borderRadius: '5px',
              fontSize: '12.5px',
              fontWeight: 600,
              opacity: isExtracting || entries.length === 0 ? 0.55 : 1,
            }}
          >
            {t('fileList.extractAll', { defaultValue: 'Extract All' })}
          </button>
          <button
            type="button"
            disabled={isExtracting || selectedEntries.size === 0}
            onClick={() => executeExtraction(Array.from(selectedEntries))}
            style={{
              padding: '7px 14px',
              cursor: isExtracting || selectedEntries.size === 0 ? 'not-allowed' : 'pointer',
              backgroundColor: '#38bdf8',
              color: '#0f172a',
              border: 'none',
              borderRadius: '5px',
              fontSize: '12.5px',
              fontWeight: 600,
              opacity: isExtracting || selectedEntries.size === 0 ? 0.45 : 1,
            }}
          >
            {t('fileList.extractSelected', { defaultValue: 'Extract Selected' })}
          </button>
        </div>
      </footer>
    </div>
  );
};

export default ZipViewer;
