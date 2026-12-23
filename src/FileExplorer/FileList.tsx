import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, memo } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { rename, mkdir, writeTextFile, watch } from '@tauri-apps/plugin-fs';
import { open } from '@tauri-apps/plugin-dialog';
import ErrorDialog from './ErrorDialog';
import { basename, dirname, join } from '@tauri-apps/api/path';
import { checkPathPermission } from '../command/fileOperations';
import { logActivity } from '../utils/activityLog';
import { openPdfInWindow } from '../PDFViewer/PDFViewer';
import { PdfMergeDialog } from '../PDFViewer/PdfMergeDialog';
import { openMarkdownInWindow } from '../MarkdownEditor/openMarkdownInWindow';
import { openImageInWindow } from '../ImageViewer/openImageInWindow';
import { openVideoInWindow } from '../VideoPlayer/openVideoInWindow';
import { openZipInWindow } from '../ZipViewer/openZipInWindow';
import { openExcelInWindow, isExcelPreviewableFile } from '../ExcelViewer/openExcelInWindow';
import { openPropertiesWindow } from '../PropertiesDialog/openPropertiesWindow';
import { pushUndoAction } from '../utils/undoHistory';
import { highlightFirstContextMenuItem } from './useContextMenuKeyboard';
import { openPowerShellManagerWindow } from '../PowerShellManager/openPowerShellManagerWindow';
import MessageDialog from '../common/MessageDialog';
import ConfirmDialog from '../common/ConfirmDialog';
import FileIcon from './FileIcon';
import {
  MarhHubProvenanceInfo,
  SafePackageMarhHubModal,
  lookupFolderProvenance,
  normalizeWinPathKey,
  openSourceMailInMarhHub,
  registerMarhHubProjectFolder,
  sendFilesViaMarhHub,
} from './MarhHubBridge';
import { broadcastDragStart, broadcastDragEnd, getDragPayload, consumeDragPayload, isNativeDragSupported, startNativeFileDrag, resolveExternalDropPaths, decideExternalDropOp } from '../utils/crossWindowDrag';

const isMarkdownOrText = (fileName: string) => {
  const ext = fileName.toLowerCase().split('.').pop() || '';
  return ['md', 'markdown', 'txt', 'text'].includes(ext);
};

const isImageFile = (fileName: string) => {
  const ext = fileName.toLowerCase().split('.').pop() || '';
  return ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'ico', 'tiff', 'tif', 'gif', 'svg', 'avif'].includes(ext);
};

const isVideoFile = (fileName: string) => {
  const ext = fileName.toLowerCase().split('.').pop() || '';
  return [
    'mp4', 'mkv', 'webm', 'mov', 'avi', 'wmv', 'flv', 'm4v', '3gp', 'ts', 'asf', 'rmvb',
    'mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac', 'wma', 'opus', 'weba',
  ].includes(ext);
};

// 재사용 가능한 Intl 포매터/콜레이터 (매 렌더·비교마다 새로 생성하지 않음)
const fileNameCollator = new Intl.Collator(undefined, { numeric: true });
const fileDateFormatter = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
});

const VIRTUAL_ROW_HEIGHT = 31;
const VIRTUAL_HEADER_HEIGHT = 33;
const VIRTUAL_THRESHOLD = 80;
const VIRTUAL_OVERSCAN = 15;


interface FileListProps {
  path: string | null;
  selectedFiles: Set<string>;
  onSelectFiles: (files: Set<string>) => void;
  onFocus: () => void;
  onNavigate: (path: string) => void;
  onCopy: (paths: string[]) => void;
  onCut: (paths: string[]) => void;
  onPaste: (targetDir: string) => void;
  onDelete: (paths: string[]) => void;
  onExtract: (path: string) => void;
  onMove?: (sourcePaths: string[], targetDir: string, op: 'move' | 'copy', isExternal?: boolean) => void;
  onOpenInNewWindow: (path: string, isDirectory?: boolean) => void;
  onOpenInExplorer: (path: string, isDirectory?: boolean) => void;
  refreshTrigger?: number;
  searchQuery?: string;
  filesOverride?: FileData[];
  editableFolders?: string[];
  readonlyFolders?: string[];
  allowedPaths?: string[];
  autoFitTrigger?: number;
  enableAutoResize?: boolean;
  columnSettings?: { key: string; visible: boolean }[];
  clipboard?: { paths: string[]; op: 'copy' | 'move' } | null;
  canPaste?: boolean;
  allowExternalPaste?: boolean;
  onColumnSettingsChange?: (settings: { key: string; visible: boolean }[]) => void;
  onRefresh?: () => void;
  usePdfWorker?: boolean;
  useImageViewer?: boolean;
  useVideoPlayer?: boolean;
  useMarkdownEditor?: boolean;
  useExcelViewer?: boolean;
  useZipViewer?: boolean;
  pdfExportPath?: string;
  onSetDefault?: (path: string) => void;
  onAddToQuickAccess?: (paths: string | string[]) => void;
  onGoBack?: () => void;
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

type SortKey = 'name' | 'path' | 'size' | 'extension' | 'type' | 'mtime' | 'birthtime' | 'atime';
type SortDirection = 'asc' | 'desc';

interface FilterConfig {
  operator: 'contains' | 'gt' | 'lt' | 'range' | 'after' | 'before' | 'between';
  value: string;
  value2: string;
  unit: number; // for size multiplier
}

const COLUMN_LABELS: Record<string, string> = {
  name: 'Name',
  size: 'Size',
  type: 'Type',
  birthtime: 'Date Created',
  mtime: 'Date Modified',
  atime: 'Date Accessed',
  path: 'Path'
};

const FileList = memo(function FileList({
  path,
  selectedFiles,
  onSelectFiles,
  onFocus,
  onNavigate,
  onCopy,
  onPaste,
  onCut,
  onDelete,
  onMove,
  onOpenInNewWindow,
  onOpenInExplorer,
  refreshTrigger,
  searchQuery,
  filesOverride,
  editableFolders,
  readonlyFolders,
  allowedPaths,
  autoFitTrigger,
  enableAutoResize = false,
  columnSettings,
  clipboard,
  canPaste,
  allowExternalPaste = false,
  onColumnSettingsChange,
  onRefresh,
  usePdfWorker = true,
  useImageViewer = true,
  useVideoPlayer = true,
  useMarkdownEditor = true,
  useExcelViewer = false,
  useZipViewer = true,
  pdfExportPath,
  onSetDefault,
  onAddToQuickAccess,
  onGoBack
}: FileListProps) {
  const { t } = useTranslation();
  const [files, setFiles] = useState<FileData[]>([]);
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const [lastSelectedIndex, setLastSelectedIndex] = useState<number | null>(null);
  const [anchorIndex, setAnchorIndex] = useState<number | null>(null);
  const [sortConfig, setSortConfig] = useState<{ key: SortKey; direction: SortDirection }>({
    key: 'name',
    direction: 'asc',
  });

  const [activeFilters, setActiveFilters] = useState<Record<string, FilterConfig>>({});
  const [openFilter, setOpenFilter] = useState<string | null>(null);
  const [filterState, setFilterState] = useState<FilterConfig>({ operator: 'contains', value: '', value2: '', unit: 1 });

  const [version, setVersion] = useState(0); // 파일 목록 갱신용

  const [renamingFile, setRenamingFile] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; type: 'file' | 'container' | 'header' } | null>(null);
  const [builtInAppMenuOpen, setBuiltInAppMenuOpen] = useState(false);
  const [builtInAppMenuPos, setBuiltInAppMenuPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [inspectedContent, setInspectedContent] = useState<{
    path: string;
    detected_kind: string;
    is_text: boolean;
    is_image: boolean;
    is_pdf: boolean;
    is_video: boolean;
    is_zip: boolean;
  } | null>(null);
  const builtInSubmenuTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [oneDriveMenuItems, setOneDriveMenuItems] = useState<{ path: string; items: { verb: string; label: string }[] } | null>(null);
  const [oneDriveMenuOpen, setOneDriveMenuOpen] = useState(false);
  const [oneDriveMenuPos, setOneDriveMenuPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const oneDriveSubmenuTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [marhHubMenuOpen, setMarhHubMenuOpen] = useState(false);
  const [marhHubMenuPos, setMarhHubMenuPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const marhHubSubmenuTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [createMenuPos, setCreateMenuPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const createSubmenuTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [openingFiles, setOpeningFiles] = useState<Set<string>>(new Set());
  const [pdfMergePaths, setPdfMergePaths] = useState<string[] | null>(null);
  const [provenanceMap, setProvenanceMap] = useState<Record<string, MarhHubProvenanceInfo>>({});
  const [safePackageModalPaths, setSafePackageModalPaths] = useState<string[] | null>(null);
  
  const lastCtrlATimeRef = useRef<number>(0);

  // Zip Dialog State
  const [zipDialogOpen, setZipDialogOpen] = useState(false);
  const [zipPath] = useState<string | null>(null);
  const [zipEntries] = useState<{ name: string; isDir: boolean; size: number; isEncrypted: boolean }[]>([]);
  const [selectedZipEntries, setSelectedZipEntries] = useState<Set<string>>(new Set());
  const [zipDialogPos, setZipDialogPos] = useState({ x: 100, y: 100 });
  const [zipDialogSize, setZipDialogSize] = useState({ width: 600, height: 500 });
  const [extractPath, setExtractPath] = useState('');
  const [extractToSubfolder, setExtractToSubfolder] = useState(false);
  const [extractPassword, setExtractPassword] = useState('');
  const [isZipEncrypted] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [extractProgress, setExtractProgress] = useState<{ total: number; processed: number; filename: string; startTime: number } | null>(null);
  const [extractProgressPos, setExtractProgressPos] = useState({ x: 300, y: 300 });

  // Error dialog state
  const [errorDialogOpen, setErrorDialogOpen] = useState(false);
  const [errorDialogTitle, setErrorDialogTitle] = useState('Error');
  const [errorDialogMessage, setErrorDialogMessage] = useState('');
  const [errorDialogDetails, setErrorDialogDetails] = useState<string | undefined>(undefined);

  // Copy Names Dialog State
  const [copyNamesDialogOpen, setCopyNamesDialogOpen] = useState(false);
  const [copyNamesTarget, setCopyNamesTarget] = useState<string>('');
  const [copyNamesList, setCopyNamesList] = useState<string[]>([]);

  // Compress Dialog State
  const [compressDialogOpen, setCompressDialogOpen] = useState(false);
  const [compressName, setCompressName] = useState('archive.zip');
  const [compressMethod, setCompressMethod] = useState('deflated');
  const [compressPassword, setCompressPassword] = useState('');
  const [compressEncryption, setCompressEncryption] = useState('zipcrypto');
  const [compressTargetDir, setCompressTargetDir] = useState('');
  const [compressProgress, setCompressProgress] = useState<{ total: number; processed: number; filename: string; startTime: number } | null>(null);

  // Permission/Message Dialog State
  const [msgDialogOpen, setMsgDialogOpen] = useState(false);
  const [msgDialogTitle, setMsgDialogTitle] = useState('');
  const [msgDialogMessage, setMsgDialogMessage] = useState('');

  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    title: string;
    message: string;
    resolve?: (value: boolean) => void;
  }>({ open: false, title: '', message: '' });

  const showMessage = (title: string, message: string) => {
    setMsgDialogTitle(title);
    setMsgDialogMessage(message);
    setMsgDialogOpen(true);
  };

  const showConfirm = (title: string, message: string) => {
    return new Promise<boolean>((resolve) => {
      setConfirmState({ open: true, title, message, resolve });
    });
  };

  // Column Resizing State
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({
    name: 250,
    path: 150,
    size: 100,
    type: 120,
    birthtime: 150,
    mtime: 150,
    atime: 150
  });

  const defaultSettings = useMemo(() => [
    { key: 'name', visible: true },
    { key: 'size', visible: true },
    { key: 'type', visible: true },
    { key: 'birthtime', visible: true },
    { key: 'mtime', visible: true },
    { key: 'atime', visible: true },
    { key: 'path', visible: true },
  ], []);

  const activeColumnSettings = (columnSettings && columnSettings.length > 0) ? columnSettings : defaultSettings;

  const [resizingCol, setResizingCol] = useState<string | null>(null);
  const columnWidthsRef = useRef(columnWidths);
  const resizeStartRef = useRef<{ x: number; width: number } | null>(null);

  // Drag Selection State
  const [isSelecting, setIsSelecting] = useState(false);
  const [selectionRect, setSelectionRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const fileRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const rootRef = useRef<HTMLDivElement>(null);
  const prevCompressDialogOpen = useRef(compressDialogOpen);
  const prevZipDialogOpen = useRef(zipDialogOpen);
  const prevMsgDialogOpen = useRef(msgDialogOpen);
  const prevErrorDialogOpen = useRef(errorDialogOpen);
  const prevRenamingFileRef = useRef<string | null>(renamingFile);
  const renameHandledRef = useRef(false);
  const prevPathRef = useRef<string | null>(null);
  const prevSortedPathSetRef = useRef<Set<string>>(new Set());
  const lastSelectionByFolderRef = useRef<Map<string, string>>(new Map());
  const pendingRestoreSelectRef = useRef<{ folderNorm: string; targetNorm: string } | null>(null);

  const normPathKey = useCallback((p: string) => {
    const cleaned = (p || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    return cleaned;
  }, []);

  // Remember the last selected item per folder so Backspace / Alt+Left restores it
  useEffect(() => {
    if (!path || selectedFiles.size === 0) return;
    const folderNorm = normPathKey(path);
    const firstSelected = Array.from(selectedFiles)[0];
    if (firstSelected) {
      const selNorm = normPathKey(firstSelected);
      if (selNorm.startsWith(folderNorm + '\\')) {
        lastSelectionByFolderRef.current.set(folderNorm, selNorm);
      }
    }
  }, [path, selectedFiles, normPathKey]);

  // 가상 스크롤 상태 (대용량 폴더 렌더링 최적화)
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const scrollRafRef = useRef<number | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    setViewportHeight(el.clientHeight || 600);
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const h = entry.contentRect.height;
        if (h > 0) setViewportHeight((prev) => (Math.abs(prev - h) > 2 ? h : prev));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    // 경로 전환 시 스크롤 및 ref 맵 정리
    fileRefs.current.clear();
    setScrollTop(0);
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [path]);

  const handleContainerScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const nextTop = e.currentTarget.scrollTop;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setScrollTop(nextTop);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const restoreListFocus = useCallback((force = false) => {
    const focusRoot = () => {
      const root = rootRef.current;
      if (!root) return;
      const active = document.activeElement;
      if (
        force ||
        !active ||
        active === document.body ||
        active === document.documentElement ||
        root.contains(active)
      ) {
        root.focus({ preventScroll: true });
      }
    };
    focusRoot();
    requestAnimationFrame(focusRoot);
  }, []);

  useEffect(() => {
    if (prevCompressDialogOpen.current && !compressDialogOpen) {
      restoreListFocus(true);
    }
    prevCompressDialogOpen.current = compressDialogOpen;
  }, [compressDialogOpen, restoreListFocus]);

  useEffect(() => {
    if (prevZipDialogOpen.current && !zipDialogOpen) {
      restoreListFocus(true);
    }
    prevZipDialogOpen.current = zipDialogOpen;
  }, [zipDialogOpen, restoreListFocus]);

  useEffect(() => {
    if (prevMsgDialogOpen.current && !msgDialogOpen) {
      restoreListFocus(true);
    }
    prevMsgDialogOpen.current = msgDialogOpen;
  }, [msgDialogOpen, restoreListFocus]);

  useEffect(() => {
    if (prevErrorDialogOpen.current && !errorDialogOpen) {
      restoreListFocus(true);
    }
    prevErrorDialogOpen.current = errorDialogOpen;
  }, [errorDialogOpen, restoreListFocus]);

  useEffect(() => {
    if (renamingFile) {
      renameHandledRef.current = false;
    } else if (prevRenamingFileRef.current && !msgDialogOpen && !errorDialogOpen) {
      restoreListFocus(false);
    }
    prevRenamingFileRef.current = renamingFile;
  }, [renamingFile, msgDialogOpen, errorDialogOpen, restoreListFocus]);

  useEffect(() => {
    columnWidthsRef.current = columnWidths;
  }, [columnWidths]);


  // Auto Resize Logic
  useEffect(() => {
    if (!enableAutoResize || !containerRef.current) return;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect.width;
        if (width <= 0) continue;

        const currentWidths = columnWidthsRef.current;
        const cols = activeColumnSettings.filter(c => c.visible).map(c => c.key);
        const currentTotal = cols.reduce((acc, key) => acc + (currentWidths[key] || 0), 0);

        if (currentTotal > 0 && Math.abs(width - currentTotal) > 5) {
          const ratio = width / currentTotal;
          setColumnWidths(prev => {
            const next = { ...prev };
            cols.forEach(key => {
              next[key] = Math.max(50, Math.floor((prev[key] || 0) * ratio));
            });
            return next;
          });
        }
      }
    });

    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, [enableAutoResize, activeColumnSettings]);

  const lastSubDirSnapshotRef = useRef<{ path: string; key: string } | null>(null);
  const watcherTriggeredRef = useRef(false);
  const suppressWatcherUntilRef = useRef(0);

  // filesOverride(SearchView 등) 동기화를 디스크 로드 effect와 분리하여 refreshTrigger 변경 시 불필요한 재실행 방지
  useEffect(() => {
    if (!filesOverride) return;
    setFiles(filesOverride);
    setLastSelectedIndex(null);
    setAnchorIndex(null);
  }, [filesOverride]);

  useEffect(() => {
    if (filesOverride || !path) return;
    
    const isPathChanged = prevPathRef.current !== path;
    if (isPathChanged) {
      const prevFolder = prevPathRef.current;
      const newFolderNorm = normPathKey(path);
      if (prevFolder) {
        const prevFolderNorm = normPathKey(prevFolder);
        if (prevFolderNorm.startsWith(newFolderNorm + '\\')) {
          const remainder = prevFolderNorm.slice(newFolderNorm.length + 1);
          const directChild = remainder.split('\\')[0];
          if (directChild) {
            pendingRestoreSelectRef.current = {
              folderNorm: newFolderNorm,
              targetNorm: `${newFolderNorm}\\${directChild}`,
            };
          } else {
            pendingRestoreSelectRef.current = null;
          }
        } else if (lastSelectionByFolderRef.current.has(newFolderNorm)) {
          pendingRestoreSelectRef.current = {
            folderNorm: newFolderNorm,
            targetNorm: lastSelectionByFolderRef.current.get(newFolderNorm)!,
          };
        } else {
          pendingRestoreSelectRef.current = null;
        }
      } else {
        pendingRestoreSelectRef.current = null;
      }

      setLastSelectedIndex(null);
      setAnchorIndex(null);
      lastSubDirSnapshotRef.current = null;
    }
    prevPathRef.current = path;
    const triggeredByWatcher = watcherTriggeredRef.current;
    watcherTriggeredRef.current = false;
    let isMounted = true;

    const loadFiles = async () => {
      try {
        if (path === 'My PC') {
          let driveItems: FileData[];
          if (allowedPaths && allowedPaths.length > 0) {
            driveItems = allowedPaths.map((p) => ({
              name: p.replace(/[/\\]$/, '').split(/[/\\]/).pop() || p,
              path: p,
              size: 0,
              extension: '',
              type: 'File folder',
              mtime: null,
              birthtime: null,
              atime: null,
              readonly: false,
              isDirectory: true,
            }));
          } else {
            const drives = await invoke<string[]>('get_available_drives');
            if (!isMounted) return;
            driveItems = drives.map((drive) => {
              let name = drive;
              let type = 'Local Disk';
              if (drive.toLowerCase().includes('onedrive')) {
                name = drive.replace(/[/\\]$/, '').split(/[/\\]/).pop() || 'OneDrive';
                type = 'Cloud Drive';
              } else if (drive.endsWith(':\\') || drive.endsWith(':/')) {
                name = `Local Disk (${drive.replace(/[\\/]$/, '')})`;
                type = 'Local Disk';
              } else {
                name = drive.replace(/[/\\]$/, '').split(/[/\\]/).pop() || drive;
                type = 'Drive';
              }
              return {
                name,
                path: drive,
                size: 0,
                extension: '',
                type,
                mtime: null,
                birthtime: null,
                atime: null,
                readonly: false,
                isDirectory: true,
              };
            });
          }
          if (isMounted) {
            setFiles(driveItems);
            setLoadedPath(path);
          }
          return;
        }

        const entries = await invoke<any[]>('read_directory', { path });
        if (!isMounted) return;

        const subDirNames: string[] = [];
        const filesWithStats = entries.map((entry) => {
          const isDir = entry.isDirectory;
          if (isDir) subDirNames.push(entry.name);
          const extension = isDir ? '' : (entry.name.split('.').pop() || '');
          const type = isDir ? 'File folder' : (extension ? `${extension.toUpperCase()} File` : 'File');

          return {
            name: entry.name,
            path: entry.path,
            size: entry.size,
            extension,
            type,
            mtime: entry.mtime ? new Date(entry.mtime) : null,
            birthtime: entry.birthtime ? new Date(entry.birthtime) : null,
            atime: entry.atime ? new Date(entry.atime) : null,
            readonly: entry.readonly,
            isDirectory: isDir,
          };
        });

        if (isMounted) {
          setFiles(filesWithStats);
          setLoadedPath(path);

          // 워처 변경 시 하위 폴더 구성이 실제로 바뀐 경우에만 상위 FolderTree의 해당 폴더만 갱신
          subDirNames.sort();
          const subDirKey = subDirNames.join('\0');
          const prevSnap = lastSubDirSnapshotRef.current;
          lastSubDirSnapshotRef.current = { path, key: subDirKey };
          if (triggeredByWatcher && prevSnap && prevSnap.path === path && prevSnap.key !== subDirKey) {
            onRefreshRef.current?.();
          }
        }
      } catch (error) {
        if (isMounted) {
          console.error('Failed to read files:', error);
          setFiles([]);
          setLoadedPath(path);
        }
      }
    };
    loadFiles();
    return () => {
      isMounted = false;
    };
  }, [path, version, refreshTrigger, Boolean(filesOverride), allowedPaths]);

  const renamingFileRef = useRef(renamingFile);
  useEffect(() => {
    renamingFileRef.current = renamingFile;
  }, [renamingFile]);

  const onRefreshRef = useRef(onRefresh);
  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  // Live filesystem watcher for changes inside current directory
  useEffect(() => {
    if (!path || path === 'My PC' || path.length < 3) return;

    let unwatch: (() => void) | undefined;
    let isCancelled = false;
    let timer: any = null;

    watch(
      path,
      () => {
        if (isCancelled || renamingFileRef.current) return;
        if (Date.now() < suppressWatcherUntilRef.current) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (!isCancelled && !renamingFileRef.current && Date.now() >= suppressWatcherUntilRef.current) {
            watcherTriggeredRef.current = true;
            setVersion((v) => v + 1);
          }
        }, 250);
      },
      { recursive: false }
    )
      .then((unwatchFn) => {
        if (isCancelled) {
          unwatchFn();
        } else {
          unwatch = unwatchFn;
        }
      })
      .catch((err) => {
        console.warn('Filesystem watch failed for:', path, err);
      });

    return () => {
      isCancelled = true;
      clearTimeout(timer);
      if (unwatch) {
        try {
          unwatch();
        } catch {}
      }
    };
  }, [path]);

  // 검색어가 변경되면 포커스 인덱스 초기화
  useEffect(() => {
    setLastSelectedIndex(null);
    setAnchorIndex(null);
  }, [searchQuery]);

  // Column Resize Handlers
  const handleResizeStart = (e: React.MouseEvent, colKey: string) => {
    e.preventDefault();
    e.stopPropagation();
    setResizingCol(colKey);
    resizeStartRef.current = { x: e.clientX, width: columnWidths[colKey] };
  };

  useEffect(() => {
    if (!resizingCol) return;

    let rafId: number | null = null;
    let latestClientX = 0;

    const handleResizeMove = (e: MouseEvent) => {
      if (!resizeStartRef.current) return;
      latestClientX = e.clientX;
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!resizeStartRef.current) return;
        const diff = latestClientX - resizeStartRef.current.x;
        const newWidth = Math.max(50, resizeStartRef.current.width + diff);
        setColumnWidths(prev => (prev[resizingCol] === newWidth ? prev : { ...prev, [resizingCol]: newWidth }));
      });
    };

