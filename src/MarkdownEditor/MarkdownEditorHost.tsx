import React, { useCallback, useEffect, useRef, useState } from 'react';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { MarkdownEditor } from './MarkdownEditor';
import { openMarkdownInWindow } from './openMarkdownInWindow';
import './MarkdownEditor.css';

export interface MdOpenTab {
  key: string;
  path: string;
  name: string;
}

export type MdSplitMode = 'none' | 'vertical' | 'horizontal';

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

interface MarkdownEditorHostProps {
  initialFilePath?: string;
}

export const MarkdownEditorHost: React.FC<MarkdownEditorHostProps> = ({ initialFilePath }) => {
  const [openTabs, setOpenTabs] = useState<MdOpenTab[]>(() => {
    const p = initialFilePath || '';
    if (!p) return [];
    return [{ key: normalizeTabKey(p), path: p, name: getFileName(p) }];
  });

  const [primaryKey, setPrimaryKey] = useState<string>(() =>
    initialFilePath ? normalizeTabKey(initialFilePath) : ''
  );
  const [secondaryKey, setSecondaryKey] = useState<string>('');
  const [splitMode, setSplitMode] = useState<MdSplitMode>('none');
  const [splitRatio, setSplitRatio] = useState<number>(0.5);
  const [isResizingSplit, setIsResizingSplit] = useState(false);
  const [dropTarget, setDropTarget] = useState<'primary' | 'secondary' | null>(null);
  const [isSyncEnabled, setIsSyncEnabled] = useState<boolean>(false);
  const [fullscreenPane, setFullscreenPane] = useState<'primary' | 'secondary' | null>(null);
  const [syncZoomSignal, setSyncZoomSignal] = useState<{ zoom: number; source: 'primary' | 'secondary'; seq: number } | null>(null);
  const [syncScrollSignal, setSyncScrollSignal] = useState<{ ratioY: number; ratioX: number; source: 'primary' | 'secondary'; seq: number } | null>(null);

  const hostRef = useRef<HTMLDivElement | null>(null);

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
    setOpenTabs((prev) => {
      const idx = prev.findIndex((t) => t.key === tabKey);
      if (idx === -1) return prev;
      const remaining = prev.filter((t) => t.key !== tabKey);
      if (remaining.length === 0) {
        setPrimaryKey('');
        setSecondaryKey('');
        setSplitMode('none');
        return [];
      }

      const nextPrimary =
        primaryKey === tabKey
          ? remaining[Math.min(idx, remaining.length - 1)].key
          : primaryKey;
      setPrimaryKey(nextPrimary);

      if (splitMode !== 'none') {
        if (remaining.length < 2) {
          setSplitMode('none');
          setSecondaryKey('');
        } else if (secondaryKey === tabKey) {
          const nextSec = remaining.find((t) => t.key !== nextPrimary) || remaining[0];
          setSecondaryKey(nextSec.key);
        }
      }
      return remaining;
    });
  }, [primaryKey, secondaryKey, splitMode]);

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

  const primaryTab = openTabs.find((t) => t.key === primaryKey) || openTabs[0] || null;
  const secondaryTab = openTabs.find((t) => t.key === secondaryKey) || primaryTab;

  const isSplit = splitMode !== 'none';
  const pct = Math.round(splitRatio * 100);

  return (
    <div
      ref={hostRef}
      className={`mhz-md-host ${splitMode === 'vertical' ? 'split-vertical' : splitMode === 'horizontal' ? 'split-horizontal' : ''}`}
    >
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
          initialFilePath={primaryTab?.path || initialFilePath || ''}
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
            />
          </div>
        </>
      )}
    </div>
  );
};

export default MarkdownEditorHost;
