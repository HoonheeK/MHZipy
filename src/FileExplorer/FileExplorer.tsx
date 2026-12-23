import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, forwardRef, useImperativeHandle } from "react";
import { useTranslation } from "react-i18next";
import { dirname, join } from '@tauri-apps/api/path';
import { mkdir, rename } from '@tauri-apps/plugin-fs';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import FolderTree, { WebFolderBadgeInfo, TreeRefreshSignal, FolderTreeSharedState, normalizeWinPath, cleanDisplayPath, getAncestorPaths } from "./FolderTree";
import QuickAccessTree from "./QuickAccessTree";
import { useContextMenuKeyboard } from "./useContextMenuKeyboard";
import { registerMarhHubProjectFolder } from "./MarhHubBridge";
import FileList from "./FileList";
import SearchView from "../SearchView/SearchView";
import { deleteFiles, pasteFiles, checkPathPermission } from '../command/fileOperations';
import { logActivity } from '../utils/activityLog';
import { pushUndoAction, performUndo, performRedo } from '../utils/undoHistory';
import MessageDialog from "../common/MessageDialog";
import ConfirmDialog from "../common/ConfirmDialog";
import { WebFolderItem, WebFolderEditModal } from "../WebFolder/WebFolderModals";
import { openPowerShellManagerWindow } from "../PowerShellManager/openPowerShellManagerWindow";
import "./FileExplorer.css";
import { SearchConfig } from "../App";

const EMPTY_WEB_FOLDERS: WebFolderItem[] = [];

function getParentNormPath(p: string): string {
  const norm = normalizeWinPath(p);
  if (!norm || norm === 'my pc') return 'my pc';
  if (/^[a-z]:\\$/.test(norm)) return 'my pc';
  const idx = norm.lastIndexOf('\\');
  if (idx <= 0) return 'my pc';
  if (idx === 2 && norm[1] === ':') return norm.slice(0, 3);
  return norm.slice(0, idx);
}

export interface SelectionStatus {
  hasSelectedFiles: boolean;
  isZipSelected: boolean;
  canPaste: boolean;
  canGoUp: boolean;
  currentPath: string;
}

export interface FileExplorerRef {
  compress: () => void;
  extract: () => void;
  newFolder: () => void;
  newMdFile: () => void;
  copy: () => void;
  paste: () => void;
  deleteSelected: () => void;
  refresh: (fullTree?: boolean) => void;
  goUp: () => void;
  navigate: (path: string) => void;
  openPowerShellManager: () => void;
  openCurrentInNewWindow: () => void;
  getSelectionContext: () => { workingDir: string; selectedFiles: string[] };
}

interface FileExplorerProps {
  config: { defaultPath: string; quickAccess: string[]; sidebarWidth?: number; expandedPaths?: string[]; quickAccessHeight?: number; view?: 'folder' | 'search'; editableFolders?: string[]; readonlyFolders?: string[]; search?: SearchConfig; columnSettings?: { key: string; visible: boolean }[]; usePdfWorker?: boolean; useImageViewer?: boolean; useVideoPlayer?: boolean; useMarkdownEditor?: boolean; useExcelViewer?: boolean; useZipViewer?: boolean; searchEnabled?: boolean; mftIndexEnabled?: boolean; mftChangeMonitorEnabled?: boolean; mftChangeMonitorMode?: 'search' | 'drive' | 'both'; mftChangeExcludePatterns?: string[]; recentOpenedFolders?: string[]; pdfExportPath?: string; webFolders?: WebFolderItem[] };
  onSaveConfig: (updates: Partial<{ defaultPath: string; quickAccess: string[]; sidebarWidth?: number; expandedPaths?: string[]; quickAccessHeight?: number; view?: 'folder' | 'search'; editableFolders?: string[]; readonlyFolders?: string[]; search?: SearchConfig; columnSettings?: { key: string; visible: boolean }[]; usePdfWorker?: boolean; useImageViewer?: boolean; useVideoPlayer?: boolean; useMarkdownEditor?: boolean; useExcelViewer?: boolean; useZipViewer?: boolean; searchEnabled?: boolean; mftIndexEnabled?: boolean; mftChangeMonitorEnabled?: boolean; mftChangeMonitorMode?: 'search' | 'drive' | 'both'; mftChangeExcludePatterns?: string[]; recentOpenedFolders?: string[]; pdfExportPath?: string; webFolders?: WebFolderItem[] }>) => void;
  currentView: 'folder' | 'search';
  searchQuery?: string;
  onSearchChange?: (query: string) => void;
  externalPath?: string;
  externalSelect?: string;
  pdfExportPath?: string;
  onNavigate?: (path: string) => void;
  onGoBack?: () => void;
  canGoBack?: boolean;
  onSelectionStatusChange?: (status: SelectionStatus) => void;
}

