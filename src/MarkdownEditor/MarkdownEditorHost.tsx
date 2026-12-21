import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { open } from '@tauri-apps/plugin-dialog';
import { Minus, Square, Copy, X } from 'lucide-react';
import { MarkdownEditor } from './MarkdownEditor';
import { openMarkdownInWindow } from './openMarkdownInWindow';
import { getMhzipyFileIconKind, MHZIPY_FILE_ICONS } from '../assets/file-icons';
import './MarkdownEditor.css';

export interface MdOpenTab {
  key: string;
  path: string;
  name: string;
}

export type MdSplitMode = 'none' | 'vertical' | 'horizontal';

const MD_LAST_SESSION_KEY = 'mhzipy_md_last_session_v1';
const MD_CLOSED_TABS_KEY = 'mhzipy_md_closed_tabs_v1';
const SUPPORTED_MD_EXTS = new Set(['md', 'markdown', 'mdown', 'mkdn', 'mdx', 'txt', 'text', 'log']);

interface SavedMdSession {
  tabs: MdOpenTab[];
  primaryKey: string;
  splitMode: MdSplitMode;
  secondaryKey: string;
  savedAt: number;
}

function normalizeTabKey(p: string): string {
  return (p || '').trim().replace(/\\/g, '/').toLowerCase();
}

function getFileName(p: string, fallback?: string): string {
  if (p) {
    const parts = p.split(/[/\\]/);
    const last = parts[parts.length - 1];
    if (last) return last;
  }
  return fallback || 'Untitled.md';
}

function isSupportedMarkdownOrTextPath(p: string): boolean {
  if (!p || !p.includes('.')) return false;
  const ext = (p.split('.').pop() || '').trim().toLowerCase();
  return SUPPORTED_MD_EXTS.has(ext);
}

function loadSavedMdSession(): SavedMdSession | null {
  try {
    const raw = localStorage.getItem(MD_LAST_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.tabs) && parsed.tabs.length > 0) {
      return parsed;
    }
  } catch {}
  return null;
}

function loadClosedMdTabs(): MdOpenTab[] {
  try {
    const raw = localStorage.getItem(MD_CLOSED_TABS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((t) => t && t.path).slice(-20);
    }
  } catch {}
  return [];
}

interface MarkdownEditorHostProps {
  initialFilePath?: string;
}

