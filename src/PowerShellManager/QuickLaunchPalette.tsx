import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { appConfigDir, join } from '@tauri-apps/api/path';
import { readTextFile } from '@tauri-apps/plugin-fs';
import { AppWorkingDirMode } from './PowerShellManager';
import './QuickLaunchPalette.css';

export interface QuickLaunchAppItem {
  id: string;
  title: string;
  description?: string;
  folderName?: string;
  exePath: string;
  appArgs: string;
  appWorkingDirMode: AppWorkingDirMode;
  appCustomWorkingDir: string;
  runAsAdmin: boolean;
  waitForOutput: boolean;
}

interface QuickLaunchPaletteProps {
  open: boolean;
  onClose: () => void;
  getContext: () => { workingDir: string; selectedFiles: string[] };
  onOpenCommandStudio: () => void;
}

const RECENT_STORAGE_KEY = 'mhz_quick_launch_recent_ids';
const iconCache = new Map<string, string>();

function readCachedAppsFromStorage(): QuickLaunchAppItem[] {
  for (const key of ['mhz_command_studio_all_apps', 'mhz_command_studio_apps']) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter((a) => a && typeof a.exePath === 'string' && a.exePath.trim());
      }
    } catch {}
  }
  return [];
}

function readRecentIds(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function recordRecentId(id: string): string[] {
  const prev = readRecentIds();
  const next = [id, ...prev.filter((x) => x !== id)].slice(0, 15);
  try {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {}
  return next;
}

async function loadAppsFromDisk(): Promise<QuickLaunchAppItem[] | null> {
  try {
    const dir = await appConfigDir();
    const filePath = await join(dir, 'ps_manager.json');
    const text = await readTextFile(filePath);
    const data = JSON.parse(text);
    const folders: Array<{ id: string; name: string }> = Array.isArray(data.folders) ? data.folders : [];
    const folderNameMap = new Map<string, string>();
    for (const f of folders) {
      if (f?.id && f?.name) folderNameMap.set(f.id, f.name);
    }

    const snippets = Array.isArray(data.snippets) ? data.snippets : [];
    const apps: QuickLaunchAppItem[] = snippets
      .filter((s: any) => s && s.itemKind === 'app' && typeof s.exePath === 'string' && s.exePath.trim())
      .map((s: any) => ({
        id: String(s.id || s.exePath),
        title: String(s.title || 'External App'),
        description: typeof s.description === 'string' ? s.description : '',
        folderName: (s.parentId && folderNameMap.get(s.parentId)) || (typeof s.category === 'string' ? s.category : ''),
        exePath: s.exePath.trim(),
        appArgs: typeof s.appArgs === 'string' ? s.appArgs : '{SelectedFiles}',
        appWorkingDirMode: (s.appWorkingDirMode || 'current') as AppWorkingDirMode,
        appCustomWorkingDir: typeof s.appCustomWorkingDir === 'string' ? s.appCustomWorkingDir : '',
        runAsAdmin: !!s.runAsAdmin,
        waitForOutput: !!s.waitForOutput,
      }));

    try {
      localStorage.setItem('mhz_command_studio_all_apps', JSON.stringify(apps));
    } catch {}
    return apps;
  } catch {
    return null;
  }
}

const QuickLaunchPalette: React.FC<QuickLaunchPaletteProps> = ({
  open,
  onClose,
  getContext,
  onOpenCommandStudio,
}) => {
  const [apps, setApps] = useState<QuickLaunchAppItem[]>(() => readCachedAppsFromStorage());
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentIds());
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [icons, setIcons] = useState<Record<string, string>>({});
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [contextInfo, setContextInfo] = useState<{ workingDir: string; selectedFiles: string[] }>({
    workingDir: '',
    selectedFiles: [],
  });

  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLDivElement | null>>([]);

  // Sync updates emitted by Command Studio window
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    listen<QuickLaunchAppItem[]>('mhz-command-studio-all-apps-updated', (ev) => {
      if (Array.isArray(ev.payload)) {
        setApps(ev.payload);
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  // Refresh list, context, and focus whenever opened
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    setLaunchError(null);
    setLaunchingId(null);
    setRecentIds(readRecentIds());
    setContextInfo(getContext());

    const cached = readCachedAppsFromStorage();
    if (cached.length > 0) {
      setApps(cached);
    }

    let cancelled = false;
    loadAppsFromDisk().then((diskApps) => {
      if (!cancelled && diskApps !== null) {
        setApps(diskApps);
      }
    });

    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });

    return () => {
      cancelled = true;
    };
  }, [open, getContext]);

  // Fetch native .exe icons for visible apps
  useEffect(() => {
    if (!open || apps.length === 0) return;

    const initialHits: Record<string, string> = {};
    const missingRequests: Array<{ key: string; path: string; extension: string; is_dir: boolean }> = [];

    for (const app of apps) {
      const p = app.exePath;
      if (!p) continue;
      const hit = iconCache.get(p);
      if (hit) {
        initialHits[p] = hit;
      } else {
        const extMatch = p.match(/\.([a-zA-Z0-9]+)$/);
        missingRequests.push({
          key: p,
          path: p,
          extension: extMatch ? extMatch[1].toLowerCase() : 'exe',
          is_dir: false,
        });
      }
    }

    if (Object.keys(initialHits).length > 0) {
      setIcons((prev) => ({ ...prev, ...initialHits }));
    }
    if (missingRequests.length === 0) return;

    let cancelled = false;
    invoke<Record<string, string>>('get_file_icons', { requests: missingRequests })
      .then((res) => {
        if (cancelled || !res) return;
        for (const [k, v] of Object.entries(res)) {
          iconCache.set(k, v);
        }
        setIcons((prev) => ({ ...prev, ...res }));
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [open, apps]);

  const recentRankMap = useMemo(() => {
    const map = new Map<string, number>();
    recentIds.forEach((id, idx) => map.set(id, idx));
    return map;
  }, [recentIds]);

  const filteredApps = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    const tokens = trimmed ? trimmed.split(/\s+/).filter(Boolean) : [];

    const scored = apps
      .map((app) => {
        const titleLower = app.title.toLowerCase();
        const descLower = (app.description || '').toLowerCase();
        const folderLower = (app.folderName || '').toLowerCase();
        const pathLower = app.exePath.toLowerCase();
        const haystack = `${titleLower} ${descLower} ${folderLower} ${pathLower}`;

        if (tokens.length > 0 && !tokens.every((tk) => haystack.includes(tk))) {
          return null;
        }

        let score = 0;
        if (trimmed) {
          if (titleLower === trimmed) score += 1000;
          else if (titleLower.startsWith(trimmed)) score += 600;
          else if (titleLower.includes(trimmed)) score += 350;
          else if (tokens.every((tk) => titleLower.includes(tk))) score += 250;
          else if (descLower.includes(trimmed)) score += 120;
          else score += 50;
        }

        const recentRank = recentRankMap.get(app.id);
        if (recentRank !== undefined) {
          score += Math.max(10, 100 - recentRank * 5);
        }

        return { app, score };
      })
      .filter((entry): entry is { app: QuickLaunchAppItem; score: number } => entry !== null);

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.app.title.localeCompare(b.app.title);
    });

    return scored.map((s) => s.app);
  }, [apps, query, recentRankMap]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, filteredApps.length]);

  useEffect(() => {
    const el = itemRefs.current[activeIndex];
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex]);

  const handleLaunch = useCallback(
    async (app: QuickLaunchAppItem, forceAdmin = false) => {
      if (!app?.exePath) return;
      setLaunchError(null);
      setLaunchingId(app.id);

      const { workingDir, selectedFiles } = getContext();
      const explorerWd = workingDir && workingDir !== 'My PC' ? workingDir : '';
      const resolvedWd =
        app.appWorkingDirMode === 'custom' && app.appCustomWorkingDir
          ? app.appCustomWorkingDir
          : app.appWorkingDirMode === 'exe_dir'
            ? app.exePath.replace(/[\\/][^\\/]+$/, '')
            : explorerWd;

      try {
        await invoke('launch_external_app', {
          exePath: app.exePath,
          argsTemplate: app.appArgs ?? '{SelectedFiles}',
          workingDir: resolvedWd,
          selectedFiles,
          runAsAdmin: forceAdmin || !!app.runAsAdmin,
          waitForOutput: false,
        });
        setRecentIds(recordRecentId(app.id));
        onClose();
      } catch (err) {
        setLaunchError(`실행 실패: ${String(err)}`);
      } finally {
        setLaunchingId(null);
      }
    },
    [getContext, onClose]
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredApps.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filteredApps.length);
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredApps.length > 0) {
        setActiveIndex((prev) => (prev - 1 + filteredApps.length) % filteredApps.length);
      }
      return;
    }

    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const target = filteredApps[activeIndex];
      if (target) {
        void handleLaunch(target, e.shiftKey);
      }
    }
  };

  if (!open) return null;

  return (
    <div
      className="qlp-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="qlp-modal" onKeyDown={handleKeyDown}>
        <div className="qlp-header">
          <span className="qlp-search-icon">⚡</span>
          <input
            ref={inputRef}
            type="text"
            className="qlp-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Command Studio 앱 검색... (이름, 설명, 경로)"
            spellCheck={false}
          />
          {query && (
            <button
              type="button"
              className="qlp-clear-btn"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              title="지우기"
            >
              ✕
            </button>
          )}
          <span className="qlp-kbd">Ctrl+K</span>
        </div>

        {(contextInfo.workingDir || contextInfo.selectedFiles.length > 0) && (
          <div className="qlp-context-bar">
            {contextInfo.workingDir && contextInfo.workingDir !== 'My PC' && (
              <span className="qlp-context-pill" title={contextInfo.workingDir}>
                📂 {contextInfo.workingDir}
              </span>
            )}
            {contextInfo.selectedFiles.length > 0 && (
              <span className="qlp-context-pill files">
                📎 선택 파일 {contextInfo.selectedFiles.length}개 전달
              </span>
            )}
          </div>
        )}

        <div className="qlp-list">
          {filteredApps.length === 0 ? (
            <div className="qlp-empty">
              {apps.length === 0 ? (
                <>
                  <div>Command Studio에 등록된 앱(.exe)이 아직 없습니다.</div>
                  <button
                    type="button"
                    className="qlp-empty-btn"
                    onClick={() => {
                      onClose();
                      onOpenCommandStudio();
                    }}
                  >
                    ⚡ Command Studio 열어서 앱 등록하기
                  </button>
                </>
              ) : (
                <div>&ldquo;{query}&rdquo;와 일치하는 등록 앱이 없습니다.</div>
              )}
            </div>
          ) : (
            filteredApps.map((app, index) => {
              const isActive = index === activeIndex;
              const isRecent = !query.trim() && recentRankMap.has(app.id);
              const iconSrc = icons[app.exePath];
              return (
                <div
                  key={app.id}
                  ref={(el) => {
                    itemRefs.current[index] = el;
                  }}
                  className={`qlp-item ${isActive ? 'active' : ''}`}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => void handleLaunch(app, false)}
                >
                  <div className="qlp-item-icon">
                    {launchingId === app.id ? (
                      '⏳'
                    ) : iconSrc ? (
                      <img src={iconSrc} alt="" />
                    ) : (
                      '🖥️'
                    )}
                  </div>
                  <div className="qlp-item-body">
                    <div className="qlp-item-top">
                      <span className="qlp-item-title">{app.title}</span>
                      {app.folderName && <span className="qlp-badge folder">{app.folderName}</span>}
                      {app.runAsAdmin && <span className="qlp-badge admin">🛡️ Admin</span>}
                      {isRecent && <span className="qlp-badge recent">최근</span>}
                    </div>
                    <div className="qlp-item-sub" title={app.exePath}>
                      {app.description ? `${app.description} — ${app.exePath}` : app.exePath}
                    </div>
                  </div>
                  <span className="qlp-enter-hint">↵ 실행</span>
                </div>
              );
            })
          )}
        </div>

        {launchError && <div className="qlp-error">⚠️ {launchError}</div>}

        <div className="qlp-footer">
          <div className="qlp-footer-hints">
            <span className="qlp-footer-hint">
              <span className="qlp-kbd">↑↓</span> 이동
            </span>
            <span className="qlp-footer-hint">
              <span className="qlp-kbd">Enter</span> 실행
            </span>
            <span className="qlp-footer-hint">
              <span className="qlp-kbd">Shift+Enter</span> 관리자 실행
            </span>
            <span className="qlp-footer-hint">
              <span className="qlp-kbd">Esc</span> 닫기
            </span>
          </div>
          <button
            type="button"
            className="qlp-manage-btn"
            onClick={() => {
              onClose();
              onOpenCommandStudio();
            }}
          >
            ⚙️ Command Studio 열기
          </button>
        </div>
      </div>
    </div>
  );
};

export default QuickLaunchPalette;
