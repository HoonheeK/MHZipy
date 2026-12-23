import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { DEFAULT_MFT_EXCLUDE_PATTERNS } from '../Menu/PreferenceDialog';
import './MftChangeMonitorModal.css';

export interface MftSnapshotMeta {
  id: string;
  name: string;
  kind: 'search' | 'folder' | 'drive';
  createdAt: string;
  entryCount: number;
  query: string;
  folders: string[];
  driveLetter: string;
  fileName: string;
  fileSizeBytes: number;
}

export interface SearchSnapshotItem {
  path: string;
  isDir: boolean;
  size: number;
  modified: number;
}

export interface DiffChangeItem {
  kind: 'added' | 'removed' | 'renamed' | 'modified';
  path: string;
  oldPath?: string;
  isDir: boolean;
  oldSize?: number;
  newSize?: number;
}

export interface DiffFolderSummary {
  folder: string;
  added: number;
  removed: number;
  renamed: number;
  modified: number;
  total: number;
}

export interface MftDiffReport {
  snapshotId: string;
  snapshotName: string;
  snapshotKind: string;
  snapshotCreatedAt: string;
  comparedAt: string;
  addedCount: number;
  removedCount: number;
  renamedCount: number;
  modifiedCount: number;
  filteredNoiseCount: number;
  truncated: boolean;
  elapsedMs: number;
  folderSummaries: DiffFolderSummary[];
  items: DiffChangeItem[];
}

