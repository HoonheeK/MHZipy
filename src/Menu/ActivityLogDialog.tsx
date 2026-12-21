import { useEffect, useState, useCallback, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { X, RefreshCw, FolderOpen, Copy, Check, ScrollText, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';

interface ActivityLogFileInfo {
  name: string;
  path: string;
  size: number;
  modifiedMs: number | null;
}

interface ActivityLogListResult {
  logDir: string;
  enabled: boolean;
  files: ActivityLogFileInfo[];
}

interface ActivityLogReadResult {
  path: string;
  totalLines: number;
  truncated: boolean;
  lines: string[];
}

interface ActivityLogDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${units[i]}`;
}

export default function ActivityLogDialog({ isOpen, onClose }: ActivityLogDialogProps) {
  const { t } = useTranslation();
  const [logList, setLogList] = useState<ActivityLogListResult | null>(null);
  const [selectedPath, setSelectedPath] = useState<string>('');
  const [logData, setLogData] = useState<ActivityLogReadResult | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'OK' | 'ERROR'>('ALL');
  const [newestFirst, setNewestFirst] = useState<boolean>(true);
  const [copied, setCopied] = useState<boolean>(false);

  const loadLogContent = useCallback(async (filePath: string) => {
    if (!filePath) {
      setLogData(null);
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await invoke<ActivityLogReadResult>('read_activity_log_file', {
        path: filePath,
        maxLines: 3000,
      });
      setLogData(res);
    } catch (err) {
      setErrorMsg(String(err));
      setLogData(null);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadLogFiles = useCallback(async (preserveSelection = false) => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await invoke<ActivityLogListResult>('list_activity_log_files');
      setLogList(res);
      const nextPath =
        preserveSelection && selectedPath && res.files.some((f) => f.path === selectedPath)
          ? selectedPath
          : (res.files[0]?.path || '');
      setSelectedPath(nextPath);
      if (nextPath) {
        await loadLogContent(nextPath);
      } else {
        setLogData(null);
        setLoading(false);
      }
    } catch (err) {
      setErrorMsg(String(err));
      setLoading(false);
    }
  }, [selectedPath, loadLogContent]);

  useEffect(() => {
    if (isOpen) {
      loadLogFiles(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, onClose]);

  const filteredLines = useMemo(() => {
    const rawLines = logData?.lines ?? [];
    const q = searchQuery.trim().toLowerCase();
    const filtered = rawLines.filter((line) => {
      if (statusFilter === 'OK' && !line.includes('] OK |')) return false;
      if (statusFilter === 'ERROR' && !line.includes('] ERROR |')) return false;
      if (q && !line.toLowerCase().includes(q)) return false;
      return true;
    });
    return newestFirst ? [...filtered].reverse() : filtered;
  }, [logData, searchQuery, statusFilter, newestFirst]);

  const handleCopyLogs = async () => {
    if (filteredLines.length === 0) return;
    try {
      await navigator.clipboard.writeText(filteredLines.join('\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {}
  };

  if (!isOpen) return null;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(10, 15, 29, 0.72)',
        backdropFilter: 'blur(4px)',
        zIndex: 100000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
      onClick={onClose}
    >
      <div
        style={{
          width: 'min(920px, 92vw)',
          height: 'min(640px, 86vh)',
          backgroundColor: '#0f172a',
          border: '1px solid rgba(148, 163, 184, 0.22)',
          borderRadius: '12px',
          boxShadow: '0 25px 50px -12px rgba(0,0,0,0.75)',
          color: '#f1f5f9',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            height: '44px',
            padding: '0 14px 0 18px',
            backgroundColor: '#111827',
            borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <ScrollText size={16} color="#38bdf8" />
            <span style={{ fontSize: '14px', fontWeight: 600 }}>
              {t('menu.activityLog', 'Activity Log')}
            </span>
            {logList && !logList.enabled && (
              <span
                style={{
                  fontSize: '11px',
                  padding: '2px 7px',
                  borderRadius: '999px',
                  backgroundColor: 'rgba(245, 158, 11, 0.16)',
                  border: '1px solid rgba(245, 158, 11, 0.35)',
                  color: '#fbbf24',
                }}
              >
                Logging Disabled
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            title="Close (Esc)"
            style={{
              width: '28px',
              height: '28px',
              border: 'none',
              background: 'transparent',
              color: '#94a3b8',
              cursor: 'pointer',
              borderRadius: '6px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Controls Bar */}
        <div
          style={{
            padding: '10px 16px',
            backgroundColor: '#0b1120',
            borderBottom: '1px solid rgba(255, 255, 255, 0.07)',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: '8px',
            flexShrink: 0,
          }}
        >
          <select
            value={selectedPath}
            onChange={(e) => {
              const p = e.target.value;
              setSelectedPath(p);
              loadLogContent(p);
            }}
            disabled={!logList || logList.files.length === 0}
            style={{
              padding: '6px 10px',
              fontSize: '12px',
              backgroundColor: '#1e293b',
              color: '#f1f5f9',
              border: '1px solid rgba(148, 163, 184, 0.25)',
              borderRadius: '6px',
              minWidth: '210px',
              outline: 'none',
            }}
          >
            {!logList || logList.files.length === 0 ? (
              <option value="">No log files</option>
            ) : (
              logList.files.map((f) => (
                <option key={f.path} value={f.path}>
                  {f.name} ({formatSize(f.size)})
                </option>
              ))
            )}
          </select>

          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '0 8px',
              backgroundColor: '#1e293b',
              border: '1px solid rgba(148, 163, 184, 0.25)',
              borderRadius: '6px',
              flex: '1 1 180px',
            }}
          >
            <Search size={13} color="#94a3b8" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter logs..."
              spellCheck={false}
              style={{
                flex: 1,
                padding: '6px 0',
                fontSize: '12px',
                background: 'transparent',
                border: 'none',
                color: '#f1f5f9',
                outline: 'none',
              }}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: '#94a3b8',
                  cursor: 'pointer',
                  padding: 0,
                  display: 'inline-flex',
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>

          <div style={{ display: 'inline-flex', borderRadius: '6px', overflow: 'hidden', border: '1px solid rgba(148, 163, 184, 0.25)' }}>
            {(['ALL', 'OK', 'ERROR'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                style={{
                  padding: '5px 10px',
                  fontSize: '11.5px',
                  fontWeight: 600,
                  border: 'none',
                  cursor: 'pointer',
                  backgroundColor: statusFilter === st ? '#2563eb' : '#1e293b',
                  color: statusFilter === st ? '#ffffff' : '#94a3b8',
                }}
              >
                {st}
              </button>
            ))}
          </div>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', color: '#cbd5e1', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={newestFirst}
              onChange={(e) => setNewestFirst(e.target.checked)}
            />
            <span>Newest first</span>
          </label>

          <button
            type="button"
            onClick={() => loadLogFiles(true)}
            title="Refresh"
            style={{
              padding: '6px 10px',
              fontSize: '12px',
              backgroundColor: 'rgba(255, 255, 255, 0.06)',
              color: '#e2e8f0',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              borderRadius: '6px',
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
            }}
          >
            <RefreshCw size={13} />
            <span>Refresh</span>
          </button>
        </div>

        {/* Log Content */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            padding: '12px 16px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
          }}
        >
          {loading ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#38bdf8', fontSize: '13px' }}>
              Loading logs...
            </div>
          ) : errorMsg ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#f87171', fontSize: '13px' }}>
              {errorMsg}
            </div>
          ) : filteredLines.length === 0 ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b', fontSize: '13px' }}>
              {logList && logList.files.length === 0
                ? 'No activity log files found yet.'
                : 'No matching log entries.'}
            </div>
          ) : (
            <div
              style={{
                flex: 1,
                overflow: 'auto',
                backgroundColor: '#020617',
                border: '1px solid rgba(148, 163, 184, 0.2)',
                borderRadius: '8px',
                padding: '10px 12px',
                fontFamily: 'Consolas, "Cascadia Mono", "Courier New", monospace',
                fontSize: '12px',
                lineHeight: 1.55,
                userSelect: 'text',
              }}
            >
              {filteredLines.map((line, idx) => {
                const isError = line.includes('] ERROR |');
                return (
                  <div
                    key={idx}
                    style={{
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-all',
                      color: isError ? '#fca5a5' : '#cbd5e1',
                      backgroundColor: isError ? 'rgba(239, 68, 68, 0.08)' : 'transparent',
                      padding: '1px 4px',
                      borderRadius: '3px',
                    }}
                  >
                    {line}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '10px 16px',
            backgroundColor: '#111827',
            borderTop: '1px solid rgba(255, 255, 255, 0.08)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            <button
              type="button"
              onClick={() => {
                if (logList?.logDir) {
                  invoke('open_in_explorer', { path: logList.logDir }).catch(() => {});
                }
              }}
              disabled={!logList?.logDir}
              title={logList?.logDir || ''}
              style={{
                padding: '6px 10px',
                fontSize: '12px',
                backgroundColor: 'rgba(255, 255, 255, 0.06)',
                color: '#cbd5e1',
                border: '1px solid rgba(255, 255, 255, 0.12)',
                borderRadius: '6px',
                cursor: logList?.logDir ? 'pointer' : 'not-allowed',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                flexShrink: 0,
              }}
            >
              <FolderOpen size={13} />
              <span>Open Log Folder</span>
            </button>
            <button
              type="button"
              onClick={handleCopyLogs}
              disabled={filteredLines.length === 0}
              style={{
                padding: '6px 10px',
                fontSize: '12px',
                backgroundColor: copied ? 'rgba(34, 197, 94, 0.16)' : 'rgba(56, 189, 248, 0.14)',
                color: copied ? '#4ade80' : '#7dd3fc',
                border: copied ? '1px solid rgba(34, 197, 94, 0.4)' : '1px solid rgba(56, 189, 248, 0.35)',
                borderRadius: '6px',
                cursor: filteredLines.length === 0 ? 'not-allowed' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                opacity: filteredLines.length === 0 ? 0.5 : 1,
                flexShrink: 0,
              }}
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span>{copied ? 'Copied!' : 'Copy'}</span>
            </button>
            <span style={{ fontSize: '11.5px', color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {logData
                ? `${filteredLines.length.toLocaleString()} / ${logData.totalLines.toLocaleString()} lines${logData.truncated ? ' (latest 3,000 shown)' : ''}`
                : logList?.logDir || ''}
            </span>
          </div>

          <button
            type="button"
            onClick={onClose}
            style={{
              padding: '6px 18px',
              fontSize: '12.5px',
              fontWeight: 600,
              backgroundColor: '#2563eb',
              color: '#ffffff',
              border: '1px solid #3b82f6',
              borderRadius: '6px',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