export const MarkdownEditorHost: React.FC<MarkdownEditorHostProps> = ({ initialFilePath }) => {
  const [openTabs, setOpenTabs] = useState<MdOpenTab[]>(() => {
    const p = initialFilePath || '';
    if (!p) return [];
    return [{ key: normalizeTabKey(p), path: p, name: getFileName(p) }];
  });

  const [closedTabsStack, setClosedTabsStack] = useState<MdOpenTab[]>(() => loadClosedMdTabs());
  const [sessionVersion, setSessionVersion] = useState<number>(0);

  const [primaryKey, setPrimaryKey] = useState<string>(() =>
    initialFilePath ? normalizeTabKey(initialFilePath) : ''
  );
  const [secondaryKey, setSecondaryKey] = useState<string>('');
  const [splitMode, setSplitMode] = useState<MdSplitMode>('none');
  const [splitRatio, setSplitRatio] = useState<number>(0.5);
  const [isResizingSplit, setIsResizingSplit] = useState(false);
  const [dropTarget, setDropTarget] = useState<'primary' | 'secondary' | null>(null);
  const [externalDropActive, setExternalDropActive] = useState<boolean>(false);
  const [isSyncEnabled, setIsSyncEnabled] = useState<boolean>(false);
  const [fullscreenPane, setFullscreenPane] = useState<'primary' | 'secondary' | null>(null);
  const [syncZoomSignal, setSyncZoomSignal] = useState<{ zoom: number; source: 'primary' | 'secondary'; seq: number } | null>(null);
  const [syncScrollSignal, setSyncScrollSignal] = useState<{ ratioY: number; ratioX: number; source: 'primary' | 'secondary'; seq: number } | null>(null);
  const [isEmptyMaximized, setIsEmptyMaximized] = useState<boolean>(false);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const openTabsRef = useRef<MdOpenTab[]>(openTabs);
  const primaryKeyRef = useRef<string>(primaryKey);
  const secondaryKeyRef = useRef<string>(secondaryKey);
  const splitModeRef = useRef<MdSplitMode>(splitMode);

  openTabsRef.current = openTabs;
  primaryKeyRef.current = primaryKey;
  secondaryKeyRef.current = secondaryKey;
  splitModeRef.current = splitMode;

  const saveSessionSnapshot = useCallback((tabsOverride?: MdOpenTab[], pKey?: string, sMode?: MdSplitMode, sKey?: string) => {
    const tabsToSave = tabsOverride ?? openTabsRef.current;
    if (!tabsToSave || tabsToSave.length === 0) return;
    try {
      const payload: SavedMdSession = {
        tabs: tabsToSave.map((t) => ({ key: t.key, path: t.path, name: t.name })),
        primaryKey: pKey ?? primaryKeyRef.current,
        splitMode: sMode ?? splitModeRef.current,
        secondaryKey: sKey ?? secondaryKeyRef.current,
        savedAt: Date.now(),
      };
      localStorage.setItem(MD_LAST_SESSION_KEY, JSON.stringify(payload));
      setSessionVersion((v) => v + 1);
    } catch {}
  }, []);

  // Save session whenever tabs/active/split changes (only when non-empty)
  useEffect(() => {
    if (openTabs.length > 0) {
      saveSessionSnapshot(openTabs, primaryKey, splitMode, secondaryKey);
    }
  }, [openTabs, primaryKey, splitMode, secondaryKey, saveSessionSnapshot]);

  // Save session on window close
  useEffect(() => {
    const onBeforeUnload = () => {
      saveSessionSnapshot();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [saveSessionSnapshot]);

  // 현재 활성 탭의 파일 형식(md / txt)에 맞는 전용 윈도우 앱 아이콘 적용
  useEffect(() => {
    const activeTab = openTabs.find((t) => t.key === primaryKey);
    const nameOrPath = activeTab?.path || activeTab?.name || initialFilePath || '';
    const kind = getMhzipyFileIconKind(nameOrPath) === 'txt' ? 'txt' : 'md';
    invoke('set_window_icon_by_kind', { kind }).catch(() => {});
  }, [openTabs, primaryKey, initialFilePath]);

  // Upsert a file into openTabs and switch primary pane to it
  const openOrFocusFile = useCallback((filePath: string, fileName?: string) => {
    if (!filePath) return;
    const key = normalizeTabKey(filePath);
    const name = getFileName(filePath, fileName);

    setOpenTabs((prev) => {
      if (prev.some((t) => t.key === key)) {
        return prev.map((t) => (t.key === key ? { ...t, path: filePath, name } : t));
      }
      return [...prev, { key, path: filePath, name }];
    });
    setPrimaryKey(key);
  }, []);

  const openFilesFromPaths = useCallback((paths: string[]) => {
    const valid = paths.filter((p) => typeof p === 'string' && isSupportedMarkdownOrTextPath(p));
    if (valid.length === 0) return;

    setOpenTabs((prev) => {
      const next = [...prev];
      for (const p of valid) {
        const key = normalizeTabKey(p);
        const name = getFileName(p);
        if (!next.some((t) => t.key === key)) {
          next.push({ key, path: p, name });
        }
      }
      return next;
    });
    setPrimaryKey(normalizeTabKey(valid[0]));
  }, []);

  // Listen to Rust/App 'mhz-md-open-file' events to open additional files in this same window
  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    listen<{ path: string; name?: string }>('mhz-md-open-file', (event) => {
      const payload = event.payload;
      if (payload?.path) {
        openOrFocusFile(payload.path, payload.name);
      }
    }).then((fn) => {
      unlisten = fn;
    }).catch((err) => {
      console.warn('Failed to listen mhz-md-open-file:', err);
    });

    return () => {
      if (unlisten) unlisten();
    };
  }, [openOrFocusFile]);

  // Native OS Drag & Drop (.md / .txt / .log) from Windows Explorer or MHZipy
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    (async () => {
      try {
        const webviewWin = getCurrentWebviewWindow();
        unlisten = await webviewWin.onDragDropEvent((event) => {
          const payload = event.payload;
          if (!payload) return;
          if (payload.type === 'enter' || payload.type === 'over') {
            setExternalDropActive(true);
          } else if (payload.type === 'leave') {
            setExternalDropActive(false);
          } else if (payload.type === 'drop') {
            setExternalDropActive(false);
            if (Array.isArray(payload.paths) && payload.paths.length > 0) {
              openFilesFromPaths(payload.paths);
            }
          }
        });
      } catch (err) {
        console.warn('Failed to attach MD editor drag-drop listener:', err);
      }
    })();
    return () => {
      if (unlisten) unlisten();
    };
  }, [openFilesFromPaths]);

  const handleSplitModeChange = useCallback((mode: MdSplitMode) => {
    setSplitMode(mode);
    if (mode === 'none') {
      setSecondaryKey('');
      setIsSyncEnabled(false);
      setFullscreenPane(null);
      return;
    }
    setSecondaryKey((prevSec) => {
      if (prevSec && openTabs.some((t) => t.key === prevSec)) return prevSec;
      const other = openTabs.find((t) => t.key !== primaryKey);
      return other ? other.key : primaryKey;
    });
  }, [openTabs, primaryKey]);

  const handleCloseTab = useCallback((tabKey: string) => {
    const currentTabs = openTabsRef.current;
    const idx = currentTabs.findIndex((t) => t.key === tabKey);
    if (idx === -1) return;

    const removedTab = currentTabs[idx];
    // Preserve last valid session before closing (especially if closing the last tab)
    saveSessionSnapshot(currentTabs, primaryKeyRef.current, splitModeRef.current, secondaryKeyRef.current);

    if (removedTab?.path) {
      invoke('unregister_md_tab_path', { filePath: removedTab.path }).catch(() => {});
      setClosedTabsStack((prevClosed) => {
        const filtered = prevClosed.filter((t) => t.key !== removedTab.key);
        const updated = [...filtered, removedTab].slice(-20);
        try {
          localStorage.setItem(MD_CLOSED_TABS_KEY, JSON.stringify(updated));
        } catch {}
        return updated;
      });
    }

    const remaining = currentTabs.filter((t) => t.key !== tabKey);
    setOpenTabs(remaining);

    if (remaining.length === 0) {
      setPrimaryKey('');
      setSecondaryKey('');
      setSplitMode('none');
      setFullscreenPane(null);
      return;
    }

    const nextPrimary =
      primaryKeyRef.current === tabKey
        ? remaining[Math.min(idx, remaining.length - 1)].key
        : primaryKeyRef.current;
    setPrimaryKey(nextPrimary);

    if (splitModeRef.current !== 'none') {
      if (remaining.length < 2) {
        setSplitMode('none');
        setSecondaryKey('');
      } else if (secondaryKeyRef.current === tabKey) {
        const nextSec = remaining.find((t) => t.key !== nextPrimary) || remaining[0];
        setSecondaryKey(nextSec.key);
      }
    }
  }, [saveSessionSnapshot]);

  const restorableSessionTabs = useMemo(() => {
    void sessionVersion;
    const session = loadSavedMdSession();
    if (!session) return [];
    const openSet = new Set(openTabs.map((t) => t.key));
    return session.tabs.filter((t) => t && t.path && !openSet.has(normalizeTabKey(t.path)));
  }, [openTabs, sessionVersion]);

  const reopenableClosedTab = useMemo(() => {
    const openSet = new Set(openTabs.map((t) => t.key));
    for (let i = closedTabsStack.length - 1; i >= 0; i--) {
      const t = closedTabsStack[i];
      if (t && t.path && !openSet.has(normalizeTabKey(t.path))) {
        return t;
      }
    }
    return null;
  }, [closedTabsStack, openTabs]);

  const handleRestoreSession = useCallback(() => {
    const session = loadSavedMdSession();
    if (!session || session.tabs.length === 0) return;

    const merged = [...openTabsRef.current];
    for (const t of session.tabs) {
      if (!t?.path) continue;
      const key = normalizeTabKey(t.path);
      if (!merged.some((x) => x.key === key)) {
        merged.push({ key, path: t.path, name: t.name || getFileName(t.path) });
      }
    }
    if (merged.length === 0) return;

    setOpenTabs(merged);
    const targetPrimary = merged.find((t) => t.key === session.primaryKey) || merged[0];
    setPrimaryKey(targetPrimary.key);

    if ((session.splitMode === 'vertical' || session.splitMode === 'horizontal') && merged.length >= 2) {
      setSplitMode(session.splitMode);
      const targetSec =
        merged.find((t) => t.key === session.secondaryKey) ||
        merged.find((t) => t.key !== targetPrimary.key) ||
        merged[0];
      setSecondaryKey(targetSec.key);
    }
  }, []);

  const handleReopenClosedTab = useCallback(() => {
    const openSet = new Set(openTabsRef.current.map((t) => t.key));
    const stackCopy = [...closedTabsStack];
    while (stackCopy.length > 0) {
      const popped = stackCopy.pop()!;
      if (popped && popped.path && !openSet.has(normalizeTabKey(popped.path))) {
        setClosedTabsStack(stackCopy);
        try {
          localStorage.setItem(MD_CLOSED_TABS_KEY, JSON.stringify(stackCopy));
        } catch {}
        openOrFocusFile(popped.path, popped.name);
        return;
      }
    }
    setClosedTabsStack([]);
    try {
      localStorage.setItem(MD_CLOSED_TABS_KEY, JSON.stringify([]));
    } catch {}
    handleRestoreSession();
  }, [closedTabsStack, openOrFocusFile, handleRestoreSession]);

  const handlePickOpenFiles = useCallback(async () => {
    try {
      const selected = await open({
        multiple: true,
        filters: [
          {
            name: 'Markdown & Text Documents',
            extensions: ['md', 'markdown', 'mdown', 'mkdn', 'mdx', 'txt', 'text', 'log'],
          },
        ],
      });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      openFilesFromPaths(paths);
    } catch (err) {
      console.warn('Failed to open file dialog:', err);
    }
  }, [openFilesFromPaths]);

  // Global Ctrl+W (Close active tab or empty window) & Ctrl+Shift+T (Reopen closed / Restore session)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'w') {
        e.preventDefault();
        e.stopPropagation();
        if (openTabsRef.current.length > 0 && primaryKeyRef.current) {
          handleCloseTab(primaryKeyRef.current);
        } else {
          invoke('close_window').catch(() => getCurrentWindow().close());
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        e.stopPropagation();
        handleReopenClosedTab();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleCloseTab, handleReopenClosedTab]);

  const handleDetachTab = useCallback(async (targetPath: string, targetName: string) => {
    if (!targetPath) return;
    const key = normalizeTabKey(targetPath);
    await openMarkdownInWindow({ path: targetPath, name: targetName }, { forceNewWindow: true });
    if (openTabs.length > 1) {
      handleCloseTab(key);
    }
  }, [openTabs.length, handleCloseTab]);

  const handleFileRenamed = useCallback((oldPath: string, newPath: string) => {
    const oldKey = normalizeTabKey(oldPath);
    const newKey = normalizeTabKey(newPath);
    const newName = getFileName(newPath);
    setOpenTabs((prev) =>
      prev.map((t) => (t.key === oldKey ? { key: newKey, path: newPath, name: newName } : t))
    );
    setPrimaryKey((prev) => (prev === oldKey ? newKey : prev));
    setSecondaryKey((prev) => (prev === oldKey ? newKey : prev));
  }, []);

  // Split resizer mouse drag
  useEffect(() => {
    if (!isResizingSplit) return;
    const onMove = (e: MouseEvent) => {
      const el = hostRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (splitMode === 'vertical' && rect.width > 0) {
        setSplitRatio(Math.max(0.22, Math.min(0.78, (e.clientX - rect.left) / rect.width)));
      } else if (splitMode === 'horizontal' && rect.height > 0) {
        setSplitRatio(Math.max(0.22, Math.min(0.78, (e.clientY - rect.top) / rect.height)));
      }
    };
    const onUp = () => setIsResizingSplit(false);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [isResizingSplit, splitMode]);

  // Drag & Drop between panes
  const handlePaneDragOver = (pane: 'primary' | 'secondary') => (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('application/x-mhzipy-md-tab')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropTarget !== pane) setDropTarget(pane);
  };

  const handlePaneDragLeave = (e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDropTarget(null);
    }
  };

  const handlePaneDrop = (targetPane: 'primary' | 'secondary') => (e: React.DragEvent) => {
    setDropTarget(null);
    const raw = e.dataTransfer.getData('application/x-mhzipy-md-tab');
    if (!raw) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      const data = JSON.parse(raw) as { key: string; path: string; name: string; source: string };
      if (!data?.key) return;
      if (targetPane === 'secondary') {
        if (data.source === 'primary' && secondaryKey && secondaryKey !== data.key) {
          const oldSec = secondaryKey;
          setSecondaryKey(data.key);
          setPrimaryKey(oldSec);
        } else {
          setSecondaryKey(data.key);
        }
      } else {
        if (data.source === 'secondary' && primaryKey && primaryKey !== data.key) {
          const oldPri = primaryKey;
          setPrimaryKey(data.key);
          setSecondaryKey(oldPri);
        } else {
          setPrimaryKey(data.key);
        }
      }
    } catch {
      // ignore invalid drag payload
    }
  };

  // Empty Markdown Editor Drop Zone when no files are open
  if (openTabs.length === 0) {
    const handleMin = () => invoke('minimize_window').catch(() => getCurrentWindow().minimize());
    const handleMax = async () => {
      try {
        setIsEmptyMaximized(await invoke<boolean>('toggle_maximize'));
      } catch {
        const w = getCurrentWindow();
        await w.toggleMaximize();
        setIsEmptyMaximized(await w.isMaximized());
      }
    };
    const handleClose = () => invoke('close_window').catch(() => getCurrentWindow().close());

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
          userSelect: 'none',
          overflow: 'hidden',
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
          onDoubleClick={handleMax}
          style={{
            height: '40px',
            backgroundColor: '#111827',
            borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
            display: 'flex',
            alignItems: 'center',
            padding: '0 8px 0 12px',
            gap: '8px',
            flexShrink: 0,
          }}
        >
          <img
            src={MHZIPY_FILE_ICONS.md}
            alt="MD"
            width={18}
            height={18}
            style={{ flexShrink: 0, objectFit: 'contain', pointerEvents: 'none' }}
          />
          <span style={{ fontWeight: 600, fontSize: '13px', color: '#f8fafc', pointerEvents: 'none' }}>
            MHFiles Markdown Editor
          </span>
          <div style={{ flex: 1 }} />
          <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
            <button
              type="button"
              onClick={handleMin}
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
              onClick={handleMax}
              title={isEmptyMaximized ? 'Restore Down' : 'Maximize'}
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
              {isEmptyMaximized ? <Copy size={12} style={{ transform: 'rotate(180deg)' }} /> : <Square size={12} />}
            </button>
            <button
              type="button"
              onClick={handleClose}
              title="Close"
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

        {/* Centered Drop Zone */}
        <div
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '28px',
          }}
        >
          <div
            style={{
              width: '100%',
              maxWidth: '520px',
              padding: '36px 28px',
              borderRadius: '16px',
              border: externalDropActive
                ? '2px dashed #38bdf8'
                : '2px dashed rgba(148, 163, 184, 0.35)',
              backgroundColor: externalDropActive
                ? 'rgba(56, 189, 248, 0.12)'
                : 'rgba(15, 23, 42, 0.6)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              textAlign: 'center',
              gap: '12px',
              transition: 'border-color 0.18s ease, background-color 0.18s ease, transform 0.18s ease',
              transform: externalDropActive ? 'scale(1.01)' : 'none',
            }}
          >
            <img src={MHZIPY_FILE_ICONS.md} alt="Markdown" width={54} height={54} style={{ objectFit: 'contain' }} />
            <div style={{ fontSize: '18px', fontWeight: 700, color: '#f1f5f9' }}>
              Drop Markdown or Text files here
            </div>
            <div style={{ fontSize: '13px', color: '#94a3b8', lineHeight: 1.5 }}>
              Drag &amp; drop one or more .md / .txt / .log files from Explorer or MHFiles
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '10px', marginTop: '8px' }}>
              <button
                type="button"
                onClick={handlePickOpenFiles}
                style={{
                  padding: '9px 16px',
                  borderRadius: '8px',
                  fontSize: '13px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  backgroundColor: '#2563eb',
                  border: '1px solid #3b82f6',
                  color: '#ffffff',
                }}
              >
                📂 Open File...
              </button>
              {restorableSessionTabs.length > 0 && (
                <button
                  type="button"
                  onClick={handleRestoreSession}
                  style={{
                    padding: '9px 16px',
                    borderRadius: '8px',
                    fontSize: '13px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    backgroundColor: 'rgba(56, 189, 248, 0.14)',
                    border: '1px solid rgba(56, 189, 248, 0.45)',
                    color: '#7dd3fc',
                  }}
                >
                  ↺ Restore Last Session ({restorableSessionTabs.length})
                </button>
              )}
              {reopenableClosedTab && (
                <button
                  type="button"
                  onClick={handleReopenClosedTab}
                  title={reopenableClosedTab.path}
                  style={{
                    padding: '9px 16px',
                    borderRadius: '8px',
                    fontSize: '13px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    backgroundColor: 'rgba(255, 255, 255, 0.06)',
                    border: '1px solid rgba(255, 255, 255, 0.14)',
                    color: '#cbd5e1',
                  }}
                >
                  ↺ Reopen: {reopenableClosedTab.name}
                </button>
              )}
            </div>

            {restorableSessionTabs.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '6px', marginTop: '4px' }}>
                {restorableSessionTabs.slice(0, 6).map((t) => (
                  <span
                    key={t.key}
                    title={t.path}
                    style={{
                      fontSize: '11px',
                      color: '#cbd5e1',
                      backgroundColor: 'rgba(255, 255, 255, 0.07)',
                      border: '1px solid rgba(255, 255, 255, 0.1)',
                      borderRadius: '999px',
                      padding: '3px 9px',
                      maxWidth: '210px',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {t.name}
                  </span>
                ))}
                {restorableSessionTabs.length > 6 && (
                  <span
                    style={{
                      fontSize: '11px',
                      color: '#94a3b8',
                      backgroundColor: 'rgba(255, 255, 255, 0.05)',
                      borderRadius: '999px',
                      padding: '3px 9px',
                    }}
                  >
                    +{restorableSessionTabs.length - 6} more
                  </span>
                )}
              </div>
            )}

            <div style={{ marginTop: '10px', display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '14px', fontSize: '11.5px', color: '#64748b' }}>
              <span><strong style={{ color: '#cbd5e1' }}>Ctrl+W</strong> Close current file</span>
              <span><strong style={{ color: '#cbd5e1' }}>Ctrl+Shift+T</strong> Reopen / Restore</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const primaryTab = openTabs.find((t) => t.key === primaryKey) || openTabs[0] || null;
  const secondaryTab = openTabs.find((t) => t.key === secondaryKey) || primaryTab;

  const isSplit = splitMode !== 'none';
  const pct = Math.round(splitRatio * 100);

  return (
    <div
      ref={hostRef}
      className={`mhz-md-host ${splitMode === 'vertical' ? 'split-vertical' : splitMode === 'horizontal' ? 'split-horizontal' : ''}`}
      style={{ position: 'relative' }}
    >
      {externalDropActive && (
        <div
          style={{
            position: 'fixed',
            inset: '40px 0 0 0',
            zIndex: 4500,
            backgroundColor: 'rgba(15, 23, 42, 0.72)',
            backdropFilter: 'blur(4px)',
            border: '2px dashed #38bdf8',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
          }}
        >
          <div
            style={{
              padding: '14px 24px',
              borderRadius: '12px',
              backgroundColor: 'rgba(30, 41, 59, 0.95)',
              border: '1px solid rgba(56, 189, 248, 0.5)',
              color: '#e0f2fe',
              fontSize: '15px',
              fontWeight: 600,
            }}
          >
            📄 Drop Markdown / Text file(s) here to open
          </div>
        </div>
      )}

      <div
        className="mhz-md-pane"
        style={
          fullscreenPane === 'secondary'
            ? { display: 'none' }
            : fullscreenPane === 'primary' || !isSplit
              ? { flex: '1 1 100%' }
              : { flex: `0 0 ${pct}%` }
        }
        onDragOver={handlePaneDragOver('primary')}
        onDragLeave={handlePaneDragLeave}
        onDrop={handlePaneDrop('primary')}
      >
        {dropTarget === 'primary' && (
          <div className="mhz-md-pane-drop-overlay">
            <div className="mhz-md-pane-drop-badge">Drop file here to view in Primary Pane</div>
          </div>
        )}
        <MarkdownEditor
          key={primaryTab ? primaryTab.key : 'empty-primary'}
          initialFilePath={primaryTab?.path || ''}
          openTabs={openTabs}
          paneRole={isSplit ? 'primary' : 'single'}
          splitMode={splitMode}
          showWindowControls={splitMode !== 'vertical' || fullscreenPane === 'primary'}
          showSplitControl={true}
          onFullscreenChange={(isFs) => {
            setFullscreenPane((prev) => (isFs ? 'primary' : prev === 'primary' ? null : prev));
          }}
          isSyncEnabled={isSyncEnabled}
          onToggleSync={(initZoom?: number, initRatioY?: number, initRatioX?: number) => {
            setIsSyncEnabled((prev) => {
              const next = !prev;
              if (next) {
                if (typeof initZoom === 'number') {
                  setSyncZoomSignal((s) => ({ zoom: initZoom, source: 'primary', seq: (s?.seq || 0) + 1 }));
                }
                if (typeof initRatioY === 'number' && typeof initRatioX === 'number') {
                  setSyncScrollSignal((s) => ({ ratioY: initRatioY, ratioX: initRatioX, source: 'primary', seq: (s?.seq || 0) + 1 }));
                }
              }
              return next;
            });
          }}
          externalSyncZoom={isSyncEnabled && syncZoomSignal && syncZoomSignal.source !== 'primary' ? syncZoomSignal : null}
          externalSyncScroll={isSyncEnabled && syncScrollSignal && syncScrollSignal.source !== 'primary' ? syncScrollSignal : null}
          onSyncZoomChange={(zoom) => {
            setSyncZoomSignal((prev) => ({ zoom, source: 'primary', seq: (prev?.seq || 0) + 1 }));
          }}
          onSyncScrollChange={(ratioY, ratioX) => {
            setSyncScrollSignal((prev) => ({ ratioY, ratioX, source: 'primary', seq: (prev?.seq || 0) + 1 }));
          }}
          onSelectTab={(p, n) => openOrFocusFile(p, n)}
          onCloseTab={handleCloseTab}
          onDetachTab={handleDetachTab}
          onSplitModeChange={handleSplitModeChange}
          onFileRenamed={handleFileRenamed}
          canReopenClosed={Boolean(reopenableClosedTab)}
          restorableSessionCount={restorableSessionTabs.length}
          onReopenClosed={handleReopenClosedTab}
          onRestoreSession={handleRestoreSession}
          onOpenFileDialog={handlePickOpenFiles}
        />
      </div>

      {isSplit && (
        <>
          <div
            className={`mhz-md-split-resizer ${isResizingSplit ? 'active' : ''}`}
            style={fullscreenPane ? { display: 'none' } : undefined}
            onMouseDown={(e) => {
              e.preventDefault();
              setIsResizingSplit(true);
            }}
            title="Drag to resize split panes"
          />
          <div
            className="mhz-md-pane"
            style={
              fullscreenPane === 'primary'
                ? { display: 'none' }
                : { flex: '1 1 0%' }
            }
            onDragOver={handlePaneDragOver('secondary')}
            onDragLeave={handlePaneDragLeave}
            onDrop={handlePaneDrop('secondary')}
          >
            {dropTarget === 'secondary' && (
              <div className="mhz-md-pane-drop-overlay">
                <div className="mhz-md-pane-drop-badge">Drop file here to view in Secondary Pane</div>
              </div>
            )}
            <MarkdownEditor
              key={secondaryTab ? `sec_${secondaryTab.key}` : 'empty-secondary'}
              initialFilePath={secondaryTab?.path || ''}
              openTabs={openTabs}
              paneRole="secondary"
              splitMode={splitMode}
              showWindowControls={splitMode === 'vertical' || fullscreenPane === 'secondary'}
              showSplitControl={false}
              onFullscreenChange={(isFs) => {
                setFullscreenPane((prev) => (isFs ? 'secondary' : prev === 'secondary' ? null : prev));
              }}
              isSyncEnabled={isSyncEnabled}
              externalSyncZoom={isSyncEnabled && syncZoomSignal && syncZoomSignal.source !== 'secondary' ? syncZoomSignal : null}
              externalSyncScroll={isSyncEnabled && syncScrollSignal && syncScrollSignal.source !== 'secondary' ? syncScrollSignal : null}
              onSyncZoomChange={(zoom) => {
                setSyncZoomSignal((prev) => ({ zoom, source: 'secondary', seq: (prev?.seq || 0) + 1 }));
              }}
              onSyncScrollChange={(ratioY, ratioX) => {
                setSyncScrollSignal((prev) => ({ ratioY, ratioX, source: 'secondary', seq: (prev?.seq || 0) + 1 }));
              }}
              onSelectTab={(p) => setSecondaryKey(normalizeTabKey(p))}
              onCloseTab={handleCloseTab}
              onDetachTab={handleDetachTab}
              onSplitModeChange={handleSplitModeChange}
              onFileRenamed={handleFileRenamed}
              canReopenClosed={Boolean(reopenableClosedTab)}
              restorableSessionCount={restorableSessionTabs.length}
              onReopenClosed={handleReopenClosedTab}
              onRestoreSession={handleRestoreSession}
              onOpenFileDialog={handlePickOpenFiles}
            />
          </div>
        </>
      )}
    </div>
  );
};

export default MarkdownEditorHost;