const FileExplorer = forwardRef<FileExplorerRef, FileExplorerProps>(function FileExplorer({
  config,
  onSaveConfig,
  currentView,
  searchQuery,
  onSearchChange,
  externalPath,
  externalSelect,
  pdfExportPath,
  onNavigate,
  onGoBack,
  canGoBack = false,
  onSelectionStatusChange
}, ref) {
  const { t } = useTranslation();
  useContextMenuKeyboard();
  const [selected, setSelected] = useState<string>(externalPath || config.defaultPath || "C:");
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set([externalPath || config.defaultPath || "C:"]));
  const [filesSelected, setFilesSelected] = useState<Set<string>>(new Set());
  const [activePane, setActivePane] = useState<'tree' | 'list'>('tree');
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; path: string; source?: 'tree' | 'quickAccess' } | null>(null);
  const [clipboard, setClipboard] = useState<{ paths: string[]; op: 'copy' | 'move' } | null>(null);
  const [refreshTrigger, setRefreshTrigger] = useState(0);
  const [treeRefreshSignal, setTreeRefreshSignal] = useState<TreeRefreshSignal>({ seq: 0, paths: null });
  const [sidebarWidth, setSidebarWidth] = useState(config.sidebarWidth !== undefined ? config.sidebarWidth : 260);
  const [prevSidebarWidth, setPrevSidebarWidth] = useState(config.sidebarWidth || 260);
  const [quickAccessHeight, setQuickAccessHeight] = useState(config.quickAccessHeight || 200);
  const [isResizing, setIsResizing] = useState(false);
  const [isResizingQuickAccess, setIsResizingQuickAccess] = useState(false);
  const [filterQuickAccess, setFilterQuickAccess] = useState(false);
  const [renamingTreePath, setRenamingTreePath] = useState<string | null>(null);
  const [renameTreeText, setRenameTreeText] = useState('');
  const [hasSystemClipboardFiles, setHasSystemClipboardFiles] = useState(false);
  const [hasExternalClipboardFiles, setHasExternalClipboardFiles] = useState(false);

  // Web Folders (Box / Cloud) State
  const [webFolderEditOpen, setWebFolderEditOpen] = useState(false);
  const [editingWebFolder, setEditingWebFolder] = useState<WebFolderItem | null>(null);
  const [defaultPairLocalPath, setDefaultPairLocalPath] = useState<string>('');
  const [webFolderMenu, setWebFolderMenu] = useState<{ x: number; y: number; item: WebFolderItem } | null>(null);
  const [activeWebFolderId, setActiveWebFolderId] = useState<string | null>(null);
  const [webFoldersCollapsed, setWebFoldersCollapsed] = useState<boolean>(() => {
    return localStorage.getItem('mhz_web_folders_collapsed') === '1';
  });
  const [qaSearchQuery, setQaSearchQuery] = useState<string>('');
  const [focusedQaExternalId, setFocusedQaExternalId] = useState<string | null>(null);
  const [webFolderStates, setWebFolderStates] = useState<Record<string, {
    isOpen: boolean;
    subpath: string[];
    autoExtractZip: boolean;
    uploadUnlocked: boolean;
    remainingSeconds: number;
    lastDownload?: { fileName: string; targetDir: string };
  }>>({});

  const webFolders = config.webFolders ?? EMPTY_WEB_FOLDERS;

  useEffect(() => {
    let unlistenState: (() => void) | null = null;
    let unlistenDl: (() => void) | null = null;
    let unlistenClosed: (() => void) | null = null;

    listen<{
      id: string;
      isOpen?: boolean;
      subpath?: string[];
      autoExtractZip?: boolean;
      uploadUnlocked?: boolean;
      remainingSeconds?: number;
    }>('web-folder-live-state', (ev) => {
      const p = ev.payload;
      if (!p || !p.id) return;
      setWebFolderStates((prev) => {
        const cur = prev[p.id] || {
          isOpen: true,
          subpath: [],
          autoExtractZip: true,
          uploadUnlocked: false,
          remainingSeconds: 0,
        };
        return {
          ...prev,
          [p.id]: {
            ...cur,
            isOpen: p.isOpen !== undefined ? p.isOpen : true,
            subpath: Array.isArray(p.subpath) ? p.subpath : cur.subpath,
            autoExtractZip: p.autoExtractZip !== undefined ? p.autoExtractZip : cur.autoExtractZip,
            uploadUnlocked: p.uploadUnlocked !== undefined ? p.uploadUnlocked : cur.uploadUnlocked,
            remainingSeconds: p.remainingSeconds !== undefined ? p.remainingSeconds : cur.remainingSeconds,
          },
        };
      });
    }).then((fn) => { unlistenState = fn; });

    listen<{
      id: string;
      targetDir: string;
      fileName: string;
    }>('web-folder-download-completed', (ev) => {
      const p = ev.payload;
      if (!p || !p.id) return;
      setWebFolderStates((prev) => {
        const cur = prev[p.id] || {
          isOpen: true,
          subpath: [],
          autoExtractZip: true,
          uploadUnlocked: false,
          remainingSeconds: 0,
        };
        return {
          ...prev,
          [p.id]: {
            ...cur,
            lastDownload: { fileName: p.fileName, targetDir: p.targetDir },
          },
        };
      });
      const dlTarget = p.targetDir;
      setRefreshTrigger((prev) => prev + 1);
      if (dlTarget) {
        const normSet = Array.from(new Set([normalizeWinPath(dlTarget), getParentNormPath(dlTarget)].filter(Boolean)));
        setTreeRefreshSignal((prev) => ({ seq: prev.seq + 1, paths: normSet }));
      }
    }).then((fn) => { unlistenDl = fn; });

    listen<{ label: string }>('web-folder-window-closed', (ev) => {
      const label = ev.payload?.label || '';
      if (!label.startsWith('web-folder-')) return;
      const closedCleanId = label.slice('web-folder-'.length);
      setWebFolderStates((prev) => {
        const next = { ...prev };
        for (const wf of config.webFolders || []) {
          const clean = wf.id.replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
          if (clean === closedCleanId && next[wf.id]) {
            next[wf.id] = {
              ...next[wf.id],
              isOpen: false,
              uploadUnlocked: false,
              remainingSeconds: 0,
            };
          }
        }
        return next;
      });
    }).then((fn) => { unlistenClosed = fn; });

    return () => {
      if (unlistenState) unlistenState();
      if (unlistenDl) unlistenDl();
      if (unlistenClosed) unlistenClosed();
    };
  }, [config.webFolders]);

  const prevWebFolderBadgesRef = useRef<Record<string, WebFolderBadgeInfo>>({});
  const webFolderBadges = useMemo<Record<string, WebFolderBadgeInfo>>(() => {
    const map: Record<string, WebFolderBadgeInfo> = {};
    for (const wf of webFolders) {
      const base = (wf.linkedLocalPath || '').trim().replace(/[\\/]+$/, '');
      if (!base) continue;
      const st = webFolderStates[wf.id];
      const isOpen = !!st?.isOpen;
      const uploadUnlocked = !!st?.uploadUnlocked;
      const subpath = st?.subpath || [];
      const baseKey = base.toLowerCase();

      map[baseKey] = {
        wfName: wf.name,
        isOpen,
        uploadUnlocked,
        safetyLevel: wf.safetyLevel || 'caution',
        isCurrentTarget: isOpen && subpath.length === 0,
      };

      if (isOpen && subpath.length > 0) {
        const targetFull = [base, ...subpath].join('\\').toLowerCase();
        map[targetFull] = {
          wfName: wf.name,
          isOpen: true,
          uploadUnlocked,
          safetyLevel: wf.safetyLevel || 'caution',
          isCurrentTarget: true,
          subpathLabel: subpath.join(' / '),
        };
      }
    }
    const prev = prevWebFolderBadgesRef.current;
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(map);
    if (
      prevKeys.length === nextKeys.length &&
      nextKeys.every((k) => {
        const a = prev[k];
        const b = map[k];
        return (
          a &&
          a.wfName === b.wfName &&
          a.isOpen === b.isOpen &&
          a.uploadUnlocked === b.uploadUnlocked &&
          a.safetyLevel === b.safetyLevel &&
          a.isCurrentTarget === b.isCurrentTarget &&
          a.subpathLabel === b.subpathLabel
        );
      })
    ) {
      return prev;
    }
    prevWebFolderBadgesRef.current = map;
    return map;
  }, [webFolders, webFolderStates]);

  const handleSelectAndOpenWebFolder = async (wf: WebFolderItem) => {
    setActiveWebFolderId(wf.id);
    if (wf.linkedLocalPath) {
      const st = webFolderStates[wf.id];
      const base = wf.linkedLocalPath.replace(/[\\/]+$/, '');
      const target = st?.isOpen && st.subpath.length > 0
        ? [base, ...st.subpath].join('\\')
        : base;
      setSelected(target);
      setSelectedPaths(new Set([target]));
    }
    await handleOpenSafeWebFolder(wf);
  };

  const handleOpenSafeWebFolder = async (wf: WebFolderItem) => {
    try {
      await invoke('open_safe_web_folder_window', {
        id: wf.id,
        name: wf.name,
        url: wf.url,
        linkedLocalPath: wf.linkedLocalPath || '',
        safetyLevel: wf.safetyLevel || 'caution',
      });
    } catch (e) {
      showMessage('Web Folder Error', `Failed to open web folder: ${String(e)}`);
    }
  };

  const handleSaveWebFolder = (item: WebFolderItem) => {
    const existing = config.webFolders || [];
    const idx = existing.findIndex((w) => w.id === item.id);
    let updated: WebFolderItem[];
    if (idx >= 0) {
      updated = [...existing];
      updated[idx] = item;
    } else {
      updated = [...existing, item];
    }
    onSaveConfig({ webFolders: updated });
  };

  const handleDeleteWebFolder = (id: string) => {
    const existing = config.webFolders || [];
    onSaveConfig({ webFolders: existing.filter((w) => w.id !== id) });
  };

  const sidebarWidthRef = useRef(sidebarWidth);
  const quickAccessHeightRef = useRef(quickAccessHeight);
  const quickAccessRef = useRef<HTMLDivElement>(null);
  const draggedRef = useRef(false);

  useEffect(() => { sidebarWidthRef.current = sidebarWidth; }, [sidebarWidth]);
  useEffect(() => { quickAccessHeightRef.current = quickAccessHeight; }, [quickAccessHeight]);

  // Message Dialog State
  const [msgDialogOpen, setMsgDialogOpen] = useState(false);
  const [msgDialogTitle, setMsgDialogTitle] = useState('');
  const [msgDialogMessage, setMsgDialogMessage] = useState('');

  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    title: string;
    message: string;
    okLabel?: string;
    cancelLabel?: string;
    resolve?: (value: boolean) => void;
  }>({ open: false, title: '', message: '' });

  const showMessage = useCallback((title: string, message: string) => {
    setMsgDialogTitle(title);
    setMsgDialogMessage(message);
    setMsgDialogOpen(true);
  }, []);

  const showConfirm = useCallback((title: string, message: string, okLabel?: string, cancelLabel?: string) => {
    return new Promise<boolean>((resolve) => {
      setConfirmState({ open: true, title, message, okLabel, cancelLabel, resolve });
    });
  }, []);

  // Windows File Explorer와의 파일 복사/이동 시 Permission Error가 발생했을 때 권한 유지/무시 선택 다이얼로그 표시
  const confirmExternalPermissionOverride = useCallback(async (reasonMessage: string): Promise<boolean> => {
    const promptNote = t('explorer.externalPermissionPrompt', {
      defaultValue:
        "This operation involves Windows File Explorer.\nDo you want to ignore MHFiles's folder permission and proceed anyway?",
    });
    return showConfirm(
      `${t('explorer.permissionError', { defaultValue: 'Permission Error' })} (Windows File Explorer)`,
      `${reasonMessage}\n\n${promptNote}`,
      t('explorer.ignorePermissionProceed', { defaultValue: 'Ignore Permission & Proceed' }),
      t('explorer.keepPermission', { defaultValue: 'Keep Permission (Cancel)' })
    );
  }, [t, showConfirm]);

  const configRef = useRef(config);
  const selectedRef = useRef(selected);
  const clipboardRef = useRef(clipboard);
  const renamingTreePathRef = useRef(renamingTreePath);
  const renameTreeTextRef = useRef(renameTreeText);
  const confirmExternalPermissionOverrideRef = useRef(confirmExternalPermissionOverride);
  const treeStateRef = useRef<FolderTreeSharedState>({
    activePath: selected,
    selectedPaths,
    renamingPath: renamingTreePath,
  });
  configRef.current = config;
  selectedRef.current = selected;
  clipboardRef.current = clipboard;
  renamingTreePathRef.current = renamingTreePath;
  renameTreeTextRef.current = renameTreeText;
  confirmExternalPermissionOverrideRef.current = confirmExternalPermissionOverride;
  treeStateRef.current.activePath = selected;
  treeStateRef.current.selectedPaths = selectedPaths;
  treeStateRef.current.renamingPath = renamingTreePath;

  const triggerRefresh = useCallback((options?: { treePaths?: string[] | 'all'; skipList?: boolean }) => {
    if (!options?.skipList) {
      setRefreshTrigger((p) => p + 1);
    }
    const treePaths = options?.treePaths;
    if (treePaths === 'all') {
      setTreeRefreshSignal((prev) => ({ seq: prev.seq + 1, paths: null }));
    } else if (Array.isArray(treePaths) && treePaths.length > 0) {
      const normalized = Array.from(new Set(treePaths.map((p) => normalizeWinPath(p)).filter(Boolean)));
      if (normalized.length > 0) {
        setTreeRefreshSignal((prev) => ({ seq: prev.seq + 1, paths: normalized }));
      }
    }
  }, []);

  const activeAllowedPaths = useMemo(() => {
    if (!filterQuickAccess) return undefined;

    // 필터링 활성화 시 전체 Quick Access 목록을 허용 경로로 사용
    return config.quickAccess;
  }, [filterQuickAccess, config.quickAccess]);

  // 트리의 루트는 항상 My PC로 고정하여 일관성 유지
  const treeRoot = { path: "My PC", name: "My PC" };

  // Props로부터 expandedPaths 초기화 및 관리 (메모이제이션으로 불필요한 하위 트리 리렌더 방지)
  const expandedPaths = useMemo(() => new Set(config.expandedPaths || ["My PC"]), [config.expandedPaths]);
  const expandedPathsNormalized = useMemo(() => {
    const set = new Set<string>();
    expandedPaths.forEach((p) => set.add(normalizeWinPath(p)));
    return set;
  }, [expandedPaths]);

  const selectedPathsNormalized = useMemo(() => {
    const set = new Set<string>();
    selectedPaths.forEach((p) => set.add(normalizeWinPath(p)));
    return set;
  }, [selectedPaths]);

  const [scrollToTarget, setScrollToTarget] = useState<{ path: string; seq: number } | null>(null);
  const expandedPathsRef = useRef<string[]>(config.expandedPaths || ["My PC"]);
  useEffect(() => {
    expandedPathsRef.current = config.expandedPaths || ["My PC"];
  }, [config.expandedPaths]);

  // 지정 경로의 모든 조상 폴더를 한 번에 펼쳐서 FolderTree가 즉시 해당 위치로 이동/스크롤되도록 보장
  const ensureAncestorsExpanded = useCallback((targetPath: string) => {
    const ancestors = getAncestorPaths(targetPath);
    const currentList = expandedPathsRef.current;
    const normSet = new Set(currentList.map((p) => normalizeWinPath(p)));
    const additions: string[] = [];
    for (const anc of ancestors) {
      const norm = normalizeWinPath(anc);
      if (!normSet.has(norm)) {
        normSet.add(norm);
        additions.push(anc);
      }
    }
    if (additions.length > 0) {
      const nextList = [...currentList, ...additions];
      expandedPathsRef.current = nextList;
      onSaveConfig({ expandedPaths: nextList });
    }
  }, [onSaveConfig]);

  const navigateAndRevealInTree = useCallback((rawPath: string) => {
    const targetPath = cleanDisplayPath(rawPath);
    if (!targetPath) return;
    ensureAncestorsExpanded(targetPath);
    setSelected(targetPath);
    setSelectedPaths(new Set([targetPath]));
    setScrollToTarget({ path: targetPath, seq: Date.now() });
    if (onNavigate) onNavigate(targetPath);
  }, [ensureAncestorsExpanded, onNavigate]);

  const handleColumnSettingsChange = useCallback((newSettings: { key: string; visible: boolean }[]) => {
    onSaveConfig({ columnSettings: newSettings });
  }, [onSaveConfig]);

  const handleSaveSearchConfig = useCallback((newSearchConfig: SearchConfig) => {
    onSaveConfig({ search: newSearchConfig });
  }, [onSaveConfig]);

  useEffect(() => {
    const closeMenu = () => setContextMenu(null);
    window.addEventListener('click', closeMenu);
    window.addEventListener('mhz-close-context-menu', closeMenu);
    return () => {
      window.removeEventListener('click', closeMenu);
      window.removeEventListener('mhz-close-context-menu', closeMenu);
    };
  }, []);

  // 시스템 클립보드에 파일이 있는지 및 외부(Windows 탐색기) 출처인지 확인 (창 포커스 시점, 1.5초 스로틀)
  useEffect(() => {
    let lastCheckedAt = 0;
    const checkClipboard = async (force = false) => {
      const now = Date.now();
      if (!force && now - lastCheckedAt < 1500) return;
      lastCheckedAt = now;
      try {
        const info = await invoke<{ paths: string[]; op: 'copy' | 'move'; isExternal?: boolean }>('get_clipboard_files_with_op');
        const hasFiles = (info?.paths?.length || 0) > 0;
        setHasSystemClipboardFiles(hasFiles);
        setHasExternalClipboardFiles(hasFiles && Boolean(info?.isExternal));
      } catch {
        setHasSystemClipboardFiles(false);
        setHasExternalClipboardFiles(false);
      }
    };

    const handleFocus = () => { checkClipboard(false); };
    window.addEventListener('focus', handleFocus);
    checkClipboard(true); // 초기 실행

    return () => window.removeEventListener('focus', handleFocus);
  }, []);


  useEffect(() => {
    if (externalPath) {
      const cleaned = cleanDisplayPath(externalPath);
      if (cleaned) {
        ensureAncestorsExpanded(cleaned);
        if (cleaned !== selected) {
          setSelected(cleaned);
          setSelectedPaths(new Set([cleaned]));
        }
        setScrollToTarget({ path: cleaned, seq: Date.now() });
      }
      if (externalSelect) {
        setFilesSelected(new Set([externalSelect]));
      } else {
        setFilesSelected(new Set());
      }
    }
  }, [externalPath, externalSelect, ensureAncestorsExpanded]);


  useEffect(() => {
    // 외부 명령(URL 파라미터)으로 인한 이동이 아닐 때만 선택을 초기화합니다.

    if (!externalPath) {
      setFilesSelected(new Set());
    }
  }, [selected]);

  // 렌더링 시점에 설정 상태 확인 로그


  useEffect(() => {
    if (onNavigate) onNavigate(selected);
  }, [selected, onNavigate]);

  const handleGoUp = async () => {
    if (!selected || selected === 'My PC') return;
    try {
      const parent = await dirname(selected);
      if (parent && parent !== selected) {
        setSelected(parent);
        setSelectedPaths(new Set([parent]));
        if (onNavigate) onNavigate(parent);
      }
    } catch (err) {
      console.error('Failed to go up:', err);
    }
  };

  useImperativeHandle(ref, () => ({
    compress: () => {
      window.dispatchEvent(new CustomEvent('mhz-file-action', { detail: { action: 'compress' } }));
    },
    extract: () => {
      window.dispatchEvent(new CustomEvent('mhz-file-action', { detail: { action: 'extract' } }));
    },
    newFolder: () => {
      window.dispatchEvent(new CustomEvent('mhz-file-action', { detail: { action: 'new-folder' } }));
    },
    newMdFile: () => {
      window.dispatchEvent(new CustomEvent('mhz-file-action', { detail: { action: 'new-md-file' } }));
    },
    copy: () => {
      const targetPaths = filesSelected.size > 0 ? Array.from(filesSelected) : Array.from(selectedPaths);
      if (targetPaths.length > 0) handleCopy(targetPaths);
    },
    paste: () => {
      handlePaste(selected);
    },
    deleteSelected: () => {
      const targetPaths = filesSelected.size > 0 ? Array.from(filesSelected) : Array.from(selectedPaths);
      if (targetPaths.length > 0) handleDelete(targetPaths);
    },
    refresh: (fullTree = true) => {
      if (fullTree) {
        triggerRefresh({ treePaths: 'all' });
      } else {
        const cur = selectedRef.current;
        const targets = cur && cur !== 'My PC' ? [cur, getParentNormPath(cur)] : ['My PC'];
        triggerRefresh({ treePaths: targets });
      }
    },
    goUp: () => {
      handleGoUp();
    },
    navigate: (path: string) => {
      navigateAndRevealInTree(path);
    },
    openPowerShellManager: () => {
      const selFiles = filesSelected.size > 0 ? Array.from(filesSelected) : [];
      const firstPs1 = selFiles.find((p) => p.toLowerCase().endsWith('.ps1'));
      openPowerShellManagerWindow({
        workingDir: selected && selected !== 'My PC' ? selected : '',
        selectedFiles: selFiles,
        scriptFilePath: firstPs1 || '',
      });
    },
    openCurrentInNewWindow: () => {
      handleOpenInNewWindow(selected || 'My PC', true);
    },
    getSelectionContext: () => ({
      workingDir: selected && selected !== 'My PC' ? selected : '',
      selectedFiles: filesSelected.size > 0 ? Array.from(filesSelected) : [],
    }),
  }));

  useEffect(() => {
    if (onSelectionStatusChange) {
      const hasSelected = filesSelected.size > 0;
      const isZip = Array.from(filesSelected).some((p) => p.toLowerCase().endsWith('.zip'));
      const canP = (!!clipboard && clipboard.paths.length > 0) || hasSystemClipboardFiles;
      const canUp = Boolean(selected && selected !== 'My PC' && selected.length > 3);
      onSelectionStatusChange({
        hasSelectedFiles: hasSelected,
        isZipSelected: isZip,
        canPaste: canP,
        canGoUp: canUp,
        currentPath: selected,
      });
    }
  }, [filesSelected, clipboard, hasSystemClipboardFiles, selected, onSelectionStatusChange]);

  useEffect(() => {
    if (!isResizing && !isResizingQuickAccess) return;

    const quickAccessTop = isResizingQuickAccess && quickAccessRef.current
      ? quickAccessRef.current.getBoundingClientRect().top
      : 0;
    let rafId: number | null = null;
    let latestClientX = 0;
    let latestClientY = 0;

    const handleMouseMove = (e: MouseEvent) => {
      latestClientX = e.clientX;
      latestClientY = e.clientY;
      if (isResizing) {
        draggedRef.current = true;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (isResizing) {
          const nextWidth = Math.max(150, latestClientX);
          setSidebarWidth(prev => (prev === nextWidth ? prev : nextWidth));
        }
        if (isResizingQuickAccess && quickAccessRef.current) {
          const nextHeight = Math.max(50, latestClientY - quickAccessTop);
          setQuickAccessHeight(prev => (prev === nextHeight ? prev : nextHeight));
        }
      });
    };
    const handleMouseUp = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (isResizing) {
        setIsResizing(false);
        onSaveConfig({ sidebarWidth: sidebarWidthRef.current }); // 리사이징 종료 시 저장
      }
      if (isResizingQuickAccess) {
        setIsResizingQuickAccess(false);
        onSaveConfig({ quickAccessHeight: quickAccessHeightRef.current });
      }
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isResizing, isResizingQuickAccess]);

  const handleSetDefault = useCallback((path: string) => {
    onSaveConfig({ defaultPath: path });
  }, [onSaveConfig]);

  const handleAddToQuickAccess = useCallback((paths: string | string[]) => {
    const list = Array.isArray(paths) ? paths : [paths];
    const currentQuickAccess = configRef.current.quickAccess;
    const newItems = list.filter(p => !currentQuickAccess.includes(p));
    if (newItems.length > 0) {
      onSaveConfig({ quickAccess: [...currentQuickAccess, ...newItems] });
    }
  }, [onSaveConfig]);

  const handleRemoveQuickAccess = (path: string) => {
    const newQuickAccess = config.quickAccess.filter(p => p !== path);
    onSaveConfig({ quickAccess: newQuickAccess });
  };

  const handleToggleExpand = useCallback((path: string) => {
    const normTarget = normalizeWinPath(path);
    const currentList = expandedPathsRef.current;
    const existsIdx = currentList.findIndex((p) => normalizeWinPath(p) === normTarget);
    const nextList =
      existsIdx >= 0
        ? currentList.filter((_, i) => i !== existsIdx)
        : [...currentList, path];
    expandedPathsRef.current = nextList;
    onSaveConfig({ expandedPaths: nextList });
  }, [onSaveConfig]);

  const handleTreeSelect = useCallback((paths: string | string[], multi: boolean) => {
    const pathList = Array.isArray(paths) ? paths : [paths];
    const targetPath = pathList[pathList.length - 1];
    setSelected(targetPath);
    setSelectedPaths(prev => {
      if (multi) {
        const next = new Set(prev);
        pathList.forEach(p => (next.has(p) ? next.delete(p) : next.add(p)));
        return next;
      }
      return new Set(pathList);
    });
    setActivePane('tree');
  }, []);

  // // Filter Tree 모드에서 루트가 변경되면 자동으로 펼침
  // useEffect(() => {
  //   if (treeRoot.path !== "My PC" && !expandedPaths.has(treeRoot.path)) {
  //     handleToggleExpand(treeRoot.path);
  //   }
  // }, [treeRoot.path]);

  const handleSetPermission = (path: string, type: 'editable' | 'readonly') => {
    const currentEditable = config.editableFolders || [];
    const currentReadonly = config.readonlyFolders || [];

    if (type === 'editable') {
      if (!currentEditable.includes(path)) {
        const newReadonly = currentReadonly.filter(p => p !== path);
        onSaveConfig({
          editableFolders: [...currentEditable, path],
          readonlyFolders: newReadonly
        });
      }
    } else {
      if (!currentReadonly.includes(path)) {
        const newEditable = currentEditable.filter(p => p !== path);
        onSaveConfig({
          readonlyFolders: [...currentReadonly, path],
          editableFolders: newEditable
        });
      }
    }
    setContextMenu(null);
  };

  const handleClearPermission = (path: string) => {
    const newEditable = (config.editableFolders || []).filter(p => p !== path);
    const newReadonly = (config.readonlyFolders || []).filter(p => p !== path);
    onSaveConfig({ editableFolders: newEditable, readonlyFolders: newReadonly });
    setContextMenu(null);
  };

  const handleTreeContextMenu = useCallback((e: React.MouseEvent, path: string) => {
    e.preventDefault();
    e.stopPropagation();
    window.dispatchEvent(new CustomEvent('mhz-close-context-menu'));
    setContextMenu({ x: e.clientX, y: e.clientY, path, source: 'tree' });
  }, []);

  const handleCopy = useCallback(async (paths: string[]) => {
    setClipboard({ paths, op: 'copy' });
    setHasSystemClipboardFiles(paths.length > 0);
    setHasExternalClipboardFiles(false);
    try {
      await invoke('copy_files_to_clipboard', { paths, isCut: false });
    } catch (e) {
      console.error('Failed to copy to system clipboard:', e);
    }
  }, []);

  const handleCut = useCallback(async (paths: string[]) => {
    const cfg = configRef.current;
    // Check permission for source paths (need delete permission)
    for (const path of paths) {
      if (!checkPathPermission(path, cfg.editableFolders, cfg.readonlyFolders)) {
        showMessage('Permission Error', `You do not have permission to edit '${path}'.`);
        return;
      }
    }
    setClipboard({ paths, op: 'move' });
    setHasSystemClipboardFiles(paths.length > 0);
    setHasExternalClipboardFiles(false);
    try {
      await invoke('copy_files_to_clipboard', { paths, isCut: true });
    } catch (e) {
      console.error('Failed to copy to system clipboard during cut:', e);
    }
  }, [showMessage]);

  const handlePaste = useCallback(async (targetDir: string) => {
    const cfg = configRef.current;
    const currentClipboard = clipboardRef.current;
    // 1. 시스템 클립보드에서 파일 경로, 잘라내기/복사(Preferred DropEffect), 외부(Windows 탐색기) 여부를 먼저 조회
    const clipInfo = await invoke<{ paths: string[]; op: 'copy' | 'move'; isExternal?: boolean }>('get_clipboard_files_with_op');
    const systemPaths = clipInfo?.paths || [];

    if (systemPaths.length === 0) {
      console.log("[Paste Action] System clipboard is empty");
      return;
    }

    const isFromWindowsExplorer = Boolean(clipInfo?.isExternal);

    // 2. 실행할 작업 결정: Windows 클립보드의 Preferred DropEffect(잘라내기) 우선 반영 + 내부 클립보드 폴백
    let op: 'copy' | 'move' = clipInfo.op === 'move' ? 'move' : 'copy';
    if (
      op === 'copy' &&
      currentClipboard &&
      currentClipboard.op === 'move' &&
      currentClipboard.paths.length === systemPaths.length &&
      currentClipboard.paths.every((p, i) => normalizeWinPath(p) === normalizeWinPath(systemPaths[i]))
    ) {
      op = 'move';
    }

    // 3. 권한 검사 (대상 폴더 쓰기 권한 + 이동 시 원본 경로 권한)
    let permissionViolation: string | null = null;
    if (!checkPathPermission(targetDir, cfg.editableFolders, cfg.readonlyFolders)) {
      permissionViolation = `You do not have write permission for '${targetDir}'.`;
    } else if (op === 'move') {
      const blockedSrc = systemPaths.find(
        (srcPath) => !checkPathPermission(srcPath, cfg.editableFolders, cfg.readonlyFolders)
      );
      if (blockedSrc) {
        permissionViolation = `You do not have permission to move '${blockedSrc}'.`;
      }
    }

    if (permissionViolation) {
      if (isFromWindowsExplorer) {
        // Windows File Explorer에서 복사/잘라내기한 경우에만 권한 무시 진행 여부 선택 허용
        const proceed = await confirmExternalPermissionOverrideRef.current(permissionViolation);
        if (!proceed) return;
      } else {
        showMessage('Permission Error', permissionViolation);
        return;
      }
    }

    try {
      const createdPaths = await pasteFiles(systemPaths, targetDir, op);
      if (createdPaths && createdPaths.length > 0) {
        if (op === 'move' && createdPaths.length === systemPaths.length) {
          pushUndoAction({
            type: 'move',
            pairs: systemPaths.map((from, i) => ({ from, to: createdPaths[i] })),
          });
        } else if (op === 'copy') {
          pushUndoAction({
            type: 'copy',
            sourcePaths: [...systemPaths],
            targetDir,
            createdPaths: [...createdPaths],
          });
        }
        const affectedParents = [targetDir];
        if (op === 'move') {
          for (const src of systemPaths) affectedParents.push(getParentNormPath(src));
          setClipboard(null);
          setHasSystemClipboardFiles(false);
          setHasExternalClipboardFiles(false);
          // 이동 완료 후 시스템 클립보드를 비워 중복 이동 방지 및 Windows 탐색기 상태 동기화
          invoke('clear_file_clipboard').catch(() => {});
        }
        triggerRefresh({ treePaths: affectedParents });
        const normTarget = targetDir.replace(/[/\\]+/g, '/').toLowerCase().replace(/\/$/, '');
        const normSelected = selectedRef.current.replace(/[/\\]+/g, '/').toLowerCase().replace(/\/$/, '');
        if (normTarget === normSelected) {
          setFilesSelected(new Set(createdPaths));
          setTimeout(() => {
            setFilesSelected(new Set(createdPaths));
          }, 80);
        }
      }
    } catch (e: any) {
      showMessage('Invalid Operation', e.message);
    }
  }, [showMessage, triggerRefresh]);

  const handleDelete = useCallback(async (paths: string[]) => {
    const cfg = configRef.current;
    for (const path of paths) {
      if (!checkPathPermission(path, cfg.editableFolders, cfg.readonlyFolders)) {
        showMessage('Permission Error', `You do not have permission to delete '${path}'.`);
        return;
      }
    }
    const confirmed = await showConfirm('Confirm Delete', `Are you sure you want to move ${paths.length} item(s) to the recycle bin?`);
    if (confirmed) {
      const success = await deleteFiles(paths);
      if (success) {
        pushUndoAction({ type: 'delete', paths: [...paths] });
        const affectedParents = paths.map((p) => getParentNormPath(p));
        triggerRefresh({ treePaths: affectedParents });
      }
    }
  }, [showMessage, showConfirm, triggerRefresh]);

  const handleMove = useCallback(async (sourcePaths: string[], targetDir: string, op: 'move' | 'copy', isExternal = false) => {
    const cfg = configRef.current;
    let permissionViolation: string | null = null;
    if (!checkPathPermission(targetDir, cfg.editableFolders, cfg.readonlyFolders)) {
      permissionViolation = `You do not have write permission for '${targetDir}'.`;
    } else if (op === 'move' && !sourcePaths.every(p => checkPathPermission(p, cfg.editableFolders, cfg.readonlyFolders))) {
      permissionViolation = `You do not have permission to edit the source files.`;
    }

    if (permissionViolation) {
      if (isExternal) {
        // Windows File Explorer에서 드래그 앤 드롭한 경우에만 권한 무시 진행 여부 선택 허용
        const proceed = await confirmExternalPermissionOverrideRef.current(permissionViolation);
        if (!proceed) return;
      } else {
        showMessage('Permission Error', permissionViolation);
        return;
      }
    }
    try {
      const createdPaths = await pasteFiles(sourcePaths, targetDir, op);
      if (createdPaths && createdPaths.length > 0) {
        if (op === 'move' && createdPaths.length === sourcePaths.length) {
          pushUndoAction({
            type: 'move',
            pairs: sourcePaths.map((from, i) => ({ from, to: createdPaths[i] })),
          });
        } else if (op === 'copy') {
          pushUndoAction({
            type: 'copy',
            sourcePaths: [...sourcePaths],
            targetDir,
            createdPaths: [...createdPaths],
          });
        }
        const affectedParents = [targetDir];
        if (op === 'move') {
          for (const src of sourcePaths) affectedParents.push(getParentNormPath(src));
        }
        triggerRefresh({ treePaths: affectedParents });
        // 다른 창(드래그 원본 창 등)도 목록을 갱신하도록 알림
        emit('mhz-refresh-files').catch(() => {});
        const normTarget = targetDir.replace(/[/\\]+/g, '/').toLowerCase().replace(/\/$/, '');
        const normSelected = selectedRef.current.replace(/[/\\]+/g, '/').toLowerCase().replace(/\/$/, '');
        if (normTarget === normSelected) {
          setFilesSelected(new Set(createdPaths));
          setTimeout(() => {
            setFilesSelected(new Set(createdPaths));
          }, 80);
        }
      }
    } catch (e: any) {
      showMessage('Invalid Operation', e.message);
    }
  }, [showMessage, triggerRefresh]);

  const handleStartTreeRename = useCallback((path: string, name: string) => {
    setRenamingTreePath(path);
    setRenameTreeText(name);
  }, []);

  const handleCancelTreeRename = useCallback(() => {
    setRenamingTreePath(null);
    setRenameTreeText('');
  }, []);

  const handleFinishTreeRename = useCallback(async () => {
    const currentRenamingPath = renamingTreePathRef.current;
    const currentRenameText = renameTreeTextRef.current;
    if (!currentRenamingPath) {
      handleCancelTreeRename();
      return;
    }

    if (currentRenameText === '' || currentRenameText.includes('/') || currentRenameText.includes('\\')) {
      showMessage('Invalid Name', 'The folder name cannot be empty or contain slashes.');
      handleCancelTreeRename();
      return;
    }

    try {
      const oldPath = currentRenamingPath;
      const newPath = await join(await dirname(oldPath), currentRenameText);

      if (oldPath.toLowerCase() !== newPath.toLowerCase()) {
        await rename(oldPath, newPath);
        pushUndoAction({ type: 'rename', from: oldPath, to: newPath });
        logActivity('RENAME_FOLDER', `from="${oldPath}" -> to="${newPath}"`);
        triggerRefresh({ treePaths: [getParentNormPath(oldPath)] });
      }
    } catch (error) {
      console.error('Failed to rename:', error);
      showMessage('Rename Failed', String(error));
    } finally {
      handleCancelTreeRename();
    }
  }, [showMessage, handleCancelTreeRename, triggerRefresh]);

  const handleCompress = async (paths: string[]) => {
    if (paths.length === 0) return;
    try {
      const parentDir = await dirname(paths[0]);
      if (!checkPathPermission(parentDir, config.editableFolders, config.readonlyFolders)) {
        showMessage('Permission Error', `You do not have permission to create files in '${parentDir}'.`);
        return;
      }
      // 백엔드(Rust)에 'compress_files' 명령어가 구현되어 있다고 가정합니다. 실제 구현된 커맨드 이름 및 파라미터에 맞게 수정해 주세요.
      await invoke('compress_files', { paths, targetDir: parentDir });
      triggerRefresh({ treePaths: [parentDir] });
    } catch (error) {
      console.error('Compression failed:', error);
      showMessage('Compression Failed', String(error));
    }
  };

  const handleExtract = useCallback(async (path: string) => {
    try {
      const parentDir = await dirname(path);
      const cfg = configRef.current;
      if (!checkPathPermission(parentDir, cfg.editableFolders, cfg.readonlyFolders)) {
        showMessage('Permission Error', `You do not have permission to extract files into '${parentDir}'.`);
        return;
      }
      await invoke('extract_zip', { zipPath: path, targetDir: parentDir });
      triggerRefresh({ treePaths: [parentDir] });
    } catch (error) {
      console.error('Extraction failed:', error);
    }
  }, [showMessage, triggerRefresh]);

  const handleOpenInNewWindow = useCallback(async (targetPath: string, isDirectory?: boolean) => {
    try {
      const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
      const { getCurrentWindow } = await import('@tauri-apps/api/window');

      let urlPath = targetPath;
      let urlSelect = "";

      // 파일인 경우 부모 폴더를 열고 해당 파일을 선택하도록 설정
      if (isDirectory === false) {
        const parentPath = await dirname(targetPath);
        if (parentPath !== targetPath) {
          urlPath = parentPath;
          urlSelect = `&select=${encodeURIComponent(targetPath)}`;
        }
      }
      // 폴더인 경우(isDirectory가 true이거나 정보가 없는 경우 기본값) urlPath를 그대로 사용

      // 현재 창의 위치와 크기를 가져와서 같은 모니터에 살짝 오프셋하여 새 창을 띄움
      let posX: number | undefined;
      let posY: number | undefined;
      let winWidth = 1280;
      let winHeight = 960;
      try {
        const currentWin = getCurrentWindow();
        const [position, innerSize, scaleFactor] = await Promise.all([
          currentWin.outerPosition(),
          currentWin.innerSize(),
          currentWin.scaleFactor(),
        ]);
        const scale = scaleFactor && scaleFactor > 0 ? scaleFactor : 1;
        posX = Math.round(position.x / scale) + 36;
        posY = Math.round(position.y / scale) + 36;
        winWidth = Math.max(720, Math.round(innerSize.width / scale));
        winHeight = Math.max(520, Math.round(innerSize.height / scale));
      } catch (e) {
        console.warn('현재 창 위치/크기를 가져올 수 없습니다:', e);
      }

      const label = 'win_' + Math.random().toString(36).substring(2, 10);
      const url = urlPath && urlPath !== 'My PC'
        ? `index.html?path=${encodeURIComponent(urlPath)}${urlSelect}`
        : 'index.html';

      new WebviewWindow(label, {
        url,
        title: `MHFiles - ${urlPath || 'My PC'}`,
        // 메인 창(tauri.conf.json)과 동일하게 OS 네이티브 드롭을 꺼서 HTML5 Drag&Drop(창 간 포함)이 동작하도록 함
        dragDropEnabled: false,
        // 메인 창과 동일하게 OS 기본 타이틀바를 제거하고 앱 자체 Toolbar를 헤더로 사용
        decorations: false,
        width: winWidth,
        height: winHeight,
        ...(posX !== undefined && posY !== undefined ? { x: posX, y: posY } : {})
      });
    } catch (e) {
      console.error('Failed to open new window:', e);
    }
  }, []);

  const handleCreateFolder = async (parentPath: string) => {
    if (!checkPathPermission(parentPath, config.editableFolders, config.readonlyFolders)) {
      showMessage('Permission Error', `You do not have permission to create folders in '${parentPath}'.`);
      return;
    }
    setContextMenu(null);

    try {
      const entries = await invoke<any[]>('read_directory', { path: parentPath });
      const existingNames = new Set(entries.map((e: any) => e.name));

      let baseName = "New Folder";
      let newName = baseName;
      let counter = 2;

      while (existingNames.has(newName)) {
        newName = `${baseName} (${counter})`;
        counter++;
      }

      const newPath = await join(parentPath, newName);
      await mkdir(newPath);
      pushUndoAction({ type: 'create_folder', path: newPath });
      logActivity('CREATE_FOLDER', `path="${newPath}"`);
      triggerRefresh({ treePaths: [parentPath] });
    } catch (error) {
      console.error('Failed to create folder:', error);
    }
  };

  const handleCreateMdFile = async (parentPath: string) => {
    if (!checkPathPermission(parentPath, config.editableFolders, config.readonlyFolders)) {
      showMessage('Permission Error', `You do not have permission to create files in '${parentPath}'.`);
      return;
    }
    setContextMenu(null);
    if (selected !== parentPath) {
      setSelected(parentPath);
      setSelectedPaths(new Set([parentPath]));
    }
    setTimeout(() => {
      window.dispatchEvent(new CustomEvent('mhz-file-action', { detail: { action: 'new-md-file' } }));
    }, 50);
  };

  const canWriteToSelectedPaths = useMemo(() => {
    if (selectedPaths.size === 0) return false;
    return Array.from(selectedPaths).every(p => checkPathPermission(p, config.editableFolders, config.readonlyFolders));
  }, [selectedPaths, config.editableFolders, config.readonlyFolders]);

  const canWriteToContextMenuPath = useMemo(() => {
    if (!contextMenu) return false;
    return checkPathPermission(contextMenu.path, config.editableFolders, config.readonlyFolders);
  }, [contextMenu, config.editableFolders, config.readonlyFolders]);

  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (contextMenu && menuRef.current) {
      const el = menuRef.current;
      const rect = el.getBoundingClientRect();
      const margin = 10;
      let left = contextMenu.x;
      let top = contextMenu.y;

      if (left + rect.width > window.innerWidth - margin) {
        left = Math.max(margin, window.innerWidth - rect.width - margin);
      }
      if (top + rect.height > window.innerHeight - margin) {
        top = Math.max(margin, window.innerHeight - rect.height - margin);
      }

      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    }
  }, [contextMenu]);

  const getMenuPosition = () => {
    if (!contextMenu) return {};
    const { x, y } = contextMenu;
    const margin = 10;
    const left = Math.max(margin, Math.min(x, window.innerWidth - 200));
    const top = Math.max(margin, Math.min(y, window.innerHeight - 350));

    return {
      position: 'fixed' as const,
      left: `${left}px`,
      top: `${top}px`,
      zIndex: 1000,
    };
  };

  // Tab focus ring: Quick Access Search -> Quick Access Tree -> Folder Tree -> File List -> Quick Access Search
  useEffect(() => {
    if (currentView !== 'folder') return;

    const handleTabFocusRing = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey) return;
      if (contextMenu || msgDialogOpen || confirmState.open || webFolderEditOpen || renamingTreePath) return;

      const activeEl = document.activeElement as HTMLElement | null;
      // Do not hijack Tab inside modals, dialogs, or other inputs (e.g. Toolbar address bar / rename inputs)
      if (activeEl?.closest('.modal-overlay, .message-dialog-overlay, [role="dialog"], .mhz-dialog, .context-menu, .mhz-toolbar')) {
        return;
      }
      const isQaSearch = activeEl?.getAttribute('data-mhz-tab-stop') === 'qa-search';
      if (
        !isQaSearch &&
        (activeEl instanceof HTMLInputElement ||
          activeEl instanceof HTMLTextAreaElement ||
          activeEl instanceof HTMLSelectElement ||
          activeEl?.isContentEditable)
      ) {
        return;
      }

      const resolveStopEl = (stop: 'qa-search' | 'qa-tree' | 'folder-tree' | 'file-list'): HTMLElement | null => {
        if (stop === 'qa-search') {
          return document.querySelector('[data-mhz-tab-stop="qa-search"]') as HTMLElement | null;
        }
        if (stop === 'qa-tree') {
          return document.querySelector('[data-mhz-tab-stop="qa-tree"]') as HTMLElement | null;
        }
        if (stop === 'folder-tree') {
          return (
            (document.querySelector('.folder-tree-node.selected') as HTMLElement | null) ||
            (document.querySelector('.folder-tree-node') as HTMLElement | null)
          );
        }
        return document.querySelector('.mhz-explorer__files [tabindex="0"]') as HTMLElement | null;
      };

      const order: Array<'qa-search' | 'qa-tree' | 'folder-tree' | 'file-list'> = [
        'qa-search',
        'qa-tree',
        'folder-tree',
        'file-list',
      ];
      const available = order.filter((stop) => {
        const el = resolveStopEl(stop);
        return el !== null && el.offsetParent !== null;
      });
      if (available.length === 0) return;

      let currentStop: 'qa-search' | 'qa-tree' | 'folder-tree' | 'file-list' | null = null;
      if (isQaSearch) {
        currentStop = 'qa-search';
      } else if (activeEl?.closest('[data-mhz-tab-stop="qa-tree"]')) {
        currentStop = 'qa-tree';
      } else if (activeEl?.closest('.folder-tree-node')) {
        currentStop = 'folder-tree';
      } else if (activeEl?.closest('.mhz-explorer__files')) {
        currentStop = 'file-list';
      }

      e.preventDefault();
      e.stopPropagation();

      const curIdx = currentStop ? available.indexOf(currentStop) : -1;
      const nextIdx = e.shiftKey
        ? curIdx <= 0
          ? available.length - 1
          : curIdx - 1
        : curIdx === -1 || curIdx >= available.length - 1
          ? 0
          : curIdx + 1;

      const nextStop = available[nextIdx];
      const targetEl = resolveStopEl(nextStop);
      if (targetEl) {
        targetEl.focus();
        if (nextStop === 'qa-search' && targetEl instanceof HTMLInputElement) {
          targetEl.select();
        }
        if (nextStop === 'folder-tree') {
          targetEl.scrollIntoView({ block: 'nearest' });
          setActivePane('tree');
        } else if (nextStop === 'file-list') {
          setActivePane('list');
        }
      }
    };

    window.addEventListener('keydown', handleTabFocusRing, true);
    return () => window.removeEventListener('keydown', handleTabFocusRing, true);
  }, [currentView, contextMenu, msgDialogOpen, confirmState.open, webFolderEditOpen, renamingTreePath]);

  useEffect(() => {
    const handleGlobalKeyDown = async (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement || contextMenu) {
        return;
      }

      if (e.key === 'Escape') {
        if (filesSelected.size > 0) {
          setFilesSelected(new Set());
        }
        return;
      }

      const isCtrlOrMeta = e.ctrlKey || e.metaKey;
      const keyLower = e.key.toLowerCase();

      if (isCtrlOrMeta && !e.shiftKey && !e.altKey && (e.code === 'KeyC' || keyLower === 'c')) {
        e.preventDefault();
        if (activePane === 'list' && filesSelected.size > 0) {
          const paths = Array.from(filesSelected);
          handleCopy(paths);
        } else if (activePane === 'tree' && selectedPaths.size > 0) {
          handleCopy(Array.from(selectedPaths));
        }
      } else if (isCtrlOrMeta && !e.shiftKey && !e.altKey && (e.code === 'KeyX' || keyLower === 'x')) {
        e.preventDefault();
        if (activePane === 'list' && filesSelected.size > 0) {
          const paths = Array.from(filesSelected);
          handleCut(paths);
        } else if (activePane === 'tree' && selectedPaths.size > 0) {
          const paths = Array.from(selectedPaths);
          handleCut(paths);
        }
      } else if (isCtrlOrMeta && !e.shiftKey && !e.altKey && (e.code === 'KeyV' || keyLower === 'v')) {
        e.preventDefault();
        handlePaste(selected);
      } else if (e.key === 'Delete') {
        e.preventDefault();
        if (activePane === 'list' && filesSelected.size > 0) {
          handleDelete(Array.from(filesSelected));
        } else if (activePane === 'tree' && selectedPaths.size > 0) {
          handleDelete(Array.from(selectedPaths));
        }
      } else if (e.altKey && !isCtrlOrMeta && (e.code === 'KeyC' || keyLower === 'c')) {
        e.preventDefault();
        if (activePane === 'tree' && selectedPaths.size > 0) {
          handleCompress(Array.from(selectedPaths));
        }
      } else if (isCtrlOrMeta && !e.shiftKey && !e.altKey && (e.code === 'KeyN' || keyLower === 'n')) {
        if (currentView !== 'folder') return;
        e.preventDefault();
        handleOpenInNewWindow(selected || 'My PC', true);
      } else if (isCtrlOrMeta && e.shiftKey && !e.altKey && (e.code === 'KeyN' || keyLower === 'n')) {
        if (currentView !== 'folder') return;
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('mhz-file-action', { detail: { action: 'new-folder' } }));
      } else if (isCtrlOrMeta && e.shiftKey && !e.altKey && (e.code === 'KeyM' || keyLower === 'm')) {
        if (currentView !== 'folder') return;
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('mhz-file-action', { detail: { action: 'new-md-file' } }));
      } else if (e.key === 'F5' || (isCtrlOrMeta && !e.shiftKey && (e.code === 'KeyR' || keyLower === 'r'))) {
        e.preventDefault();
        triggerRefresh({ treePaths: 'all' });
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [activePane, currentView, filesSelected, selectedPaths, selected, clipboard, config.editableFolders, config.readonlyFolders, contextMenu]);

  const saveRecentFolder = useCallback((folderPath: string) => {
    const current = configRef.current.recentOpenedFolders || [];
    const filtered = current.filter((p: string) => p !== folderPath);
    const updated = [folderPath, ...filtered].slice(0, 100);
    onSaveConfig({ recentOpenedFolders: updated });
  }, [onSaveConfig]);

  const handleOpenInExplorer = useCallback(async (path: string, isDirectory?: boolean) => {
    try {
      if (isDirectory) {
        saveRecentFolder(path);
      } else {
        const parentPath = path.substring(0, Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')));
        if (parentPath) saveRecentFolder(parentPath);
      }
      await invoke('open_in_explorer', { path });
    } catch (e) {
      console.error('Failed to open in explorer:', e);
    }
  }, [saveRecentFolder]);

  const handleSearchViewNavigate = useCallback((path: string) => {
    setSelected(path);
    setSelectedPaths(new Set([path]));
    onSaveConfig({ view: 'folder' }); // 폴더 뷰로 전환
  }, [onSaveConfig]);

  const handleToggleFilterQuickAccess = useCallback((checked: boolean) => {
    setFilterQuickAccess(checked);
  }, []);

  const handleUpdateQuickAccessPaths = useCallback((newPaths: string[]) => {
    onSaveConfig({ quickAccess: newPaths });
  }, [onSaveConfig]);

  const handleFileListFocus = useCallback(() => {
    setActivePane('list');
  }, []);

  const handleFileListNavigate = useCallback((path: string) => {
    setSelected(path);
    setSelectedPaths(new Set([path]));
  }, []);

  const handleFileListPaste = useCallback(() => {
    handlePaste(selectedRef.current);
  }, [handlePaste]);

  const handleFileListTreeRefresh = useCallback(() => {
    const cur = selectedRef.current;
    triggerRefresh({ treePaths: cur ? [cur] : undefined, skipList: true });
  }, [triggerRefresh]);

  const isSearchEnabled = config.searchEnabled !== false;
  const isMftIndexEnabled = isSearchEnabled && config.mftIndexEnabled !== false;

  const searchViewElement = isSearchEnabled ? (
    <div style={{ display: currentView === 'search' ? 'flex' : 'none', flex: 1, minHeight: 0, width: '100%', flexDirection: 'column' }}>
      <SearchView
        searchQuery={searchQuery || ''}
        onSearchChange={onSearchChange}
        onNavigate={handleSearchViewNavigate}
        onCopy={handleCopy}
        onCut={handleCut}
        onPaste={handlePaste}
        onDelete={handleDelete}
        onExtract={handleExtract}
        onOpenInNewWindow={handleOpenInNewWindow}
        onOpenInExplorer={handleOpenInExplorer}
        refreshTrigger={0}
        quickAccess={config.quickAccess}
        searchConfig={config.search}
        columnSettings={config.columnSettings}
        clipboard={clipboard}
        canPaste={!!clipboard && clipboard.paths.length > 0}
        onColumnSettingsChange={handleColumnSettingsChange}
        onSaveSearchConfig={handleSaveSearchConfig}
        usePdfWorker={config.usePdfWorker}
        useImageViewer={config.useImageViewer}
        useVideoPlayer={config.useVideoPlayer}
        useMarkdownEditor={config.useMarkdownEditor}
        useExcelViewer={config.useExcelViewer}
        useZipViewer={config.useZipViewer}
        mftIndexEnabled={isMftIndexEnabled}
        mftChangeMonitorEnabled={config.mftChangeMonitorEnabled === true}
        mftChangeMonitorMode={config.mftChangeMonitorMode || 'both'}
        mftChangeExcludePatterns={config.mftChangeExcludePatterns}
        recentOpenedFolders={config.recentOpenedFolders}
        pdfExportPath={pdfExportPath}
      />
    </div>
  ) : null;

  const canPasteVisible = (!!clipboard && clipboard.paths.length > 0) || hasSystemClipboardFiles;

  const [undoToast, setUndoToast] = useState<{ text: string; isError?: boolean } | null>(null);
  const undoToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showUndoToast = useCallback((text: string, isError = false) => {
    setUndoToast({ text, isError });
    if (undoToastTimerRef.current) clearTimeout(undoToastTimerRef.current);
    undoToastTimerRef.current = setTimeout(() => {
      setUndoToast(null);
    }, 2400);
  }, []);

  useEffect(() => {
    const onUndoRedoKeyDown = async (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      const isUndo = key === 'z' && !e.shiftKey;
      const isRedo = key === 'y' || (key === 'z' && e.shiftKey);
      if (!isUndo && !isRedo) return;

      const active = document.activeElement as HTMLElement | null;
      if (
        active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.isContentEditable)
      ) {
        return;
      }

      e.preventDefault();
      e.stopPropagation();

      try {
        const result = isUndo ? await performUndo() : await performRedo();
        if (!result) {
          showUndoToast(isUndo ? 'Nothing to Undo' : 'Nothing to Redo');
          return;
        }
        triggerRefresh({ treePaths: result.affectedDirs.map((d) => normalizeWinPath(d)) });
        emit('mhz-refresh-files').catch(() => {});
        if (result.selectPaths && result.selectPaths.length > 0) {
          const normCur = normalizeWinPath(selectedRef.current);
          const matching = result.selectPaths.filter((p) => getParentNormPath(p) === normCur);
          if (matching.length > 0) {
            setFilesSelected(new Set(matching));
            setTimeout(() => setFilesSelected(new Set(matching)), 80);
          }
        }
        showUndoToast(`${isUndo ? '↩ Undo' : '↪ Redo'}: ${result.label}`);
      } catch (err) {
        showUndoToast(`${isUndo ? 'Undo' : 'Redo'} failed: ${String(err)}`, true);
      }
    };

    window.addEventListener('keydown', onUndoRedoKeyDown);
    return () => {
      window.removeEventListener('keydown', onUndoRedoKeyDown);
      if (undoToastTimerRef.current) clearTimeout(undoToastTimerRef.current);
    };
  }, [triggerRefresh, showUndoToast]);

  return (
    <>
      {searchViewElement}
      <div className="mhz-explorer" style={{ display: isSearchEnabled && currentView === 'search' ? 'none' : 'flex' }}>
        <aside className="mhz-explorer__tree" style={{ width: sidebarWidth, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <div
            ref={quickAccessRef}
            className="quick-access-section"
            style={{ padding: '0 10px', height: quickAccessHeight, overflowY: 'auto', flexShrink: 0 }}
          >
            <QuickAccessTree
              quickAccessPaths={config.quickAccess}
              selectedPath={selected}
              filterQuickAccess={filterQuickAccess}
              onToggleFilterQuickAccess={handleToggleFilterQuickAccess}
              onSelectPath={navigateAndRevealInTree}
              onUpdateQuickAccessPaths={handleUpdateQuickAccessPaths}
              qaSearchQuery={qaSearchQuery}
              onQaSearchQueryChange={setQaSearchQuery}
              webFolders={webFolders}
              webFoldersCollapsed={webFoldersCollapsed}
              onSetWebFoldersCollapsed={(collapsed) => {
                setWebFoldersCollapsed(collapsed);
                try {
                  localStorage.setItem('mhz_web_folders_collapsed', collapsed ? '1' : '0');
                } catch {}
              }}
              onOpenWebFolder={handleSelectAndOpenWebFolder}
              onFocusedExternalIdChange={setFocusedQaExternalId}
              onMove={handleMove}
            />

            {/* 🌐 Web Folders Section */}
            <div
              data-qa-nav-id="__section_webfolders__"
              className="quick-access-title"
              style={{
                marginTop: '6px',
                borderTop: '1px solid rgba(255,255,255,0.06)',
                paddingTop: '6px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '4px',
                borderRadius: '5px',
                backgroundColor:
                  focusedQaExternalId === '__section_webfolders__'
                    ? 'rgba(2, 132, 199, 0.28)'
                    : undefined,
                border:
                  focusedQaExternalId === '__section_webfolders__'
                    ? '1px solid rgba(56, 189, 248, 0.75)'
                    : '1px solid transparent',
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: '4px', overflow: 'hidden' }}>
                <span>🌐</span>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  Web Folders
                </span>
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                <button
                  type="button"
                  onClick={() => {
                    if (webFoldersCollapsed) {
                      setWebFoldersCollapsed(false);
                      try {
                        localStorage.setItem('mhz_web_folders_collapsed', '0');
                      } catch {}
                    }
                    setEditingWebFolder(null);
                    setDefaultPairLocalPath(selected || '');
                    setWebFolderEditOpen(true);
                  }}
                  title="Add Box or Web Folder with Upload Safety Guard"
                  style={{
                    background: 'rgba(56, 189, 248, 0.14)',
                    border: '1px solid rgba(56, 189, 248, 0.35)',
                    color: '#38bdf8',
                    borderRadius: '4px',
                    padding: '1px 6px',
                    fontSize: '0.72rem',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  + Add
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setWebFoldersCollapsed((prev) => {
                      const next = !prev;
                      try {
                        localStorage.setItem('mhz_web_folders_collapsed', next ? '1' : '0');
                      } catch {}
                      return next;
                    });
                  }}
                  title={webFoldersCollapsed ? 'Expand Web Folders' : 'Collapse Web Folders'}
                  style={{
                    background: 'rgba(148, 163, 184, 0.12)',
                    border: '1px solid rgba(148, 163, 184, 0.25)',
                    color: '#cbd5e1',
                    borderRadius: '4px',
                    padding: '1px 5px',
                    fontSize: '0.7rem',
                    cursor: 'pointer',
                    lineHeight: 1.2,
                  }}
                >
                  {webFoldersCollapsed ? '▶' : '▼'}
                </button>
              </div>
            </div>

            {(!webFoldersCollapsed || qaSearchQuery.trim().length > 0) && (() => {
              const q = qaSearchQuery.trim().toLowerCase();
              const isPathQuery = q.includes('\\') || q.includes('/');
              const tokens = q.split(/\s+/).filter(Boolean).map((tok) => (isPathQuery ? tok.replace(/\//g, '\\') : tok));
              const visibleWebFolders = q
                ? webFolders.filter((wf) => {
                    const parts = [wf.name];
                    if (isPathQuery) {
                      parts.push(wf.url);
                      if (wf.linkedLocalPath) parts.push(wf.linkedLocalPath.replace(/\//g, '\\'));
                    }
                    const haystack = parts.join(' ').toLowerCase();
                    return tokens.every((tok) => haystack.includes(tok));
                  })
                : webFolders;

              return visibleWebFolders.length === 0 ? (
                q ? null : (
                  <div
                    onClick={() => {
                      setEditingWebFolder(null);
                      setDefaultPairLocalPath(selected || '');
                      setWebFolderEditOpen(true);
                    }}
                    style={{
                      padding: '6px 8px',
                      fontSize: '0.78rem',
                      color: 'var(--mhz-text-dim)',
                      fontStyle: 'italic',
                      cursor: 'pointer',
                    }}
                  >
                    + Click to add Box / Web Folder...
                  </div>
                )
              ) : (
                visibleWebFolders.map((wf) => {
                  const safetyBadge =
                    wf.safetyLevel === 'strict' ? '🔴' : wf.safetyLevel === 'download_only' ? '🟢' : '🟡';
                  const wfState = webFolderStates[wf.id];
                  const isActiveWf = activeWebFolderId === wf.id;
                  const wfNavId = `wf_${wf.id}`;
                  const isFocusedWf = focusedQaExternalId === wfNavId;
                  return (
                    <div
                      key={wf.id}
                      data-qa-nav-id={wfNavId}
                      onClick={() => handleSelectAndOpenWebFolder(wf)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setContextMenu(null);
                        setWebFolderMenu({ x: e.clientX, y: e.clientY, item: wf });
                      }}
                      className={`qa-item ${isActiveWf || isFocusedWf ? 'selected' : ''}`}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '4px',
                        backgroundColor: isFocusedWf ? 'rgba(2, 132, 199, 0.36)' : undefined,
                        border: isFocusedWf ? '1px solid rgba(56, 189, 248, 0.8)' : undefined,
                        borderLeft: wfState?.isOpen
                          ? '3px solid #22c55e'
                          : isActiveWf || isFocusedWf
                            ? '3px solid #38bdf8'
                            : '3px solid transparent',
                      }}
                      title={`${wf.name}\nURL: ${wf.url}${wf.linkedLocalPath ? `\nLinked Local: ${wf.linkedLocalPath}` : ''}\nSafety: ${wf.safetyLevel.toUpperCase()} (Click to show status in FolderTree & open Safe Web Folder Window)`}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px', overflow: 'hidden', flex: 1 }}>
                        <span style={{ fontSize: '0.75em' }}>{safetyBadge}</span>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {wf.name}
                        </span>
                        {wfState?.isOpen && (
                          <span
                            style={{
                              fontSize: '0.68rem',
                              padding: '0px 4px',
                              borderRadius: '4px',
                              background: wfState.uploadUnlocked ? 'rgba(234, 179, 8, 0.22)' : 'rgba(34, 197, 94, 0.2)',
                              color: wfState.uploadUnlocked ? '#fde047' : '#86efac',
                              flexShrink: 0,
                            }}
                          >
                            {wfState.uploadUnlocked ? '🔓' : '🟢'}
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '2px', flexShrink: 0 }}>
                        {wf.linkedLocalPath && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelected(wf.linkedLocalPath);
                              setSelectedPaths(new Set([wf.linkedLocalPath]));
                            }}
                            title={`Go to Linked Local Folder: ${wf.linkedLocalPath}`}
                            style={{
                              background: 'none',
                              border: 'none',
                              cursor: 'pointer',
                              padding: '1px 3px',
                              fontSize: '0.82em',
                              opacity: 0.85,
                            }}
                          >
                            📁
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              );
            })()}
          </div>
          <div
            onMouseDown={(e) => { e.preventDefault(); setIsResizingQuickAccess(true); }}
            style={{ height: '3px', cursor: 'row-resize', backgroundColor: 'var(--mhz-border)', flexShrink: 0 }}
          />
          <div className="mhz-folder-tree-frame">
            <div className="mhz-folder-tree-section">
            {(() => {
              const activeWf =
                webFolders.find((w) => w.id === activeWebFolderId) ||
                webFolders.find((w) => webFolderStates[w.id]?.isOpen);
              if (!activeWf) return null;
              const st = webFolderStates[activeWf.id] || {
                isOpen: false,
                subpath: [],
                autoExtractZip: true,
                uploadUnlocked: false,
                remainingSeconds: 0,
              };
              const baseLocal = (activeWf.linkedLocalPath || '').trim().replace(/[\\/]+$/, '');
              const safetyColor =
                activeWf.safetyLevel === 'strict'
                  ? '#f87171'
                  : activeWf.safetyLevel === 'download_only'
                    ? '#4ade80'
                    : '#facc15';
              const formatRem = (sec: number) => {
                const m = Math.floor(sec / 60);
                const s = sec % 60;
                return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
              };
              return (
                <div
                  style={{
                    margin: '6px 6px 8px 6px',
                    padding: '8px 10px',
                    borderRadius: '7px',
                    background: 'rgba(15, 23, 42, 0.78)',
                    border: st.isOpen
                      ? '1px solid rgba(56, 189, 248, 0.45)'
                      : '1px solid rgba(148, 163, 184, 0.25)',
                    fontSize: '0.76rem',
                    color: '#e2e8f0',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', marginBottom: '6px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '5px', fontWeight: 700, overflow: 'hidden' }}>
                      <span>🌐</span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {activeWf.name}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                      <span
                        style={{
                          padding: '1px 6px',
                          borderRadius: '999px',
                          fontSize: '0.68rem',
                          fontWeight: 700,
                          background: st.isOpen ? 'rgba(34, 197, 94, 0.2)' : 'rgba(148, 163, 184, 0.18)',
                          color: st.isOpen ? '#86efac' : '#94a3b8',
                          border: st.isOpen ? '1px solid rgba(34, 197, 94, 0.45)' : '1px solid rgba(148, 163, 184, 0.3)',
                        }}
                      >
                        {st.isOpen ? '🟢 Open' : '⚪ Closed'}
                      </span>
                      <button
                        type="button"
                        onClick={() => setActiveWebFolderId(null)}
                        title="Hide Web Folder Status Panel"
                        style={{
                          background: 'none',
                          border: 'none',
                          color: '#94a3b8',
                          cursor: 'pointer',
                          padding: '0 3px',
                          fontSize: '0.78rem',
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  </div>

                  {/* Status Pills */}
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginBottom: '7px' }}>
                    <span
                      style={{
                        padding: '1px 6px',
                        borderRadius: '4px',
                        fontSize: '0.68rem',
                        background: 'rgba(30, 41, 59, 0.9)',
                        border: '1px solid rgba(148, 163, 184, 0.25)',
                        color: safetyColor,
                        fontWeight: 600,
                      }}
                    >
                      🛡️ {activeWf.safetyLevel.toUpperCase()}
                    </span>
                    <span
                      style={{
                        padding: '1px 6px',
                        borderRadius: '4px',
                        fontSize: '0.68rem',
                        background: st.uploadUnlocked ? 'rgba(234, 179, 8, 0.2)' : 'rgba(30, 41, 59, 0.9)',
                        border: st.uploadUnlocked ? '1px solid rgba(250, 204, 21, 0.5)' : '1px solid rgba(148, 163, 184, 0.25)',
                        color: st.uploadUnlocked ? '#fde047' : '#cbd5e1',
                        fontWeight: 600,
                      }}
                    >
                      {st.uploadUnlocked
                        ? `🔓 Upload Unlocked (${formatRem(st.remainingSeconds)})`
                        : '🔒 Upload Locked'}
                    </span>
                    {baseLocal && (
                      <span
                        style={{
                          padding: '1px 6px',
                          borderRadius: '4px',
                          fontSize: '0.68rem',
                          background: st.autoExtractZip ? 'rgba(56, 189, 248, 0.16)' : 'rgba(30, 41, 59, 0.9)',
                          border: '1px solid rgba(56, 189, 248, 0.35)',
                          color: st.autoExtractZip ? '#7dd3fc' : '#94a3b8',
                        }}
                      >
                        📦 Auto-Unpack: {st.autoExtractZip ? 'ON' : 'OFF'}
                      </span>
                    )}
                  </div>

                  {/* Live Web Hierarchy Tree mapped to Local Folder */}
                  <div
                    style={{
                      padding: '5px 6px',
                      borderRadius: '5px',
                      background: 'rgba(2, 6, 23, 0.55)',
                      border: '1px solid rgba(148, 163, 184, 0.18)',
                    }}
                  >
                    <div style={{ fontSize: '0.68rem', color: '#94a3b8', marginBottom: '3px', fontWeight: 600 }}>
                      Web Folder Hierarchy {baseLocal ? '(Click to open local folder)' : '(No Linked Local Folder)'}:
                    </div>
                    <div
                      onClick={() => {
                        if (baseLocal) {
                          setSelected(baseLocal);
                          setSelectedPaths(new Set([baseLocal]));
                        }
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        padding: '2px 4px',
                        borderRadius: '4px',
                        cursor: baseLocal ? 'pointer' : 'default',
                        background: st.subpath.length === 0 ? 'rgba(56, 189, 248, 0.18)' : 'transparent',
                        color: st.subpath.length === 0 ? '#7dd3fc' : '#cbd5e1',
                        fontWeight: st.subpath.length === 0 ? 700 : 500,
                      }}
                      title={baseLocal || activeWf.url}
                    >
                      <span>📁</span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {baseLocal ? baseLocal.split(/[\\/]/).pop() || baseLocal : `${activeWf.name} (Root)`}
                      </span>
                      {st.subpath.length === 0 && (
                        <span style={{ marginLeft: 'auto', fontSize: '0.65rem', color: '#38bdf8' }}>● Current</span>
                      )}
                    </div>
                    {st.subpath.map((seg, idx) => {
                      const isLeaf = idx === st.subpath.length - 1;
                      const subLocalPath = baseLocal
                        ? [baseLocal, ...st.subpath.slice(0, idx + 1)].join('\\')
                        : '';
                      return (
                        <div
                          key={`${seg}-${idx}`}
                          onClick={() => {
                            if (subLocalPath) {
                              setSelected(subLocalPath);
                              setSelectedPaths(new Set([subLocalPath]));
                            }
                          }}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '4px',
                            padding: `2px 4px 2px ${(idx + 1) * 12 + 4}px`,
                            borderRadius: '4px',
                            cursor: subLocalPath ? 'pointer' : 'default',
                            background: isLeaf ? 'rgba(56, 189, 248, 0.18)' : 'transparent',
                            color: isLeaf ? '#7dd3fc' : '#cbd5e1',
                            fontWeight: isLeaf ? 700 : 500,
                          }}
                          title={subLocalPath || seg}
                        >
                          <span style={{ color: '#64748b' }}>└</span>
                          <span>📂</span>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {seg}
                          </span>
                          {isLeaf && (
                            <span style={{ marginLeft: 'auto', fontSize: '0.65rem', color: '#38bdf8' }}>● Target</span>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {st.lastDownload && (
                    <div
                      onClick={() => {
                        if (st.lastDownload?.targetDir) {
                          setSelected(st.lastDownload.targetDir);
                          setSelectedPaths(new Set([st.lastDownload.targetDir]));
                        }
                      }}
                      style={{
                        marginTop: '6px',
                        padding: '4px 6px',
                        borderRadius: '4px',
                        background: 'rgba(20, 83, 45, 0.45)',
                        border: '1px solid rgba(74, 222, 128, 0.35)',
                        color: '#bbf7d0',
                        fontSize: '0.69rem',
                        cursor: 'pointer',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={`Click to open downloaded folder:\n${st.lastDownload.targetDir}`}
                    >
                      ✅ Downloaded: {st.lastDownload.fileName}
                    </div>
                  )}
                </div>
              );
            })()}
            {!filterQuickAccess ? (
              <FolderTree
                path={treeRoot.path}
                name={treeRoot.name}
                onSelect={handleTreeSelect}
                activePath={selected}
                selectedPaths={selectedPaths}
                selectedPathsNormalized={selectedPathsNormalized}
                expandedPaths={expandedPaths}
                expandedPathsNormalized={expandedPathsNormalized}
                scrollToTarget={scrollToTarget}
                onToggleExpand={handleToggleExpand}
                onMove={handleMove}
                onContextMenu={handleTreeContextMenu}
                refreshTrigger={refreshTrigger}
                treeRefreshSignal={treeRefreshSignal}
                treeStateRef={treeStateRef}
                editableFolders={config.editableFolders}
                readonlyFolders={config.readonlyFolders}
                allowedPaths={activeAllowedPaths}
                clipboard={clipboard}
                renamingPath={renamingTreePath}
                renameText={renameTreeText}
                onRenameTextChange={setRenameTreeText}
                onStartRename={handleStartTreeRename}
                onFinishRename={handleFinishTreeRename}
                onCancelRename={handleCancelTreeRename}
                showMessage={showMessage}
                webFolderBadges={webFolderBadges}
                isRoot
                depth={0}
              />
            ) : (
              config.quickAccess
                .filter(qaPath => {
                  const normSel = normalizeWinPath(selected);
                  const normQa = normalizeWinPath(qaPath);
                  if (!normSel.startsWith(normQa)) return false;
                  if (normSel.length === normQa.length) return true;
                  if (normQa.endsWith('\\')) return true;
                  return normSel[normQa.length] === '\\';
                })
                .sort((a, b) => b.length - a.length)
                .slice(0, 1)
                .map((qaPath) => (
                  <FolderTree
                    key={qaPath}
                    path={qaPath}
                    name={qaPath.split(/[/\\]/).filter(Boolean).pop() || qaPath}
                    depth={0}
                    onSelect={handleTreeSelect}
                    activePath={selected}
                    selectedPaths={selectedPaths}
                    selectedPathsNormalized={selectedPathsNormalized}
                    expandedPaths={expandedPaths}
                    expandedPathsNormalized={expandedPathsNormalized}
                    scrollToTarget={scrollToTarget}
                    onToggleExpand={handleToggleExpand}
                    onMove={handleMove}
                    onContextMenu={handleTreeContextMenu}
                    refreshTrigger={refreshTrigger}
                    treeRefreshSignal={treeRefreshSignal}
                    treeStateRef={treeStateRef}
                    editableFolders={config.editableFolders}
                    readonlyFolders={config.readonlyFolders}
                    allowedPaths={activeAllowedPaths}
                    clipboard={clipboard}
                    renamingPath={renamingTreePath}
                    renameText={renameTreeText}
                    onRenameTextChange={setRenameTreeText}
                    onStartRename={handleStartTreeRename}
                    onFinishRename={handleFinishTreeRename}
                    onCancelRename={handleCancelTreeRename}
                    showMessage={showMessage}
                    webFolderBadges={webFolderBadges}
                    isRoot
                  />
                ))
            )}
            </div>
          </div>
        </aside>
        <div
          className="mhz-resizer"
          onMouseDown={() => {
            draggedRef.current = false;
            setIsResizing(true);
          }}
          onClick={() => {
            if (draggedRef.current) return;
            if (sidebarWidth > 0) {
              setPrevSidebarWidth(sidebarWidth);
              setSidebarWidth(0);
              onSaveConfig({ sidebarWidth: 0 });
            } else {
              const newWidth = prevSidebarWidth > 0 ? prevSidebarWidth : 260;
              setSidebarWidth(newWidth);
              onSaveConfig({ sidebarWidth: newWidth });
            }
          }}
          onDoubleClick={() => {
            setSidebarWidth(0);
            onSaveConfig({ sidebarWidth: 0 });
          }}
          style={{ width: '3px', cursor: 'col-resize' }}
        />
        <section className="mhz-explorer__files" >
          {/* <div className="mhz-explorer__path">{selected}</div> */}
          <FileList
            path={selected}
            selectedFiles={filesSelected}
            onSelectFiles={setFilesSelected}
            onFocus={handleFileListFocus}
            onNavigate={handleFileListNavigate}
            onCopy={handleCopy}
            onCut={handleCut}
            onPaste={handleFileListPaste}
            onMove={handleMove}
            onDelete={handleDelete}
            onExtract={handleExtract}
            onOpenInNewWindow={handleOpenInNewWindow}
            onOpenInExplorer={handleOpenInExplorer}
            refreshTrigger={refreshTrigger}
            onRefresh={handleFileListTreeRefresh}
            searchQuery={searchQuery}
            editableFolders={config.editableFolders}
            readonlyFolders={config.readonlyFolders}
            allowedPaths={activeAllowedPaths}
            columnSettings={config.columnSettings}
            clipboard={clipboard}
            canPaste={canPasteVisible}
            allowExternalPaste={hasExternalClipboardFiles}
            onColumnSettingsChange={handleColumnSettingsChange}
            usePdfWorker={config.usePdfWorker}
            useImageViewer={config.useImageViewer}
            useVideoPlayer={config.useVideoPlayer}
            useMarkdownEditor={config.useMarkdownEditor}
            useExcelViewer={config.useExcelViewer}
            useZipViewer={config.useZipViewer}
            pdfExportPath={pdfExportPath}
            onSetDefault={handleSetDefault}
            onAddToQuickAccess={handleAddToQuickAccess}
            onGoBack={() => {
              if (canGoBack && onGoBack) {
                onGoBack();
              } else {
                handleGoUp();
              }
            }}
          />
        </section>
        {contextMenu && (
          <div ref={menuRef} className="context-menu" style={getMenuPosition()}>
            {contextMenu.source === 'quickAccess' ? (
              <div className="context-menu-item delete" onClick={() => handleRemoveQuickAccess(contextMenu.path)}>
                <span>{t('contextMenu.removeFromQuickAccess', { defaultValue: 'Remove from Quick Access' })}</span>
              </div>
            ) : (
              <>
                <div className={`context-menu-item ${!canWriteToSelectedPaths ? 'disabled' : ''}`} onClick={canWriteToSelectedPaths ? () => handleCut(Array.from(selectedPaths)) : undefined} style={{ padding: '2px 10px' }}>
                  <span>{t('contextMenu.cut', { defaultValue: 'Cut' })}</span> <span className="shortcut">Ctrl+X</span>
                </div>
                <div className="context-menu-item" onClick={() => handleCopy(Array.from(selectedPaths))} style={{ padding: '2px 10px' }}>
                  <span>{t('contextMenu.copy', { defaultValue: 'Copy' })}</span> <span className="shortcut">Ctrl+C</span>
                </div>
                <div className={`context-menu-item ${!canWriteToContextMenuPath ? 'disabled' : ''}`} onClick={canWriteToContextMenuPath ? () => handleCreateFolder(contextMenu.path) : undefined} style={{ padding: '2px 10px' }}>
                  <span>{t('contextMenu.createFolder', { defaultValue: 'Create Folder' })}</span>
                </div>
                <div className={`context-menu-item ${!canWriteToContextMenuPath ? 'disabled' : ''}`} onClick={canWriteToContextMenuPath ? () => handleCreateMdFile(contextMenu.path) : undefined} style={{ padding: '2px 10px' }}>
                  <span>{t('contextMenu.createMarkdownFile', { defaultValue: 'Create Markdown File' })}</span>
                </div>
                {canPasteVisible && (
                  <div
                    className={`context-menu-item ${(!canWriteToContextMenuPath && !hasExternalClipboardFiles) ? 'disabled' : ''}`}
                    onClick={(canWriteToContextMenuPath || hasExternalClipboardFiles) ? () => {
                      setContextMenu(null);
                      handlePaste(contextMenu.path);
                    } : undefined}
                    style={{ padding: '2px 10px' }}
                  >
                    <span>{t('contextMenu.paste', { defaultValue: 'Paste' })}</span> <span className="shortcut">Ctrl+V</span>
                  </div>
                )}
                <div className="context-menu-separator"></div>
              <div className="context-menu-item" onClick={() => handleOpenInNewWindow(contextMenu.path, true)} style={{ padding: '2px 10px' }}>
                <span>{t('contextMenu.openInNewWindow', { defaultValue: 'Open in New Window' })}</span> <span className="shortcut">Ctrl+Enter</span>
                </div>
                <div className="context-menu-item" onClick={() => handleOpenInExplorer(contextMenu.path, true)} style={{ padding: '2px 10px' }}>
                  {t('contextMenu.openInExplorer', { defaultValue: 'Open in File Explorer' })}
                </div>
                <div className="context-menu-separator"></div>
                <div className={`context-menu-item delete ${!canWriteToSelectedPaths ? 'disabled' : ''}`} onClick={canWriteToSelectedPaths ? () => handleDelete(Array.from(selectedPaths)) : undefined} style={{ padding: '2px 10px' }}>
                  <span>{t('contextMenu.delete', { defaultValue: 'Delete' })}</span> <span className="shortcut">Del</span>
                </div>
                <div className="context-menu-separator"></div>
                {selectedPaths.size === 1 && (
                  <div className="context-menu-item" onClick={() => handleSetDefault(contextMenu.path)} style={{ padding: '2px 10px' }}>{t('contextMenu.setAsDefaultFolder', { defaultValue: 'Set as Default Folder' })}</div>
                )}
                <div className="context-menu-item" onClick={() => handleAddToQuickAccess(Array.from(selectedPaths))} style={{ padding: '2px 10px' }}>
                  {t('contextMenu.addToQuickAccess', { defaultValue: 'Add to Quick Access' })}
                </div>
                {selectedPaths.size === 1 && (
                  <div
                    className="context-menu-item"
                    onClick={() => {
                      const targetPath = contextMenu.path;
                      const suggested = targetPath.replace(/\\+$/, '').split(/[\\/]/).pop() || '';
                      setContextMenu(null);
                      registerMarhHubProjectFolder(targetPath, suggested).catch((err) =>
                        showMessage('MarhHub Error', String(err))
                      );
                    }}
                    style={{ padding: '2px 10px' }}
                  >
                    Register as MarhHub Project Folder
                  </div>
                )}
                <div
                  className="context-menu-item"
                  onClick={() => {
                    const targetPath = contextMenu.path;
                    setContextMenu(null);
                    setEditingWebFolder(null);
                    setDefaultPairLocalPath(targetPath);
                    setWebFolderEditOpen(true);
                  }}
                  style={{ padding: '2px 10px' }}
                >
                  🌐 Pair with Web Folder (Box)...
                </div>
                <div
                  className="context-menu-item"
                  onClick={() => {
                    const targetPath = contextMenu.path;
                    setContextMenu(null);
                    openPowerShellManagerWindow({
                      workingDir: targetPath,
                      selectedFiles: Array.from(selectedPaths),
                    });
                  }}
                  style={{ padding: '2px 10px' }}
                >
                  ⚡ Open PowerShell Studio Here
                </div>
                <div className="context-menu-separator"></div>
                <div className="context-menu-item" onClick={() => handleSetPermission(contextMenu.path, 'editable')} style={{ padding: '2px 10px' }}>{t('contextMenu.setAsEditable', { defaultValue: 'Set as Editable' })}</div>
                <div className="context-menu-item" onClick={() => handleSetPermission(contextMenu.path, 'readonly')} style={{ padding: '2px 10px' }}>{t('contextMenu.setAsReadOnly', { defaultValue: 'Set as Read-only' })}</div>
                <div className="context-menu-item" onClick={() => handleClearPermission(contextMenu.path)} style={{ padding: '2px 10px' }}>{t('contextMenu.clearPermission', { defaultValue: 'Clear Permission' })}</div>
              </>
            )}
          </div>
        )}

        {webFolderMenu && (
          <div
            className="context-menu"
            style={{
              position: 'fixed',
              left: Math.min(webFolderMenu.x, window.innerWidth - 240),
              top: Math.min(webFolderMenu.y, window.innerHeight - 220),
              zIndex: 2500,
            }}
            onMouseLeave={() => setWebFolderMenu(null)}
          >
            <div
              className="context-menu-item"
              onClick={() => {
                const item = webFolderMenu.item;
                setWebFolderMenu(null);
                handleOpenSafeWebFolder(item);
              }}
              style={{ padding: '4px 10px' }}
            >
              <span>🛡️ Open Safe Web Folder Window</span>
            </div>
            <div
              className="context-menu-item"
              onClick={() => {
                const item = webFolderMenu.item;
                setWebFolderMenu(null);
                invoke('open_file', { path: item.url }).catch(() => {});
              }}
              style={{ padding: '4px 10px' }}
            >
              <span>🌍 Open in System Browser</span>
            </div>
            {webFolderMenu.item.linkedLocalPath && (
              <>
                <div className="context-menu-separator"></div>
                <div
                  className="context-menu-item"
                  onClick={() => {
                    const localPath = webFolderMenu.item.linkedLocalPath;
                    setWebFolderMenu(null);
                    setSelected(localPath);
                    setSelectedPaths(new Set([localPath]));
                  }}
                  style={{ padding: '4px 10px' }}
                >
                  <span>📁 Go to Linked Local Folder</span>
                </div>
              </>
            )}
            <div className="context-menu-separator"></div>
            <div
              className="context-menu-item"
              onClick={() => {
                const item = webFolderMenu.item;
                setWebFolderMenu(null);
                setEditingWebFolder(item);
                setWebFolderEditOpen(true);
              }}
              style={{ padding: '4px 10px' }}
            >
              <span>✏️ Edit Web Folder &amp; Safety Level...</span>
            </div>
            <div
              className="context-menu-item delete"
              onClick={() => {
                const item = webFolderMenu.item;
                setWebFolderMenu(null);
                handleDeleteWebFolder(item.id);
              }}
              style={{ padding: '4px 10px' }}
            >
              <span>🗑️ Remove Web Folder</span>
            </div>
          </div>
        )}

        <WebFolderEditModal
          open={webFolderEditOpen}
          initialItem={editingWebFolder}
          defaultLocalPath={defaultPairLocalPath}
          onClose={() => setWebFolderEditOpen(false)}
          onSave={handleSaveWebFolder}
        />

        <MessageDialog
          open={msgDialogOpen}
          title={msgDialogTitle}
          message={msgDialogMessage}
          onClose={() => setMsgDialogOpen(false)}
        />
        <ConfirmDialog
          open={confirmState.open}
          title={confirmState.title}
          message={confirmState.message}
          onConfirm={() => {
            if (confirmState.resolve) confirmState.resolve(true);
            setConfirmState(prev => ({ ...prev, open: false }));
          }}
          onCancel={() => {
            if (confirmState.resolve) confirmState.resolve(false);
            setConfirmState(prev => ({ ...prev, open: false }));
          }}
          okLabel={confirmState.okLabel || 'Yes'}
          cancelLabel={confirmState.cancelLabel || 'No'}
        />
        {undoToast && (
          <div
            style={{
              position: 'fixed',
              bottom: '36px',
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 99999,
              padding: '8px 16px',
              borderRadius: '8px',
              fontSize: '12.5px',
              fontWeight: 600,
              backgroundColor: undoToast.isError ? 'rgba(127, 29, 29, 0.95)' : 'rgba(15, 23, 42, 0.95)',
              color: undoToast.isError ? '#fecaca' : '#e0f2fe',
              border: undoToast.isError
                ? '1px solid rgba(248, 113, 113, 0.55)'
                : '1px solid rgba(56, 189, 248, 0.5)',
              boxShadow: '0 10px 25px rgba(0, 0, 0, 0.55)',
              pointerEvents: 'none',
              whiteSpace: 'nowrap',
            }}
          >
            {undoToast.text}
          </div>
        )}
      </div>
    </>
  );
});

export default FileExplorer;