    const handleResizeEnd = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      setResizingCol(null);
      resizeStartRef.current = null;
    };

    window.addEventListener('mousemove', handleResizeMove);
    window.addEventListener('mouseup', handleResizeEnd);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      window.removeEventListener('mousemove', handleResizeMove);
      window.removeEventListener('mouseup', handleResizeEnd);
    };
  }, [resizingCol]);

  const handleHeaderContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    window.dispatchEvent(new CustomEvent('mhz-close-context-menu'));
    setContextMenu({ x: e.clientX, y: e.clientY, type: 'header' });
  };

  const toggleColumnVisibility = (key: string) => {
    const newSettings = activeColumnSettings.map(col =>
      col.key === key ? { ...col, visible: !col.visible } : col
    );
    if (newSettings.some(c => c.visible)) {
      onColumnSettingsChange?.(newSettings);
    }
  };

  const handleColumnReorder = (sourceKey: string, targetKey: string) => {
    const newSettings = [...activeColumnSettings];
    const sourceIdx = newSettings.findIndex(c => c.key === sourceKey);
    const targetIdx = newSettings.findIndex(c => c.key === targetKey);

    if (sourceIdx === -1 || targetIdx === -1 || sourceIdx === targetIdx) return;

    const [moved] = newSettings.splice(sourceIdx, 1);
    newSettings.splice(targetIdx, 0, moved);

    onColumnSettingsChange?.(newSettings);
  };

  const handleOpenFilter = (e: React.MouseEvent, colKey: string) => {
    e.stopPropagation();
    const isOpen = openFilter === colKey;
    setOpenFilter(isOpen ? null : colKey);
    setFilterState(activeFilters[colKey] || { operator: 'contains', value: '', value2: '', unit: 1 });
  };

  const handleAutoFit = (colKey: string) => {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return;
    context.font = '0.9em sans-serif'; // CSS 폰트와 유사하게 설정

    let headerText = colKey;
    switch (colKey) {
      case 'name': headerText = 'Name'; break;
      case 'size': headerText = 'Size'; break;
      case 'type': headerText = 'Type'; break;
      case 'birthtime': headerText = 'Date Created'; break;
      case 'mtime': headerText = 'Date Modified'; break;
      case 'atime': headerText = 'Date Accessed'; break;
      case 'path': headerText = 'Path'; break;
    }

    let maxWidth = context.measureText(headerText).width + 40; // 헤더 텍스트 + 여백 + 정렬 아이콘

    files.forEach(file => {
      let text = '';
      switch (colKey) {
        case 'name': text = file.name; break;
        case 'path': text = file.path; break;
        case 'size': text = formatSize(file.size, file.isDirectory); break;
        case 'type': text = file.type; break;
        case 'mtime': text = formatDate(file.mtime); break;
        case 'birthtime': text = formatDate(file.birthtime); break;
        case 'atime': text = formatDate(file.atime); break;
      }
      const width = context.measureText(text).width + 20; // 콘텐츠 텍스트 + 여백
      if (width > maxWidth) maxWidth = width;
    });

    // 최대 800px로 제한
    setColumnWidths(prev => ({ ...prev, [colKey]: Math.min(maxWidth, 800) }));
  };

  // 외부 트리거가 변경되면 모든 컬럼을 Auto-fit 합니다.
  useEffect(() => {
    if (autoFitTrigger === undefined) return;
    const cols: Array<keyof typeof columnWidths> = ['name', 'path', 'size', 'type', 'birthtime', 'mtime', 'atime'];
    // Slight timeout to ensure DOM/layout ready
    setTimeout(() => {
      cols.forEach(c => handleAutoFit(c as string));
    }, 50);
  }, [autoFitTrigger, files]);

  const handleFitToScreen = () => {
    if (!containerRef.current) return;
    const containerWidth = containerRef.current.clientWidth;

    const cols = activeColumnSettings.filter(c => c.visible).map(c => c.key);
    const currentTotal = cols.reduce((acc, key) => acc + (columnWidths[key] || 0), 0);

    if (currentTotal <= 0) return;

    const ratio = containerWidth / currentTotal;

    setColumnWidths(prev => {
      const next = { ...prev };
      cols.forEach(key => {
        next[key] = Math.max(50, Math.floor((prev[key] || 0) * ratio));
      });
      return next;
    });
  };

  const handleSort = (key: SortKey) => {
    setSortConfig((current) => ({
      key,
      direction: current.key === key && current.direction === 'asc' ? 'desc' : 'asc',
    }));
  };

  const filesByPath = useMemo(() => {
    const map = new Map<string, FileData>();
    for (let i = 0; i < files.length; i++) {
      map.set(files[i].path, files[i]);
    }
    return map;
  }, [files]);

  const sortedFiles = useMemo(() => {
    const normalizedQuery = searchQuery ? searchQuery.toLowerCase() : '';
    const filterEntries = Object.entries(activeFilters);

    const filtered = files.filter((file) => {
      if (normalizedQuery && !file.name.toLowerCase().includes(normalizedQuery)) {
        return false;
      }

      for (let i = 0; i < filterEntries.length; i++) {
        const [key, filter] = filterEntries[i];
        let val: any = null;
        if (key === 'name') val = file.name;
        else if (key === 'path') val = file.path;
        else if (key === 'type') val = file.type;
        else if (key === 'size') val = file.size;
        else if (key === 'birthtime') val = file.birthtime;
        else if (key === 'mtime') val = file.mtime;
        else if (key === 'atime') val = file.atime;

        if (val === null) return false;

        if (key === 'name' || key === 'path' || key === 'type') {
          if (filter.value && !String(val).toLowerCase().includes(filter.value.toLowerCase())) return false;
        } else if (key === 'size') {
          const size = Number(val);
          const v1 = Number(filter.value) * filter.unit;
          const v2 = Number(filter.value2) * filter.unit;
          if (filter.operator === 'gt' && size <= v1) return false;
          if (filter.operator === 'lt' && size >= v1) return false;
          if (filter.operator === 'range' && (size < v1 || size > v2)) return false;
        } else if (key === 'birthtime' || key === 'mtime' || key === 'atime') {
          const date = val as Date;
          const time = date.getTime();
          const d1 = new Date(filter.value).getTime();
          const d2 = new Date(filter.value2).getTime();

          if (isNaN(d1)) continue; // Invalid date input

          if (filter.operator === 'after' && time <= d1) return false;
          if (filter.operator === 'before' && time >= d1) return false;
          if (filter.operator === 'between' && (time < d1 || time > d2)) return false;
        }
      }
      return true;
    });

    const { key, direction } = sortConfig;
    const dirSign = direction === 'asc' ? 1 : -1;

    return filtered.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) {
        return a.isDirectory ? -1 : 1;
      }

      let result = 0;
      if (key === 'name') {
        result = fileNameCollator.compare(a.name, b.name);
      } else if (key === 'path') {
        result = a.path.localeCompare(b.path);
      } else if (key === 'size') {
        result = a.size - b.size;
      } else if (key === 'extension') {
        result = a.extension.localeCompare(b.extension);
      } else if (key === 'type') {
        result = a.type.localeCompare(b.type);
      } else if (key === 'mtime') {
        result = (a.mtime?.getTime() || 0) - (b.mtime?.getTime() || 0);
      } else if (key === 'birthtime') {
        result = (a.birthtime?.getTime() || 0) - (b.birthtime?.getTime() || 0);
      } else if (key === 'atime') {
        result = (a.atime?.getTime() || 0) - (b.atime?.getTime() || 0);
      }

      return result * dirSign;
    });
  }, [files, searchQuery, activeFilters, sortConfig]);

  const sortedPathSet = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i < sortedFiles.length; i++) {
      set.add(sortedFiles[i].path);
    }
    return set;
  }, [sortedFiles]);

  const selectedTotalSize = useMemo(() => {
    let total = 0;
    selectedFiles.forEach((p) => {
      const f = filesByPath.get(p);
      if (f && !f.isDirectory) total += f.size;
    });
    return total;
  }, [selectedFiles, filesByPath]);

  const clipboardMoveSet = useMemo(() => {
    if (clipboard?.op !== 'move' || !clipboard.paths.length) return null;
    return new Set(clipboard.paths);
  }, [clipboard]);

  // 가상 스크롤 대상 여부 및 표시 구간 계산
  const isVirtualized = sortedFiles.length > VIRTUAL_THRESHOLD;
  const virtualRange = useMemo(() => {
    if (!isVirtualized) {
      return { startIndex: 0, endIndex: sortedFiles.length - 1, topPadding: 0, bottomPadding: 0 };
    }
    const effectiveTop = Math.max(0, scrollTop - VIRTUAL_HEADER_HEIGHT);
    const startIndex = Math.max(0, Math.floor(effectiveTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
    const visibleCount = Math.ceil(viewportHeight / VIRTUAL_ROW_HEIGHT) + VIRTUAL_OVERSCAN * 2;
    const endIndex = Math.min(sortedFiles.length - 1, startIndex + visibleCount);
    const topPadding = startIndex * VIRTUAL_ROW_HEIGHT;
    const bottomPadding = Math.max(0, (sortedFiles.length - 1 - endIndex) * VIRTUAL_ROW_HEIGHT);
    return { startIndex, endIndex, topPadding, bottomPadding };
  }, [isVirtualized, scrollTop, viewportHeight, sortedFiles.length]);

  const scrollRowIntoView = useCallback((index: number, filePath?: string) => {
    if (index < 0 || index >= sortedFiles.length) return;
    const targetPath = filePath || sortedFiles[index]?.path;
    const el = targetPath ? fileRefs.current.get(targetPath) : undefined;
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    const rowTop = VIRTUAL_HEADER_HEIGHT + index * VIRTUAL_ROW_HEIGHT;
    const rowBottom = rowTop + VIRTUAL_ROW_HEIGHT;
    const viewTop = container.scrollTop + VIRTUAL_HEADER_HEIGHT;
    const viewBottom = container.scrollTop + container.clientHeight;
    if (rowTop < viewTop) {
      container.scrollTop = Math.max(0, rowTop - VIRTUAL_HEADER_HEIGHT);
    } else if (rowBottom > viewBottom) {
      container.scrollTop = Math.max(0, rowBottom - container.clientHeight);
    }
  }, [sortedFiles]);

  // Auto-select adjacent file after deletion, or preserve & focus newly pasted/created files
  useEffect(() => {
    const prevSet = prevSortedPathSetRef.current;
    if (sortedFiles.length > 0 && selectedFiles.size > 0) {
      let anyExist = false;
      for (const p of selectedFiles) {
        if (sortedPathSet.has(p)) {
          anyExist = true;
          break;
        }
      }

      if (!anyExist) {
        // Only trigger adjacent selection if the selected files were ACTUALLY in the previous list (i.e. deleted)
        // If they weren't in the previous list, they are newly pasted/created items that are still loading!
        let wasInPrevList = false;
        for (const p of selectedFiles) {
          if (prevSet.has(p)) {
            wasInPrevList = true;
            break;
          }
        }
        if (wasInPrevList && lastSelectedIndex !== null) {
          const newIndex = Math.min(lastSelectedIndex, sortedFiles.length - 1);
          const nextFile = sortedFiles[newIndex];
          if (nextFile) {
            onSelectFiles(new Set([nextFile.path]));
            setLastSelectedIndex(newIndex);
            setAnchorIndex(newIndex);

            if (document.activeElement === document.body || document.activeElement?.className.includes('message-dialog-button')) {
              rootRef.current?.focus();
            }
          }
        }
      } else {
        // Files exist in current sortedFiles! Sync lastSelectedIndex and scroll into view if needed
        const firstMatchingIndex = sortedFiles.findIndex(f => selectedFiles.has(f.path));
        if (firstMatchingIndex !== -1 && (lastSelectedIndex === null || !selectedFiles.has(sortedFiles[lastSelectedIndex]?.path))) {
          setLastSelectedIndex(firstMatchingIndex);
          setAnchorIndex(firstMatchingIndex);
          scrollRowIntoView(firstMatchingIndex, sortedFiles[firstMatchingIndex].path);
        }
      }
    } else if (sortedFiles.length === 0 && selectedFiles.size > 0) {
      let wasInPrevList = false;
      for (const p of selectedFiles) {
        if (prevSet.has(p)) {
          wasInPrevList = true;
          break;
        }
      }
      if (wasInPrevList) {
        onSelectFiles(new Set());
        setLastSelectedIndex(null);
        setAnchorIndex(null);
        if (document.activeElement === document.body || document.activeElement?.className.includes('message-dialog-button')) {
          rootRef.current?.focus();
        }
      }
    }
    prevSortedPathSetRef.current = sortedPathSet;
  }, [sortedFiles, sortedPathSet, selectedFiles, lastSelectedIndex, onSelectFiles, scrollRowIntoView]);

  // Restore selection to the exited child folder (or last selected item) after navigating back/up
  useEffect(() => {
    const pending = pendingRestoreSelectRef.current;
    if (!pending || !path || !loadedPath) return;
    const currentFolderNorm = normPathKey(path);
    if (pending.folderNorm !== currentFolderNorm) return;

    // Wait until read_directory for the new `path` has actually completed (never run on stale child files)
    if (normPathKey(loadedPath) !== currentFolderNorm) return;

    pendingRestoreSelectRef.current = null;
    const idx = sortedFiles.findIndex((f) => normPathKey(f.path) === pending.targetNorm);
    if (idx !== -1) {
      const targetFile = sortedFiles[idx];
      onSelectFiles(new Set([targetFile.path]));
      setLastSelectedIndex(idx);
      setAnchorIndex(idx);
      scrollRowIntoView(idx, targetFile.path);
      requestAnimationFrame(() => {
        if (document.activeElement === document.body || rootRef.current?.contains(document.activeElement)) {
          rootRef.current?.focus();
        }
      });
    }
  }, [sortedFiles, path, loadedPath, normPathKey, onSelectFiles, scrollRowIntoView]);

  const formatSize = (bytes: number, isDir?: boolean) => {
    if (isDir) return '';
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  };

  const formatDate = (date: Date | null) => {
    if (!date) return '-';
    return fileDateFormatter.format(date);
  };

  // Close context menu on click or external trigger
  useEffect(() => {
    const handleClose = () => {
      setContextMenu(null);
      setBuiltInAppMenuOpen(false);
      setOneDriveMenuOpen(false);
      setMarhHubMenuOpen(false);
      setCreateMenuOpen(false);
    };
    window.addEventListener('click', handleClose);
    window.addEventListener('mhz-close-context-menu', handleClose);
    return () => {
      window.removeEventListener('click', handleClose);
      window.removeEventListener('mhz-close-context-menu', handleClose);
    };
  }, []);

  // Load OneDrive shell context menu items when file context menu opens for a single item
  useEffect(() => {
    if (!contextMenu || contextMenu.type !== 'file' || selectedFiles.size !== 1) {
      setOneDriveMenuOpen(false);
      setOneDriveMenuItems(null);
      return;
    }
    const firstPath = Array.from(selectedFiles)[0];
    let cancelled = false;
    invoke<{ verb: string; label: string }[]>('get_onedrive_menu_items', { path: firstPath })
      .then((items) => {
        if (!cancelled) {
          setOneDriveMenuItems({ path: firstPath, items });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setOneDriveMenuItems(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [contextMenu, selectedFiles]);

  // Selection Logic
  const handleFileClick = (e: React.MouseEvent, file: FileData, index: number) => {
    e.stopPropagation();
    setContextMenu(null);

    // Alt + Left Click: keep multi-selection intact if clicking an already-selected item
    // so Alt + Double Click opens Properties for all selected items without clearing selection
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (!selectedFiles.has(file.path)) {
        onSelectFiles(new Set([file.path]));
        setLastSelectedIndex(index);
        setAnchorIndex(index);
      }
      return;
    }

    const isMulti = e.ctrlKey || e.metaKey;
    const newSelected = new Set(isMulti ? selectedFiles : []);

    // Shift Click: Anchor부터 현재까지 선택
    if (e.shiftKey && (anchorIndex !== null || lastSelectedIndex !== null) && sortedFiles.length > 0) {
      const startIdx = anchorIndex ?? lastSelectedIndex ?? index;
      const start = Math.min(startIdx, index);
      const end = Math.max(startIdx, index);
      for (let i = start; i <= end; i++) {
        newSelected.add(sortedFiles[i].path);
      }
      setLastSelectedIndex(index); // 포커스 이동, 앵커 유지
    } else {
      // 일반 클릭 또는 Ctrl 클릭
      if (isMulti) {
        if (newSelected.has(file.path)) newSelected.delete(file.path);
        else newSelected.add(file.path);
      } else {
        newSelected.add(file.path);
      }
      setLastSelectedIndex(index);
      setAnchorIndex(index); // 앵커 이동
    }
    onSelectFiles(newSelected);
  };

  // Drag Selection Logic
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return; // Only left click
    if (containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      dragStartRef.current = {
        x: (e.clientX - rect.left) + containerRef.current.scrollLeft,
        y: (e.clientY - rect.top) + containerRef.current.scrollTop
      };
      setIsSelecting(true);
      onSelectFiles(new Set()); // Clear selection on drag start
    }
  };

  useEffect(() => {
    if (!isSelecting || !containerRef.current) return;

    const containerEl = containerRef.current;
    const containerRect = containerEl.getBoundingClientRect();
    let rafId: number | null = null;
    let latestClientX = 0;
    let latestClientY = 0;
    let lastStartRow = -1;
    let lastEndRow = -2;

    const handleMouseMove = (e: MouseEvent) => {
      if (!dragStartRef.current) return;
      latestClientX = e.clientX;
      latestClientY = e.clientY;
      if (rafId !== null) return;

      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!dragStartRef.current) return;

        const currentX = (latestClientX - containerRect.left) + containerEl.scrollLeft;
        const currentY = (latestClientY - containerRect.top) + containerEl.scrollTop;

        const newRect = {
          x: Math.min(dragStartRef.current.x, currentX),
          y: Math.min(dragStartRef.current.y, currentY),
          w: Math.abs(currentX - dragStartRef.current.x),
          h: Math.abs(currentY - dragStartRef.current.y)
        };
        setSelectionRect(newRect);

        // Calculate intersection mathematically using fixed row height (virtualization-safe & zero DOM reflow)
        const hasHit = newRect.y + newRect.h > VIRTUAL_HEADER_HEIGHT;
        const startRow = hasHit ? Math.max(0, Math.floor((newRect.y - VIRTUAL_HEADER_HEIGHT) / VIRTUAL_ROW_HEIGHT)) : 0;
        const endRow = hasHit ? Math.min(sortedFiles.length - 1, Math.floor((newRect.y + newRect.h - VIRTUAL_HEADER_HEIGHT) / VIRTUAL_ROW_HEIGHT)) : -1;

        if (startRow !== lastStartRow || endRow !== lastEndRow) {
          lastStartRow = startRow;
          lastEndRow = endRow;
          const newSelected = new Set<string>();
          if (endRow >= startRow) {
            for (let idx = startRow; idx <= endRow; idx++) {
              newSelected.add(sortedFiles[idx].path);
            }
          }
          onSelectFiles(newSelected);
        }
      });
    };

    const handleMouseUp = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      setIsSelecting(false);
      setSelectionRect(null);
      dragStartRef.current = null;
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isSelecting, sortedFiles, onSelectFiles]);

  const handleRename = async (restoreFocus = false) => {
    if (renameHandledRef.current) return;
    renameHandledRef.current = true;
    let openedDialog = false;

    if (!renamingFile || !renameText.trim()) {
      setRenamingFile(null);
      if (restoreFocus) restoreListFocus(true);
      return;
    }
    if (!checkPathPermission(renamingFile, editableFolders, readonlyFolders)) {
      openedDialog = true;
      showMessage(t('explorer.permissionError'), t('fileList.permissionWriteError'));
      setRenamingFile(null);
      return;
    }
    try {
      const oldPath = renamingFile;
      const targetName = renameText.trim();
      const newPath = await join(await dirname(oldPath), targetName);
      if (oldPath !== newPath) {
        const isConflict = files.some(f => f.path.toLowerCase() !== oldPath.toLowerCase() && f.name.toLowerCase() === targetName.toLowerCase());
        if (isConflict) {
          openedDialog = true;
          showMessage(t('explorer.error', { defaultValue: 'Error' }), t('fileList.nameConflict', { defaultValue: 'An item with that name already exists.' }));
          return;
        }
        suppressWatcherUntilRef.current = Date.now() + 600;
        await rename(oldPath, newPath);
        pushUndoAction({ type: 'rename', from: oldPath, to: newPath });
        const renamedItem = files.find(f => f.path === oldPath);
        logActivity(
          renamedItem?.isDirectory ? 'RENAME_FOLDER' : 'RENAME_FILE',
          `from="${oldPath}" -> to="${newPath}"`
        );
        onSelectFiles(new Set([newPath]));
        setVersion(v => v + 1);
        if (renamedItem?.isDirectory && onRefresh) onRefresh();
      }
    } catch (error) {
      console.error('Failed to rename:', error);
      openedDialog = true;
      setErrorDialogTitle(t('explorer.error', { defaultValue: 'Error' }));
      setErrorDialogMessage(t('fileList.renameFailed', { defaultValue: 'Failed to rename item.' }));
      setErrorDialogDetails(String(error));
      setErrorDialogOpen(true);
    } finally {
      setRenamingFile(null);
      if (!openedDialog) {
        restoreListFocus(restoreFocus);
      }
    }
  };

  const handleCreateFolder = async () => {
    if (!path) return;
    if (!checkPathPermission(path, editableFolders, readonlyFolders)) {
      showMessage(t('explorer.permissionError'), t('fileList.permissionWriteError'));
      return;
    }
    setContextMenu(null);

    let baseName = "New Folder";
    let newName = baseName;
    let counter = 2;

    const existingNames = new Set(files.map(f => f.name.toLowerCase()));
    while (existingNames.has(newName.toLowerCase())) {
      newName = `${baseName} (${counter})`;
      counter++;
    }

    try {
      const newPath = await join(path, newName);
      suppressWatcherUntilRef.current = Date.now() + 600;
      await mkdir(newPath);
      pushUndoAction({ type: 'create_folder', path: newPath });
      logActivity('CREATE_FOLDER', `path="${newPath}"`);
      const newFolderData: FileData = {
        name: newName,
        path: newPath,
        size: 0,
        extension: '',
        type: 'File folder',
        mtime: new Date(),
        birthtime: new Date(),
        atime: new Date(),
        readonly: false,
        isDirectory: true,
      };
      setFiles(prev => [...prev, newFolderData]);
      setRenamingFile(newPath);
      setRenameText(newName);
      onSelectFiles(new Set([newPath]));
      setVersion(v => v + 1);
      if (onRefresh) onRefresh();
    } catch (error) {
      console.error('Failed to create folder:', error);
      setErrorDialogTitle(t('explorer.error', { defaultValue: 'Error' }));
      setErrorDialogMessage(t('fileList.createFolderFailed', { defaultValue: 'Could not create folder.' }));
      setErrorDialogDetails(String(error));
      setErrorDialogOpen(true);
    }
  };

  const handleCreateFile = async (extension: 'md' | 'txt') => {
    if (!path || path === 'My PC' || path.length < 3) return;
    if (!checkPathPermission(path, editableFolders, readonlyFolders)) {
      showMessage(t('explorer.permissionError'), t('fileList.permissionWriteError'));
      return;
    }
    setContextMenu(null);

    const prefix = extension === 'md' ? 'New Document' : 'New Text Document';
    let newName = `${prefix}.${extension}`;
    let counter = 2;

    const existingNames = new Set(files.map(f => f.name.toLowerCase()));
    while (existingNames.has(newName.toLowerCase())) {
      newName = `${prefix} (${counter}).${extension}`;
      counter++;
    }

    try {
      const newPath = await join(path, newName);
      suppressWatcherUntilRef.current = Date.now() + 600;
      await writeTextFile(newPath, '');
      pushUndoAction({ type: 'create_file', path: newPath });
      logActivity('CREATE_FILE', `kind=${extension} | path="${newPath}"`);
      const newFileData: FileData = {
        name: newName,
        path: newPath,
        size: 0,
        extension: extension,
        type: extension === 'md' ? 'MD File' : 'TXT File',
        mtime: new Date(),
        birthtime: new Date(),
        atime: new Date(),
        readonly: false,
        isDirectory: false,
      };
      setFiles(prev => [...prev, newFileData]);
      setRenamingFile(newPath);
      setRenameText(newName);
      onSelectFiles(new Set([newPath]));
      setVersion(v => v + 1);
    } catch (error) {
      console.error('Failed to create file:', error);
      setErrorDialogTitle(t('explorer.error', { defaultValue: 'Error' }));
      setErrorDialogMessage(t('fileList.createFileFailed', { defaultValue: 'Could not create file.' }));
      setErrorDialogDetails(String(error));
      setErrorDialogOpen(true);
    }
  };

  const handleCreateOfficeFile = async (kind: 'docx' | 'xlsx' | 'pptx') => {
    if (!path || path === 'My PC' || path.length < 3) return;
    if (!checkPathPermission(path, editableFolders, readonlyFolders)) {
      showMessage(t('explorer.permissionError'), t('fileList.permissionWriteError'));
      return;
    }
    setCreateMenuOpen(false);
    setContextMenu(null);

    const prefixMap: Record<'docx' | 'xlsx' | 'pptx', string> = {
      docx: 'New Word Document',
      xlsx: 'New Excel Worksheet',
      pptx: 'New PowerPoint Presentation',
    };
    const prefix = prefixMap[kind];
    let newName = `${prefix}.${kind}`;
    let counter = 2;

    const existingNames = new Set(files.map(f => f.name.toLowerCase()));
    while (existingNames.has(newName.toLowerCase())) {
      newName = `${prefix} (${counter}).${kind}`;
      counter++;
    }

    try {
      const newPath = await join(path, newName);
      suppressWatcherUntilRef.current = Date.now() + 600;
      await invoke('create_office_file', { filePath: newPath, kind });
      const newFileData: FileData = {
        name: newName,
        path: newPath,
        size: 0,
        extension: kind,
        type: `${kind.toUpperCase()} File`,
        mtime: new Date(),
        birthtime: new Date(),
        atime: new Date(),
        readonly: false,
        isDirectory: false,
      };
      setFiles(prev => [...prev, newFileData]);
      setRenamingFile(newPath);
      setRenameText(newName);
      onSelectFiles(new Set([newPath]));
      setVersion(v => v + 1);
    } catch (error) {
      console.error('Failed to create office file:', error);
      setErrorDialogTitle(t('explorer.error', { defaultValue: 'Error' }));
      setErrorDialogMessage(t('fileList.createFileFailed', { defaultValue: 'Could not create file.' }));
      setErrorDialogDetails(String(error));
      setErrorDialogOpen(true);
    }
  };

  const handleCreateShortcut = async () => {
    if (!path || path === 'My PC' || path.length < 3) return;
    if (selectedFiles.size === 0) return;
    if (!checkPathPermission(path, editableFolders, readonlyFolders)) {
      showMessage(t('explorer.permissionError'), t('fileList.permissionWriteError'));
      return;
    }
    setCreateMenuOpen(false);
    setContextMenu(null);

    const targets = Array.from(selectedFiles);
    const existingNames = new Set(files.map(f => f.name.toLowerCase()));
    const createdItems: FileData[] = [];

    try {
      suppressWatcherUntilRef.current = Date.now() + 800;
      for (const targetPath of targets) {
        const fileData = sortedFiles.find(f => f.path === targetPath) || filesOverride?.find(f => f.path === targetPath);
        const rawName = fileData?.name || targetPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'Item';
        const stem = !fileData?.isDirectory && rawName.includes('.')
          ? rawName.replace(/\.[^.]+$/, '')
          : rawName;

        let linkName = `${stem} - Shortcut.lnk`;
        let counter = 2;
        while (existingNames.has(linkName.toLowerCase())) {
          linkName = `${stem} - Shortcut (${counter}).lnk`;
          counter++;
        }
        existingNames.add(linkName.toLowerCase());

        const shortcutPath = await join(path, linkName);
        await invoke('create_shortcut', { targetPath, shortcutPath });
        createdItems.push({
          name: linkName,
          path: shortcutPath,
          size: 0,
          extension: 'lnk',
          type: 'LNK File',
          mtime: new Date(),
          birthtime: new Date(),
          atime: new Date(),
          readonly: false,
          isDirectory: false,
        });
      }

      if (createdItems.length > 0) {
        setFiles(prev => [...prev, ...createdItems]);
        if (createdItems.length === 1) {
          setRenamingFile(createdItems[0].path);
          setRenameText(createdItems[0].name);
        }
        onSelectFiles(new Set(createdItems.map(item => item.path)));
        setVersion(v => v + 1);
      }
    } catch (error) {
      console.error('Failed to create shortcut:', error);
      setErrorDialogTitle(t('explorer.error', { defaultValue: 'Error' }));
      setErrorDialogMessage(t('fileList.createShortcutFailed', { defaultValue: 'Could not create shortcut.' }));
      setErrorDialogDetails(String(error));
      setErrorDialogOpen(true);
    }
  };

  useEffect(() => {
    if (renamingFile) {
      const idx = sortedFiles.findIndex((f) => f.path === renamingFile);
      if (idx !== -1) {
        scrollRowIntoView(idx, renamingFile);
      }
    }
  }, [renamingFile, sortedFiles, scrollRowIntoView]);

  const canWriteToCurrentPath = useMemo(() => {
    if (!path || path === 'My PC' || path.length < 3) return false; // Disable in search view or PC root
    return checkPathPermission(path, editableFolders, readonlyFolders);
  }, [path, editableFolders, readonlyFolders]);

  const canExtractHere = useMemo(() => {
    if (selectedFiles.size !== 1) return false;
    const filePath = Array.from(selectedFiles)[0];
    if (!filePath.toLowerCase().endsWith('.zip')) return false;
    return checkPathPermission(filePath, editableFolders, readonlyFolders);
  }, [selectedFiles, editableFolders, readonlyFolders]);

  const canCompress = useMemo(() => {
    if (selectedFiles.size === 0) return false;
    const firstFile = Array.from(selectedFiles)[0];
    return checkPathPermission(firstFile, editableFolders, readonlyFolders);
  }, [selectedFiles, editableFolders, readonlyFolders]);

  const ensureFilesExist = async (paths: string[]): Promise<boolean> => {
    if (paths.length === 0) return false;
    try {
      const missing = await invoke<string[]>('check_paths_exist', { paths });
      if (missing.length > 0) {
        showMessage(t('explorer.error', { defaultValue: 'Error' }), t('fileList.fileNotFound', { defaultValue: 'File not found. It may have been deleted or moved.' }));
        setVersion(v => v + 1);
        if (onRefresh) onRefresh();
        return false;
      }
      return true;
    } catch {
      return true;
    }
  };

  const performDelete = async () => {
    if (selectedFiles.size === 0) return;
    const fullPaths = Array.from(selectedFiles);
    if (!(await ensureFilesExist(fullPaths))) return;
    for (const p of fullPaths) {
      if (!checkPathPermission(p, editableFolders, readonlyFolders)) {
        showMessage('Permission Error', `You do not have permission to delete '${p}'.`);
        return;
      }
    }
    onDelete(fullPaths);
    // Note: We don't clear selection here immediately as we rely on refreshTrigger from parent
    // but we could optimistically clear it if needed.
  };

  const performCopy = async () => {
    if (selectedFiles.size === 0) return;
    const fullPaths = Array.from(selectedFiles);
    if (!(await ensureFilesExist(fullPaths))) return;
    onCopy(fullPaths);
  };

  const performCut = async () => {
    if (selectedFiles.size === 0) return;
    const fullPaths = Array.from(selectedFiles);
    if (!(await ensureFilesExist(fullPaths))) return;
    for (const p of fullPaths) {
      if (!checkPathPermission(p, editableFolders, readonlyFolders)) {
        showMessage('Permission Error', `You do not have permission to edit '${p}'.`);
        return;
      }
    }
    onCut(fullPaths);
  };

  const performCompress = () => {
    if (selectedFiles.size === 0) return;

    (async () => {
      // 압축 파일 생성 위치: 첫 번째 선택된 파일의 부모 폴더
      const firstFile = Array.from(selectedFiles)[0];
      const parentDir = await dirname(firstFile);

      // 기본 압축 파일명 설정
      let defaultName = "Archive.zip";
      if (selectedFiles.size === 1) {
        const name = await basename(firstFile);
        const extIndex = name.lastIndexOf('.');
        defaultName = (extIndex > 0 ? name.substring(0, extIndex) : name) + ".zip";
      } else {
        if (path) {
          const parentName = await basename(path);
          defaultName = `${parentName}.zip`;
        } else {
          defaultName = "Archive.zip";
        }
      }
      setCompressName(defaultName);
      setCompressMethod('deflated');
      setCompressPassword('');
      setCompressEncryption('zipcrypto');
      setCompressProgress(null);
      setCompressTargetDir(parentDir);
      setCompressDialogOpen(true);
    })();
  };

  const performExtract = async () => {
    if (selectedFiles.size !== 1) return;
    const fullPath = Array.from(selectedFiles)[0];

    // Find file data in current list or search results
    const fileData = files.find(f => f.path === fullPath) || filesOverride?.find(f => f.path === fullPath);
    if (!fileData) return;

    if (!checkPathPermission(fullPath, editableFolders, readonlyFolders)) {
      showMessage('Permission Error', 'You do not have permission to extract here.');
      return;
    }

    try {
      // Check if ZIP requires a password
      const entries = await invoke<{ isEncrypted: boolean }[]>('list_zip_contents', { zipPath: fullPath });
      const isEncrypted = entries.some(e => e.isEncrypted);

      if (isEncrypted) {
        // If encrypted, open the Zip Content Dialog to handle password entry
        await openZipFile(fileData);
      } else {
        // If not encrypted, extract to the current directory in background
        const targetDir = await dirname(fullPath);
        await executeZipExtraction(fullPath, null, targetDir);
      }
    } catch (error) {
      // If metadata reading fails (e.g. encrypted headers), fallback to dialog
      await openZipFile(fileData);
    }

    setContextMenu(null);
  };

  const actionHandlersRef = useRef({
    canCompress,
    canExtractHere,
    canWriteToCurrentPath,
    hasFilesOverride: Boolean(filesOverride),
    hasSelectedFiles: selectedFiles.size > 0,
    performCompress,
    performExtract,
    handleCreateFolder,
    handleCreateFile,
    handleCreateOfficeFile,
    handleCreateShortcut,
    showMessage,
    t,
  });
  actionHandlersRef.current = {
    canCompress,
    canExtractHere,
    canWriteToCurrentPath,
    hasFilesOverride: Boolean(filesOverride),
    hasSelectedFiles: selectedFiles.size > 0,
    performCompress,
    performExtract,
    handleCreateFolder,
    handleCreateFile,
    handleCreateOfficeFile,
    handleCreateShortcut,
    showMessage,
    t,
  };

  const openZipFileRef = useRef<((file: FileData) => Promise<void>) | null>(null);

  useEffect(() => {
    const handleMhzAction = (e: Event) => {
      const customEvent = e as CustomEvent<{ action: string; path?: string }>;
      const action = customEvent.detail?.action;
      const cur = actionHandlersRef.current;

      // SearchView 내부의 숨겨진 FileList(filesOverride + path=null)는 외부 액션을 가로채지 않도록 무시
      if (action === 'open-zip') {
        if (cur.hasFilesOverride) return;
        const zipTargetPath = customEvent.detail?.path;
        if (zipTargetPath && openZipFileRef.current) {
          const name = zipTargetPath.split(/[/\\]/).pop() || zipTargetPath;
          openZipFileRef.current({
            name,
            path: zipTargetPath,
            size: 0,
            extension: 'zip',
            type: 'ZIP File',
            mtime: null,
            birthtime: null,
            atime: null,
            readonly: false,
            isDirectory: false,
          });
        }
        return;
      }

      if (action === 'new-folder') {
        if (cur.hasFilesOverride) return;
        if (cur.canWriteToCurrentPath) {
          cur.handleCreateFolder();
        } else {
          cur.showMessage(cur.t('explorer.permissionError'), cur.t('fileList.permissionWriteError'));
        }
        return;
      }

      if (action === 'new-md-file') {
        if (cur.hasFilesOverride) return;
        if (cur.canWriteToCurrentPath) {
          cur.handleCreateFile('md');
        } else {
          cur.showMessage(cur.t('explorer.permissionError'), cur.t('fileList.permissionWriteError'));
        }
        return;
      }

      if (action === 'new-txt-file') {
        if (cur.hasFilesOverride) return;
        if (cur.canWriteToCurrentPath) {
          cur.handleCreateFile('txt');
        } else {
          cur.showMessage(cur.t('explorer.permissionError'), cur.t('fileList.permissionWriteError'));
        }
        return;
      }

      if (action === 'new-docx-file' || action === 'new-xlsx-file' || action === 'new-pptx-file') {
        if (cur.hasFilesOverride) return;
        const kind = action === 'new-docx-file' ? 'docx' : action === 'new-xlsx-file' ? 'xlsx' : 'pptx';
        if (cur.canWriteToCurrentPath) {
          cur.handleCreateOfficeFile(kind);
        } else {
          cur.showMessage(cur.t('explorer.permissionError'), cur.t('fileList.permissionWriteError'));
        }
        return;
      }

      if (action === 'new-shortcut') {
        if (cur.hasFilesOverride) return;
        if (!cur.hasSelectedFiles) return;
        if (cur.canWriteToCurrentPath) {
          cur.handleCreateShortcut();
        } else {
          cur.showMessage(cur.t('explorer.permissionError'), cur.t('fileList.permissionWriteError'));
        }
        return;
      }

      if (action === 'compress' && cur.canCompress) {
        cur.performCompress();
      } else if (action === 'extract' && cur.canExtractHere) {
        cur.performExtract();
      }
    };
    window.addEventListener('mhz-file-action', handleMhzAction);
    return () => window.removeEventListener('mhz-file-action', handleMhzAction);
  }, []);

  const handleContextMenu = (e: React.MouseEvent, file?: FileData, index?: number) => {
    e.preventDefault();
    e.stopPropagation();
    window.dispatchEvent(new CustomEvent('mhz-close-context-menu'));

    if (file && index !== undefined) {
      // 선택되지 않은 파일 위에서 우클릭 시 해당 파일만 선택
      if (!selectedFiles.has(file.path)) {
        onSelectFiles(new Set([file.path]));
        setLastSelectedIndex(index);
        setAnchorIndex(index);
      }
      setContextMenu({ x: e.clientX, y: e.clientY, type: 'file' });
    } else {
      // 빈 공간 우클릭
      setContextMenu({ x: e.clientX, y: e.clientY, type: 'container' });
    }
  };

  const handleCopyFileNames = async (targetPath: string) => {
    try {
      const contents = await invoke<FileData[]>('read_directory', { path: targetPath });
      const names = contents.map(f => f.name);
      setCopyNamesList(names);
      setCopyNamesTarget(targetPath);
      setCopyNamesDialogOpen(true);
      setContextMenu(null);
    } catch (e) {
      console.error("Failed to read directory", e);
      showMessage('Error', `Failed to read directory: ${e}`);
    }
  };

  const openZipFile = async (file: FileData) => {
    await openZipInWindow({ path: file.path, name: file.name });
  };
  openZipFileRef.current = openZipFile;

  const openWithBuiltInAppChecked = async (
    appType: 'markdown' | 'image' | 'pdf' | 'video' | 'zip' | 'powershell',
    filePath: string,
    fileName: string,
    fileData?: FileData
  ) => {
    let info: {
      detected_kind: string;
      is_text: boolean;
      is_image: boolean;
      is_pdf: boolean;
      is_video: boolean;
      is_zip: boolean;
    };
    try {
      info = await invoke('inspect_file_content_kind', { path: filePath });
    } catch (err) {
      showMessage('File Inspection Error', `Failed to inspect file content of "${fileName}":\n${String(err)}`);
      return;
    }

    if (appType === 'markdown') {
      if (!info.is_text) {
        showMessage(
          'Unsupported File Content',
          `Cannot open "${fileName}" with Markdown / Text Editor.\n\nDetected file content: ${info.detected_kind}.\nMarkdown / Text Editor only supports plain text or Markdown content.`
        );
        return;
      }
      await openMarkdownInWindow({ path: filePath, name: fileName });
    } else if (appType === 'powershell') {
      if (!info.is_text) {
        showMessage(
          'Unsupported File Content',
          `Cannot open "${fileName}" as a script in Command Studio.\n\nDetected file content: ${info.detected_kind}.\nCommand Studio script editor only supports plain text / PowerShell (.ps1) content.`
        );
        return;
      }
      await openPowerShellManagerWindow({
        workingDir: path && path !== 'My PC' ? path : '',
        selectedFiles: Array.from(selectedFiles),
        scriptFilePath: filePath,
      });
    } else if (appType === 'image') {
      if (!info.is_image) {
        showMessage(
          'Unsupported File Content',
          `Cannot open "${fileName}" with Image Viewer.\n\nDetected file content: ${info.detected_kind}.\nImage Viewer requires valid image file content (PNG, JPEG, GIF, WebP, BMP, ICO, TIFF, SVG, AVIF).`
        );
        return;
      }
      await openImageInWindow({ path: filePath, name: fileName });
    } else if (appType === 'pdf') {
      if (!info.is_pdf) {
        showMessage(
          'Unsupported File Content',
          `Cannot open "${fileName}" with PDF Viewer.\n\nDetected file content: ${info.detected_kind}.\nPDF Viewer requires a valid PDF document header (%PDF-).`
        );
        return;
      }
      await openPdfInWindow({ path: filePath, name: fileName });
    } else if (appType === 'video') {
      if (!info.is_video) {
        showMessage(
          'Unsupported File Content',
          `Cannot open "${fileName}" with Media Player.\n\nDetected file content: ${info.detected_kind}.\nMedia Player requires valid video or audio content (MP4, MKV, WebM, MOV, AVI, MP3, WAV, FLAC, OGG, M4A, AAC, Opus).`
        );
        return;
      }
      await openVideoInWindow({ path: filePath, name: fileName });
    } else if (appType === 'zip') {
      if (!info.is_zip || !fileData) {
        showMessage(
          'Unsupported File Content',
          `Cannot open "${fileName}" with ZIP Archive Inspector.\n\nDetected file content: ${info.detected_kind}.\nZIP Archive Inspector requires a valid ZIP archive header (PK).`
        );
        return;
      }
      await openZipFile(fileData);
    }
  };

  const openItem = async (file: FileData) => {
    if (file.isDirectory) {
      onNavigate(file.path);
      return;
    }
    if (file.name.toLowerCase().endsWith('.zip') && useZipViewer) {
      await openWithBuiltInAppChecked('zip', file.path, file.name, file);
    } else if (file.name.toLowerCase().endsWith('.pdf') && usePdfWorker) {
      await openWithBuiltInAppChecked('pdf', file.path, file.name, file);
    } else if (isImageFile(file.name) && useImageViewer) {
      await openWithBuiltInAppChecked('image', file.path, file.name, file);
    } else if (isVideoFile(file.name) && useVideoPlayer) {
      await openWithBuiltInAppChecked('video', file.path, file.name, file);
    } else if (isExcelPreviewableFile(file.name) && useExcelViewer) {
      await openExcelInWindow({ path: file.path, name: file.name });
    } else if (isMarkdownOrText(file.name) && useMarkdownEditor) {
      await openWithBuiltInAppChecked('markdown', file.path, file.name, file);
    } else {
      setOpeningFiles(prev => {
        const next = new Set(prev);
        next.add(file.path);
        return next;
      });
      document.body.style.cursor = 'wait';
      try {
        await invoke('open_file', { path: file.path });
      } catch (e) {
        console.error(e);
      } finally {
        setTimeout(() => {
          setOpeningFiles(prev => {
            const next = new Set(prev);
            next.delete(file.path);
            if (next.size === 0) document.body.style.cursor = 'default';
            return next;
          });
        }, 1500);
      }
    }
  };

  const openItems = async (items: FileData[]) => {
    if (items.length === 1) {
      await openItem(items[0]);
      return;
    }
    for (const item of items) {
      if (item.isDirectory) continue;
      if (item.name.toLowerCase().endsWith('.zip') && useZipViewer) {
        await openWithBuiltInAppChecked('zip', item.path, item.name, item);
      } else if (item.name.toLowerCase().endsWith('.pdf') && usePdfWorker) {
        await openWithBuiltInAppChecked('pdf', item.path, item.name, item);
      } else if (isImageFile(item.name) && useImageViewer) {
        await openWithBuiltInAppChecked('image', item.path, item.name, item);
      } else if (isVideoFile(item.name) && useVideoPlayer) {
        await openWithBuiltInAppChecked('video', item.path, item.name, item);
      } else if (isExcelPreviewableFile(item.name) && useExcelViewer) {
        await openExcelInWindow({ path: item.path, name: item.name });
      } else if (isMarkdownOrText(item.name) && useMarkdownEditor) {
        await openWithBuiltInAppChecked('markdown', item.path, item.name, item);
      } else {
        setOpeningFiles(prev => {
          const next = new Set(prev);
          next.add(item.path);
          return next;
        });
        document.body.style.cursor = 'wait';
        try {
          await invoke('open_file', { path: item.path });
        } catch (e) {
          console.error(e);
        } finally {
          setTimeout(() => {
            setOpeningFiles(prev => {
              const next = new Set(prev);
              next.delete(item.path);
              if (next.size === 0) document.body.style.cursor = 'default';
              return next;
            });
          }, 1500);
        }
      }
    }
  };

  const handleFileDoubleClick = async (e: React.MouseEvent, file: FileData) => {
    e.stopPropagation();

    // Alt + Left Double Click: Open Properties (and block normal double-click open)
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault();
      if (selectedFiles.has(file.path) && selectedFiles.size > 0) {
        openPropertiesWindow(Array.from(selectedFiles));
      } else {
        openPropertiesWindow([file.path]);
      }
      return;
    }

    const selectedData = sortedFiles.filter(f => selectedFiles.has(f.path));
    if (selectedFiles.has(file.path) && selectedData.length > 1) {
      await openItems(selectedData);
    } else {
      await openItem(file);
    }
  };

  const handleZipEntryClick = (e: React.MouseEvent, entryName: string) => {
    e.stopPropagation();
    const newSelected = new Set(e.ctrlKey || e.metaKey ? selectedZipEntries : []);
    if (e.ctrlKey || e.metaKey) {
      if (newSelected.has(entryName)) newSelected.delete(entryName);
      else newSelected.add(entryName);
    } else {
      newSelected.add(entryName);
    }
    setSelectedZipEntries(newSelected);
  };

  const handleZipDragStart = (e: React.DragEvent, entryName: string) => {
    if (!zipPath) return;
    const files = selectedZipEntries.has(entryName) ? Array.from(selectedZipEntries) : [entryName];
    const data = JSON.stringify({
      action: 'extract_zip_files',
      zipPath: zipPath,
      files: files
    });
    e.dataTransfer.setData('application/json', data);
    e.dataTransfer.setData('text/plain', data); // 호환성을 위해 text/plain 추가
    e.dataTransfer.effectAllowed = 'copy';
    broadcastDragStart(data); // 다른 창으로 드래그 시 payload 공유
  };

  const handleZipHeaderMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const startLeft = zipDialogPos.x;
    const startTop = zipDialogPos.y;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      setZipDialogPos({ x: startLeft + dx, y: startTop + dy });
    };

    const handleMouseUp = () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  const handleZipResizeMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const startWidth = zipDialogSize.width;
    const startHeight = zipDialogSize.height;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      setZipDialogSize({
        width: Math.max(300, startWidth + dx),
        height: Math.max(200, startHeight + dy)
      });
    };

    const handleMouseUp = () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  const handleExtractProgressMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const startLeft = extractProgressPos.x;
    const startTop = extractProgressPos.y;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      setExtractProgressPos({ x: startLeft + dx, y: startTop + dy });
    };

    const handleMouseUp = () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  const executeZipExtraction = async (zipPath: string, files: string[] | null, targetDir: string, password?: string) => {
    console.log(`[Frontend] Extracting zip. Password provided: "${password || ''}"`);
    setExtractProgress({ total: 0, processed: 0, filename: 'Preparing...', startTime: Date.now() });
    let unlisten: UnlistenFn | undefined;

    try {
      unlisten = await listen<{ total: number; processed: number; filename: string }>('extract-progress', (event) => {
        setExtractProgress(prev => ({
          total: event.payload.total,
          processed: event.payload.processed,
          filename: event.payload.filename,
          startTime: prev ? prev.startTime : Date.now()
        }));
      });

      suppressWatcherUntilRef.current = Date.now() + 600;
      await invoke('extract_zip_files', {
        zipPath,
        files,
        targetDir,
        overwrite: false,
        password: password || null
      });
      setVersion(v => v + 1);
      if (onRefresh) onRefresh();
      return true;
    } catch (error) {
      const errStr = String(error);
      if (errStr === 'FILE_EXISTS') {
        const confirmed = await showConfirm('Confirm Overwrite', 'Some files already exist. Do you want to overwrite them?');
        if (confirmed) {
          try {
            suppressWatcherUntilRef.current = Date.now() + 600;
            await invoke('extract_zip_files', {
              zipPath,
              files,
              targetDir,
              overwrite: true,
              password: password || null
            });
            setVersion(v => v + 1);
            if (onRefresh) onRefresh();
            return true;
          } catch (e) {
            const estr = String(e);
            console.error('Extraction failed:', e);
            if (estr.includes('Password required') || estr.includes('Invalid password')) {
              setExtractError(estr);
            } else {
              setErrorDialogTitle('Extraction Failed');
              setErrorDialogMessage('An error occurred during extraction. Please check the details below.');
              setErrorDialogDetails(estr);
              setErrorDialogOpen(true);
            }
          }
        }
        return false;
      } else {
        console.error('Extraction failed:', error);
        if (errStr.includes('Password required') || errStr.includes('Invalid password')) {
          setExtractError(errStr);
        } else {
          setErrorDialogTitle('Extraction Failed');
          setErrorDialogMessage('An error occurred during extraction. Please check the details below.');
          setErrorDialogDetails(errStr);
          setErrorDialogOpen(true);
        }
        return false;
      }
    } finally {
      if (unlisten) unlisten();
      setExtractProgress(null);
    }
  };

  const handleContainerDrop = async (e: React.DragEvent, targetDir?: string) => {
    e.preventDefault();
    e.stopPropagation();
    const destPath = targetDir || path;
    if (!destPath) return;

    // DataTransfer 우선, 없으면 다른 창에서 브로드캐스트된 payload 사용
    const dataString = getDragPayload(e.dataTransfer);
    if (!dataString) {
      // Windows 탐색기 등 외부에서 드롭된 파일: File 객체는 드롭 이벤트 안에서 동기적으로 확보
      const droppedFiles = Array.from(e.dataTransfer.files || []);
      if (droppedFiles.length === 0 || !onMove) return;
      const ctrl = e.ctrlKey || e.metaKey;
      const shift = e.shiftKey;
      const externalPaths = await resolveExternalDropPaths(droppedFiles);
      if (externalPaths.length > 0) {
        onMove(externalPaths, destPath, decideExternalDropOp(externalPaths, destPath, ctrl, shift), true);
      }
      return;
    }
    consumeDragPayload();

    if (!checkPathPermission(destPath, editableFolders, readonlyFolders)) {
      showMessage(t('explorer.permissionError'), t('fileList.permissionWriteError'));
      return;
    }
    try {
      const data = JSON.parse(dataString);
      if (data.action === 'extract_zip_files' && data.zipPath) {
        await executeZipExtraction(data.zipPath, data.files, destPath);
      } else if (data.paths && Array.isArray(data.paths) && onMove) {
        const op = (e.ctrlKey || e.metaKey) ? 'copy' : 'move';
        onMove(data.paths, destPath, op);
      }
    } catch (e) {
      // ignore
    }
  };

  const handleExtractSelectedClick = async () => {
    if (!zipPath || !extractPath) return;
    if (selectedZipEntries.size === 0) {
      showMessage('Notification', 'Please select files to extract.');
      return;
    }
    setExtractError(null);
    try {
      const success = await executeZipExtraction(zipPath, Array.from(selectedZipEntries), extractPath, extractPassword);
      if (success) {
        setZipDialogOpen(false);
      }
    } catch (e) {
      const err = String(e);
      if (err.includes('Password required') || err.includes('Invalid password')) {
        setExtractError(err);
        // Keep ZIP dialog open so user can re-enter password
        setZipDialogOpen(true);
      } else {
        // show modal for other errors
        setErrorDialogTitle('Extraction Failed');
        setErrorDialogMessage('An error occurred during extraction. Please check the details below.');
        setErrorDialogDetails(err);
        setErrorDialogOpen(true);
      }
    }
  };

  const handleExtractAllClick = async () => {
    if (!zipPath || !extractPath) return;
    const target = extractPath;
    setExtractError(null);
    try {
      const success = await executeZipExtraction(zipPath, null, target, extractPassword);
      if (success) {
        setZipDialogOpen(false);
      }
    } catch (e) {
      const err = String(e);
      if (err.includes('Password required') || err.includes('Invalid password')) {
        setExtractError(err);
        setZipDialogOpen(true);
      } else {
        setErrorDialogTitle('Extraction Failed');
        setErrorDialogMessage('An error occurred during extraction. Please check the details below.');
        setErrorDialogDetails(err);
        setErrorDialogOpen(true);
      }
    }
  };

  const handleExecuteCompress = async () => {
    if (!compressName || !compressTargetDir) return;

    setCompressProgress({ total: 0, processed: 0, filename: 'Preparing...', startTime: Date.now() });

    let unlisten: UnlistenFn | undefined;
    try {
      unlisten = await listen<{ total: number; processed: number; filename: string }>('compress-progress', (event) => {
        setCompressProgress(prev => ({
          total: event.payload.total,
          processed: event.payload.processed,
          filename: event.payload.filename,
          startTime: prev ? prev.startTime : Date.now()
        }));
      });

      try {
        const fullPaths = Array.from(selectedFiles);
        const targetZipPath = await join(compressTargetDir, compressName.endsWith('.zip') ? compressName : `${compressName}.zip`);

        suppressWatcherUntilRef.current = Date.now() + 600;
        await invoke('compress_files', {
          paths: fullPaths,
          targetZipPath,
          method: compressMethod,
          password: compressPassword || null,
          encryptionMode: compressEncryption
        });

        setCompressDialogOpen(false);
        setVersion(v => v + 1);

        // Verify that the resulting ZIP reflects encryption when a password was provided.
        if (compressPassword) {
          try {
            const entries = await invoke<{ name: string; isDir: boolean; size: number; isEncrypted: boolean }[]>('list_zip_contents', { zipPath: targetZipPath });
            const hasEncrypted = entries.some(e => e.isEncrypted);
            if (!hasEncrypted) {
              setErrorDialogTitle('Compression Password Warning');
              setErrorDialogMessage('A password was provided for compression, but the generated ZIP does not indicate encryption. If decryption is required, the password might not have been applied.');
              setErrorDialogDetails(`Target: ${targetZipPath}\nTotal entries: ${entries.length}\nEncrypted entries: ${entries.filter(e => e.isEncrypted).length}`);
              setErrorDialogOpen(true);
            }
          } catch (e) {
            console.error('Failed to verify zip contents:', e);
            // Non-fatal: show details so user can inspect
            setErrorDialogTitle('Compression Verification Failed');
            setErrorDialogMessage('An error occurred while verifying the generated ZIP file content.');
            setErrorDialogDetails(String(e));
            setErrorDialogOpen(true);
          }
        }
      } catch (error) {
        console.error('Compression failed:', error);
        setErrorDialogTitle('Compression Failed');
        setErrorDialogMessage('An error occurred during file compression. Please check the details below.');
        setErrorDialogDetails(String(error));
        setErrorDialogOpen(true);
      } finally {
        if (unlisten) unlisten();
        setCompressProgress(null);
      }
    } catch (err) {
      // Listener setup failed
    }
  };

  const handleContainerDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = (e.ctrlKey || e.metaKey) ? 'copy' : 'move';
  };

  const handleKeyDown = async (e: React.KeyboardEvent) => {
    if (renamingFile) return; // 이름 변경 중에는 키보드 네비게이션 중단
    if (e.key === 'Escape') {
      setContextMenu(null);
      if (compressDialogOpen) {
        setCompressDialogOpen(false);
        return;
      }
      if (zipDialogOpen) {
        setZipDialogOpen(false);
        return;
      }
      if (selectedFiles.size > 0) {
        onSelectFiles(new Set());
        setLastSelectedIndex(null);
        setAnchorIndex(null);
      }
      return;
    }

    // Alt+R: Open context menu via keyboard (same as right-click)
    if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && (e.code === 'KeyR' || e.key.toLowerCase() === 'r')) {
      e.preventDefault();
      e.stopPropagation();
      window.dispatchEvent(new Event('mhz-close-context-menu'));
      if (selectedFiles.size > 0) {
        const selectedRow = containerRef.current?.querySelector<HTMLElement>('.file-list-row.selected');
        const rect = selectedRow?.getBoundingClientRect() || containerRef.current?.getBoundingClientRect();
        setContextMenu({
          x: rect ? Math.round(rect.left + 60) : 200,
          y: rect ? Math.round(rect.bottom + 2) : 160,
          type: 'file',
        });
      } else {
        const rect = containerRef.current?.getBoundingClientRect();
        setContextMenu({
          x: rect ? Math.round(rect.left + 40) : 200,
          y: rect ? Math.round(rect.top + 50) : 160,
          type: 'container',
        });
      }
      highlightFirstContextMenuItem();
      return;
    }

    // Alt+Enter: Properties window (selected file(s)/folder(s), or current folder if none selected)
    if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      const targets =
        selectedFiles.size > 0
          ? Array.from(selectedFiles)
          : lastSelectedIndex !== null && sortedFiles[lastSelectedIndex]
            ? [sortedFiles[lastSelectedIndex].path]
            : path
              ? [path]
              : [];
      if (targets.length > 0) {
        openPropertiesWindow(targets);
      }
      return;
    }

    // Backspace: 뒤로 가기 (Alt+Left와 동일, 히스토리가 없으면 상위 폴더로 이동 — 빈 폴더에서도 동작)
    if (e.key === 'Backspace' && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const target = e.target as HTMLElement | null;
      if (
        !(target instanceof HTMLInputElement) &&
        !(target instanceof HTMLTextAreaElement) &&
        !target?.isContentEditable
      ) {
        e.preventDefault();
        onGoBack?.();
        return;
      }
    }

    if (sortedFiles.length === 0) return;

    if (e.key === 'Enter') {
      e.preventDefault();
      const selectedData = sortedFiles.filter(f => selectedFiles.has(f.path));

      // Ctrl+Enter: 새 창에서 열기
      if (e.ctrlKey || e.metaKey) {
        if (selectedData.length > 0) {
          onOpenInNewWindow(selectedData[0].path, selectedData[0].isDirectory);
        } else if (lastSelectedIndex !== null && sortedFiles[lastSelectedIndex]) {
          onOpenInNewWindow(sortedFiles[lastSelectedIndex].path, sortedFiles[lastSelectedIndex].isDirectory);
        }
        return;
      }

      if (selectedData.length > 0) {
        const enteringDir = selectedData.length === 1 && selectedData[0].isDirectory;
        await openItems(selectedData);
        if (enteringDir) {
          requestAnimationFrame(() => rootRef.current?.focus());
        }
      } else if (lastSelectedIndex !== null && sortedFiles[lastSelectedIndex]) {
        const targetItem = sortedFiles[lastSelectedIndex];
        await openItem(targetItem);
        if (targetItem.isDirectory) {
          requestAnimationFrame(() => rootRef.current?.focus());
        }
      }
      return;
    }

    if (e.key === 'F2' && selectedFiles.size === 1) {
      e.preventDefault();
      const filePath = Array.from(selectedFiles)[0];
      if (!checkPathPermission(filePath, editableFolders, readonlyFolders)) {
        e.preventDefault();
        showMessage(t('explorer.permissionError'), t('fileList.permissionRenameError'));
        return;
      }
      setRenamingFile(filePath);
      basename(filePath).then(name => setRenameText(name));
      return;
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
      e.preventDefault();
      const now = Date.now();
      const timeSinceLast = now - lastCtrlATimeRef.current;
      lastCtrlATimeRef.current = now;

      if (timeSinceLast < 500) {
        // Double Ctrl+A: Select all (files and folders)
        const allPaths = new Set(sortedFiles.map(f => f.path));
        onSelectFiles(allPaths);
      } else {
        // Single Ctrl+A: Select only files
        const filePaths = new Set(sortedFiles.filter(f => !f.isDirectory).map(f => f.path));
        onSelectFiles(filePaths);
      }
      return;
    }

    if (!e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      setContextMenu(null);
      e.preventDefault();
      let newIndex = lastSelectedIndex === null ? -1 : lastSelectedIndex;

      if (e.key === 'ArrowDown') newIndex = Math.min(newIndex + 1, sortedFiles.length - 1);
      else newIndex = Math.max(newIndex - 1, 0);

      setLastSelectedIndex(newIndex);

      // Scroll into view
      scrollRowIntoView(newIndex, sortedFiles[newIndex].path);

      if (e.shiftKey) {
        const startIdx = anchorIndex ?? lastSelectedIndex ?? newIndex;
        if (anchorIndex === null) setAnchorIndex(startIdx);

        const start = Math.min(startIdx, newIndex);
        const end = Math.max(startIdx, newIndex);
        const newSelected = new Set<string>();
        for (let i = start; i <= end; i++) {
          newSelected.add(sortedFiles[i].path);
        }
        onSelectFiles(newSelected);
      } else {
        onSelectFiles(new Set([sortedFiles[newIndex].path]));
        setAnchorIndex(newIndex);
      }
    }

    if (e.altKey && !e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      if (canCompress) {
        performCompress();
      }
    } else if (e.altKey && !e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      if (canExtractHere) {
        performExtract();
      }
    }
  };

  const handleDragStart = (e: React.DragEvent, file: FileData) => {
    let filesToDrag = Array.from(selectedFiles);
    if (!selectedFiles.has(file.path)) {
      filesToDrag = [file.path];
    }

    const filesToDragObjects = files.filter(f => filesToDrag.includes(f.path));

    const payload = JSON.stringify({
      paths: filesToDrag,
      files: filesToDragObjects
    });

    // Windows: HTML5 드래그 대신 네이티브 Shell 드래그를 시작하여
    // Windows 탐색기/다른 앱/다른 MHZipy 창 모두에 드롭할 수 있게 함
    if (isNativeDragSupported) {
      e.preventDefault();
      startNativeFileDrag(filesToDrag, payload).then((effect) => {
        // 탐색기로 이동된 경우 등 목록 갱신
        if (effect && effect !== 'none') {
          suppressWatcherUntilRef.current = Date.now() + 600;
          setVersion(v => v + 1);
          onRefresh?.();
        }
      });
      return;
    }

    e.dataTransfer.setData('application/json', payload);
    broadcastDragStart(payload); // 다른 창으로 드래그 시 payload 공유

    // 다른 앱(메모장, VSCode 등)으로 드래그 시 경로 텍스트 전달
    // 웹메일 등에서 파일 내용 대신 경로 텍스트가 입력되는 것을 방지하기 위해 text/plain 설정 제거
    // e.dataTransfer.setData('text/plain', filesToDrag.join('\n'));

    // 일부 앱(브라우저 등)을 위한 URI 리스트 전달
    const uriList = filesToDrag.map(p => {
      return 'file:///' + p.replace(/\\/g, '/');
    }).join('\r\n');
    e.dataTransfer.setData('text/uri-list', uriList);

    // Windows Explorer 등에서 단일 파일 드래그 지원을 위한 DownloadURL 설정 (Chromium 기반 Webview)
    if (filesToDrag.length === 1) {
      const filePath = filesToDrag[0];
      const fileName = filePath.split(/[/\\]/).pop() || 'file';
      const url = 'file:///' + filePath.replace(/\\/g, '/');
      e.dataTransfer.setData('DownloadURL', `application/octet-stream:${fileName}:${url}`);
    }

    e.dataTransfer.effectAllowed = 'copyMove';

    // 드래그 시각적 효과: 드래그 고스트 이미지 생성
    const dragGhost = document.createElement('div');
    dragGhost.style.padding = '5px 10px';
    dragGhost.style.background = '#007bff';
    dragGhost.style.color = 'white';
    dragGhost.style.borderRadius = '4px';
    dragGhost.style.fontSize = '12px';
    dragGhost.style.position = 'absolute';
    dragGhost.style.top = '-1000px';
    dragGhost.innerText = `📦 ${filesToDrag.length}개 항목 이동 중`;
    document.body.appendChild(dragGhost);
    e.dataTransfer.setDragImage(dragGhost, 0, 0);
    // 메인 스레드 완료 후 요소 삭제
    setTimeout(() => document.body.removeChild(dragGhost), 0);
  };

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

  // path가 없고 filesOverride도 없으면 안내 메시지
  if (!path && !filesOverride) return <div style={{ padding: '20px', color: '#888' }}>Select a folder to view files.</div>;

  const cellStyle = { padding: '0 8px', borderRight: '1px solid #eee', display: 'flex', alignItems: 'center', flexShrink: 0 } as const;

  const renderResizer = (colKey: string) => (
    <div
      style={{
        position: 'absolute',
        right: 0,
        top: 0,
        bottom: 0,
        width: '12px',
        // right: '-6px',
        cursor: 'col-resize',
        zIndex: 10,
        opacity: 0,
      }}
      onMouseDown={(e) => handleResizeStart(e, colKey)}
      onDoubleClick={(e) => {
        e.stopPropagation();
        handleFitToScreen();
      }}
      onClick={(e) => e.stopPropagation()}
    />
  );

  const renderFilterPopup = (colKey: string) => {
    const isSize = colKey === 'size';
    const isDate = ['mtime', 'birthtime', 'atime'].includes(colKey);

    const popupWidth = isDate ? '320px' : isSize ? '260px' : '230px';

    return (
      <div
        style={{
          position: 'absolute', top: '100%', left: 0, backgroundColor: '#0f172a',
          border: '1px solid rgba(255, 255, 255, 0.15)', borderRadius: '8px', padding: '14px', zIndex: 100,
          boxShadow: '0 20px 40px rgba(0, 0, 0, 0.8), 0 0 16px rgba(56, 189, 248, 0.2)', width: popupWidth,
          cursor: 'default', color: '#f8fafc', fontWeight: 'normal', boxSizing: 'border-box'
        }}
        onClick={e => e.stopPropagation()}
      >
        {isSize ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <select
              value={filterState.operator}
              onChange={e => setFilterState({ ...filterState, operator: e.target.value as any })}
              style={{ width: '100%', padding: '6px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.15)', backgroundColor: '#1e293b', color: '#f8fafc', outline: 'none' }}
            >
              <option value="gt">Greater than (&gt;)</option>
              <option value="lt">Less than (&lt;)</option>
              <option value="range">Range</option>
            </select>
            <div style={{ display: 'flex', gap: '6px' }}>
              <input type="number" value={filterState.value} onChange={e => setFilterState({ ...filterState, value: e.target.value })} style={{ flex: 1, padding: '6px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.15)', backgroundColor: '#1e293b', color: '#f8fafc', outline: 'none' }} placeholder="Size" />
              <select value={filterState.unit} onChange={e => setFilterState({ ...filterState, unit: Number(e.target.value) })} style={{ width: '70px', padding: '6px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.15)', backgroundColor: '#1e293b', color: '#f8fafc', outline: 'none' }}>
                <option value={1}>B</option>
                <option value={1024}>KB</option>
                <option value={1024 * 1024}>MB</option>
                <option value={1024 * 1024 * 1024}>GB</option>
              </select>
            </div>
            {filterState.operator === 'range' && (
              <input type="number" value={filterState.value2} onChange={e => setFilterState({ ...filterState, value2: e.target.value })} style={{ width: '100%', padding: '6px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.15)', backgroundColor: '#1e293b', color: '#f8fafc', outline: 'none', boxSizing: 'border-box' }} placeholder="Max Size" />
            )}
          </div>
        ) : isDate ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <select
              value={filterState.operator}
              onChange={e => setFilterState({ ...filterState, operator: e.target.value as any })}
              style={{ width: '100%', padding: '6px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.15)', backgroundColor: '#1e293b', color: '#f8fafc', outline: 'none' }}
            >
              <option value="after">After</option>
              <option value="before">Before</option>
              <option value="between">Between</option>
            </select>
            <input
              type="date"
              value={filterState.value}
              onChange={e => setFilterState({ ...filterState, value: e.target.value })}
              style={{ width: '100%', padding: '6px 8px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.15)', backgroundColor: '#1e293b', color: '#f8fafc', outline: 'none', colorScheme: 'dark', boxSizing: 'border-box' }}
            />
            {filterState.operator === 'between' && (
              <input
                type="date"
                value={filterState.value2}
                onChange={e => setFilterState({ ...filterState, value2: e.target.value })}
                style={{ width: '100%', padding: '6px 8px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.15)', backgroundColor: '#1e293b', color: '#f8fafc', outline: 'none', colorScheme: 'dark', boxSizing: 'border-box' }}
              />
            )}
          </div>
        ) : (
          <input
            type="text"
            value={filterState.value}
            onChange={e => setFilterState({ ...filterState, value: e.target.value })}
            placeholder="Contains..."
            style={{ width: '100%', padding: '6px 8px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.15)', backgroundColor: '#1e293b', color: '#f8fafc', outline: 'none', boxSizing: 'border-box' }}
            autoFocus
          />
        )}

        <div style={{ marginTop: '12px', display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
          <button
            onClick={() => {
              const newFilters = { ...activeFilters };
              delete newFilters[colKey];
              setActiveFilters(newFilters);
              setOpenFilter(null);
            }}
            style={{ padding: '4px 10px', borderRadius: '5px', border: '1px solid rgba(255,255,255,0.12)', backgroundColor: '#1e293b', color: '#94a3b8', cursor: 'pointer', fontSize: '0.85em' }}
          >
            Clear
          </button>
          <button
            onClick={() => {
              setActiveFilters({ ...activeFilters, [colKey]: filterState });
              setOpenFilter(null);
            }}
            style={{ padding: '4px 12px', borderRadius: '5px', border: 'none', backgroundColor: '#38bdf8', color: '#0f172a', fontWeight: 'bold', cursor: 'pointer', fontSize: '0.85em' }}
          >
            Apply
          </button>
        </div>
      </div>
    );
  };

  const renderHeaderCell = (colKey: string, label: string, align: 'left' | 'center' | 'right' = 'left') => {
    return (
      <div
        key={colKey}
        style={{ ...cellStyle, width: columnWidths[colKey], cursor: 'pointer', position: 'relative', overflow: 'visible' }}
        onClick={() => handleSort(colKey as SortKey)}
        onDoubleClick={() => handleAutoFit(colKey)}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData('columnKey', colKey);
          e.dataTransfer.effectAllowed = 'move';
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          const sourceKey = e.dataTransfer.getData('columnKey');
          if (sourceKey && sourceKey !== colKey) {
            handleColumnReorder(sourceKey, colKey);
          }
        }}
        onContextMenu={handleHeaderContextMenu}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, textAlign: align }}>
          {label} {sortConfig.key === colKey && (sortConfig.direction === 'asc' ? '▲' : '▼')}
        </span>
        <span
          onClick={(e) => handleOpenFilter(e, colKey)}
          style={{ marginLeft: '4px', padding: '0 4px', color: activeFilters[colKey] ? '#007bff' : '#ccc', fontWeight: 'bold' }}
          title="Filter"
        >
          Y
        </span>
        {renderResizer(colKey)}
        {openFilter === colKey && renderFilterPopup(colKey)}
      </div>
    );
  };

  useEffect(() => {
    let cancelled = false;
    if (!path || path === 'My PC' || filesOverride) {
      setProvenanceMap({});
      return;
    }
    lookupFolderProvenance(path).then((map) => {
      if (!cancelled) setProvenanceMap(map);
    });
    return () => {
      cancelled = true;
    };
  }, [path, version, filesOverride]);

  const selectedProvenance = useMemo(() => {
    if (selectedFiles.size !== 1) return null;
    const onlyPath = Array.from(selectedFiles)[0];
    return provenanceMap[normalizeWinPathKey(onlyPath)] || null;
  }, [selectedFiles, provenanceMap]);

  const renderCell = (file: FileData, colKey: string) => {
    switch (colKey) {
      case 'name': {
        const prov = provenanceMap[normalizeWinPathKey(file.path)];
        return (
          <>
            <FileIcon name={file.name} path={file.path} isDirectory={file.isDirectory} isLoading={openingFiles.has(file.path)} />
            <span title={file.name} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, opacity: openingFiles.has(file.path) ? 0.5 : 1 }}>{file.name}</span>
            {prov && (
              <span
                title={`MarhHub Source Mail\nFrom: ${prov.senderName || prov.senderAddress}\nSubject: ${prov.subject}\nClick to open in MarhHub`}
                onClick={(e) => {
                  e.stopPropagation();
                  openSourceMailInMarhHub(prov.messageId, prov.subject).catch((err) =>
                    showMessage('MarhHub Error', String(err))
                  );
                }}
                style={{
                  marginLeft: '6px',
                  padding: '1px 5px',
                  borderRadius: '4px',
                  fontSize: '0.68rem',
                  backgroundColor: 'rgba(56, 189, 248, 0.16)',
                  color: '#38bdf8',
                  border: '1px solid rgba(56, 189, 248, 0.35)',
                  cursor: 'pointer',
                  flexShrink: 0,
                }}
              >
                Mail
              </span>
            )}
          </>
        );
      }
      case 'size': return <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, textAlign: 'right' }}>{formatSize(file.size, file.isDirectory)}</span>;
      case 'type': return <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{file.type}</span>;
      case 'birthtime': return <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, textAlign: 'center' }}>{formatDate(file.birthtime)}</span>;
      case 'mtime': return <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, textAlign: 'center' }}>{formatDate(file.mtime)}</span>;
      case 'atime': return <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, textAlign: 'center' }}>{formatDate(file.atime)}</span>;
      case 'path': return <span title={file.path} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{file.path}</span>;
      default: return null;
    }
  };

  return (
    <div
      ref={rootRef}
      style={{ padding: '0', height: '100%', width: '100%', display: 'flex', flexDirection: 'column', boxSizing: 'border-box', outline: 'none' }}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onContextMenu={(e) => handleContextMenu(e)}
      onFocus={onFocus}
      onDrop={handleContainerDrop}
      onDragOver={handleContainerDragOver}
    >
      <div
        ref={containerRef}
        style={{ flex: 1, overflowY: 'auto', overflowX: enableAutoResize ? 'hidden' : 'auto', position: 'relative', userSelect: 'none' }}
        onMouseDown={handleMouseDown}
        onScroll={handleContainerScroll}
      >
        <div
          className="file-list-header"
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={handleHeaderContextMenu}
        >
          {activeColumnSettings.map(col =>
            col.visible && renderHeaderCell(col.key, t(`columns.${col.key}`, { defaultValue: COLUMN_LABELS[col.key] }),
              col.key === 'size' ? 'right' : (['birthtime', 'mtime', 'atime'].includes(col.key) ? 'center' : 'left')
            )
          )}
        </div>

        {selectionRect && (
          <div style={{
            position: 'absolute',
            left: selectionRect.x,
            top: selectionRect.y,
            width: selectionRect.w,
            height: selectionRect.h,
            backgroundColor: 'rgba(0, 123, 255, 0.2)',
            border: '1px solid #007bff',
            pointerEvents: 'none',
            zIndex: 100
          }} />
        )}
        {sortedFiles.length === 0 ? (
          <div style={{ padding: '20px', color: '#888', textAlign: 'center' }}>
            {files.length > 0 && searchQuery ? 'No search results found.' : 'No files found.'}
          </div>
        ) : (
          <ul
            style={{
              listStyleType: 'none',
              padding: 0,
              margin: 0,
              paddingTop: virtualRange.topPadding,
              paddingBottom: virtualRange.bottomPadding,
            }}
          >
            {sortedFiles.slice(virtualRange.startIndex, virtualRange.endIndex + 1).map((file, sliceOffset) => {
              const index = virtualRange.startIndex + sliceOffset;
              return (
              <li
                key={file.path}
                className={`file-list-row ${selectedFiles.has(file.path) ? 'selected' : ''}`}
                ref={(el) => {
                  if (el) fileRefs.current.set(file.path, el);
                  else fileRefs.current.delete(file.path);
                }}
                onClick={(e) => handleFileClick(e, file, index)}
                onDoubleClick={(e) => handleFileDoubleClick(e, file)}
                onMouseDown={(e) => e.stopPropagation()}
                draggable
                onDragStart={(e) => handleDragStart(e, file)}
                onDragEnd={() => broadcastDragEnd()}
                onContextMenu={(e) => handleContextMenu(e, file, index)}
                onDragOver={(e) => {
                  if (file.isDirectory) {
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = (e.ctrlKey || e.metaKey) ? 'copy' : 'move';
                  }
                }}
                onDrop={(e) => {
                  if (file.isDirectory) handleContainerDrop(e, file.path);
                }}
                style={{
                  minWidth: 'fit-content',
                  opacity: clipboardMoveSet?.has(file.path) ? 0.5 : 1
                }}
              >
                {activeColumnSettings.map(col => col.visible && (
                  <div key={col.key} style={{ ...cellStyle, width: columnWidths[col.key], color: col.key === 'name' ? 'inherit' : '#94a3b8' }}>
                    {col.key === 'name' && renamingFile === file.path ? (
                      <>
                        <FileIcon name={file.name} path={file.path} isDirectory={file.isDirectory} isLoading={openingFiles.has(file.path)} />
                        <input
                          autoFocus
                          value={renameText}
                          onChange={(e) => setRenameText(e.target.value)}
                          onFocus={(e) => {
                            const target = e.target;
                            const selectPart = () => {
                              const dotIndex = target.value.lastIndexOf('.');
                              if (dotIndex > 0 && !file.isDirectory) {
                                target.setSelectionRange(0, dotIndex);
                              } else {
                                target.select();
                              }
                            };
                            selectPart();
                            requestAnimationFrame(selectPart);
                          }}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleRename(true);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              renameHandledRef.current = true;
                              setRenamingFile(null);
                              restoreListFocus(true);
                            }
                          }}
                          onBlur={() => handleRename(false)}
                          onClick={(e) => e.stopPropagation()}
                          style={{
                            flex: 1,
                            backgroundColor: '#0f172a',
                            color: '#f8fafc',
                            border: '1px solid #38bdf8',
                            padding: '2px 4px',
                            borderRadius: '4px'
                          }}
                        />
                      </>
                    ) : renderCell(file, col.key)}
                  </div>
                ))}
              </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Modern Status Bar */}
      <div className="mhz-statusbar">
        <div className="mhz-statusbar-group">
          <div className="mhz-statusbar-item">
            <span>{sortedFiles.length} items</span>
          </div>
          {selectedFiles.size > 0 && (
            <>
              <span style={{ color: 'rgba(255,255,255,0.2)' }}>•</span>
              <div className="mhz-statusbar-item">
                <strong>{selectedFiles.size}</strong> selected
                {selectedTotalSize > 0 ? <span style={{ marginLeft: '4px', color: '#38bdf8' }}>({formatSize(selectedTotalSize, false)})</span> : null}
              </div>
            </>
          )}
          {selectedProvenance && (
            <>
              <span style={{ color: 'rgba(255,255,255,0.2)' }}>•</span>
              <button
                type="button"
                className="mhz-statusbar-item"
                onClick={() => {
                  openSourceMailInMarhHub(selectedProvenance.messageId, selectedProvenance.subject).catch((err) =>
                    showMessage('MarhHub Error', String(err))
                  );
                }}
                title={`Open original email in MarhHub\nFrom: ${selectedProvenance.senderName || selectedProvenance.senderAddress}\nSubject: ${selectedProvenance.subject}`}
                style={{
                  background: 'rgba(56, 189, 248, 0.14)',
                  border: '1px solid rgba(56, 189, 248, 0.35)',
                  color: '#7dd3fc',
                  borderRadius: '4px',
                  padding: '1px 7px',
                  fontSize: '0.73rem',
                  cursor: 'pointer',
                  maxWidth: '420px',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                From: {selectedProvenance.senderName || selectedProvenance.senderAddress} · {selectedProvenance.subject}
              </button>
            </>
          )}
        </div>
        <div className="mhz-statusbar-group">
          <span style={{ fontSize: '0.72rem', color: '#64748b' }}>{path || 'My PC'}</span>
        </div>
      </div>

      {contextMenu && (
        <div ref={menuRef} className="context-menu" style={getMenuPosition()}>
          {contextMenu.type === 'header' && (
            <>
              <div style={{ padding: '4px 10px', fontWeight: 'bold', color: '#666', borderBottom: '1px solid #eee', marginBottom: '4px' }}>Columns</div>
              {activeColumnSettings.map(col => (
                <div key={col.key} className="context-menu-item" onClick={() => toggleColumnVisibility(col.key)} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <input type="checkbox" checked={col.visible} readOnly style={{ pointerEvents: 'none' }} />
                  <span>{t(`columns.${col.key}`, { defaultValue: COLUMN_LABELS[col.key] })}</span>
                </div>
              ))}
            </>
          )}
          {contextMenu.type === 'file' && (
            <>
              <div className="context-menu-item" onClick={performCut} style={{ padding: '2px 10px' }}>
                <span>{t('contextMenu.cut')}</span> <span className="shortcut">Ctrl+X</span>
              </div>
              <div className="context-menu-item" onClick={performCopy} style={{ padding: '2px 10px' }}>
                <span>{t('contextMenu.copy')}</span> <span className="shortcut">Ctrl+C</span>
              </div>
              <div className={`context-menu-item ${selectedFiles.size !== 1 ? 'disabled' : ''}`} onClick={() => {
                if (selectedFiles.size === 1) {
                  const filePath = Array.from(selectedFiles)[0];
                  if (checkPathPermission(filePath, editableFolders, readonlyFolders)) {
                    (async () => {
                      setRenamingFile(filePath);
                      setRenameText(await basename(filePath));
                    })();
                  } else {
                    showMessage('Permission Error', 'You do not have permission to rename this item.');
                  }
                }
              }} style={{ padding: '2px 10px' }}>
                <span>{t('contextMenu.rename')}</span> <span className="shortcut">F2</span>
              </div>
              <div className="context-menu-item delete" onClick={performDelete} style={{ padding: '2px 10px' }}>
                <span>{t('contextMenu.delete')}</span> <span className="shortcut">Del</span>
              </div>
              <div className={`context-menu-item ${!canCompress ? 'disabled' : ''}`} onClick={canCompress ? performCompress : undefined} style={{ padding: '2px 10px' }}>
                <span>{t('contextMenu.compress')}</span> <span className="shortcut">Alt+C</span>
              </div>
              <div className="context-menu-item" onClick={async () => {
                if (selectedFiles.size > 0) {
                  const firstPath = Array.from(selectedFiles)[0];
                  if (!(await ensureFilesExist([firstPath]))) { setContextMenu(null); return; }
                  const fileData = sortedFiles.find(f => f.path === firstPath) || filesOverride?.find(f => f.path === firstPath);
                  onOpenInNewWindow(firstPath, fileData?.isDirectory);
                }
                setContextMenu(null);
              }} style={{ padding: '2px 10px' }}>
                <span>{t('contextMenu.openInNewWindow')}</span> <span className="shortcut">Ctrl+Enter</span>
              </div>
              <div className="context-menu-item" onClick={async () => {
                if (selectedFiles.size > 0) {
                  const firstPath = Array.from(selectedFiles)[0];
                  if (!(await ensureFilesExist([firstPath]))) { setContextMenu(null); return; }
                  const fileData = sortedFiles.find(f => f.path === firstPath) || filesOverride?.find(f => f.path === firstPath);
                  onOpenInExplorer(firstPath, fileData?.isDirectory);
                }
                setContextMenu(null);
              }} style={{ padding: '2px 10px' }}>
                <span>{t('contextMenu.openInExplorer')}</span>
              </div>
              {selectedFiles.size === 1 && (() => {
                const firstPath = Array.from(selectedFiles)[0];
                const items = oneDriveMenuItems?.path === firstPath ? oneDriveMenuItems.items : [];
                if (items.length === 0) return null;

                const openOneDriveSubmenuAt = (el: HTMLElement) => {
                  if (oneDriveSubmenuTimerRef.current) {
                    clearTimeout(oneDriveSubmenuTimerRef.current);
                    oneDriveSubmenuTimerRef.current = null;
                  }
                  setBuiltInAppMenuOpen(false);
                  const rect = el.getBoundingClientRect();
                  const subWidth = 220;
                  const subHeight = Math.max(40, items.length * 30 + 16);
                  const x = rect.right + subWidth + 8 > window.innerWidth
                    ? Math.max(8, rect.left - subWidth - 2)
                    : rect.right + 2;
                  const y = Math.max(8, Math.min(rect.top - 4, window.innerHeight - subHeight - 8));
                  setOneDriveMenuPos({ x, y });
                  setOneDriveMenuOpen(true);
                };

                const scheduleCloseOneDriveSubmenu = () => {
                  if (oneDriveSubmenuTimerRef.current) {
                    clearTimeout(oneDriveSubmenuTimerRef.current);
                  }
                  oneDriveSubmenuTimerRef.current = setTimeout(() => {
                    setOneDriveMenuOpen(false);
                  }, 140);
                };

                return (
                  <div
                    className="context-menu-item"
                    style={{ padding: '2px 10px' }}
                    onMouseEnter={(e) => openOneDriveSubmenuAt(e.currentTarget)}
                    onMouseLeave={scheduleCloseOneDriveSubmenu}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (oneDriveMenuOpen) {
                        setOneDriveMenuOpen(false);
                      } else {
                        openOneDriveSubmenuAt(e.currentTarget);
                      }
                    }}
                  >
                    <span>OneDrive</span>
                    <span className="shortcut" style={{ marginLeft: '12px' }}>▸</span>

                    {oneDriveMenuOpen && createPortal(
                      <div
                        className="context-menu"
                        style={{
                          position: 'fixed',
                          left: `${oneDriveMenuPos.x}px`,
                          top: `${oneDriveMenuPos.y}px`,
                          minWidth: '210px',
                          zIndex: 1400,
                        }}
                        onMouseEnter={() => {
                          if (oneDriveSubmenuTimerRef.current) {
                            clearTimeout(oneDriveSubmenuTimerRef.current);
                            oneDriveSubmenuTimerRef.current = null;
                          }
                        }}
                        onMouseLeave={scheduleCloseOneDriveSubmenu}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {items.map((item) => (
                          <div
                            key={item.verb}
                            className="context-menu-item"
                            style={{ padding: '4px 10px' }}
                            onClick={async () => {
                              setOneDriveMenuOpen(false);
                              setContextMenu(null);
                              try {
                                await invoke('invoke_onedrive_menu_item', { path: firstPath, verb: item.verb });
                              } catch (err) {
                                console.error('Failed to invoke OneDrive command:', err);
                                showMessage(t('explorer.error', { defaultValue: 'Error' }), String(err));
                              }
                            }}
                          >
                            <span>{item.label}</span>
                          </div>
                        ))}
                      </div>,
                      document.body
                    )}
                  </div>
                );
              })()}
              {selectedFiles.size === 1 && (sortedFiles.find(f => f.path === Array.from(selectedFiles)[0])?.isDirectory || filesOverride?.find(f => f.path === Array.from(selectedFiles)[0])?.isDirectory) && (
                <>
                  <div className="context-menu-item" onClick={() => handleCopyFileNames(Array.from(selectedFiles)[0])} style={{ padding: '2px 10px' }}>
                    <span>{t('contextMenu.copyFileNames', { defaultValue: 'Copy File Names' })}</span>
                  </div>
                  {onSetDefault && (
                    <div className="context-menu-item" onClick={() => { onSetDefault(Array.from(selectedFiles)[0]); setContextMenu(null); }} style={{ padding: '2px 10px' }}>
                      <span>{t('contextMenu.setAsDefaultFolder', { defaultValue: 'Set as Default Folder' })}</span>
                    </div>
                  )}
                  {onAddToQuickAccess && (
                    <div className="context-menu-item" onClick={() => { onAddToQuickAccess(Array.from(selectedFiles)[0]); setContextMenu(null); }} style={{ padding: '2px 10px' }}>
                      <span>{t('contextMenu.addToQuickAccess', { defaultValue: 'Add to Quick Access' })}</span>
                    </div>
                  )}
                  <div
                    className="context-menu-item"
                    onClick={() => {
                      const folderPath = Array.from(selectedFiles)[0];
                      const suggested = folderPath.replace(/\\+$/, '').split(/[\\/]/).pop() || '';
                      setContextMenu(null);
                      registerMarhHubProjectFolder(folderPath, suggested).catch((err) =>
                        showMessage('MarhHub Error', String(err))
                      );
                    }}
                    style={{ padding: '2px 10px' }}
                  >
                    <span>Register as MarhHub Project Folder</span>
                  </div>
                </>
              )}
              {selectedFiles.size > 0 && (() => {
                const openMarhHubSubmenuAt = (el: HTMLElement) => {
                  if (marhHubSubmenuTimerRef.current) {
                    clearTimeout(marhHubSubmenuTimerRef.current);
                    marhHubSubmenuTimerRef.current = null;
                  }
                  setBuiltInAppMenuOpen(false);
                  setOneDriveMenuOpen(false);
                  const rect = el.getBoundingClientRect();
                  const subWidth = 240;
                  const subHeight = 76;
                  const left = rect.right + subWidth > window.innerWidth - 8
                    ? Math.max(8, rect.left - subWidth)
                    : rect.right - 2;
                  const top = Math.min(rect.top, Math.max(8, window.innerHeight - subHeight - 8));
                  setMarhHubMenuPos({ x: left, y: top });
                  setMarhHubMenuOpen(true);
                };

                const scheduleCloseMarhHubSubmenu = () => {
                  if (marhHubSubmenuTimerRef.current) {
                    clearTimeout(marhHubSubmenuTimerRef.current);
                  }
                  marhHubSubmenuTimerRef.current = setTimeout(() => {
                    setMarhHubMenuOpen(false);
                  }, 140);
                };

                return (
                  <>
                    <div className="context-menu-divider" style={{ margin: '3px 0' }} />
                    <div
                      className="context-menu-item"
                      style={{ padding: '2px 10px' }}
                      onMouseEnter={(e) => openMarhHubSubmenuAt(e.currentTarget)}
                      onMouseLeave={scheduleCloseMarhHubSubmenu}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (marhHubMenuOpen) {
                          setMarhHubMenuOpen(false);
                        } else {
                          openMarhHubSubmenuAt(e.currentTarget);
                        }
                      }}
                    >
                      <span>Send via MarhHub</span>
                      <span className="shortcut" style={{ marginLeft: '12px' }}>▸</span>

                      {marhHubMenuOpen && createPortal(
                        <div
                          className="context-menu"
                          style={{
                            position: 'fixed',
                            left: `${marhHubMenuPos.x}px`,
                            top: `${marhHubMenuPos.y}px`,
                            minWidth: '230px',
                            zIndex: 1400,
                          }}
                          onMouseEnter={() => {
                            if (marhHubSubmenuTimerRef.current) {
                              clearTimeout(marhHubSubmenuTimerRef.current);
                              marhHubSubmenuTimerRef.current = null;
                            }
                          }}
                          onMouseLeave={scheduleCloseMarhHubSubmenu}
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div
                            className="context-menu-item"
                            style={{ padding: '4px 10px' }}
                            onClick={() => {
                              const targets = Array.from(selectedFiles);
                              setMarhHubMenuOpen(false);
                              setContextMenu(null);
                              sendFilesViaMarhHub(targets).catch((err) =>
                                showMessage('MarhHub Error', String(err))
                              );
                            }}
                          >
                            <span>Send via MarhHub</span>
                          </div>
                          <div
                            className="context-menu-item"
                            style={{ padding: '4px 10px' }}
                            onClick={() => {
                              const targets = Array.from(selectedFiles);
                              setMarhHubMenuOpen(false);
                              setContextMenu(null);
                              setSafePackageModalPaths(targets);
                            }}
                          >
                            <span>Safe Package &amp; Send via MarhHub...</span>
                          </div>
                        </div>,
                        document.body
                      )}
                    </div>
                    {selectedProvenance && (
                      <div
                        className="context-menu-item"
                        onClick={() => {
                          setMarhHubMenuOpen(false);
                          setContextMenu(null);
                          openSourceMailInMarhHub(selectedProvenance.messageId, selectedProvenance.subject).catch((err) =>
                            showMessage('MarhHub Error', String(err))
                          );
                        }}
                        style={{ padding: '2px 10px', color: '#38bdf8' }}
                      >
                        <span>Open Source Mail in MarhHub</span>
                      </div>
                    )}
                  </>
                );
              })()}
              {selectedFiles.size > 1 && Array.from(selectedFiles).every(p => sortedFiles.find(f => f.path === p)?.isDirectory || filesOverride?.find(f => f.path === p)?.isDirectory) && onAddToQuickAccess && (
                <div className="context-menu-item" onClick={() => { onAddToQuickAccess(Array.from(selectedFiles)); setContextMenu(null); }} style={{ padding: '2px 10px' }}>
                  <span>{t('contextMenu.addToQuickAccess', { defaultValue: 'Add to Quick Access' })}</span>
                </div>
              )}
              {selectedFiles.size === 1 && (() => {
                const firstPath = Array.from(selectedFiles)[0];
                const fileData = sortedFiles.find(f => f.path === firstPath) || filesOverride?.find(f => f.path === firstPath);
                if (fileData?.isDirectory) return null;
                const fileName = fileData ? fileData.name : (firstPath.split(/[/\\]/).pop() || 'file');
                if (firstPath.toLowerCase().endsWith('.pdf')) {
                  return (
                    <div
                      className="context-menu-item"
                      onClick={async () => {
                        setContextMenu(null);
                        if (!(await ensureFilesExist([firstPath]))) return;
                        await openPdfInWindow({ path: firstPath, name: fileName }, { forceNewWindow: true });
                      }}
                      style={{ padding: '2px 10px' }}
                    >
                      <span>🪟 Open PDF in New Window</span>
                    </div>
                  );
                }
                if (isExcelPreviewableFile(fileName)) {
                  return (
                    <div
                      className="context-menu-item"
                      onClick={async (e) => {
                        const forceNewWindow = e.shiftKey;
                        setContextMenu(null);
                        if (!(await ensureFilesExist([firstPath]))) return;
                        await openExcelInWindow({ path: firstPath, name: fileName }, { forceNewWindow });
                      }}
                      title="Click: Open in Excel Preview tab / Shift+Click: Open in New Window"
                      style={{ padding: '2px 10px' }}
                    >
                      <span>📊 Excel Preview</span>
                    </div>
                  );
                }
                return null;
              })()}
              {selectedFiles.size >= 2 && Array.from(selectedFiles).every(p => {
                const fileData = sortedFiles.find(f => f.path === p) || filesOverride?.find(f => f.path === p);
                return !fileData?.isDirectory && p.toLowerCase().endsWith('.pdf');
              }) && (
                <div
                  className="context-menu-item"
                  onClick={async () => {
                    const selectedSet = selectedFiles;
                    const displaySource = filesOverride ?? sortedFiles;
                    const orderedPaths = displaySource
                      .filter(f => selectedSet.has(f.path) && !f.isDirectory && f.path.toLowerCase().endsWith('.pdf'))
                      .map(f => f.path);
                    const finalPaths = orderedPaths.length > 0 ? orderedPaths : Array.from(selectedSet);
                    setContextMenu(null);
                    if (!(await ensureFilesExist(finalPaths))) return;
                    setPdfMergePaths(finalPaths);
                  }}
                  style={{ padding: '2px 10px' }}
                >
                  <span>📑 {t('contextMenu.mergePdfs', { defaultValue: 'Merge PDFs...' })}</span>
                </div>
              )}
              {selectedFiles.size === 1 && Array.from(selectedFiles)[0].toLowerCase().endsWith('.zip') && (
                <div className={`context-menu-item ${!canExtractHere ? 'disabled' : ''}`} onClick={canExtractHere ? performExtract : undefined} style={{ padding: '2px 10px' }}>
                  <span>{t('contextMenu.extractHere')}</span> <span className="shortcut">Alt+E</span>
                </div>
              )}
              {selectedFiles.size === 1 && (() => {
                const firstPath = Array.from(selectedFiles)[0];
                const fileData = sortedFiles.find(f => f.path === firstPath) || filesOverride?.find(f => f.path === firstPath);
                if (fileData?.isDirectory) return null;
                const fileName = fileData ? fileData.name : (firstPath.split(/[/\\]/).pop() || 'file');

                const currentInspection = inspectedContent?.path === firstPath ? inspectedContent : null;
                const isMdTxt = currentInspection ? currentInspection.is_text : false;
                const isImg = currentInspection ? currentInspection.is_image : false;
                const isVid = currentInspection ? currentInspection.is_video : false;
                const isPdf = currentInspection ? currentInspection.is_pdf : false;
                const isZip = currentInspection ? currentInspection.is_zip : false;

                const badgeStyle: React.CSSProperties = {
                  fontSize: '0.72em',
                  padding: '1px 5px',
                  borderRadius: '4px',
                  backgroundColor: 'rgba(56, 189, 248, 0.18)',
                  color: '#38bdf8',
                  border: '1px solid rgba(56, 189, 248, 0.35)',
                  marginLeft: '8px',
                  fontWeight: 600,
                };

                const openSubmenuAt = (el: HTMLElement) => {
                  if (builtInSubmenuTimerRef.current) {
                    clearTimeout(builtInSubmenuTimerRef.current);
                    builtInSubmenuTimerRef.current = null;
                  }
                  const rect = el.getBoundingClientRect();
                  const subWidth = 228;
                  const subHeight = 215;
                  const x = rect.right + subWidth + 8 > window.innerWidth
                    ? Math.max(8, rect.left - subWidth - 2)
                    : rect.right + 2;
                  const y = Math.max(8, Math.min(rect.top - 4, window.innerHeight - subHeight - 8));
                  setBuiltInAppMenuPos({ x, y });
                  setBuiltInAppMenuOpen(true);

                  if (!inspectedContent || inspectedContent.path !== firstPath) {
                    invoke<{
                      detected_kind: string;
                      is_text: boolean;
                      is_image: boolean;
                      is_pdf: boolean;
                      is_video: boolean;
                      is_zip: boolean;
                    }>('inspect_file_content_kind', { path: firstPath })
                      .then((res) => setInspectedContent({ path: firstPath, ...res }))
                      .catch(() => {});
                  }
                };

                const scheduleCloseSubmenu = () => {
                  if (builtInSubmenuTimerRef.current) {
                    clearTimeout(builtInSubmenuTimerRef.current);
                  }
                  builtInSubmenuTimerRef.current = setTimeout(() => {
                    setBuiltInAppMenuOpen(false);
                  }, 140);
                };

                return (
                  <div
                    className="context-menu-item"
                    style={{ padding: '2px 10px' }}
                    onMouseEnter={(e) => openSubmenuAt(e.currentTarget)}
                    onMouseLeave={scheduleCloseSubmenu}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (builtInAppMenuOpen) {
                        setBuiltInAppMenuOpen(false);
                      } else {
                        openSubmenuAt(e.currentTarget);
                      }
                    }}
                  >
                    <span>Open with Built-in App</span>
                    <span className="shortcut" style={{ marginLeft: '12px' }}>▸</span>

                    {builtInAppMenuOpen && createPortal(
                      <div
                        className="context-menu"
                        style={{
                          position: 'fixed',
                          left: `${builtInAppMenuPos.x}px`,
                          top: `${builtInAppMenuPos.y}px`,
                          minWidth: '225px',
                          zIndex: 1400,
                        }}
                        onMouseEnter={() => {
                          if (builtInSubmenuTimerRef.current) {
                            clearTimeout(builtInSubmenuTimerRef.current);
                            builtInSubmenuTimerRef.current = null;
                          }
                        }}
                        onMouseLeave={scheduleCloseSubmenu}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={async () => {
                            setBuiltInAppMenuOpen(false);
                            setContextMenu(null);
                            await openWithBuiltInAppChecked('markdown', firstPath, fileName, fileData);
                          }}
                        >
                          <span>📝 Markdown / Text Editor</span>
                          {isMdTxt && <span style={badgeStyle}>Match</span>}
                        </div>

                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={async () => {
                            setBuiltInAppMenuOpen(false);
                            setContextMenu(null);
                            await openWithBuiltInAppChecked('image', firstPath, fileName, fileData);
                          }}
                        >
                          <span>🖼️ Image Viewer</span>
                          {isImg && <span style={badgeStyle}>Match</span>}
                        </div>

                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={async () => {
                            setBuiltInAppMenuOpen(false);
                            setContextMenu(null);
                            await openWithBuiltInAppChecked('pdf', firstPath, fileName, fileData);
                          }}
                        >
                          <span>📄 PDF Viewer</span>
                          {isPdf && <span style={badgeStyle}>Match</span>}
                        </div>

                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={async () => {
                            setBuiltInAppMenuOpen(false);
                            setContextMenu(null);
                            await openWithBuiltInAppChecked('video', firstPath, fileName, fileData);
                          }}
                        >
                          <span>🎬 Video Player</span>
                          {isVid && <span style={badgeStyle}>Match</span>}
                        </div>

                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={async () => {
                            setBuiltInAppMenuOpen(false);
                            setContextMenu(null);
                            await openWithBuiltInAppChecked('zip', firstPath, fileName, fileData);
                          }}
                        >
                          <span>📦 ZIP Archive Inspector</span>
                          {isZip && <span style={badgeStyle}>Match</span>}
                        </div>

                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={async () => {
                            setBuiltInAppMenuOpen(false);
                            setContextMenu(null);
                            if (!(await ensureFilesExist([firstPath]))) return;
                            await openExcelInWindow({ path: firstPath, name: fileName });
                          }}
                        >
                          <span>📊 Excel Preview (DataGrid)</span>
                          {isExcelPreviewableFile(fileName) && <span style={badgeStyle}>Match</span>}
                        </div>

                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={async () => {
                            setBuiltInAppMenuOpen(false);
                            setContextMenu(null);
                            await openWithBuiltInAppChecked('powershell', firstPath, fileName, fileData);
                          }}
                        >
                          <span>⚡ Command Studio (PowerShell Script)</span>
                          {fileName.toLowerCase().endsWith('.ps1') && <span style={badgeStyle}>Match</span>}
                        </div>

                        {/\.(exe|bat|cmd|lnk)$/i.test(fileName) && (
                          <div
                            className="context-menu-item"
                            style={{ padding: '4px 10px' }}
                            onClick={async () => {
                              setBuiltInAppMenuOpen(false);
                              setContextMenu(null);
                              await openPowerShellManagerWindow({
                                workingDir: path && path !== 'My PC' ? path : '',
                                selectedFiles: Array.from(selectedFiles),
                                appExePath: firstPath,
                              });
                            }}
                          >
                            <span>🖥️ Register App in Command Studio (.exe)</span>
                            <span style={badgeStyle}>Match</span>
                          </div>
                        )}

                        <div className="context-menu-separator" />

                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={async () => {
                            setBuiltInAppMenuOpen(false);
                            setContextMenu(null);
                            await openPowerShellManagerWindow({
                              workingDir: path && path !== 'My PC' ? path : '',
                              selectedFiles: Array.from(selectedFiles),
                            });
                          }}
                        >
                          <span>⚡ Send to Command Studio ($SelectedFiles)</span>
                        </div>

                        {(() => {
                          let pinnedApps: Array<{
                            id: string;
                            title: string;
                            exePath: string;
                            appArgs: string;
                            appWorkingDirMode: 'current' | 'exe_dir' | 'custom';
                            appCustomWorkingDir: string;
                            runAsAdmin: boolean;
                            waitForOutput: boolean;
                          }> = [];
                          try {
                            const raw = localStorage.getItem('mhz_command_studio_apps');
                            if (raw) {
                              const parsed = JSON.parse(raw);
                              if (Array.isArray(parsed)) pinnedApps = parsed;
                            }
                          } catch {}
                          if (pinnedApps.length === 0) return null;
                          return (
                            <>
                              <div className="context-menu-separator" />
                              {pinnedApps.map((appItem) => (
                                <div
                                  key={appItem.id}
                                  className="context-menu-item"
                                  style={{ padding: '4px 10px' }}
                                  onClick={async () => {
                                    setBuiltInAppMenuOpen(false);
                                    setContextMenu(null);
                                    const explorerWd = path && path !== 'My PC' ? path : '';
                                    const resolvedWd =
                                      appItem.appWorkingDirMode === 'custom' && appItem.appCustomWorkingDir
                                        ? appItem.appCustomWorkingDir
                                        : appItem.appWorkingDirMode === 'exe_dir'
                                          ? appItem.exePath.replace(/[\\/][^\\/]+$/, '')
                                          : explorerWd;
                                    try {
                                      await invoke('launch_external_app', {
                                        exePath: appItem.exePath,
                                        argsTemplate: appItem.appArgs || '{SelectedFiles}',
                                        workingDir: resolvedWd,
                                        selectedFiles: Array.from(selectedFiles),
                                        runAsAdmin: !!appItem.runAsAdmin,
                                        waitForOutput: false,
                                      });
                                    } catch (err) {
                                      showMessage('External App Launch Error', String(err));
                                    }
                                  }}
                                >
                                  <span>
                                    {appItem.runAsAdmin ? '🛡️' : '🖥️'} {appItem.title}
                                  </span>
                                </div>
                              ))}
                            </>
                          );
                        })()}

                        <div className="context-menu-separator" />

                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={async () => {
                            try {
                              await invoke('open_file', { path: firstPath });
                            } catch (err) {
                              console.error(err);
                            }
                            setBuiltInAppMenuOpen(false);
                            setContextMenu(null);
                          }}
                        >
                          <span>🖥️ System Default App</span>
                        </div>
                      </div>,
                      document.body
                    )}
                  </div>
                );
              })()}
              {selectedFiles.size === 1 && (() => {
                const firstPath = Array.from(selectedFiles)[0];
                const fileData = sortedFiles.find(f => f.path === firstPath) || filesOverride?.find(f => f.path === firstPath);
                if (fileData?.isDirectory) return null;
                return (
                  <div
                    className="context-menu-item"
                    onClick={async () => {
                      setBuiltInAppMenuOpen(false);
                      setContextMenu(null);
                      if (!(await ensureFilesExist([firstPath]))) return;
                      try {
                        await invoke('open_file', { path: firstPath });
                      } catch (err) {
                        console.error(err);
                      }
                    }}
                    style={{ padding: '2px 10px' }}
                  >
                    <span>🖥️ {t('contextMenu.openWithWindowsApp', { defaultValue: 'Open with Windows App' })}</span>
                  </div>
                );
              })()}
              {selectedFiles.size === 1 && Array.from(selectedFiles)[0].toLowerCase().endsWith('.pptx') && (
                <div className="context-menu-item" onClick={() => {
                  const filePath = Array.from(selectedFiles)[0];
                  invoke('convert_pptx_to_pdf', { sourcePath: filePath, targetDir: pdfExportPath });
                  setContextMenu(null);
                }} style={{ padding: '2px 10px' }}>
                  <span>{t('contextMenu.exportToPdf', { defaultValue: 'Export to PDF' })}</span>
                </div>
              )}
              <div className="context-menu-separator" />
            </>
          )}
          {contextMenu.type !== 'header' && path && (
            <>
              {(() => {
                const canCreateShortcut = canWriteToCurrentPath && contextMenu.type === 'file' && selectedFiles.size > 0;

                const openCreateSubmenuAt = (el: HTMLElement) => {
                  if (createSubmenuTimerRef.current) {
                    clearTimeout(createSubmenuTimerRef.current);
                    createSubmenuTimerRef.current = null;
                  }
                  setBuiltInAppMenuOpen(false);
                  setOneDriveMenuOpen(false);
                  setMarhHubMenuOpen(false);
                  const rect = el.getBoundingClientRect();
                  const subWidth = 220;
                  const subHeight = 250;
                  const x = rect.right + subWidth + 8 > window.innerWidth
                    ? Math.max(8, rect.left - subWidth - 2)
                    : rect.right + 2;
                  const y = Math.max(8, Math.min(rect.top - 4, window.innerHeight - subHeight - 8));
                  setCreateMenuPos({ x, y });
                  setCreateMenuOpen(true);
                };

                const scheduleCloseCreateSubmenu = () => {
                  if (createSubmenuTimerRef.current) {
                    clearTimeout(createSubmenuTimerRef.current);
                  }
                  createSubmenuTimerRef.current = setTimeout(() => {
                    setCreateMenuOpen(false);
                  }, 140);
                };

                return (
                  <div
                    className={`context-menu-item ${!canWriteToCurrentPath ? 'disabled' : ''}`}
                    style={{ padding: '2px 10px' }}
                    onMouseEnter={(e) => {
                      if (canWriteToCurrentPath) openCreateSubmenuAt(e.currentTarget);
                    }}
                    onMouseLeave={scheduleCloseCreateSubmenu}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!canWriteToCurrentPath) return;
                      if (createMenuOpen) {
                        setCreateMenuOpen(false);
                      } else {
                        openCreateSubmenuAt(e.currentTarget);
                      }
                    }}
                  >
                    <span>{t('contextMenu.create', { defaultValue: 'Create' })}</span>
                    <span className="shortcut" style={{ marginLeft: '12px' }}>▸</span>

                    {createMenuOpen && canWriteToCurrentPath && createPortal(
                      <div
                        className="context-menu"
                        style={{
                          position: 'fixed',
                          left: `${createMenuPos.x}px`,
                          top: `${createMenuPos.y}px`,
                          minWidth: '215px',
                          zIndex: 1400,
                        }}
                        onMouseEnter={() => {
                          if (createSubmenuTimerRef.current) {
                            clearTimeout(createSubmenuTimerRef.current);
                            createSubmenuTimerRef.current = null;
                          }
                        }}
                        onMouseLeave={scheduleCloseCreateSubmenu}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={() => {
                            setCreateMenuOpen(false);
                            handleCreateFolder();
                          }}
                        >
                          <span>📁 {t('contextMenu.createSubFolder', { defaultValue: 'Folder' })}</span>
                        </div>
                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={() => {
                            setCreateMenuOpen(false);
                            handleCreateFile('txt');
                          }}
                        >
                          <span>📄 {t('contextMenu.createSubText', { defaultValue: 'Text (.txt)' })}</span>
                        </div>
                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={() => {
                            setCreateMenuOpen(false);
                            handleCreateFile('md');
                          }}
                        >
                          <span>📝 {t('contextMenu.createSubMarkdown', { defaultValue: 'Markdown (.md)' })}</span>
                        </div>

                        <div className="context-menu-separator" />

                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={() => handleCreateOfficeFile('docx')}
                        >
                          <span>📘 {t('contextMenu.createSubWord', { defaultValue: 'Word Document (.docx)' })}</span>
                        </div>
                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={() => handleCreateOfficeFile('xlsx')}
                        >
                          <span>📗 {t('contextMenu.createSubExcel', { defaultValue: 'Excel Workbook (.xlsx)' })}</span>
                        </div>
                        <div
                          className="context-menu-item"
                          style={{ padding: '4px 10px' }}
                          onClick={() => handleCreateOfficeFile('pptx')}
                        >
                          <span>📙 {t('contextMenu.createSubPowerPoint', { defaultValue: 'PowerPoint (.pptx)' })}</span>
                        </div>

                        <div className="context-menu-separator" />

                        <div
                          className={`context-menu-item ${!canCreateShortcut ? 'disabled' : ''}`}
                          style={{ padding: '4px 10px' }}
                          onClick={canCreateShortcut ? handleCreateShortcut : undefined}
                          title={canCreateShortcut ? undefined : 'Right-click a file or folder to create a shortcut'}
                        >
                          <span>🔗 {t('contextMenu.createSubShortcut', { defaultValue: 'Shortcut (.lnk)' })}</span>
                        </div>
                      </div>,
                      document.body
                    )}
                  </div>
                );
              })()}
              {canPaste && (
                <div
                  className={`context-menu-item ${(!canWriteToCurrentPath && !allowExternalPaste) ? 'disabled' : ''}`}
                  onClick={() => {
                    if (canWriteToCurrentPath || allowExternalPaste) {
                      setContextMenu(null);
                      onPaste(path);
                    }
                  }}
                  style={{ padding: '2px 10px' }}
                >
                  <span>{t('contextMenu.paste')}</span> <span className="shortcut">Ctrl+V</span>
                </div>
              )}
            </>
          )}
          {contextMenu.type !== 'header' && (selectedFiles.size > 0 || path) && (
            <>
              <div className="context-menu-separator" />
              <div
                className="context-menu-item"
                onClick={() => {
                  const targets =
                    contextMenu.type === 'file' && selectedFiles.size > 0
                      ? Array.from(selectedFiles)
                      : path
                        ? [path]
                        : [];
                  setContextMenu(null);
                  if (targets.length > 0) {
                    openPropertiesWindow(targets);
                  }
                }}
                style={{ padding: '2px 10px' }}
              >
                <span>{t('contextMenu.properties', { defaultValue: 'Properties' })}</span>
                <span className="shortcut">Alt+Enter</span>
              </div>
            </>
          )}
        </div>
      )}

      {copyNamesDialogOpen && createPortal(
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(10, 15, 29, 0.75)', backdropFilter: 'blur(8px)', zIndex: 1200,
          display: 'flex', justifyContent: 'center', alignItems: 'center'
        }} onClick={() => setCopyNamesDialogOpen(false)}>
          <div style={{
            backgroundColor: '#0f172a', color: '#f8fafc', width: '500px', padding: '20px',
            borderRadius: '12px', boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.8), 0 0 24px rgba(56, 189, 248, 0.15)',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            display: 'flex', flexDirection: 'column', gap: '15px'
          }} onClick={e => e.stopPropagation()}>
            <h3 style={{ margin: 0, color: '#f1f5f9' }}>{t('contextMenu.copyFileNames', { defaultValue: 'Copy File Names' })}</h3>
            <p style={{ margin: 0, fontSize: '0.9em', color: '#94a3b8' }}>{t('fileList.from', { defaultValue: 'From' })}: {copyNamesTarget}</p>
            <textarea 
              readOnly 
              value={copyNamesList.join('\n')} 
              style={{ width: '100%', height: '300px', padding: '8px', boxSizing: 'border-box', fontFamily: 'monospace', resize: 'none', backgroundColor: '#1e293b', color: '#f8fafc', border: '1px solid rgba(255, 255, 255, 0.15)', borderRadius: '6px' }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
              <button onClick={() => setCopyNamesDialogOpen(false)} style={{ padding: '8px 16px', cursor: 'pointer', backgroundColor: 'rgba(255, 255, 255, 0.08)', color: '#e2e8f0', border: '1px solid rgba(255, 255, 255, 0.15)', borderRadius: '6px' }}>{t('common.close', { defaultValue: 'Close' })}</button>
              <button onClick={() => {
                navigator.clipboard.writeText(copyNamesList.join('\n'));
                setCopyNamesDialogOpen(false);
              }} style={{ padding: '8px 16px', cursor: 'pointer', backgroundColor: '#38bdf8', color: '#0f172a', fontWeight: 'bold', border: 'none', borderRadius: '6px' }}>{t('fileList.copyToClipboard', { defaultValue: 'Copy to Clipboard' })}</button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {zipDialogOpen && createPortal(
        <div style={{
          position: 'fixed', top: zipDialogPos.y, left: zipDialogPos.x,
          width: `${zipDialogSize.width}px`, height: `${zipDialogSize.height}px`,
          backgroundColor: '#0f172a', color: '#f8fafc', zIndex: 1000,
          display: 'flex', flexDirection: 'column', borderRadius: '8px',
          boxShadow: '0 20px 40px rgba(0, 0, 0, 0.7), 0 0 20px rgba(56, 189, 248, 0.15)', overflow: 'hidden',
          border: '1px solid rgba(255, 255, 255, 0.14)'
        }} onClick={e => e.stopPropagation()} onKeyDown={e => {
          e.stopPropagation();
          if (e.key === 'Escape') {
            setZipDialogOpen(false);
          } else if (e.key === 'Tab') {
            const focusableElements = e.currentTarget.querySelectorAll<HTMLElement>(
              'button:not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([tabindex="-1"]), select:not([tabindex="-1"]), textarea:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])'
            );
            if (focusableElements.length > 0) {
              const firstElement = focusableElements[0];
              const lastElement = focusableElements[focusableElements.length - 1];

              if (e.shiftKey) {
                if (document.activeElement === firstElement || document.activeElement === e.currentTarget || document.activeElement === document.body) {
                  e.preventDefault();
                  lastElement.focus();
                }
              } else {
                if (document.activeElement === lastElement) {
                  e.preventDefault();
                  firstElement.focus();
                }
              }
            }
          }
        }}>
          <div
            onMouseDown={handleZipHeaderMouseDown}
            style={{
              padding: '12px 14px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
              fontWeight: 'bold', display: 'flex', justifyContent: 'space-between',
              alignItems: 'center', backgroundColor: '#111827', cursor: 'move',
              color: '#f1f5f9'
            }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', pointerEvents: 'none' }}>
              {t('fileList.zipContent', { defaultValue: 'ZIP Content' })}: {zipPath?.split(/[/\\]/).pop()}
            </span>
            <button
              onClick={() => setZipDialogOpen(false)}
              onMouseDown={(e) => e.stopPropagation()}
              style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: '1.2em', padding: '0 8px', color: '#94a3b8' }}
              title={t('common.close', { defaultValue: 'Close' })}
            >×</button>
          </div>
          <div style={{ padding: '10px 14px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)', backgroundColor: '#1e293b', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <label style={{ fontSize: '0.9em', fontWeight: 'bold', minWidth: '80px', color: '#cbd5e1' }}>{t('fileList.extractTo', { defaultValue: 'Extract to:' })}</label>
              <input
                type="text"
                autoFocus
                value={extractPath}
                onChange={(e) => setExtractPath(e.target.value)}
                style={{
                  flex: 1, padding: '6px 8px', fontSize: '0.9em',
                  backgroundColor: '#0f172a', color: '#f8fafc',
                  border: '1px solid rgba(255, 255, 255, 0.15)', borderRadius: '4px'
                }}
              />
              <label style={{ fontSize: '0.85em', display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer', whiteSpace: 'nowrap', color: '#cbd5e1' }}>
                <input
                  type="checkbox"
                  checked={extractToSubfolder}
                  onChange={async (e) => {
                    const checked = e.target.checked;
                    setExtractToSubfolder(checked);
                    if (!zipPath) return;
                    const zipName = zipPath.split(/[/\\]/).pop() || '';
                    const folderName = zipName.substring(0, zipName.lastIndexOf('.')) || zipName;
                    if (checked) {
                      setExtractPath(await join(extractPath, folderName));
                    } else {
                      if (extractPath.endsWith(folderName) || extractPath.endsWith(folderName + '/') || extractPath.endsWith(folderName + '\\')) {
                        setExtractPath(await dirname(extractPath));
                      }
                    }
                  }}
                  style={{ accentColor: '#38bdf8' }}
                />
                {t('fileList.subFolder', { defaultValue: 'Sub-folder' })}
              </label>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <label style={{ fontSize: '0.9em', fontWeight: 'bold', minWidth: '80px', color: '#cbd5e1' }}>{t('fileList.password', { defaultValue: 'Password:' })}</label>
              <div style={{ flex: 1, position: 'relative', display: 'flex' }}>
                <input
                  type={showPassword ? "text" : "password"}
                  value={extractPassword}
                  onChange={(e) => setExtractPassword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.stopPropagation();
                      handleExtractAllClick();
                    }
                  }}
                  disabled={!isZipEncrypted}
                  placeholder={isZipEncrypted ? t('fileList.enterPassword', { defaultValue: 'Enter password' }) : t('fileList.noPassword', { defaultValue: 'No password' })}
                  style={{
                    width: '100%', padding: '6px 8px', paddingRight: '30px', fontSize: '0.9em',
                    backgroundColor: isZipEncrypted ? '#0f172a' : '#1e293b',
                    color: isZipEncrypted ? '#f8fafc' : '#64748b',
                    border: '1px solid rgba(255, 255, 255, 0.15)', borderRadius: '4px',
                    boxSizing: 'border-box'
                  }}
                />
                {isZipEncrypted && (
                  <button
                    onClick={() => setShowPassword(!showPassword)}
                    style={{
                      position: 'absolute',
                      right: '0',
                      top: '0',
                      bottom: '0',
                      border: 'none',
                      background: 'none',
                      cursor: 'pointer',
                      padding: '0 8px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: '#94a3b8'
                    }}
                    tabIndex={-1}
                    title={showPassword ? t('fileList.hidePassword', { defaultValue: 'Hide password' }) : t('fileList.showPassword', { defaultValue: 'Show password' })}
                  >
                    {showPassword ? '🔒' : '👁️'}
                  </button>
                )}
              </div>
              {extractError && (
                <div style={{ color: '#f87171', fontSize: '0.85em', marginTop: '6px' }}>
                  {extractError}
                </div>
              )}
            </div>
          </div>
          <div style={{ flex: 1, overflow: 'auto', padding: '0', backgroundColor: '#090d16' }}>
            <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {zipEntries.map((entry) => (
                <li
                  key={entry.name}
                  onClick={(e) => handleZipEntryClick(e, entry.name)}
                  draggable
                  onDragStart={(e) => handleZipDragStart(e, entry.name)}
                  onDragEnd={() => broadcastDragEnd()}
                  style={{
                    padding: '8px 12px', borderBottom: '1px solid rgba(255, 255, 255, 0.04)',
                    backgroundColor: selectedZipEntries.has(entry.name) ? 'rgba(56, 189, 248, 0.2)' : 'transparent',
                    color: '#f1f5f9',
                    cursor: 'default', display: 'flex', alignItems: 'center'
                  }}
                >
                  <FileIcon name={entry.name} isDirectory={entry.isDir} />
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginLeft: '6px' }}>
                    {entry.name}
                    {entry.isEncrypted && <span style={{ marginLeft: '6px', fontSize: '0.8em' }}>🔒</span>}
                  </span>
                  <span style={{ color: '#94a3b8', fontSize: '0.9em', flexShrink: 0, whiteSpace: 'nowrap', marginLeft: '12px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{entry.isDir ? '' : formatSize(entry.size)}</span>
                </li>
              ))}
            </ul>
          </div>
          <div style={{ padding: '10px 14px', borderTop: '1px solid rgba(255, 255, 255, 0.08)', backgroundColor: '#0f172a', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '0.85em', color: '#94a3b8', flex: 1 }}>
              {t('fileList.dragOrClickToExtract', { defaultValue: 'Drag or click buttons to extract.' })}
            </span>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                onClick={handleExtractAllClick}
                style={{
                  padding: '6px 14px', cursor: 'pointer', backgroundColor: '#10b981', color: 'white',
                  border: 'none', borderRadius: '4px', fontSize: '0.9em', fontWeight: 600
                }}
              >
                {t('fileList.extractAll', { defaultValue: 'Extract All' })}
              </button>
              <button
                onClick={handleExtractSelectedClick}
                style={{
                  padding: '6px 14px', cursor: 'pointer', backgroundColor: '#38bdf8', color: '#0f172a',
                  border: 'none', borderRadius: '4px', fontSize: '0.9em', fontWeight: 600
                }}
              >
                {t('fileList.extractSelected', { defaultValue: 'Extract Selected' })}
              </button>
            </div>
          </div>
          <div
            onMouseDown={handleZipResizeMouseDown}
            style={{
              position: 'absolute', bottom: 0, right: 0,
              width: '16px', height: '16px',
              cursor: 'nwse-resize',
              zIndex: 10,
              display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end'
            }}
          >
            <div style={{ width: 0, height: 0, borderBottom: '10px solid #64748b', borderLeft: '10px solid transparent', margin: '2px' }}></div>
          </div>
        </div>,
        document.body
      )}

      {compressDialogOpen && createPortal(
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(10, 15, 29, 0.75)', backdropFilter: 'blur(8px)', zIndex: 1100,
          display: 'flex', justifyContent: 'center', alignItems: 'center'
        }} onClick={() => setCompressDialogOpen(false)}>
          <div style={{
            backgroundColor: '#0f172a', color: '#f8fafc', width: '420px', padding: '20px',
            borderRadius: '12px', boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.8), 0 0 24px rgba(56, 189, 248, 0.15)',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            display: 'flex', flexDirection: 'column', gap: '15px'
          }} onClick={e => e.stopPropagation()} onKeyDown={e => {
            e.stopPropagation();
            if (e.key === 'Escape') setCompressDialogOpen(false);
            if (e.key === 'Enter' && !compressProgress) handleExecuteCompress();
          }}>
            <h3 style={{ margin: 0, color: '#f1f5f9' }}>{t('fileList.compressionSettings', { defaultValue: 'Compression Settings' })}</h3>

            {compressProgress ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '10px 0' }}>
                <div style={{ fontSize: '0.9em', color: '#cbd5e1' }}>
                  {compressProgress.total > 0
                    ? `${Math.round((compressProgress.processed / compressProgress.total) * 100)}% ${t('fileList.completed', { defaultValue: 'completed' })}`
                    : t('fileList.preparing', { defaultValue: 'Preparing...' })}
                </div>
                <progress
                  value={compressProgress.processed}
                  max={compressProgress.total || 100}
                  style={{ width: '100%', height: '20px' }}
                />
                <div style={{ fontSize: '0.8em', color: '#94a3b8', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {t('fileList.processing', { defaultValue: 'Processing:' })} {compressProgress.filename}
                </div>
                <div style={{ fontSize: '0.8em', color: '#94a3b8', textAlign: 'right' }}>
                  {(() => {
                    if (compressProgress.processed === 0 || compressProgress.total === 0) return t('fileList.calculating', { defaultValue: 'Calculating...' });
                    const elapsed = (Date.now() - compressProgress.startTime) / 1000;
                    const speed = compressProgress.processed / elapsed; // bytes per second
                    const remainingBytes = compressProgress.total - compressProgress.processed;
                    const remainingSeconds = remainingBytes / speed;
                    if (!isFinite(remainingSeconds)) return t('fileList.calculating', { defaultValue: 'Calculating...' });
                    return `${t('fileList.timeRemaining', { defaultValue: 'Time remaining:' })} ~${Math.ceil(remainingSeconds)}s`;
                  })()}
                </div>
              </div>
            ) : (
              <>
                <div style={{ marginBottom: '15px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '5px' }}>
                    <label style={{ fontWeight: 'bold', fontSize: '0.9em', color: '#cbd5e1' }}>{t('fileList.saveLocation', { defaultValue: 'Save Location' })}</label>
                    <button
                      onClick={async () => {
                        const selected = await open({
                          directory: true,
                          multiple: false,
                          defaultPath: compressTargetDir || undefined
                        });
                        if (selected && typeof selected === 'string') {
                          setCompressTargetDir(selected);
                        }
                      }}
                      style={{ padding: '4px 10px', fontSize: '0.85em', cursor: 'pointer', backgroundColor: 'rgba(255, 255, 255, 0.08)', color: '#f1f5f9', border: '1px solid rgba(255, 255, 255, 0.15)', borderRadius: '4px' }}
                    >
                      {t('fileList.browse', { defaultValue: 'Browse...' })}
                    </button>
                  </div>
                  <div style={{ padding: '8px', backgroundColor: '#1e293b', borderRadius: '4px', fontSize: '0.85em', wordBreak: 'break-all', border: '1px solid rgba(255, 255, 255, 0.1)', color: '#cbd5e1' }}>
                    {compressTargetDir}
                  </div>
                </div>

                <div>
                  <label style={{ display: 'block', marginBottom: '5px', fontWeight: 'bold', fontSize: '0.9em', color: '#cbd5e1' }}>{t('fileList.archiveName', { defaultValue: 'Archive Name' })}</label>
                  <input
                    type="text"
                    value={compressName}
                    onChange={(e) => setCompressName(e.target.value)}
                    style={{
                      width: '100%', padding: '8px', boxSizing: 'border-box',
                      backgroundColor: '#1e293b', color: '#f8fafc',
                      border: '1px solid rgba(255, 255, 255, 0.15)', borderRadius: '4px'
                    }}
                    autoFocus
                  />
                </div>

                <div>
                  <label style={{ display: 'block', marginBottom: '5px', fontWeight: 'bold', fontSize: '0.9em', color: '#cbd5e1' }}>{t('fileList.method', { defaultValue: 'Compression Method' })}</label>
                  <select
                    value={compressMethod}
                    onChange={(e) => setCompressMethod(e.target.value)}
                    style={{
                      width: '100%', padding: '8px', boxSizing: 'border-box',
                      backgroundColor: '#1e293b', color: '#f8fafc',
                      border: '1px solid rgba(255, 255, 255, 0.15)', borderRadius: '4px'
                    }}
                  >
                    <option value="deflated" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('fileList.deflateStandard', { defaultValue: 'Deflate (Standard)' })}</option>
                    <option value="stored" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('fileList.storeNoCompression', { defaultValue: 'Store (No Compression)' })}</option>
                  </select>
                </div>

                <div>
                  <label style={{ display: 'block', marginBottom: '5px', fontWeight: 'bold', fontSize: '0.9em', color: '#cbd5e1' }}>{t('fileList.compressPassword', { defaultValue: 'Password (Optional)' })}</label>
                  <input
                    type="password"
                    value={compressPassword}
                    onChange={(e) => setCompressPassword(e.target.value)}
                    style={{
                      width: '100%', padding: '8px', boxSizing: 'border-box',
                      backgroundColor: '#1e293b', color: '#f8fafc',
                      border: '1px solid rgba(255, 255, 255, 0.15)', borderRadius: '4px'
                    }}
                    placeholder={t('fileList.compressPasswordPlaceholder', { defaultValue: 'Enter password to encrypt files' })}
                  />
                </div>

                <div>
                  <label style={{ display: 'block', marginBottom: '5px', fontWeight: 'bold', fontSize: '0.9em', color: '#cbd5e1' }}>{t('fileList.encryption', { defaultValue: 'Encryption Method' })}</label>
                  <select
                    value={compressEncryption}
                    onChange={(e) => setCompressEncryption(e.target.value)}
                    style={{
                      width: '100%', padding: '8px', boxSizing: 'border-box',
                      backgroundColor: '#1e293b', color: '#f8fafc',
                      border: '1px solid rgba(255, 255, 255, 0.15)', borderRadius: '4px'
                    }}
                    disabled={!compressPassword}
                  >
                    <option value="zipcrypto" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('fileList.zipCryptoDesc', { defaultValue: 'ZipCrypto (Standard Windows Compatibility)' })}</option>
                    <option value="aes256" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('fileList.aes256Desc', { defaultValue: 'AES-256 (Enhanced Security)' })}</option>
                  </select>
                  {compressPassword && (
                    <div style={{ fontSize: '0.75em', marginTop: '4px', lineHeight: '1.4' }}>
                      {compressEncryption === 'zipcrypto' ? (
                        <span style={{ color: '#34d399' }}>✔️ ZipCrypto is compatible with Windows standard Zip extractor.</span>
                      ) : (
                        <span style={{ color: '#fbbf24' }}>⚠️ AES-256 is more secure but incompatible with Windows built-in extractor. (Use 7-Zip/BandiZip)</span>
                      )}
                    </div>
                  )}
                </div>

                <div style={{ maxHeight: '100px', overflowY: 'auto', border: '1px solid rgba(255, 255, 255, 0.1)', backgroundColor: '#1e293b', padding: '6px 8px', fontSize: '0.85em', color: '#94a3b8', borderRadius: '4px' }}>
                  <div style={{ fontWeight: 600, color: '#cbd5e1', marginBottom: '2px' }}>{t('fileList.targetFiles', { defaultValue: 'Target files' })} ({selectedFiles.size}):</div>
                  {Array.from(selectedFiles).map(f => <div key={f} style={{ wordBreak: 'break-all' }}>{f}</div>)}
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                  <button onClick={() => setCompressDialogOpen(false)} style={{ padding: '8px 16px', cursor: 'pointer', backgroundColor: 'rgba(255, 255, 255, 0.08)', color: '#e2e8f0', border: '1px solid rgba(255, 255, 255, 0.15)', borderRadius: '6px' }}>{t('fileList.cancel', { defaultValue: 'Cancel' })}</button>
                  <button onClick={handleExecuteCompress} style={{ padding: '8px 16px', cursor: 'pointer', backgroundColor: '#38bdf8', color: '#0f172a', fontWeight: 'bold', border: 'none', borderRadius: '6px' }}>{t('fileList.compress', { defaultValue: 'Compress' })}</button>
                </div>
              </>
            )}
          </div>
        </div>,
        document.body
      )}

      {extractProgress && createPortal(
        <div style={{
          position: 'fixed', top: extractProgressPos.y, left: extractProgressPos.x,
          width: '350px', padding: '16px',
          backgroundColor: '#0f172a', color: '#f8fafc', zIndex: 2000,
          borderRadius: '12px', boxShadow: '0 20px 40px rgba(0,0,0,0.6), 0 0 16px rgba(56, 189, 248, 0.15)',
          border: '1px solid rgba(255, 255, 255, 0.14)',
          display: 'flex', flexDirection: 'column', gap: '10px',
          cursor: 'move'
        }} onMouseDown={handleExtractProgressMouseDown}>
          <h4 style={{ margin: 0, fontSize: '1.05em', color: '#f1f5f9' }}>{t('fileList.extracting', { defaultValue: 'Extracting...' })}</h4>
          <div style={{ fontSize: '0.9em', color: '#cbd5e1' }}>
            {extractProgress.total > 0
              ? `${Math.round((extractProgress.processed / extractProgress.total) * 100)}% ${t('fileList.completed', { defaultValue: 'completed' })}`
              : t('fileList.preparing', { defaultValue: 'Preparing...' })}
          </div>
          <progress
            value={extractProgress.processed}
            max={extractProgress.total || 100}
            style={{ width: '100%', height: '20px' }}
          />
          <div style={{ fontSize: '0.8em', color: '#94a3b8', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {t('fileList.processing', { defaultValue: 'Processing:' })} {extractProgress.filename}
          </div>
          <div style={{ fontSize: '0.8em', color: '#94a3b8', textAlign: 'right' }}>
            {(() => {
              if (extractProgress.processed === 0 || extractProgress.total === 0) return t('fileList.calculating', { defaultValue: 'Calculating...' });
              const elapsed = (Date.now() - extractProgress.startTime) / 1000;
              const speed = extractProgress.processed / elapsed;
              const remainingBytes = extractProgress.total - extractProgress.processed;
              const remainingSeconds = remainingBytes / speed;
              if (!isFinite(remainingSeconds)) return t('fileList.calculating', { defaultValue: 'Calculating...' });
              return `${t('fileList.timeRemaining', { defaultValue: 'Time remaining:' })} ~${Math.ceil(remainingSeconds)}s`;
            })()}
          </div>
        </div>,
        document.body
      )}
      <SafePackageMarhHubModal
        open={safePackageModalPaths !== null}
        paths={safePackageModalPaths || []}
        onClose={() => {
          setSafePackageModalPaths(null);
          restoreListFocus(true);
        }}
        onError={(msg) => showMessage('MarhHub Error', msg)}
      />
      <PdfMergeDialog
        isOpen={pdfMergePaths !== null}
        initialPaths={pdfMergePaths || []}
        defaultDir={path && path !== 'My PC' ? path : ''}
        onClose={() => setPdfMergePaths(null)}
        onMerged={(outPath) => {
          setVersion(v => v + 1);
          if (onRefresh) onRefresh();
          showMessage('PDF Merge Complete', `Merged PDF saved to:\n${outPath}`);
        }}
      />
      <ErrorDialog
        open={errorDialogOpen}
        title={errorDialogTitle}
        message={errorDialogMessage}
        details={errorDialogDetails}
        onClose={() => {
          setErrorDialogOpen(false);
          setErrorDialogDetails(undefined);
        }}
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
        okLabel="Yes"
      />
    </div>
  );
});

export default FileList;
