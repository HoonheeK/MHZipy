import { useState, useEffect, useCallback, useRef, useMemo, memo } from 'react';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core'; // invoke 추가
import { open } from '@tauri-apps/plugin-dialog';
import { useTranslation } from 'react-i18next';
import FileList from '../FileExplorer/FileList';
import { SearchConfig, SearchPreset } from '../App';
import MessageDialog from '../common/MessageDialog';
import MftChangeMonitorModal, { SearchSnapshotItem } from './MftChangeMonitorModal';

interface SearchViewProps {
  searchQuery: string;
  onNavigate: (path: string) => void;
  onCopy: (paths: string[]) => void;
  onCut: (paths: string[]) => void;
  onPaste: (targetDir: string) => void;
  onDelete: (paths: string[]) => void;
  onExtract: (path: string) => void;
  onOpenInNewWindow: (path: string, isDirectory?: boolean) => void;
  refreshTrigger?: number;
  quickAccess?: string[];
  searchConfig?: SearchConfig;
  onSaveSearchConfig?: (config: SearchConfig) => void;
  onOpenInExplorer?: (path: string, isDirectory?: boolean) => void;
  recentOpenedFolders?: string[];
  columnSettings?: { key: string; visible: boolean }[];
  canPaste?: boolean;
  clipboard?: { paths: string[]; op: 'copy' | 'move' } | null;
  onColumnSettingsChange?: (settings: { key: string; visible: boolean }[]) => void;
  onSelectionChange?: (paths: Set<string>) => void;
  usePdfWorker?: boolean;
  useImageViewer?: boolean;
  useVideoPlayer?: boolean;
  useMarkdownEditor?: boolean;
  useExcelViewer?: boolean;
  useZipViewer?: boolean;
  mftIndexEnabled?: boolean;
  mftChangeMonitorEnabled?: boolean;
  mftChangeMonitorMode?: 'search' | 'drive' | 'both';
  mftChangeExcludePatterns?: string[];
  pdfExportPath?: string;
  onSearchChange?: (query: string) => void;
}

interface FileData {
  name: string;
  path: string;
  size: number;
  extension: string;
  type: string;
  mtime: Date | null;
  birthtime: Date | null;
  atime: Date | null;
  readonly: boolean;
  isDirectory: boolean;
}

interface RustDirectoryEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymlink: boolean;
  size: number;
  mtime: number | null;
  birthtime: number | null;
  atime: number | null;
  readonly: boolean;
}

interface SearchBatchPayload {
  searchId: number;
  entries: RustDirectoryEntry[];
  scanned: number;
}

interface CancellableSearchResult {
  entries: RustDirectoryEntry[];
  cancelled: boolean;
  scanned: number;
}

function toFileData(entry: RustDirectoryEntry): FileData {
  const name = entry.name || entry.path.split(/[/\\]/).pop() || entry.path;
  const ext = !entry.isDirectory && name.lastIndexOf('.') > 0 ? name.split('.').pop() || '' : '';
  return {
    name,
    path: entry.path,
    size: entry.size || 0,
    extension: ext,
    type: entry.isDirectory ? 'Folder' : (ext ? `${ext.toUpperCase()} File` : 'File'),
    mtime: entry.mtime ? new Date(entry.mtime) : null,
    birthtime: entry.birthtime ? new Date(entry.birthtime) : null,
    atime: entry.atime ? new Date(entry.atime) : null,
    readonly: Boolean(entry.readonly),
    isDirectory: Boolean(entry.isDirectory),
  };
}

interface FileChangePayload {
  action: 'create' | 'delete';
  path: string;
  is_dir: boolean;
}

function getOptimalSearchRoots(paths: string[]): string[] {
  return paths.filter(path =>
    !paths.some(otherPath => path !== otherPath && (path.startsWith(otherPath + '\\') || path.startsWith(otherPath + '/')))
  );
}

// Utility: Parse Size String (e.g., "> 10MB")
const parseSizeQuery = (input: string) => {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return null;

  const match = trimmed.match(/^([><=]{1,2})?\s*([\d.]+)\s*([a-z]*)$/);
  if (!match) return null;

  const operator = match[1] || '=';
  const value = parseFloat(match[2]);
  const unit = match[3];

  let bytes = value;
  if (unit.includes('kb')) bytes *= 1024;
  else if (unit.includes('mb')) bytes *= 1024 * 1024;
  else if (unit.includes('gb')) bytes *= 1024 * 1024 * 1024;

  return { operator, bytes };
};

const FILE_TYPES = ['All', 'Folder', 'Image', 'Video', 'Audio', 'Archive', 'Document', 'Code'];