interface MftChangeMonitorModalProps {
  isOpen: boolean;
  onClose: () => void;
  mode: 'search' | 'drive' | 'both';
  excludePatterns?: string[];
  mftIndexEnabled: boolean;
  currentSearchQuery: string;
  currentSearchFolders: string[];
  currentSearchItems: SearchSnapshotItem[];
  onNavigateToFolder?: (folderPath: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function parentFolderOf(p: string): string {
  const idx = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  if (idx <= 2) return p;
  return p.slice(0, idx);
}

export const MftChangeMonitorModal: React.FC<MftChangeMonitorModalProps> = ({
  isOpen,
  onClose,
  mode,
  excludePatterns,
  mftIndexEnabled,
  currentSearchQuery,
  currentSearchFolders,
  currentSearchItems,
  onNavigateToFolder,
}) => {
  const [activeTab, setActiveTab] = useState<'search' | 'drive'>(() =>
    mode === 'drive' ? 'drive' : 'search'
  );
  const [snapshots, setSnapshots] = useState<MftSnapshotMeta[]>([]);
  const [snapName, setSnapName] = useState<string>('');
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [report, setReport] = useState<MftDiffReport | null>(null);
  const [reportView, setReportView] = useState<'folders' | 'details'>('folders');
  const [kindFilter, setKindFilter] = useState<'all' | 'added' | 'removed' | 'renamed' | 'modified'>('all');
  const [textFilter, setTextFilter] = useState<string>('');
  const [useNoiseFilter, setUseNoiseFilter] = useState<boolean>(true);

  const effectiveExcludes = useMemo(
    () =>
      useNoiseFilter
        ? excludePatterns && excludePatterns.length > 0
          ? excludePatterns
          : DEFAULT_MFT_EXCLUDE_PATTERNS
        : [],
    [useNoiseFilter, excludePatterns]
  );

  useEffect(() => {
    if (mode === 'search') setActiveTab('search');
    else if (mode === 'drive') setActiveTab('drive');
  }, [mode]);

  const loadSnapshots = useCallback(async () => {
    try {
      const list = await invoke<MftSnapshotMeta[]>('mft_list_snapshots');
      setSnapshots(list);
    } catch (err) {
      setErrorMsg(String(err));
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      setErrorMsg(null);
      setStatusMsg(null);
      void loadSnapshots();
    }
  }, [isOpen, loadSnapshots]);

  const visibleSnapshots = useMemo(
    () =>
      snapshots.filter((s) =>
        activeTab === 'search' ? s.kind === 'search' || s.kind === 'folder' : s.kind === 'drive'
      ),
    [snapshots, activeTab]
  );

  const handlePickAndSaveFolderSnapshot = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: 'Select Folder to Snapshot',
      });
      if (!selected || typeof selected !== 'string') return;
      setBusyMsg(`Scanning folder "${selected}"...`);
      const created = await invoke<MftSnapshotMeta>('mft_save_folder_snapshot', {
        name: snapName.trim(),
        folderPath: selected,
        excludePatterns: effectiveExcludes,
      });
      setSnapName('');
      setStatusMsg(
        `Saved "${created.name}" (${created.entryCount.toLocaleString()} items, ${formatBytes(created.fileSizeBytes)})`
      );
      await loadSnapshots();
    } catch (err) {
      setErrorMsg(String(err));
    } finally {
      setBusyMsg(null);
    }
  };

  const handleSaveSnapshot = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    if (activeTab === 'search') {
      if (currentSearchItems.length === 0) {
        setErrorMsg('No current search results to snapshot. Run a search first.');
        return;
      }
      setBusyMsg('Saving search snapshot...');
      try {
        const defaultName =
          snapName.trim() ||
          (currentSearchQuery ? `Search: ${currentSearchQuery}` : 'Search Snapshot');
        const created = await invoke<MftSnapshotMeta>('mft_save_search_snapshot', {
          name: defaultName,
          query: currentSearchQuery,
          folders: currentSearchFolders,
          items: currentSearchItems,
        });
        setSnapName('');
        setStatusMsg(`Saved "${created.name}" (${created.entryCount.toLocaleString()} items)`);
        await loadSnapshots();
      } catch (err) {
        setErrorMsg(String(err));
      } finally {
        setBusyMsg(null);
      }
    } else {
      if (!mftIndexEnabled) {
        setErrorMsg('MFT Index is disabled in Preferences. Enable MFT Index to capture full drive snapshots.');
        return;
      }
      setBusyMsg('Capturing full drive MFT snapshot...');
      try {
        const created = await invoke<MftSnapshotMeta>('mft_save_drive_snapshot', {
          name: snapName.trim(),
        });
        setSnapName('');
        setStatusMsg(
          `Saved "${created.name}" (${created.entryCount.toLocaleString()} entries, ${formatBytes(created.fileSizeBytes)})`
        );
        await loadSnapshots();
      } catch (err) {
        setErrorMsg(String(err));
      } finally {
        setBusyMsg(null);
      }
    }
  };

  const handleCompareSnapshot = async (snap: MftSnapshotMeta) => {
    setErrorMsg(null);
    setStatusMsg(null);
    setBusyMsg(`Comparing against "${snap.name}"...`);
    try {
      if (snap.kind === 'folder') {
        const res = await invoke<MftDiffReport>('mft_diff_folder_snapshot', {
          snapshotId: snap.id,
          excludePatterns: effectiveExcludes,
          maxItems: 10000,
        });
        setReport(res);
      } else if (snap.kind === 'search') {
        const res = await invoke<MftDiffReport>('mft_diff_search_snapshot', {
          snapshotId: snap.id,
          currentItems: currentSearchItems,
          excludePatterns: effectiveExcludes,
          maxItems: 10000,
        });
        setReport(res);
      } else {
        const res = await invoke<MftDiffReport>('mft_diff_drive_snapshot', {
          snapshotId: snap.id,
          excludePatterns: effectiveExcludes,
          maxItems: 10000,
        });
        setReport(res);
      }
      setKindFilter('all');
      setTextFilter('');
    } catch (err) {
      setErrorMsg(String(err));
    } finally {
      setBusyMsg(null);
    }
  };

  const handleDeleteSnapshot = async (id: string) => {
    setErrorMsg(null);
    try {
      await invoke('mft_delete_snapshot', { snapshotId: id });
      if (report?.snapshotId === id) setReport(null);
      await loadSnapshots();
    } catch (err) {
      setErrorMsg(String(err));
    }
  };

  const handleExport = async (format: 'md' | 'csv') => {
    if (!report) return;
    try {
      const ext = format === 'csv' ? 'csv' : 'md';
      const chosen = await save({
        defaultPath: `mft_diff_${report.snapshotId}.${ext}`,
        filters: [
          {
            name: format === 'csv' ? 'CSV Report' : 'Markdown Report',
            extensions: [ext],
          },
        ],
      });
      if (!chosen) return;
      await invoke('mft_export_diff_report', {
        targetPath: chosen,
        format,
        report,
      });
      setStatusMsg(`Exported report to ${chosen}`);
    } catch (err) {
      setErrorMsg(String(err));
    }
  };

  const filteredItems = useMemo(() => {
    if (!report) return [];
    const q = textFilter.trim().toLowerCase();
    return report.items.filter((it) => {
      if (kindFilter !== 'all' && it.kind !== kindFilter) return false;
      if (q) {
        const matchPath = it.path.toLowerCase().includes(q);
        const matchOld = it.oldPath ? it.oldPath.toLowerCase().includes(q) : false;
        if (!matchPath && !matchOld) return false;
      }
      return true;
    });
  }, [report, kindFilter, textFilter]);

  if (!isOpen) return null;

  return (
    <div className="mft-cm-backdrop" onMouseDown={onClose}>
      <div className="mft-cm-modal" onMouseDown={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="mft-cm-header">
          <div className="mft-cm-title-wrap">
            <span className="mft-cm-title">MFT Change Monitor</span>
            <span className="mft-cm-subtitle">
              Snapshot &amp; Diff ({mode === 'both' ? 'Search + Full Drive' : mode === 'search' ? 'Search / Folder' : 'Full Drive'})
            </span>
          </div>
          <div className="mft-cm-header-actions">
            <label className="mft-cm-noise-toggle" title="Exclude Windows/Temp/Cache/node_modules noise">
              <input
                type="checkbox"
                checked={useNoiseFilter}
                onChange={(e) => setUseNoiseFilter(e.target.checked)}
              />
              <span>Noise Filter ({effectiveExcludes.length})</span>
            </label>
            <button type="button" className="mft-cm-close-btn" onClick={onClose}>
              ✕
            </button>
          </div>
        </div>

        {/* Mode Tabs (when both modes are enabled) */}
        {mode === 'both' && (
          <div className="mft-cm-tabs">
            <button
              type="button"
              className={`mft-cm-tab ${activeTab === 'search' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('search');
                setReport(null);
              }}
            >
              1. Search / Folder Snapshot Diff
            </button>
            <button
              type="button"
              className={`mft-cm-tab ${activeTab === 'drive' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('drive');
                setReport(null);
              }}
            >
              2. Full Drive MFT Diff
            </button>
          </div>
        )}

        {(errorMsg || statusMsg || busyMsg) && (
          <div className={`mft-cm-banner ${errorMsg ? 'error' : busyMsg ? 'busy' : 'ok'}`}>
            {errorMsg || busyMsg || statusMsg}
          </div>
        )}

        <div className="mft-cm-body">
          {/* Left Pane: Snapshot Management */}
          <div className="mft-cm-left">
            <div className="mft-cm-save-box">
              <input
                type="text"
                className="mft-cm-input"
                value={snapName}
                onChange={(e) => setSnapName(e.target.value)}
                placeholder={
                  activeTab === 'search'
                    ? 'Snapshot name (optional)...'
                    : 'Drive snapshot name (optional)...'
                }
              />
              {activeTab === 'search' && (
                <button
                  type="button"
                  className="mft-cm-folder-btn"
                  disabled={Boolean(busyMsg)}
                  onClick={() => void handlePickAndSaveFolderSnapshot()}
                  title="Pick any folder directly to scan & save a baseline snapshot (no search required)"
                >
                  📁 Select Folder &amp; Save Snapshot
                </button>
              )}
              <button
                type="button"
                className="mft-cm-primary-btn"
                disabled={Boolean(busyMsg)}
                onClick={() => void handleSaveSnapshot()}
              >
                {activeTab === 'search'
                  ? `Save Search Result (${currentSearchItems.length.toLocaleString()})`
                  : 'Capture Drive MFT Snapshot'}
              </button>
            </div>

            <div className="mft-cm-snap-list">
              {visibleSnapshots.length === 0 ? (
                <div className="mft-cm-empty">
                  No saved {activeTab === 'search' ? 'search' : 'drive'} snapshots yet.
                  <br />
                  Save a baseline snapshot first, then compare later to see what changed.
                </div>
              ) : (
                visibleSnapshots.map((snap) => (
                  <div
                    key={snap.id}
                    className={`mft-cm-snap-card ${report?.snapshotId === snap.id ? 'selected' : ''}`}
                  >
                    <div className="mft-cm-snap-top">
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px', minWidth: 0 }}>
                        {snap.kind !== 'drive' && (
                          <span className={`mft-cm-kind-tag ${snap.kind}`}>
                            {snap.kind === 'folder' ? 'FOLDER' : 'SEARCH'}
                          </span>
                        )}
                        <strong className="mft-cm-snap-name" title={snap.name}>
                          {snap.name}
                        </strong>
                      </div>
                      <button
                        type="button"
                        className="mft-cm-del-btn"
                        title="Delete snapshot"
                        onClick={() => void handleDeleteSnapshot(snap.id)}
                      >
                        ✕
                      </button>
                    </div>
                    <div className="mft-cm-snap-meta">
                      {snap.kind === 'folder' && snap.folders[0] && (
                        <span className="mft-cm-snap-folder" title={snap.folders[0]}>
                          📁 {snap.folders[0]}
                        </span>
                      )}
                      <span>{snap.createdAt}</span>
                      <span>
                        {snap.entryCount.toLocaleString()} items · {formatBytes(snap.fileSizeBytes)}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="mft-cm-compare-btn"
                      disabled={Boolean(busyMsg)}
                      onClick={() => void handleCompareSnapshot(snap)}
                    >
                      {snap.kind === 'folder' ? 'Re-scan Folder & Compare' : 'Compare with Current'}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Right Pane: Diff Results */}
          <div className="mft-cm-right">
            {!report ? (
              <div className="mft-cm-empty-right">
                Select a saved snapshot on the left and click <strong>Compare with Current</strong> to
                summarize added, removed, renamed, or modified files.
              </div>
            ) : (
              <>
                <div className="mft-cm-stats-row">
                  <div className="mft-cm-stat added">
                    <span>+ Added</span>
                    <strong>{report.addedCount.toLocaleString()}</strong>
                  </div>
                  <div className="mft-cm-stat removed">
                    <span>- Removed</span>
                    <strong>{report.removedCount.toLocaleString()}</strong>
                  </div>
                  {report.snapshotKind === 'drive' ? (
                    <div className="mft-cm-stat renamed">
                      <span>~ Renamed/Moved</span>
                      <strong>{report.renamedCount.toLocaleString()}</strong>
                    </div>
                  ) : (
                    <div className="mft-cm-stat modified">
                      <span>✎ Modified</span>
                      <strong>{report.modifiedCount.toLocaleString()}</strong>
                    </div>
                  )}
                  <div className="mft-cm-stat noise">
                    <span>Noise Filtered</span>
                    <strong>{report.filteredNoiseCount.toLocaleString()}</strong>
                  </div>
                  <div className="mft-cm-export-group">
                    <button type="button" className="mft-cm-export-btn" onClick={() => void handleExport('md')}>
                      Export .md
                    </button>
                    <button type="button" className="mft-cm-export-btn" onClick={() => void handleExport('csv')}>
                      Export .csv
                    </button>
                  </div>
                </div>

                <div className="mft-cm-subbar">
                  <div className="mft-cm-view-switch">
                    <button
                      type="button"
                      className={reportView === 'folders' ? 'active' : ''}
                      onClick={() => setReportView('folders')}
                    >
                      Folder Summary ({report.folderSummaries.length})
                    </button>
                    <button
                      type="button"
                      className={reportView === 'details' ? 'active' : ''}
                      onClick={() => setReportView('details')}
                    >
                      Detailed Items ({report.items.length.toLocaleString()}
                      {report.truncated ? '+' : ''})
                    </button>
                  </div>
                  <span className="mft-cm-elapsed">
                    Baseline: {report.snapshotCreatedAt} · Diff in {report.elapsedMs}ms
                  </span>
                </div>

                {reportView === 'folders' ? (
                  <div className="mft-cm-table-wrap">
                    {report.folderSummaries.length === 0 ? (
                      <div className="mft-cm-empty">No changes detected.</div>
                    ) : (
                      <table className="mft-cm-table">
                        <thead>
                          <tr>
                            <th>Folder</th>
                            <th>+ Add</th>
                            <th>- Del</th>
                            <th>{report.snapshotKind === 'drive' ? '~ Ren' : '✎ Mod'}</th>
                            <th>Total</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.folderSummaries.map((f) => (
                            <tr
                              key={f.folder}
                              onClick={() => {
                                setTextFilter(f.folder);
                                setReportView('details');
                              }}
                              title="Click to filter detailed items in this folder"
                            >
                              <td className="mft-cm-path-cell">{f.folder}</td>
                              <td className="num added">{f.added || ''}</td>
                              <td className="num removed">{f.removed || ''}</td>
                              <td className="num renamed">
                                {(report.snapshotKind === 'drive' ? f.renamed : f.modified) || ''}
                              </td>
                              <td className="num total">{f.total}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="mft-cm-detail-filters">
                      <div className="mft-cm-pills">
                        {(['all', 'added', 'removed', report.snapshotKind === 'drive' ? 'renamed' : 'modified'] as const).map(
                          (k) => (
                            <button
                              key={k}
                              type="button"
                              className={`mft-cm-pill ${kindFilter === k ? 'active' : ''}`}
                              onClick={() => setKindFilter(k)}
                            >
                              {k.toUpperCase()}
                            </button>
                          )
                        )}
                      </div>
                      <input
                        type="text"
                        className="mft-cm-filter-input"
                        value={textFilter}
                        onChange={(e) => setTextFilter(e.target.value)}
                        placeholder="Filter by path or filename..."
                      />
                    </div>
                    <div className="mft-cm-detail-list">
                      {filteredItems.length === 0 ? (
                        <div className="mft-cm-empty">No matching changes.</div>
                      ) : (
                        filteredItems.slice(0, 1000).map((it, idx) => (
                          <div
                            key={`${it.kind}_${idx}`}
                            className={`mft-cm-detail-row ${it.kind}`}
                            onClick={() => {
                              if (onNavigateToFolder) {
                                onNavigateToFolder(it.isDir ? it.path : parentFolderOf(it.path));
                              }
                            }}
                            title="Click to open folder in File Explorer"
                          >
                            <span className={`mft-cm-badge ${it.kind}`}>
                              {it.kind === 'added'
                                ? '+'
                                : it.kind === 'removed'
                                  ? '-'
                                  : it.kind === 'renamed'
                                    ? '~'
                                    : 'M'}
                            </span>
                            <span className="mft-cm-detail-path">
                              {it.oldPath ? `${it.oldPath}  →  ${it.path}` : it.path}
                            </span>
                            {it.kind === 'modified' &&
                              it.oldSize !== undefined &&
                              it.newSize !== undefined && (
                                <span className="mft-cm-size-delta">
                                  {formatBytes(it.oldSize)} → {formatBytes(it.newSize)}
                                </span>
                              )}
                          </div>
                        ))
                      )}
                      {filteredItems.length > 1000 && (
                        <div className="mft-cm-more-note">
                          Showing first 1,000 of {filteredItems.length.toLocaleString()} items. Use
                          filter or Export .md / .csv to view all.
                        </div>
                      )}
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default MftChangeMonitorModal;