function parseExcludeTerms(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim().replace(/^-+/, '').replace(/\//g, '\\').toLowerCase())
    .filter(Boolean);
}

const SearchView = memo(function SearchView({
  searchQuery,
  onNavigate,
  onCopy,
  onCut,
  onPaste,
  onDelete,
  onExtract,
  onOpenInNewWindow,
  refreshTrigger,
  quickAccess = [],
  searchConfig,
  onSaveSearchConfig,
  onOpenInExplorer,
  recentOpenedFolders,
  columnSettings,
  canPaste,
  clipboard,
  onColumnSettingsChange,
  onSelectionChange,
  usePdfWorker,
  useImageViewer,
  useVideoPlayer,
  useMarkdownEditor,
  useExcelViewer,
  useZipViewer,
  mftIndexEnabled = true,
  mftChangeMonitorEnabled = false,
  mftChangeMonitorMode = 'both',
  mftChangeExcludePatterns,
  pdfExportPath,
  onSearchChange
}: SearchViewProps) {
  const { t } = useTranslation();
  const canUseMftIndex = mftIndexEnabled !== false;
  const [changeMonitorOpen, setChangeMonitorOpen] = useState(false);
  const [results, setResults] = useState<FileData[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchStopped, setSearchStopped] = useState(false);
  const [scannedCount, setScannedCount] = useState(0);
  const [submittedQuery, setSubmittedQuery] = useState<string>('');
  const [submittedUseRegex, setSubmittedUseRegex] = useState<boolean>(false);
  const searchRunIdRef = useRef(0);
  const stoppedRunIdRef = useRef(0);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      const curId = searchRunIdRef.current;
      searchRunIdRef.current++;
      if (curId > 0) {
        invoke('cancel_search', { searchId: curId }).catch(() => {});
      }
    };
  }, []);

  // Rust 디렉터리 검색 실시간 스트리밍 배치 수신
  useEffect(() => {
    let unlistenProgress: UnlistenFn | undefined;
    listen<SearchBatchPayload>('search-progress', (event) => {
      const payload = event.payload;
      if (!payload || payload.searchId !== searchRunIdRef.current) return;
      if (stoppedRunIdRef.current === payload.searchId) return;

      setScannedCount(payload.scanned);
      if (payload.entries && payload.entries.length > 0) {
        const mapped = payload.entries.map(toFileData);
        setResults((prev) => {
          const seen = new Set(prev.map((item) => item.path));
          const merged = [...prev];
          for (const item of mapped) {
            if (!seen.has(item.path)) {
              seen.add(item.path);
              merged.push(item);
            }
          }
          return merged;
        });
      }
    }).then((fn) => {
      unlistenProgress = fn;
    });

    return () => {
      unlistenProgress?.();
    };
  }, []);
  const [isIndexing, setIsIndexing] = useState(false);
  const [isIndexReady, setIsIndexReady] = useState(false); // 인덱스 준비 상태
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [searchMode, setSearchMode] = useState<'index' | 'directory'>(
    canUseMftIndex ? (searchConfig?.searchMode || 'directory') : 'directory'
  );

  // MFT Index 옵션이 비활성화되면 즉시 Standard(directory) 모드로 강제 전환
  useEffect(() => {
    if (!canUseMftIndex && searchMode === 'index') {
      setSearchMode('directory');
    }
  }, [canUseMftIndex, searchMode]);
  const [directorySearchPaths, setDirectorySearchPaths] = useState<Set<string>>(new Set(searchConfig?.directorySearchPaths || quickAccess));
  const [isFolderSelectOpen, setIsFolderSelectOpen] = useState(false);
  const folderSelectRef = useRef<HTMLDivElement>(null);
  const [localRefresh, setLocalRefresh] = useState(0);

  // 커스텀 다이얼로그 상태
  const [dialogState, setDialogState] = useState<{ open: boolean; title: string; message: string }>({
    open: false,
    title: '',
    message: '',
  });

  useEffect(() => {
    if (onSelectionChange) {
      onSelectionChange(selectedFiles);
    }
  }, [selectedFiles, onSelectionChange]);

  // Search & Filter State
  const [localQuery, setLocalQuery] = useState(searchConfig?.query || searchQuery);
  const [sizeQuery, setSizeQuery] = useState(searchConfig?.sizeQuery || '');
  const [useRegex, setUseRegex] = useState(searchConfig?.useRegex || false);
  const [showFilters, setShowFilters] = useState(searchConfig?.showFilters || false);
  const [selectedType, setSelectedType] = useState(searchConfig?.type || 'All');
  const [excludeType, setExcludeType] = useState(Boolean(searchConfig?.excludeType));
  const [excludeQuery, setExcludeQuery] = useState(searchConfig?.excludeQuery || '');
  const [dateAfter, setDateAfter] = useState(searchConfig?.dateAfter || '');
  const [dateBefore, setDateBefore] = useState(searchConfig?.dateBefore || '');
  const [regexError, setRegexError] = useState<string | null>(null);

  // Search Presets & Recent History Management
  const [presets, setPresets] = useState<SearchPreset[]>(() => {
    try {
      const saved = localStorage.getItem('mhzipy_search_presets');
      if (saved) return JSON.parse(saved);
    } catch {}
    return searchConfig?.presets || [];
  });
  const [recentSearches, setRecentSearches] = useState<SearchPreset[]>(() => {
    try {
      const saved = localStorage.getItem('mhzipy_search_recent');
      if (saved) return JSON.parse(saved);
    } catch {}
    return searchConfig?.recentSearches || [];
  });
  const [isPresetDropdownOpen, setIsPresetDropdownOpen] = useState(false);
  const presetDropdownRef = useRef<HTMLDivElement>(null);

  // Save Modal State
  const [isSaveModalOpen, setIsSaveModalOpen] = useState(false);
  const [presetNameInput, setPresetNameInput] = useState('');

  // Persist presets and recent searches
  const savePresetsToStorage = (newPresets: SearchPreset[]) => {
    setPresets(newPresets);
    try {
      localStorage.setItem('mhzipy_search_presets', JSON.stringify(newPresets));
    } catch {}
  };

  const saveRecentToStorage = (newRecent: SearchPreset[]) => {
    setRecentSearches(newRecent);
    try {
      localStorage.setItem('mhzipy_search_recent', JSON.stringify(newRecent));
    } catch {}
  };

  const applyPreset = (preset: SearchPreset) => {
    const nextQuery = preset.query || '';
    const nextUseRegex = Boolean(preset.useRegex);
    const nextSizeQuery = preset.sizeQuery || '';
    const nextType = preset.type || 'All';
    const nextExcludeType = Boolean(preset.excludeType);
    const nextExcludeQuery = preset.excludeQuery || '';
    const nextDateAfter = preset.dateAfter || '';
    const nextDateBefore = preset.dateBefore || '';
    const nextSearchMode: 'index' | 'directory' =
      !canUseMftIndex && preset.searchMode === 'index'
        ? 'directory'
        : (preset.searchMode || 'directory');
    const nextDirPaths = (preset.directorySearchPaths && preset.directorySearchPaths.length > 0)
      ? new Set(preset.directorySearchPaths)
      : directorySearchPaths;

    setLocalQuery(nextQuery);
    setUseRegex(nextUseRegex);
    setSizeQuery(nextSizeQuery);
    setSelectedType(nextType);
    setExcludeType(nextExcludeType);
    setExcludeQuery(nextExcludeQuery);
    setDateAfter(nextDateAfter);
    setDateBefore(nextDateBefore);
    setSearchMode(nextSearchMode);
    if (preset.directorySearchPaths && preset.directorySearchPaths.length > 0) {
      setDirectorySearchPaths(nextDirPaths);
    }
    if (nextSizeQuery || nextType !== 'All' || nextExcludeQuery || nextDateAfter || nextDateBefore) {
      setShowFilters(true);
    }
    setIsPresetDropdownOpen(false);
    onSearchChange?.(nextQuery);

    if (nextQuery.trim()) {
      void executeSearch({
        query: nextQuery,
        useRegex: nextUseRegex,
        searchMode: nextSearchMode,
        directorySearchPaths: nextDirPaths,
        sizeQuery: nextSizeQuery,
        type: nextType,
        excludeType: nextExcludeType,
        excludeQuery: nextExcludeQuery,
        dateAfter: nextDateAfter,
        dateBefore: nextDateBefore,
      });
    }
  };

  const handleOpenSaveModal = () => {
    const defaultName = localQuery
      ? `Search: ${localQuery.slice(0, 20)}`
      : `${selectedType !== 'All' ? selectedType : 'All'} Files`;
    setPresetNameInput(defaultName);
    setIsSaveModalOpen(true);
    setIsPresetDropdownOpen(false);
  };

  const handleConfirmSavePreset = () => {
    const name = presetNameInput.trim() || 'Untitled Search';
    const newPreset: SearchPreset = {
      id: 'sp_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      name,
      query: localQuery,
      useRegex,
      sizeQuery,
      type: selectedType,
      excludeType,
      excludeQuery,
      dateAfter,
      dateBefore,
      searchMode,
      directorySearchPaths: Array.from(directorySearchPaths),
      createdAt: Date.now()
    };
    const updated = [newPreset, ...presets.filter(p => p.name !== name)];
    savePresetsToStorage(updated);
    setIsSaveModalOpen(false);
  };

  const handleDeletePreset = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    savePresetsToStorage(presets.filter(p => p.id !== id));
  };

  const handleDeleteRecent = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    saveRecentToStorage(recentSearches.filter(r => r.id !== id));
  };

  const handleClearAllRecent = (e: React.MouseEvent) => {
    e.stopPropagation();
    saveRecentToStorage([]);
  };

  const updateQuery = (newQuery: string) => {
    setLocalQuery(newQuery);
    if (!newQuery || !newQuery.trim()) {
      const prevId = searchRunIdRef.current;
      searchRunIdRef.current++;
      if (prevId > 0) {
        invoke('cancel_search', { searchId: prevId }).catch(() => {});
      }
      setIsSearching(false);
      setSearchStopped(false);
      setScannedCount(0);
      setSubmittedQuery('');
      setResults([]);
      onSearchChange?.('');
    }
  };

  // Sync prop to local state (입력값 동기화만 수행, 자동 검색 실행 안 함)
  useEffect(() => {
    setLocalQuery(searchQuery);
    if (!searchQuery || !searchQuery.trim()) {
      const prevId = searchRunIdRef.current;
      searchRunIdRef.current++;
      if (prevId > 0) {
        invoke('cancel_search', { searchId: prevId }).catch(() => {});
      }
      setIsSearching(false);
      setSearchStopped(false);
      setScannedCount(0);
      setSubmittedQuery('');
      setResults([]);
    }
  }, [searchQuery]);

  // 페이지(컴포넌트) 마운트 시 로컬 플래그를 확인해 인덱스 준비 상태를 복원
  useEffect(() => {
    try {
      if (typeof window !== 'undefined') {
        const flag = localStorage.getItem('mft_index_ready');
        if (flag === 'true') {
          setIsIndexReady(true);
        }
      }
    } catch (e) {
      console.warn('Failed to read mft_index_ready from localStorage:', e);
    }
  }, []);

  // Auto-save search config (Debounced, 콜백 레퍼런스 변경 및 무변경 중복 저장 방지)
  const onSaveSearchConfigRef = useRef(onSaveSearchConfig);
  useEffect(() => {
    onSaveSearchConfigRef.current = onSaveSearchConfig;
  }, [onSaveSearchConfig]);

  const lastSavedSearchConfigJsonRef = useRef<string | null>(null);
  useEffect(() => {
    const nextConfig: SearchConfig = {
      query: localQuery,
      useRegex,
      sizeQuery,
      type: selectedType,
      excludeType,
      excludeQuery,
      dateAfter,
      dateBefore,
      showFilters,
      searchMode,
      directorySearchPaths: Array.from(directorySearchPaths),
      presets,
      recentSearches
    };
    const serialized = JSON.stringify(nextConfig);

    // 초기 마운트 시 현재 상태를 기준점으로 기록만 하고 불필요한 디스크 쓰기 생략
    if (lastSavedSearchConfigJsonRef.current === null) {
      lastSavedSearchConfigJsonRef.current = serialized;
      return;
    }
    if (serialized === lastSavedSearchConfigJsonRef.current) {
      return;
    }

    const handler = setTimeout(() => {
      if (!onSaveSearchConfigRef.current) return;
      lastSavedSearchConfigJsonRef.current = serialized;
      onSaveSearchConfigRef.current(nextConfig);
    }, 1000);
    return () => clearTimeout(handler);
  }, [localQuery, useRegex, sizeQuery, selectedType, excludeType, excludeQuery, dateAfter, dateBefore, showFilters, searchMode, directorySearchPaths, presets, recentSearches]);

  // Regex 유효성 검사 및 에러 상태 관리 (사이드 이펙트 분리)
  useEffect(() => {
    if (useRegex && localQuery) {
      try {
        new RegExp(localQuery, 'i');
        setRegexError(null);
      } catch (e) {
        setRegexError('Invalid Regex');
      }
    } else {
      setRegexError(null);
    }
  }, [useRegex, localQuery]);

  // Only sync quickAccess if we don't have a saved config or if directorySearchPaths is empty
  useEffect(() => {
    if (!searchConfig && directorySearchPaths.size === 0) {
      setDirectorySearchPaths(new Set(quickAccess));
    }
  }, [quickAccess, searchConfig]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (folderSelectRef.current && !folderSelectRef.current.contains(event.target as Node)) {
        setIsFolderSelectOpen(false);
      }
      if (presetDropdownRef.current && !presetDropdownRef.current.contains(event.target as Node)) {
        setIsPresetDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  // MFT 인덱싱 실행 함수
  const handleBuildIndex = async () => {
    if (!canUseMftIndex || isIndexing) return;
    setIsIndexing(true);
    try {
      const count = await invoke<number>('build_mft_index');
      setIsIndexReady(true);
      setDialogState({
        open: true,
        title: 'MFT Indexing Complete',
        message: `MFT indexing completed successfully.\nIndexed ${count.toLocaleString()} files and folders in total.`,
      });
    } catch (error) {
      console.error('Indexing failed:', error);
      setIsIndexReady(false);
      setDialogState({
        open: true,
        title: 'MFT Indexing Error',
        message: `An error occurred during MFT indexing:\n\n${String(error)}\n\n💡 Tip: Direct access to volume MFT (e.g., C:) may require running MHFiles as Administrator.`,
      });
    } finally {
      setIsIndexing(false);
    }
  };

  // 앱 시작 시 인덱스 로딩 및 실시간 파일 변경 감지
  useEffect(() => {
    if (!canUseMftIndex) return;
    let unlisten: UnlistenFn | undefined;
    let unlistenIndexReady: UnlistenFn | undefined;

    // 백엔드에서 인덱스가 준비되었다는 이벤트를 수신
    const setupIndexReadyListener = async () => {
      unlistenIndexReady = await listen<boolean>('index-ready', (event) => {
        if (event.payload) {
          console.log("Index is ready from saved file.");
          setIsIndexReady(true);
        }
      });
    }

    // 파일 변경 이벤트 리스너 설정
    const setupListener = async () => {
      unlisten = await listen<FileChangePayload[]>('file-changes', (event) => {
        if (!event.payload || event.payload.length === 0) return;
        const lowerSubmitted = submittedQuery ? submittedQuery.toLowerCase() : '';
        setResults(currentResults => {
          let nextResults: FileData[] | null = null;
          for (const change of event.payload) {
            if (change.action === 'delete') {
              const source: FileData[] = nextResults ?? currentResults;
              if (source.length === 0) continue;
              const idx = source.findIndex((r: FileData) => r.path === change.path);
              if (idx !== -1) {
                nextResults = source.filter((r: FileData) => r.path !== change.path);
              }
            } else if (change.action === 'create') {
              // 현재 실행된 검색어와 일치하는 경우에만 추가
              if (!lowerSubmitted) continue;
              const name = change.path.split(/[/\\]/).pop() || change.path;
              if (name.toLowerCase().includes(lowerSubmitted)) {
                const source: FileData[] = nextResults ?? currentResults;
                // 중복 방지
                if (!source.some((r: FileData) => r.path === change.path)) {
                  if (!nextResults) nextResults = [...currentResults];
                  const ext = name.lastIndexOf('.') > 0 ? name.split('.').pop() || '' : '';
                  const newFile: FileData = {
                    name,
                    path: change.path,
                    isDirectory: change.is_dir,
                    size: 0, // 실시간 정보는 stat 호출이 필요하나, 일단 0으로 둠
                    extension: ext,
                    type: change.is_dir ? 'Folder' : `${ext.toUpperCase()} File`,
                    mtime: new Date(),
                    birthtime: new Date(),
                    atime: new Date(),
                    readonly: false,
                  };
                  nextResults.push(newFile);
                }
              }
            }
          }
          return nextResults ?? currentResults;
        });
      });
    };

    setupIndexReadyListener();
    setupListener();

    return () => {
      unlisten?.();
      unlistenIndexReady?.();
    }
  }, [submittedQuery, canUseMftIndex]); // 실행된 검색어가 변경될 때마다 리스너의 로직이 최신 검색어를 참조하도록 함

  // 진행 중인 검색 중단 (지금까지 찾은 결과 유지)
  const handleStopSearch = useCallback(() => {
    const activeId = searchRunIdRef.current;
    if (activeId <= 0) return;
    stoppedRunIdRef.current = activeId;
    setIsSearching(false);
    setSearchStopped(true);
    invoke('cancel_search', { searchId: activeId }).catch(() => {});
  }, []);

  // 명시적 검색 실행 함수 (검색 버튼 클릭 또는 Enter 키 입력 시에만 실행)
  const executeSearch = useCallback(async (override?: {
    query?: string;
    useRegex?: boolean;
    searchMode?: 'index' | 'directory';
    directorySearchPaths?: Set<string>;
    sizeQuery?: string;
    type?: string;
    excludeType?: boolean;
    excludeQuery?: string;
    dateAfter?: string;
    dateBefore?: string;
  }) => {
    const rawQuery = override?.query !== undefined ? override.query : localQuery;
    const trimmedQuery = rawQuery.trim();
    const targetUseRegex = override?.useRegex !== undefined ? override.useRegex : useRegex;
    const requestedMode = override?.searchMode !== undefined ? override.searchMode : searchMode;
    const targetMode: 'index' | 'directory' =
      !canUseMftIndex && requestedMode === 'index' ? 'directory' : requestedMode;
    const targetDirPaths = override?.directorySearchPaths !== undefined ? override.directorySearchPaths : directorySearchPaths;
    const targetSizeQuery = override?.sizeQuery !== undefined ? override.sizeQuery : sizeQuery;
    const targetType = override?.type !== undefined ? override.type : selectedType;
    const targetExcludeType = override?.excludeType !== undefined ? override.excludeType : excludeType;
    const targetExcludeQuery = override?.excludeQuery !== undefined ? override.excludeQuery : excludeQuery;
    const targetExcludeTerms = parseExcludeTerms(targetExcludeQuery);
    const targetDateAfter = override?.dateAfter !== undefined ? override.dateAfter : dateAfter;
    const targetDateBefore = override?.dateBefore !== undefined ? override.dateBefore : dateBefore;

    if (!trimmedQuery) {
      const prevId = searchRunIdRef.current;
      searchRunIdRef.current++;
      if (prevId > 0) invoke('cancel_search', { searchId: prevId }).catch(() => {});
      setSubmittedQuery('');
      setResults([]);
      setSearchStopped(false);
      setScannedCount(0);
      setIsSearching(false);
      onSearchChange?.('');
      return;
    }

    if (targetUseRegex) {
      try {
        new RegExp(trimmedQuery, 'i');
      } catch {
        setRegexError('Invalid Regex');
        return;
      }
    }

    if (targetMode === 'index' && !isIndexReady) {
      setDialogState({
        open: true,
        title: t('search.mftIndex', { defaultValue: 'Instant' }),
        message: 'Index is not ready yet. Please click "Build Index" first or switch to Standard mode.',
      });
      return;
    }

    if (targetMode === 'directory' && targetDirPaths.size === 0) {
      setDialogState({
        open: true,
        title: t('search.folder', { defaultValue: 'Standard' }),
        message: 'Please select at least one folder to search.',
      });
      return;
    }

    const prevId = searchRunIdRef.current;
    if (prevId > 0) {
      invoke('cancel_search', { searchId: prevId }).catch(() => {});
    }

    const runId = prevId + 1;
    searchRunIdRef.current = runId;
    stoppedRunIdRef.current = 0;

    setSubmittedQuery(trimmedQuery);
    setSubmittedUseRegex(targetUseRegex);
    setSearchStopped(false);
    setScannedCount(0);
    setResults([]);
    setIsSearching(true);
    onSearchChange?.(trimmedQuery);

    try {
      let finalFiles: FileData[] = [];
      let wasCancelled = false;

      if (targetMode === 'index') {
        const searchRoots = targetDirPaths.size > 0
          ? getOptimalSearchRoots(Array.from(targetDirPaths))
          : [];
        const paths = await invoke<string[]>('search_mft', {
          query: trimmedQuery,
          useRegex: targetUseRegex,
          folderPaths: searchRoots.length > 0 ? searchRoots : null,
          fileType: targetType !== 'All' ? targetType : null,
          excludeFileType: targetExcludeType,
          excludeTerms: targetExcludeTerms.length > 0 ? targetExcludeTerms : null,
          searchId: runId,
        });
        if (!isMountedRef.current || runId !== searchRunIdRef.current) return;

        if (stoppedRunIdRef.current === runId) {
          wasCancelled = true;
        } else {
          const limitedPaths = paths.slice(0, 500);
          const entries = await invoke<RustDirectoryEntry[]>('get_files_metadata', {
            paths: limitedPaths,
            searchId: runId,
          });
          if (!isMountedRef.current || runId !== searchRunIdRef.current) return;
          finalFiles = entries.map(toFileData);
          setScannedCount(paths.length);
          wasCancelled = stoppedRunIdRef.current === runId;
        }
      } else {
        const searchRoots = getOptimalSearchRoots(Array.from(targetDirPaths));
        const res = await invoke<CancellableSearchResult>('search_directories_cancellable', {
          paths: searchRoots,
          query: trimmedQuery,
          useRegex: targetUseRegex,
          searchId: runId,
          fileType: targetType !== 'All' ? targetType : null,
          excludeFileType: targetExcludeType,
          excludeTerms: targetExcludeTerms.length > 0 ? targetExcludeTerms : null,
        });
        if (!isMountedRef.current || runId !== searchRunIdRef.current) return;
        finalFiles = res.entries.map(toFileData);
        setScannedCount(res.scanned);
        wasCancelled = res.cancelled || stoppedRunIdRef.current === runId;
      }

      if (!isMountedRef.current || runId !== searchRunIdRef.current) return;

      // 중단된 경우에도 지금까지 수집된 결과를 반영하여 표시
      setResults(finalFiles);
      setSearchStopped(wasCancelled);

      if (!wasCancelled && trimmedQuery.length >= 2) {
        setRecentSearches(prevRecent => {
          const currentItem: SearchPreset = {
            id: 'rc_' + Date.now(),
            name: trimmedQuery,
            query: trimmedQuery,
            useRegex: targetUseRegex,
            sizeQuery: targetSizeQuery,
            type: targetType,
            excludeType: targetExcludeType,
            excludeQuery: targetExcludeQuery,
            dateAfter: targetDateAfter,
            dateBefore: targetDateBefore,
            searchMode: targetMode,
            directorySearchPaths: Array.from(targetDirPaths),
            createdAt: Date.now()
          };
          const filtered = prevRecent.filter(r =>
            r.query !== currentItem.query ||
            r.useRegex !== currentItem.useRegex ||
            r.type !== currentItem.type ||
            r.sizeQuery !== currentItem.sizeQuery
          );
          const updated = [currentItem, ...filtered].slice(0, 8);
          try {
            localStorage.setItem('mhzipy_search_recent', JSON.stringify(updated));
          } catch {}
          return updated;
        });
      }
    } catch (e) {
      console.error("Search failed:", e);
    } finally {
      if (isMountedRef.current && runId === searchRunIdRef.current) {
        setIsSearching(false);
      }
    }
  }, [
    localQuery,
    useRegex,
    searchMode,
    directorySearchPaths,
    sizeQuery,
    selectedType,
    excludeType,
    excludeQuery,
    dateAfter,
    dateBefore,
    isIndexReady,
    canUseMftIndex,
    onSearchChange,
    t,
  ]);

  // SearchView 내부 파일 작업(삭제/이름 변경 등)으로 localRefresh가 증가한 경우에만 직전 검색어 재조회
  useEffect(() => {
    if (localRefresh > 0 && submittedQuery) {
      void executeSearch({ query: submittedQuery, useRegex: submittedUseRegex });
    }
  }, [localRefresh]);

  // --- Client-Side Filtering Logic ---
  const filteredResults = useMemo(() => {
    const parsedSize = parseSizeQuery(sizeQuery);
    let regex: RegExp | null = null;
    const allExcludes = parseExcludeTerms(excludeQuery);

    if (submittedUseRegex && submittedQuery) {
      try {
        regex = new RegExp(submittedQuery, 'i');
      } catch (e) {
      }
    } else if (!submittedUseRegex && submittedQuery) {
      for (const tok of submittedQuery.split(/\s+/)) {
        if (tok.length > 1 && tok.startsWith('-')) {
          const ex = tok.slice(1).replace(/\//g, '\\').toLowerCase();
          if (ex && !allExcludes.includes(ex)) {
            allExcludes.push(ex);
          }
        }
      }
    }

    return results.filter(file => {
      // 1. Regex Filter (Client-side refinement)
      if (submittedUseRegex && regex) {
        if (!regex.test(file.name)) return false;
      }

      // 1.5. Exclude Terms Filter (Name & Path)
      if (allExcludes.length > 0) {
        const lowerPath = file.path.replace(/\//g, '\\').toLowerCase();
        const lowerName = file.name.toLowerCase();
        if (allExcludes.some(ex => lowerName.includes(ex) || lowerPath.includes(ex))) {
          return false;
        }
      }

      // 2. Type Filter (supports Include / Exclude toggle)
      if (selectedType !== 'All') {
        const ext = file.extension.toLowerCase();
        let typeMatch = true;
        if (selectedType === 'Folder') { typeMatch = file.isDirectory; }
        else if (selectedType === 'Image') { typeMatch = !file.isDirectory && ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg'].includes(ext); }
        else if (selectedType === 'Video') { typeMatch = !file.isDirectory && ['mp4', 'mkv', 'avi', 'mov', 'webm'].includes(ext); }
        else if (selectedType === 'Audio') { typeMatch = !file.isDirectory && ['mp3', 'wav', 'ogg', 'flac'].includes(ext); }
        else if (selectedType === 'Archive') { typeMatch = !file.isDirectory && ['zip', 'rar', '7z', 'tar', 'gz'].includes(ext); }
        else if (selectedType === 'Document') { typeMatch = !file.isDirectory && ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md'].includes(ext); }
        else if (selectedType === 'Code') { typeMatch = !file.isDirectory && ['js', 'ts', 'tsx', 'jsx', 'html', 'css', 'json', 'rs', 'py', 'java'].includes(ext); }
        if (excludeType ? typeMatch : !typeMatch) return false;
      }

      // 3. Date Filter
      if (file.mtime) {
        const modifiedDate = new Date(file.mtime);
        if (dateAfter && modifiedDate < new Date(dateAfter)) return false;
        if (dateBefore) {
          const d = new Date(dateBefore);
          d.setHours(23, 59, 59, 999);
          if (modifiedDate > d) return false;
        }
      }

      // 4. Size Filter
      if (parsedSize) {
        const { operator, bytes } = parsedSize;
        if (operator === '>' && file.size <= bytes) return false;
        if (operator === '<' && file.size >= bytes) return false;
        if (operator === '>=' && file.size < bytes) return false;
        if (operator === '<=' && file.size > bytes) return false;
        if (operator === '=' && Math.floor(file.size / 1024) !== Math.floor(bytes / 1024)) return false;
      }

      return true;
    });
  }, [results, submittedQuery, submittedUseRegex, sizeQuery, selectedType, excludeType, excludeQuery, dateAfter, dateBefore]);


  const handleSelectFolder = async () => {
    const selected = await open({
      directory: true,
      multiple: false,
    });
    if (selected && typeof selected === 'string') {
      setDirectorySearchPaths(prev => new Set(prev).add(selected));
    }
  };

  const handleToggleDirectoryPath = (path: string) => {
    setDirectorySearchPaths(prev => {
      const newPaths = new Set(prev);
      newPaths.has(path) ? newPaths.delete(path) : newPaths.add(path);
      return newPaths;
    });
  };

  const handleFileListFocus = useCallback(() => { }, []);

  return (
    <div style={{ display: 'flex', flex: 1, minHeight: 0, width: '100%', flexDirection: 'column', backgroundColor: '#0b0f19' }}>
      {/* Header & Search Bar Area */}
      <div style={{ padding: '14px 20px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)', backgroundColor: '#0f172a', display: 'flex', flexDirection: 'column', gap: '12px' }}>

        {/* Top Row: Title & Search Mode */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <h2 style={{ margin: 0, fontSize: '1.15em', color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '6px' }}>
              🔍 <span style={{ fontWeight: '700', color: '#38bdf8' }}>{t('search.title', { defaultValue: 'Quick Access Folder Search' })}</span>
            </h2>
          </div>

          <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
            {canUseMftIndex && searchMode === 'index' && (
              <button
                onClick={handleBuildIndex}
                disabled={isIndexing}
                title="Re-index NTFS Master File Table"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '5px 12px',
                  cursor: isIndexing ? 'wait' : 'pointer',
                  backgroundColor: isIndexing ? '#475569' : (isIndexReady ? '#10b981' : '#0284c7'),
                  color: 'white',
                  border: 'none',
                  borderRadius: '7px',
                  fontSize: '0.82em',
                  fontWeight: '600',
                  boxShadow: '0 2px 4px rgba(0,0,0,0.2)',
                  transition: 'all 0.15s'
                }}
              >
                {isIndexing
                  ? '⏳ Indexing...'
                  : (isIndexReady
                    ? `🔄 ${t('search.refreshIndex', { defaultValue: 'Refresh Index' })}`
                    : `🚀 ${t('search.buildIndex', { defaultValue: 'Build Index' })}`)}
              </button>
            )}

            {mftChangeMonitorEnabled && (
              <button
                type="button"
                onClick={() => setChangeMonitorOpen(true)}
                title="MFT Change Monitor (Save Snapshot & Compare Changes)"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '5px',
                  padding: '5px 11px',
                  cursor: 'pointer',
                  backgroundColor: 'rgba(14, 165, 233, 0.16)',
                  color: '#38bdf8',
                  border: '1px solid rgba(56, 189, 248, 0.42)',
                  borderRadius: '7px',
                  fontSize: '0.82em',
                  fontWeight: '600',
                  transition: 'all 0.15s'
                }}
              >
                📊 Change Monitor
              </button>
            )}

            <div style={{ display: 'flex', gap: '4px', backgroundColor: '#1e293b', padding: '3px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
              <label
                title={
                  canUseMftIndex
                    ? t('search.instantTooltip', { defaultValue: 'Uses a pre-built index (NTFS MFT) for near-instant search across C: and selected folders.' })
                    : t('search.mftDisabledTooltip', { defaultValue: 'MFT Index is disabled in Preferences.' })
                }
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  cursor: canUseMftIndex ? 'pointer' : 'not-allowed',
                  padding: '3px 10px',
                  borderRadius: '6px',
                  backgroundColor: canUseMftIndex && searchMode === 'index' ? '#38bdf8' : 'transparent',
                  opacity: canUseMftIndex ? 1 : 0.4,
                  transition: 'all 0.15s',
                }}
              >
                <input
                  type="radio"
                  checked={canUseMftIndex && searchMode === 'index'}
                  disabled={!canUseMftIndex}
                  onChange={() => {
                    if (canUseMftIndex) setSearchMode('index');
                  }}
                  style={{ display: 'none' }}
                />
                <span style={{ fontSize: '0.82em', fontWeight: canUseMftIndex && searchMode === 'index' ? '700' : '500', color: canUseMftIndex && searchMode === 'index' ? '#0f172a' : '#94a3b8' }}>⚡ {t('search.mftIndex', { defaultValue: 'Instant' })}</span>
              </label>
              <label
                title={t('search.standardTooltip', { defaultValue: 'Scans selected folders, external drives, or network folders live without an index.' })}
                style={{ display: 'flex', alignItems: 'center', cursor: 'pointer', padding: '3px 10px', borderRadius: '6px', backgroundColor: searchMode === 'directory' ? '#38bdf8' : 'transparent', transition: 'all 0.15s' }}
              >
                <input type="radio" checked={searchMode === 'directory'} onChange={() => setSearchMode('directory')} style={{ display: 'none' }} />
                <span style={{ fontSize: '0.82em', fontWeight: searchMode === 'directory' ? '700' : '500', color: searchMode === 'directory' ? '#0f172a' : '#94a3b8' }}>📂 {t('search.folder', { defaultValue: 'Standard' })}</span>
              </label>
            </div>

            <button
              onClick={() => setShowFilters(!showFilters)}
              style={{
                display: 'flex', alignItems: 'center', gap: '6px', padding: '5px 12px', borderRadius: '7px',
                backgroundColor: showFilters ? '#0284c7' : '#1e293b', color: showFilters ? '#ffffff' : '#94a3b8',
                border: '1px solid rgba(255, 255, 255, 0.12)', cursor: 'pointer', fontSize: '0.82em', fontWeight: '600', transition: 'all 0.15s'
              }}
            >
              <span>⚙️ {t('search.filterSettings', { defaultValue: 'Filter Settings' })}</span>
              {(excludeQuery.trim() || selectedType !== 'All' || sizeQuery.trim() || dateAfter || dateBefore) && (
                <span
                  style={{
                    width: '7px',
                    height: '7px',
                    borderRadius: '50%',
                    backgroundColor: (excludeQuery.trim() || (selectedType !== 'All' && excludeType)) ? '#f87171' : '#38bdf8',
                    display: 'inline-block',
                  }}
                />
              )}
            </button>

            {/* Presets & Recent Dropdown Anchor */}
            <div style={{ position: 'relative' }} ref={presetDropdownRef}>
              <button
                onClick={() => setIsPresetDropdownOpen(!isPresetDropdownOpen)}
                title="Saved Search Presets & History"
                style={{
                  display: 'flex', alignItems: 'center', gap: '6px', padding: '5px 12px', borderRadius: '7px',
                  backgroundColor: isPresetDropdownOpen ? '#3b82f6' : '#1e293b',
                  color: isPresetDropdownOpen ? '#ffffff' : '#cbd5e1',
                  border: '1px solid rgba(255, 255, 255, 0.12)', cursor: 'pointer', fontSize: '0.82em', fontWeight: '600', transition: 'all 0.15s'
                }}
              >
                <span>⭐ Presets</span>
                <span style={{ fontSize: '0.75em', opacity: 0.8 }}>▼</span>
              </button>

              {isPresetDropdownOpen && (
                <div
                  style={{
                    position: 'absolute',
                    top: '100%',
                    right: 0,
                    marginTop: '6px',
                    width: '320px',
                    backgroundColor: '#0f172a',
                    border: '1px solid rgba(255, 255, 255, 0.15)',
                    borderRadius: '8px',
                    boxShadow: '0 12px 28px rgba(0,0,0,0.5)',
                    zIndex: 1100,
                    overflow: 'hidden',
                    display: 'flex',
                    flexDirection: 'column'
                  }}
                >
                  {/* Action Header: Save Current Search */}
                  <div style={{ padding: '8px 10px', backgroundColor: '#1e293b', borderBottom: '1px solid rgba(255, 255, 255, 0.08)' }}>
                    <button
                      onClick={handleOpenSaveModal}
                      style={{
                        width: '100%',
                        padding: '6px 10px',
                        backgroundColor: '#2563eb',
                        border: '1px solid #3b82f6',
                        borderRadius: '6px',
                        color: '#ffffff',
                        fontSize: '0.82em',
                        fontWeight: '600',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '6px',
                        boxShadow: '0 2px 6px rgba(37,99,235,0.3)'
                      }}
                    >
                      <span>💾</span>
                      <span>Save Current Search Criteria...</span>
                    </button>
                  </div>

                  <div style={{ maxHeight: '360px', overflowY: 'auto' }}>
                    {/* Section 1: Saved Presets */}
                    <div style={{ padding: '8px 12px 4px 12px', fontSize: '0.75em', fontWeight: '700', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                      Saved Presets ({presets.length})
                    </div>
                    {presets.length === 0 ? (
                      <div style={{ padding: '8px 16px', fontSize: '0.8em', color: '#64748b', fontStyle: 'italic' }}>
                        No saved presets yet. Click "Save Current Search Criteria" above.
                      </div>
                    ) : (
                      presets.map(p => (
                        <div
                          key={p.id}
                          onClick={() => applyPreset(p)}
                          style={{
                            padding: '7px 12px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            cursor: 'pointer',
                            borderBottom: '1px solid rgba(255, 255, 255, 0.04)',
                            transition: 'background 0.12s'
                          }}
                          onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'rgba(56, 189, 248, 0.12)'; }}
                          onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
                        >
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', overflow: 'hidden', paddingRight: '8px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <span style={{ fontSize: '0.9em' }}>⭐</span>
                              <span style={{ fontSize: '0.85em', fontWeight: '600', color: '#f8fafc', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {p.name}
                              </span>
                              {p.useRegex && (
                                <span style={{ fontSize: '0.65em', padding: '1px 4px', borderRadius: '3px', backgroundColor: '#0284c7', color: '#fff', fontWeight: 'bold' }}>
                                  REGEX
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: '0.74em', color: '#94a3b8', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {p.query ? `"${p.query}"` : '(No keyword)'}
                              {p.type !== 'All' ? ` • ${p.excludeType ? '≠' : ''}${p.type}` : ''}
                              {p.excludeQuery ? ` • 🚫${p.excludeQuery}` : ''}
                              {p.sizeQuery ? ` • ${p.sizeQuery}` : ''}
                              {p.searchMode === 'index' ? ' • Instant' : ' • Standard'}
                            </div>
                          </div>
                          <button
                            onClick={(e) => handleDeletePreset(p.id, e)}
                            title="Delete Preset"
                            style={{
                              background: 'none',
                              border: 'none',
                              color: '#64748b',
                              cursor: 'pointer',
                              padding: '2px 5px',
                              borderRadius: '4px',
                              fontSize: '0.85em'
                            }}
                            onMouseEnter={(e) => { e.currentTarget.style.color = '#ef4444'; }}
                            onMouseLeave={(e) => { e.currentTarget.style.color = '#64748b'; }}
                          >
                            ✕
                          </button>
                        </div>
                      ))
                    )}

                    {/* Section 2: Recent Searches */}
                    <div style={{ padding: '12px 12px 4px 12px', fontSize: '0.75em', fontWeight: '700', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.04em', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span>Recent Searches ({recentSearches.length})</span>
                      {recentSearches.length > 0 && (
                        <button
                          onClick={handleClearAllRecent}
                          style={{ background: 'none', border: 'none', color: '#64748b', fontSize: '0.9em', cursor: 'pointer', padding: 0 }}
                          title="Clear all recent searches"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    {recentSearches.length === 0 ? (
                      <div style={{ padding: '8px 16px', fontSize: '0.8em', color: '#64748b', fontStyle: 'italic' }}>
                        No recent searches.
                      </div>
                    ) : (
                      recentSearches.map(r => (
                        <div
                          key={r.id}
                          onClick={() => applyPreset(r)}
                          style={{
                            padding: '6px 12px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            cursor: 'pointer',
                            borderBottom: '1px solid rgba(255, 255, 255, 0.04)',
                            transition: 'background 0.12s'
                          }}
                          onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'rgba(255, 255, 255, 0.06)'; }}
                          onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', overflow: 'hidden', paddingRight: '8px' }}>
                            <span style={{ fontSize: '0.85em', color: '#94a3b8' }}>🕒</span>
                            <span style={{ fontSize: '0.83em', color: '#e2e8f0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {r.query}
                            </span>
                            {r.useRegex && (
                              <span style={{ fontSize: '0.62em', padding: '1px 3px', borderRadius: '3px', backgroundColor: '#334155', color: '#38bdf8', fontWeight: 'bold' }}>
                                REGEX
                              </span>
                            )}
                            {r.type !== 'All' && (
                              <span style={{ fontSize: '0.7em', color: '#94a3b8' }}>[{r.type}]</span>
                            )}
                          </div>
                          <button
                            onClick={(e) => handleDeleteRecent(r.id, e)}
                            title="Remove from history"
                            style={{
                              background: 'none',
                              border: 'none',
                              color: '#64748b',
                              cursor: 'pointer',
                              padding: '2px 4px',
                              borderRadius: '4px',
                              fontSize: '0.8em'
                            }}
                            onMouseEnter={(e) => { e.currentTarget.style.color = '#ef4444'; }}
                            onMouseLeave={(e) => { e.currentTarget.style.color = '#64748b'; }}
                          >
                            ✕
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Search Input Row */}
        <div style={{ display: 'flex', alignItems: 'stretch', gap: '8px' }}>
          <div style={{ position: 'relative', flex: 1 }}>
            <div style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8', fontSize: '1em', pointerEvents: 'none' }}>
              {isSearching ? '⏳' : '🔎'}
            </div>
            <input
              type="text"
              placeholder={useRegex ? t('search.placeholderRegex', "Search with Regex (e.g. ^report.*\\.pdf$)") : t('search.placeholderNormal', "Enter file name to search...")}
              value={localQuery}
              onChange={(e) => updateQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void executeSearch();
                }
              }}
              style={{
                width: '100%', padding: '9px 110px 9px 38px', borderRadius: '8px',
                backgroundColor: '#1e293b',
                color: '#f8fafc',
                border: regexError ? '1px solid #ef4444' : '1px solid rgba(255, 255, 255, 0.12)',
                fontSize: '0.95em', outline: 'none', transition: 'all 0.15s', boxSizing: 'border-box'
              }}
              onFocus={(e) => {
                e.currentTarget.style.borderColor = regexError ? '#ef4444' : '#38bdf8';
                e.currentTarget.style.boxShadow = regexError ? 'none' : '0 0 0 1px #38bdf8';
              }}
              onBlur={(e) => {
                e.currentTarget.style.borderColor = regexError ? '#ef4444' : 'rgba(255, 255, 255, 0.12)';
                e.currentTarget.style.boxShadow = 'none';
              }}
              autoFocus
            />
            <div style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer', backgroundColor: '#0f172a', border: '1px solid rgba(255, 255, 255, 0.08)', padding: '3px 8px', borderRadius: '5px' }}>
                <input
                  type="checkbox"
                  checked={useRegex}
                  onChange={(e) => setUseRegex(e.target.checked)}
                  style={{ cursor: 'pointer' }}
                />
                <span style={{ fontSize: '0.72em', fontWeight: 'bold', color: '#38bdf8' }}>REGEX</span>
              </label>
              {localQuery && (
                <button
                  type="button"
                  onClick={() => updateQuery('')}
                  title={t('toolbar.clearFilter', { defaultValue: 'Clear' })}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#94a3b8', fontSize: '1em', padding: '0 4px' }}
                >
                  ✕
                </button>
              )}
            </div>
          </div>

          {isSearching ? (
            <button
              type="button"
              onClick={handleStopSearch}
              title={t('search.stopSearch', { defaultValue: 'Stop Search' })}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                padding: '0 18px',
                borderRadius: '8px',
                border: '1px solid rgba(248, 113, 113, 0.45)',
                backgroundColor: '#dc2626',
                color: '#ffffff',
                fontSize: '0.9em',
                fontWeight: '700',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
                flexShrink: 0,
                boxShadow: '0 2px 8px rgba(220, 38, 38, 0.38)',
                transition: 'all 0.15s'
              }}
            >
              <span>⏹</span>
              <span>{t('search.stopButton', { defaultValue: 'Stop' })}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void executeSearch()}
              disabled={!localQuery.trim() || !!regexError}
              title={t('search.pressSearchHint', { defaultValue: 'Click Search or press Enter to search' })}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                padding: '0 18px',
                borderRadius: '8px',
                border: 'none',
                backgroundColor: (!localQuery.trim() || !!regexError) ? '#334155' : '#2563eb',
                color: (!localQuery.trim() || !!regexError) ? '#94a3b8' : '#ffffff',
                fontSize: '0.9em',
                fontWeight: '700',
                cursor: (!localQuery.trim() || !!regexError) ? 'not-allowed' : 'pointer',
                whiteSpace: 'nowrap',
                flexShrink: 0,
                boxShadow: (!localQuery.trim() || !!regexError) ? 'none' : '0 2px 8px rgba(37, 99, 235, 0.35)',
                transition: 'all 0.15s'
              }}
            >
              <span>🔍</span>
              <span>{t('search.searchButton', { defaultValue: 'Search' })}</span>
            </button>
          )}
        </div>

        {regexError && (
          <div style={{ color: '#f87171', fontSize: '0.82em', fontWeight: '500', paddingLeft: '4px' }}>
            ⚠️ {regexError}: Invalid Regex format.
          </div>
        )}

        {/* Advanced Filters Panel */}
        {showFilters && (
          <div style={{ backgroundColor: '#151d2f', border: '1px solid rgba(255, 255, 255, 0.08)', borderRadius: '8px', padding: '14px', marginTop: '2px' }}>
            {/* Helper Tooltip */}
            <div style={{ backgroundColor: 'rgba(56, 189, 248, 0.08)', border: '1px solid rgba(56, 189, 248, 0.2)', borderRadius: '6px', padding: '8px 12px', marginBottom: '12px', fontSize: '0.82em', color: '#bae6fd' }}>
              <div style={{ fontWeight: 'bold', marginBottom: '4px', color: '#38bdf8' }}>💡 Search Tips</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' }}>
                <div>
                  <span style={{ fontWeight: '600' }}>Exclude:</span> <code>-word</code> (e.g. <code>report -draft</code>)
                </div>
                <div>
                  <span style={{ fontWeight: '600' }}>Regex:</span> <code>^</code>(Start), <code>$</code>(End), <code>.*</code>(Contains)
                </div>
                <div>
                  <span style={{ fontWeight: '600' }}>Size:</span> <code>{'>'} 10MB</code>, <code>{'<'} 1GB</code>
                </div>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
              {/* Exclude Keywords / Path Filter */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#f87171' }}>
                  🚫 {t('search.exclude', { defaultValue: 'Exclude (Name / Path)' })}
                </label>
                <input
                  type="text"
                  value={excludeQuery}
                  onChange={(e) => setExcludeQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && localQuery.trim()) {
                      e.preventDefault();
                      void executeSearch();
                    }
                  }}
                  placeholder={t('search.excludePlaceholder', 'e.g. node_modules, .tmp, backup')}
                  style={{
                    padding: '6px 10px',
                    border: excludeQuery.trim() ? '1px solid rgba(248, 113, 113, 0.55)' : '1px solid rgba(255, 255, 255, 0.12)',
                    borderRadius: '6px',
                    backgroundColor: '#1e293b',
                    color: '#f8fafc',
                    fontSize: '0.88em',
                    outline: 'none'
                  }}
                />
              </div>

              {/* Type Filter with Include / Exclude toggle */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                  <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#94a3b8' }}>📂 {t('search.fileType', { defaultValue: 'File Type' })}</label>
                  {selectedType !== 'All' && (
                    <div style={{ display: 'inline-flex', borderRadius: '5px', overflow: 'hidden', border: '1px solid rgba(255, 255, 255, 0.12)', fontSize: '0.72em' }}>
                      <button
                        type="button"
                        onClick={() => setExcludeType(false)}
                        style={{
                          padding: '1px 7px',
                          border: 'none',
                          cursor: 'pointer',
                          fontWeight: !excludeType ? 700 : 500,
                          backgroundColor: !excludeType ? '#0284c7' : '#0f172a',
                          color: !excludeType ? '#ffffff' : '#94a3b8',
                        }}
                      >
                        {t('search.include', { defaultValue: 'Include' })}
                      </button>
                      <button
                        type="button"
                        onClick={() => setExcludeType(true)}
                        style={{
                          padding: '1px 7px',
                          border: 'none',
                          cursor: 'pointer',
                          fontWeight: excludeType ? 700 : 500,
                          backgroundColor: excludeType ? '#dc2626' : '#0f172a',
                          color: excludeType ? '#ffffff' : '#94a3b8',
                        }}
                      >
                        {t('search.excludeShort', { defaultValue: 'Exclude' })}
                      </button>
                    </div>
                  )}
                </div>
                <select
                  value={selectedType}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSelectedType(next);
                    if (next === 'All') setExcludeType(false);
                  }}
                  style={{
                    padding: '6px 8px',
                    borderRadius: '6px',
                    border: selectedType !== 'All' && excludeType
                      ? '1px solid rgba(248, 113, 113, 0.55)'
                      : '1px solid rgba(255, 255, 255, 0.12)',
                    backgroundColor: '#1e293b',
                    color: '#f8fafc',
                    fontSize: '0.88em',
                    outline: 'none'
                  }}
                >
                  {FILE_TYPES.map(t => <option key={t} value={t} style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t}</option>)}
                </select>
              </div>

              {/* Size Filter */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#94a3b8' }}>⚖️ {t('search.fileSize', { defaultValue: 'File Size' })}</label>
                <input
                  type="text"
                  value={sizeQuery}
                  onChange={(e) => setSizeQuery(e.target.value)}
                  placeholder={t('search.sizePlaceholder', "e.g. > 10MB")}
                  style={{ padding: '6px 10px', border: '1px solid rgba(255, 255, 255, 0.12)', borderRadius: '6px', backgroundColor: '#1e293b', color: '#f8fafc', fontSize: '0.88em', outline: 'none' }}
                />
              </div>

              {/* Date Filters */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#94a3b8' }}>📅 {t('search.dateModifiedAfter', { defaultValue: 'Date Modified (After)' })}</label>
                <input
                  type="date"
                  value={dateAfter}
                  onChange={(e) => setDateAfter(e.target.value)}
                  style={{ padding: '6px 8px', borderRadius: '6px', border: '1px solid rgba(255, 255, 255, 0.12)', backgroundColor: '#1e293b', color: '#f8fafc', fontSize: '0.88em', outline: 'none', colorScheme: 'dark' }}
                />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#94a3b8' }}>📅 {t('search.dateModifiedBefore', { defaultValue: 'Date Modified (Before)' })}</label>
                <input
                  type="date"
                  value={dateBefore}
                  onChange={(e) => setDateBefore(e.target.value)}
                  style={{ padding: '6px 8px', borderRadius: '6px', border: '1px solid rgba(255, 255, 255, 0.12)', backgroundColor: '#1e293b', color: '#f8fafc', fontSize: '0.88em', outline: 'none', colorScheme: 'dark' }}
                />
              </div>
            </div>
          </div>
        )}

        {/* Folder Filter Selector (Available in both Folder Search and MFT Index modes) */}
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '2px' }}>
          <div style={{ position: 'relative', width: '100%' }} ref={folderSelectRef}>
            <div
              onClick={() => setIsFolderSelectOpen(!isFolderSelectOpen)}
              style={{
                border: '1px solid rgba(255, 255, 255, 0.12)',
                padding: '7px 12px',
                borderRadius: '7px',
                cursor: 'pointer',
                backgroundColor: '#1e293b',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                fontSize: '0.88em',
                color: '#e2e8f0'
              }}
            >
              <span
                style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                title={Array.from(directorySearchPaths).join('\n')}
              >
                {directorySearchPaths.size === 0
                  ? (searchMode === 'index'
                    ? '📂 ' + t('search.allIndexedDrives', { defaultValue: 'All Indexed Drives (Click to filter by folders...)' })
                    : '📂 ' + t('search.selectFolder', { defaultValue: 'Select folder to search (includes Quick Access)...' }))
                  : `📂 ${Array.from(directorySearchPaths).join(', ')}`}
              </span>
              <span style={{ fontSize: '0.8em', marginLeft: '6px', color: '#94a3b8' }}>{isFolderSelectOpen ? '▲' : '▼'}</span>
            </div>

            {isFolderSelectOpen && (
              <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, border: '1px solid rgba(255, 255, 255, 0.15)', borderTop: 'none', backgroundColor: '#1e293b', zIndex: 1000, maxHeight: '300px', overflowY: 'auto', boxShadow: '0 8px 16px rgba(0,0,0,0.4)', borderRadius: '0 0 8px 8px' }}>
                <div style={{ padding: '6px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid rgba(255, 255, 255, 0.08)', backgroundColor: '#151d2f', fontSize: '0.78em' }}>
                  <span style={{ color: '#94a3b8' }}>
                    {searchMode === 'index'
                      ? (directorySearchPaths.size === 0 ? 'All Indexed Drives' : `${directorySearchPaths.size} folder(s) selected`)
                      : `${directorySearchPaths.size} folder(s) selected`}
                  </span>
                  <div style={{ display: 'flex', gap: '10px' }}>
                    <button
                      type="button"
                      onClick={() => setDirectorySearchPaths(new Set([...quickAccess, ...directorySearchPaths]))}
                      style={{ background: 'none', border: 'none', color: '#38bdf8', cursor: 'pointer', fontSize: '1em', padding: 0, fontWeight: 600 }}
                    >
                      Select All
                    </button>
                    <button
                      type="button"
                      onClick={() => setDirectorySearchPaths(new Set())}
                      style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: '1em', padding: 0 }}
                    >
                      {searchMode === 'index' ? 'Clear (All Drives)' : 'Clear'}
                    </button>
                  </div>
                </div>
                {[...new Set([...quickAccess, ...directorySearchPaths])].sort().map(path => (
                  <div key={path} style={{ padding: '8px 12px', borderBottom: '1px solid rgba(255, 255, 255, 0.06)' }}>
                    <label title={path} style={{ display: 'flex', alignItems: 'center', cursor: 'pointer', width: '100%' }}>
                      <input
                        type="checkbox"
                        checked={directorySearchPaths.has(path)}
                        onChange={() => handleToggleDirectoryPath(path)}
                        style={{ marginRight: '8px' }}
                      />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '0.88em', color: '#e2e8f0' }}>{path}</span>
                    </label>
                  </div>
                ))}
                <div style={{ padding: '8px', textAlign: 'center', backgroundColor: '#151d2f' }}>
                  <button onClick={handleSelectFolder} style={{ padding: '4px 10px', cursor: 'pointer', fontSize: '0.82em', color: '#38bdf8', background: 'none', border: 'none', fontWeight: '600' }}>+ {t('search.browseFolders', { defaultValue: 'Browse other folders...' })}</button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Results Area */}
      <div style={{ flex: 1, overflow: 'hidden', position: 'relative', display: 'flex', flexDirection: 'column', backgroundColor: '#0b0f19' }}>
        <div style={{ padding: '8px 16px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)', backgroundColor: '#0f172a', fontSize: '0.85em', color: '#94a3b8', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span>
              {isSearching ? (
                <span style={{ color: '#38bdf8', fontWeight: '600' }}>
                  🔍 {t('search.searchingFor', { defaultValue: 'Searching for' })} <span style={{ fontStyle: 'italic' }}>"{submittedQuery}"</span>...{' '}
                  <span style={{ color: '#cbd5e1', fontWeight: '500' }}>
                    ({filteredResults.length} {t('search.items', { defaultValue: 'items' })}
                    {scannedCount > 0 ? ` · ${scannedCount.toLocaleString()} ${t('search.scanned', { defaultValue: 'scanned' })}` : ''})
                  </span>
                </span>
              ) : (
                <>
                  {submittedQuery ? (
                    searchStopped ? (
                      <>
                        <span style={{ color: '#f59e0b', fontWeight: '700' }}>
                          ⏹ {t('search.searchStopped', { defaultValue: 'Search stopped' })}
                        </span>
                        {' — '}
                        {t('search.partialResults', { defaultValue: 'Found so far:' })}{' '}
                        <span style={{ fontWeight: 'bold', color: '#38bdf8' }}>{filteredResults.length}</span> {t('search.items', { defaultValue: 'items' })}
                        {scannedCount > 0 && (
                          <span style={{ marginLeft: '6px', fontSize: '0.88em', color: '#64748b' }}>
                            ({scannedCount.toLocaleString()} {t('search.scanned', { defaultValue: 'scanned' })})
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        ✅ {t('search.searchResults', { defaultValue: 'Search results:' })} <span style={{ fontWeight: 'bold', color: '#38bdf8' }}>{filteredResults.length}</span> {t('search.items', { defaultValue: 'items' })}
                        {scannedCount > 0 && (
                          <span style={{ marginLeft: '6px', fontSize: '0.88em', color: '#64748b' }}>
                            ({scannedCount.toLocaleString()} {t('search.scanned', { defaultValue: 'scanned' })})
                          </span>
                        )}
                        {localQuery.trim() && localQuery.trim() !== submittedQuery && (
                          <span style={{ marginLeft: '8px', fontSize: '0.85em', color: '#94a3b8' }}>
                            ({t('search.pressSearchHint', { defaultValue: 'Click Search or press Enter to search' })})
                          </span>
                        )}
                      </>
                    )
                  ) : (
                    t('search.pressSearchHint', { defaultValue: 'Enter a query and click Search (or press Enter)' })
                  )}
                </>
              )}
            </span>
            {!isSearching && results.length !== filteredResults.length && (
              <span style={{ fontSize: '0.82em', color: '#64748b' }}>(Filtered: {results.length - filteredResults.length} excluded)</span>
            )}
          </div>

          {/* Quick Save Search Button on Results Header */}
          {(localQuery || sizeQuery || selectedType !== 'All' || dateAfter || dateBefore) && (
            <button
              onClick={handleOpenSaveModal}
              title="Save current search criteria as preset"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                padding: '3px 10px',
                backgroundColor: 'rgba(56, 189, 248, 0.1)',
                border: '1px solid rgba(56, 189, 248, 0.3)',
                borderRadius: '5px',
                color: '#38bdf8',
                fontSize: '0.82em',
                fontWeight: '600',
                cursor: 'pointer',
                transition: 'all 0.15s'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = '#0284c7';
                e.currentTarget.style.color = '#ffffff';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = 'rgba(56, 189, 248, 0.1)';
                e.currentTarget.style.color = '#38bdf8';
              }}
            >
              <span>⭐</span>
              <span>Save Current Search</span>
            </button>
          )}
        </div>
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
          {(!submittedQuery && !isSearching && recentOpenedFolders && recentOpenedFolders.length > 0) ? (
            <div style={{ padding: '20px' }}>
              <h3 style={{ margin: '0 0 16px 0', color: '#f8fafc', fontSize: '1.05em', display: 'flex', alignItems: 'center', gap: '8px' }}>
                🕒 Recent Folders
              </h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {recentOpenedFolders.map(folder => (
                  <div
                    key={folder}
                    onDoubleClick={() => onNavigate(folder)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      if (onOpenInExplorer) onOpenInExplorer(folder, true);
                    }}
                    style={{
                      padding: '12px 16px',
                      backgroundColor: '#1e293b',
                      border: '1px solid rgba(255, 255, 255, 0.08)',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '12px',
                      transition: 'all 0.15s'
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.backgroundColor = '#253347';
                      e.currentTarget.style.borderColor = '#38bdf8';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.backgroundColor = '#1e293b';
                      e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.08)';
                    }}
                    title="Double click to open in App, Right click to open in Windows Explorer"
                  >
                    <span style={{ fontSize: '1.2em' }}>📁</span>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: '#e2e8f0', fontSize: '0.9em' }}>
                      {folder}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <FileList
              path={null}
              filesOverride={filteredResults}
              selectedFiles={selectedFiles}
              onSelectFiles={setSelectedFiles}
              onFocus={handleFileListFocus}
              onNavigate={onNavigate}
              onCopy={onCopy}
              onCut={onCut}
              onPaste={onPaste}
              onDelete={onDelete}
              onExtract={onExtract}
              onOpenInNewWindow={onOpenInNewWindow}
              refreshTrigger={refreshTrigger}
              onRefresh={() => setLocalRefresh(r => r + 1)}
              enableAutoResize={true}
              onOpenInExplorer={onOpenInExplorer || (() => { })}
              columnSettings={columnSettings}
              clipboard={clipboard}
              canPaste={canPaste}
              onColumnSettingsChange={onColumnSettingsChange}
              pdfExportPath={pdfExportPath}
              usePdfWorker={usePdfWorker}
              useImageViewer={useImageViewer}
              useVideoPlayer={useVideoPlayer}
              useMarkdownEditor={useMarkdownEditor}
              useExcelViewer={useExcelViewer}
              useZipViewer={useZipViewer}
            />
          )}
        </div>
      </div>

      <MessageDialog
        open={dialogState.open}
        title={dialogState.title}
        message={dialogState.message}
        onClose={() => setDialogState((prev) => ({ ...prev, open: false }))}
      />

      {/* Save Search Criteria Modal */}
      {isSaveModalOpen && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: 'rgba(0, 0, 0, 0.65)',
            backdropFilter: 'blur(3px)',
            zIndex: 2000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px'
          }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setIsSaveModalOpen(false);
          }}
        >
          <div
            style={{
              backgroundColor: '#0f172a',
              border: '1px solid rgba(255, 255, 255, 0.15)',
              borderRadius: '10px',
              width: '100%',
              maxWidth: '440px',
              boxShadow: '0 16px 36px rgba(0, 0, 0, 0.6)',
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column'
            }}
          >
            <div style={{ padding: '12px 16px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)', backgroundColor: '#1e293b', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: '700', color: '#f8fafc', fontSize: '0.95em' }}>
                <span>⭐</span>
                <span>Save Search Criteria</span>
              </div>
              <button
                onClick={() => setIsSaveModalOpen(false)}
                style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: '1.1em', padding: 0 }}
              >
                ✕
              </button>
            </div>

            <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <label style={{ fontSize: '0.82em', fontWeight: '600', color: '#cbd5e1' }}>Preset Name:</label>
                <input
                  type="text"
                  value={presetNameInput}
                  onChange={(e) => setPresetNameInput(e.target.value)}
                  placeholder="e.g. Recent PDF Reports, Big Videos..."
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleConfirmSavePreset();
                    if (e.key === 'Escape') setIsSaveModalOpen(false);
                  }}
                  style={{
                    padding: '8px 12px',
                    backgroundColor: '#1e293b',
                    border: '1px solid #38bdf8',
                    borderRadius: '6px',
                    color: '#f8fafc',
                    fontSize: '0.9em',
                    outline: 'none'
                  }}
                />
              </div>

              {/* Criteria Summary Card */}
              <div style={{ backgroundColor: '#1e293b', padding: '10px 12px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.06)', display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.78em', color: '#94a3b8' }}>
                <div style={{ fontWeight: '600', color: '#38bdf8', marginBottom: '2px' }}>Search Criteria to be Saved:</div>
                <div>• Keyword: <span style={{ color: '#f8fafc' }}>{localQuery ? `"${localQuery}"` : '(None)'}</span> {useRegex && <span style={{ color: '#38bdf8', fontWeight: 'bold' }}>[REGEX]</span>}</div>
                <div>• File Type: <span style={{ color: '#f8fafc' }}>{selectedType}</span></div>
                {sizeQuery && <div>• File Size: <span style={{ color: '#f8fafc' }}>{sizeQuery}</span></div>}
                {(dateAfter || dateBefore) && (
                  <div>• Date: <span style={{ color: '#f8fafc' }}>{dateAfter || '~'} ~ {dateBefore || '~'}</span></div>
                )}
                <div>• Mode &amp; Folders: <span style={{ color: '#f8fafc' }}>{searchMode === 'index' ? 'MFT Index' : `${directorySearchPaths.size} Folder(s)`}</span></div>
              </div>
            </div>

            <div style={{ padding: '10px 16px', borderTop: '1px solid rgba(255, 255, 255, 0.08)', backgroundColor: '#131d2e', display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button
                onClick={() => setIsSaveModalOpen(false)}
                style={{
                  padding: '6px 14px',
                  borderRadius: '6px',
                  backgroundColor: 'rgba(255, 255, 255, 0.08)',
                  border: '1px solid rgba(255, 255, 255, 0.12)',
                  color: '#cbd5e1',
                  fontSize: '0.85em',
                  cursor: 'pointer'
                }}
              >
                Cancel
              </button>
              <button
                onClick={handleConfirmSavePreset}
                style={{
                  padding: '6px 16px',
                  borderRadius: '6px',
                  backgroundColor: '#2563eb',
                  border: '1px solid #3b82f6',
                  color: '#ffffff',
                  fontSize: '0.85em',
                  fontWeight: '600',
                  cursor: 'pointer',
                  boxShadow: '0 2px 6px rgba(37,99,235,0.4)'
                }}
              >
                Save Preset
              </button>
            </div>
          </div>
        </div>
      )}

      {mftChangeMonitorEnabled && (
        <MftChangeMonitorModal
          isOpen={changeMonitorOpen}
          onClose={() => setChangeMonitorOpen(false)}
          mode={mftChangeMonitorMode}
          excludePatterns={mftChangeExcludePatterns}
          mftIndexEnabled={canUseMftIndex}
          currentSearchQuery={submittedQuery || searchQuery}
          currentSearchFolders={Array.from(directorySearchPaths)}
          currentSearchItems={results.map((r): SearchSnapshotItem => ({
            path: r.path,
            isDir: Boolean(r.isDirectory),
            size: Number(r.size || 0),
            modified: r.mtime ? r.mtime.getTime() : 0,
          }))}
          onNavigateToFolder={(folder) => {
            setChangeMonitorOpen(false);
            if (onOpenInExplorer) {
              onOpenInExplorer(folder, true);
            }
          }}
        />
      )}
    </div>
  );
});

export default SearchView;
