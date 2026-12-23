import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { listen } from '@tauri-apps/api/event';
import {
  X,
  Minus,
  Square,
  ExternalLink,
  RefreshCw,
  Search,
  ChevronUp,
  ChevronDown,
} from 'lucide-react';
import { MHZIPY_FILE_ICONS } from '../assets/file-icons';
import {
  ReadOnlyExcelGrid,
  ExcelCellStyle,
  ExcelFloatingDrawing,
  ExcelAutoFilterRange,
  CellSelectionRange,
} from './ReadOnlyExcelGrid';
import type { MergeInfo } from './DataGrid';
import { isExcelPreviewableFile } from './openExcelInWindow';
import './ExcelViewer.css';

interface ExcelSheetData {
  sessionId?: string;
  sheetNames: string[];
  selectedSheet: string;
  totalRows: number;
  totalCols: number;
  rowOffset: number;
  colOffset: number;
  rows: string[][];
  sampleRows?: string[][];
  merges: MergeInfo[];
  truncated: boolean;
  streamingMode?: boolean;
  isLoadingMore?: boolean;
  openMs?: number;
  styles: ExcelCellStyle[];
  styleRows: number[][];
  colWidths: (number | null)[];
  rowHeights: (number | null)[];
  rowHeightsSparse?: Record<number, number>;
  hasStyles: boolean;
  drawings?: ExcelFloatingDrawing[];
  autoFilter?: ExcelAutoFilterRange | null;
  rawCellValues?: Record<string, string>;
  formulas?: Record<string, string>;
}

interface ExcelSheetMetaResponse {
  sessionId: string;
  sheetNames: string[];
  selectedSheet: string;
  totalRows: number;
  totalCols: number;
  rowOffset: number;
  colOffset: number;
  truncated: boolean;
  streamingMode: boolean;
  isLoadingMore: boolean;
  openMs: number;
  merges: MergeInfo[];
  styles: ExcelCellStyle[];
  colWidths: (number | null)[];
  rowHeightsSparse: Record<number, number>;
  hasStyles: boolean;
  drawings: ExcelFloatingDrawing[];
  autoFilter?: ExcelAutoFilterRange | null;
  sampleRows: string[][];
  initialRows?: string[][];
  initialStyleRows?: number[][];
  initialRawCellValues?: Record<string, string>;
  initialFormulas?: Record<string, string>;
}

interface ExcelSheetRowsPage {
  startRow: number;
  totalRows: number;
  rows: string[][];
  styleRows: Record<number, number[]>;
  rawCellValues: Record<string, string>;
  formulas: Record<string, string>;
}

interface ExcelSearchResult {
  hits: Array<{ row: number; col: number }>;
  totalFound: number;
  truncated: boolean;
  elapsedMs: number;
}

interface ExcelLoadStatusResponse {
  totalRows: number;
  totalCols: number;
  isLoadingMore: boolean;
  merges: MergeInfo[];
  autoFilter?: ExcelAutoFilterRange | null;
}

const EXCEL_PAGE_SIZE = 256;
const EXCEL_MAX_CACHED_PAGES = 24;

interface ExcelTab {
  id: string;
  filePath: string;
  name: string;
  sessionId: string | null;
  sheetData: ExcelSheetData | null;
  loading: boolean;
  errorMsg: string | null;
}

interface ExcelViewerProps {
  initialFilePath: string;
}

function colIndexToLetter(index: number): string {
  let n = index;
  let result = '';
  while (n >= 0) {
    result = String.fromCharCode((n % 26) + 65) + result;
    n = Math.floor(n / 26) - 1;
  }
  return result;
}

function getBaseName(filePath: string): string {
  return filePath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || filePath;
}

function stepFontScale(prev: number, dir: 1 | -1): number {
  let step = 0.1;
  if (dir > 0) {
    if (prev >= 5.0) step = 0.5;
    else if (prev >= 2.0) step = 0.25;
  } else {
    if (prev > 5.0) step = 0.5;
    else if (prev > 2.0) step = 0.25;
  }
  const next = Math.round((prev + dir * step) * 100) / 100;
  return Math.max(0.1, Math.min(10.0, next));
}

function normPath(p: string): string {
  return p.trim().replace(/\//g, '\\').toLowerCase();
}

const excelTextCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function classifyExcelCell(raw: string): { rank: number; num: number; text: string } {
  const s = (raw ?? '').trim();
  if (!s) return { rank: 3, num: 0, text: '' };

  const upper = s.toUpperCase();
  if (upper === 'TRUE' || upper === 'FALSE') {
    return { rank: 2, num: upper === 'TRUE' ? 1 : 0, text: upper };
  }

  // Numeric (supports commas, currency symbols, percentage)
  const numCandidate = s.replace(/^[₩$€£¥\s]+/, '').replace(/[%\s]+$/, '').replace(/,/g, '');
  if (/^[+-]?\d+(\.\d+)?$/.test(numCandidate)) {
    const n = Number(numCandidate);
    if (Number.isFinite(n)) {
      return { rank: 0, num: n, text: s };
    }
  }

  // ISO / slash Date (YYYY-MM-DD or YYYY/MM/DD)
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}(\s+\d{1,2}:\d{2}(:\d{2})?)?$/.test(s)) {
    const ms = Date.parse(s.replace(/\//g, '-'));
    if (!Number.isNaN(ms)) {
      return { rank: 0, num: ms, text: s };
    }
  }

  return { rank: 1, num: 0, text: s };
}

function compareExcelCells(a: string, b: string, dir: 'asc' | 'desc'): number {
  const ca = classifyExcelCell(a);
  const cb = classifyExcelCell(b);

  // Excel 규칙: 빈 셀은 오름차순/내림차순 모두 항상 맨 아래로 정렬
  if (ca.rank === 3 && cb.rank === 3) return 0;
  if (ca.rank === 3) return 1;
  if (cb.rank === 3) return -1;

  const mult = dir === 'asc' ? 1 : -1;
  if (ca.rank !== cb.rank) {
    return (ca.rank - cb.rank) * mult;
  }
  if (ca.rank === 0 || ca.rank === 2) {
    if (ca.num < cb.num) return -1 * mult;
    if (ca.num > cb.num) return 1 * mult;
    return 0;
  }
  return excelTextCollator.compare(ca.text, cb.text) * mult;
}

export const ExcelViewer: React.FC<ExcelViewerProps> = ({ initialFilePath }) => {
  const [tabs, setTabs] = useState<ExcelTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [isDraggingOver, setIsDraggingOver] = useState<boolean>(false);

  const [fontScale, setFontScale] = useState<number>(1.0);
  const [sortState, setSortState] = useState<{ col: number; dir: 'asc' | 'desc' } | null>(null);
  const [columnFilters, setColumnFilters] = useState<Record<number, Set<string>>>({});
  const [filterPopup, setFilterPopup] = useState<{ col: number; x: number; y: number } | null>(null);
  const [filterSearch, setFilterSearch] = useState<string>('');
  const [draftFilterValues, setDraftFilterValues] = useState<Set<string>>(new Set());
  const [previewDrawing, setPreviewDrawing] = useState<{ src: string; title: string } | null>(null);
  const [selectedCell, setSelectedCell] = useState<{ row: number; col: number } | null>(null);
  const [selectionRanges, setSelectionRanges] = useState<CellSelectionRange[]>([]);
  const [showFormulas, setShowFormulas] = useState<boolean>(false);

  // In-sheet search
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [matchIndex, setMatchIndex] = useState<number>(0);
  const [streamingSearchHits, setStreamingSearchHits] = useState<Array<{ row: number; col: number }>>([]);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Bounded LRU page cache for Rust streaming mode (max 24 pages x 256 rows = ~6,144 rows in JS)
  const pageCacheRef = useRef<Map<number, ExcelSheetRowsPage>>(new Map());
  const inflightPagesRef = useRef<Set<number>>(new Set());
  const pageCacheVersionRef = useRef<number>(0);
  const [streamingTick, setStreamingTick] = useState<number>(0);

  const tabsRef = useRef<ExcelTab[]>(tabs);
  tabsRef.current = tabs;

  const clearStreamingPageCache = useCallback(() => {
    pageCacheVersionRef.current += 1;
    pageCacheRef.current.clear();
    inflightPagesRef.current.clear();
    setStreamingTick((t) => t + 1);
  }, []);

  // Release all Rust Excel sessions on unmount
  useEffect(() => {
    return () => {
      for (const t of tabsRef.current) {
        if (t.sessionId) {
          void invoke('close_excel_session', { sessionId: t.sessionId }).catch(() => {});
        }
      }
    };
  }, []);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || null,
    [tabs, activeTabId]
  );
  const sheetData = activeTab?.sheetData || null;
  const isStreamingMode = Boolean(sheetData?.streamingMode && sheetData?.sessionId);

  // Clear JS page cache whenever active tab or selected sheet changes
  useEffect(() => {
    clearStreamingPageCache();
    setStreamingSearchHits([]);
  }, [activeTab?.id, sheetData?.selectedSheet, sheetData?.sessionId, clearStreamingPageCache]);

  // Poll Rust progressive background loader while isLoadingMore is true (updates row count smoothly!)
  useEffect(() => {
    if (!activeTab?.id || !sheetData?.sessionId || !sheetData.isLoadingMore) return;
    const tabId = activeTab.id;
    const sessionId = sheetData.sessionId;
    const selectedSheet = sheetData.selectedSheet;
    let cancelled = false;

    const timer = window.setInterval(async () => {
      if (cancelled) return;
      try {
        const st = await invoke<ExcelLoadStatusResponse>('get_excel_load_status', {
          sessionId,
          sheetName: selectedSheet,
        });
        if (cancelled) return;
        setTabs((prev) =>
          prev.map((t) => {
            if (t.id !== tabId || !t.sheetData || t.sheetData.selectedSheet !== selectedSheet) {
              return t;
            }
            return {
              ...t,
              sheetData: {
                ...t.sheetData,
                totalRows: st.totalRows,
                totalCols: st.totalCols,
                isLoadingMore: st.isLoadingMore,
                merges: !st.isLoadingMore && st.merges.length > 0 ? st.merges : t.sheetData.merges,
                autoFilter: !st.isLoadingMore && st.autoFilter ? st.autoFilter : t.sheetData.autoFilter,
              },
            };
          })
        );
        if (!st.isLoadingMore) {
          window.clearInterval(timer);
        }
      } catch {
        window.clearInterval(timer);
      }
    }, 220);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeTab?.id, sheetData?.sessionId, sheetData?.selectedSheet, sheetData?.isLoadingMore]);

  const fetchTabSheet = useCallback(
    async (tabId: string, filePath: string, targetSheet?: string, bypassCache = false) => {
      const existingTab = tabsRef.current.find((t) => t.id === tabId);
      const existingSessionId = existingTab?.sessionId ?? null;

      setTabs((prev) =>
        prev.map((t) => (t.id === tabId ? { ...t, loading: true, errorMsg: null } : t))
      );
      try {
        const res = await invoke<ExcelSheetMetaResponse>('open_excel_sheet', {
          filePath,
          sheetName: targetSheet ?? null,
          sessionId: existingSessionId,
          forceReload: bypassCache,
        });
        const converted: ExcelSheetData = {
          sessionId: res.sessionId,
          sheetNames: res.sheetNames,
          selectedSheet: res.selectedSheet,
          totalRows: res.totalRows,
          totalCols: res.totalCols,
          rowOffset: res.rowOffset,
          colOffset: res.colOffset,
          rows: res.initialRows ?? [],
          sampleRows: res.sampleRows,
          merges: res.merges,
          truncated: res.truncated,
          streamingMode: res.streamingMode,
          isLoadingMore: res.isLoadingMore,
          openMs: res.openMs,
          styles: res.styles,
          styleRows: res.initialStyleRows ?? [],
          colWidths: res.colWidths,
          rowHeights: [],
          rowHeightsSparse: res.rowHeightsSparse,
          hasStyles: res.hasStyles,
          drawings: res.drawings,
          autoFilter: res.autoFilter ?? null,
          rawCellValues: res.initialRawCellValues ?? {},
          formulas: res.initialFormulas ?? {},
        };
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  sessionId: res.sessionId,
                  sheetData: converted,
                  loading: false,
                  errorMsg: null,
                }
              : t
          )
        );
      } catch (err) {
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tabId ? { ...t, loading: false, errorMsg: String(err) } : t
          )
        );
      }
    },
    []
  );

  const openFileTab = useCallback(
    (filePath: string, title?: string) => {
      const cleaned = filePath.trim();
      if (!cleaned) return;
      const key = normPath(cleaned);

      const existing = tabsRef.current.find((t) => normPath(t.filePath) === key);
      if (existing) {
        setActiveTabId(existing.id);
        setSelectedCell(null);
        setSelectionRanges([]);
        setMatchIndex(0);
        return;
      }

      const newId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const newTab: ExcelTab = {
        id: newId,
        filePath: cleaned,
        name: title || getBaseName(cleaned),
        sessionId: null,
        sheetData: null,
        loading: true,
        errorMsg: null,
      };
      tabsRef.current = [...tabsRef.current, newTab];
      setTabs((prev) => {
        if (prev.some((t) => normPath(t.filePath) === key)) return prev;
        return [...prev, newTab];
      });
      setActiveTabId(newId);
      setSelectedCell(null);
      setSelectionRanges([]);
      setMatchIndex(0);
      void fetchTabSheet(newId, cleaned);
    },
    [fetchTabSheet]
  );

  // Load initial file if provided
  useEffect(() => {
    if (initialFilePath && initialFilePath.trim()) {
      openFileTab(initialFilePath);
    }
  }, [initialFilePath, openFileTab]);

  // Listen for new files sent from MHZipy FileList to open as tabs in this window
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen<{ filePath: string; title?: string }>('excel-open-file', (event) => {
      if (event.payload?.filePath) {
        openFileTab(event.payload.filePath, event.payload.title);
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, [openFileTab]);

  // Native Tauri Drag & Drop support for Excel / CSV files
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    getCurrentWebviewWindow()
      .onDragDropEvent((event) => {
        if (event.payload.type === 'enter' || event.payload.type === 'over') {
          setIsDraggingOver(true);
        } else if (event.payload.type === 'leave') {
          setIsDraggingOver(false);
        } else if (event.payload.type === 'drop') {
          setIsDraggingOver(false);
          const droppedPaths = event.payload.paths || [];
          for (const p of droppedPaths) {
            if (isExcelPreviewableFile(p)) {
              openFileTab(p);
            }
          }
        }
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, [openFileTab]);

  // Update OS window title when active tab changes
  useEffect(() => {
    const title = activeTab ? `${activeTab.name} — MHFiles Excel Preview` : 'MHFiles Excel Preview';
    getCurrentWindow().setTitle(title).catch(() => {});
  }, [activeTab]);

  const handleCloseTab = (tabId: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const closing = tabsRef.current.find((t) => t.id === tabId);
    if (closing?.sessionId) {
      void invoke('close_excel_session', { sessionId: closing.sessionId }).catch(() => {});
    }
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      if (idx === -1) return prev;
      const next = prev.filter((t) => t.id !== tabId);
      if (activeTabId === tabId) {
        const fallback = next[idx] || next[idx - 1] || null;
        setActiveTabId(fallback ? fallback.id : null);
      }
      return next;
    });
  };

  const handleClose = useCallback(() => {
    invoke('close_window').catch(() => getCurrentWindow().close());
  }, []);

  const handleMinimize = useCallback(() => {
    invoke('minimize_window').catch(() => getCurrentWindow().minimize());
  }, []);

  const handleToggleMaximize = useCallback(async () => {
    try {
      await invoke<boolean>('toggle_maximize');
    } catch {
      await getCurrentWindow().toggleMaximize().catch(() => {});
    }
  }, []);

  // Keyboard shortcuts: Ctrl+F (search), Ctrl+W (close active tab), Ctrl+0 (reset zoom)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'w') {
        if (activeTabId) {
          e.preventDefault();
          handleCloseTab(activeTabId);
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        e.preventDefault();
        setFontScale(1.0);
      } else if ((e.ctrlKey || e.metaKey) && (e.key === '`' || e.code === 'Backquote')) {
        e.preventDefault();
        setShowFormulas((prev) => !prev);
      } else if (e.key === 'Escape') {
        if (filterPopup) {
          setFilterPopup(null);
        } else if (previewDrawing) {
          setPreviewDrawing(null);
        } else if (document.activeElement === searchInputRef.current) {
          searchInputRef.current?.blur();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTabId, previewDrawing, filterPopup]);

  // Ctrl + Mouse Wheel Up/Down: Zoom In / Out (10% ~ 1000%)
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const dir: 1 | -1 = e.deltaY < 0 ? 1 : -1;
      setFontScale((prev) => stepFontScale(prev, dir));
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, []);

  // Compute column widths: prefer Excel's actual column widths when present, fallback to smart auto-estimate
  const colWidths = useMemo<number[]>(() => {
    if (!sheetData) return [96];
    const numCols = Math.max(1, sheetData.totalCols);
    const widths: number[] = new Array(numCols);
    const sampleRows =
      sheetData.rows.length > 0
        ? sheetData.rows.slice(0, 60)
        : (sheetData.sampleRows ?? []);

    for (let c = 0; c < numCols; c++) {
      const excelW = sheetData.colWidths?.[c];
      if (typeof excelW === 'number' && excelW > 0) {
        widths[c] = Math.round(excelW * fontScale);
        continue;
      }
      let maxLen = 4;
      for (let r = 0; r < sampleRows.length; r++) {
        const val = sampleRows[r]?.[c] || '';
        let effLen = 0;
        for (let i = 0; i < Math.min(val.length, 48); i++) {
          effLen += val.charCodeAt(i) > 255 ? 1.8 : 1;
        }
        if (effLen > maxLen) maxLen = effLen;
      }
      widths[c] = Math.round(Math.min(340, Math.max(82, maxLen * 8.2 + 22)) * fontScale);
    }
    return widths;
  }, [sheetData, fontScale]);

  // Compute row heights: prefer Excel's actual row heights when present (skipped in streaming mode which uses sparse map)
  const rawRowHeights = useMemo<number[]>(() => {
    if (!sheetData || sheetData.streamingMode) return [];
    const numRows = Math.max(1, sheetData.rows.length);
    const heights: number[] = new Array(numRows);
    const defaultH = Math.round(24 * fontScale);
    const sparse = sheetData.rowHeightsSparse;
    for (let r = 0; r < numRows; r++) {
      const excelH = sparse ? sparse[r] : sheetData.rowHeights?.[r];
      heights[r] = typeof excelH === 'number' && excelH > 0 ? Math.round(excelH * fontScale) : defaultH;
    }
    return heights;
  }, [sheetData, fontScale]);

  const activeFilterCols = useMemo(() => {
    const s = new Set<number>();
    Object.keys(columnFilters).forEach((k) => s.add(Number(k)));
    return s;
  }, [columnFilters]);

  // Unique values for the currently open AutoFilter popup column
  const filterPopupValues = useMemo<Array<{ value: string; label: string; count: number }>>(() => {
    if (!filterPopup || !sheetData || !sheetData.autoFilter) return [];
    const af = sheetData.autoFilter;
    const col = filterPopup.col;
    const counts = new Map<string, number>();
    const startR = af.startRow + 1;
    const endR = Math.min(sheetData.rows.length - 1, af.endRow);
    for (let r = startR; r <= endR; r++) {
      const v = sheetData.rows[r]?.[col] ?? '';
      counts.set(v, (counts.get(v) || 0) + 1);
    }
    const items = Array.from(counts.entries()).map(([value, count]) => ({
      value,
      label: value === '' ? '(Blanks)' : value,
      count,
    }));
    items.sort((a, b) => compareExcelCells(a.value, b.value, 'asc'));
    return items;
  }, [filterPopup, sheetData]);

  const handleOpenColumnFilter = useCallback(
    (col: number, rect: DOMRect) => {
      if (!sheetData?.autoFilter) return;
      const af = sheetData.autoFilter;
      const existing = columnFilters[col];
      if (existing) {
        setDraftFilterValues(new Set(existing));
      } else {
        const allVals = new Set<string>();
        const startR = af.startRow + 1;
        const endR = Math.min(sheetData.rows.length - 1, af.endRow);
        for (let r = startR; r <= endR; r++) {
          allVals.add(sheetData.rows[r]?.[col] ?? '');
        }
        setDraftFilterValues(allVals);
      }
      setFilterSearch('');
      const popupW = 260;
      const popupH = 340;
      const x = Math.max(8, Math.min(rect.right - popupW, window.innerWidth - popupW - 8));
      const y = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - popupH - 8));
      setFilterPopup({ col, x, y });
    },
    [sheetData, columnFilters]
  );

  // Apply Excel AutoFilter + Excel-style Sort (keeping row styles, row heights, and header row intact)
  const displaySheet = useMemo(() => {
    if (!sheetData) {
      return {
        rows: [] as string[][],
        styleRows: [] as number[][],
        rowHeights: rawRowHeights,
        merges: [] as MergeInfo[],
        origRowIndices: [] as number[],
      };
    }

    const activeFilterEntries = Object.entries(columnFilters).map(([k, v]) => [Number(k), v] as const);
    const hasFilters = Boolean(sheetData.autoFilter && activeFilterEntries.length > 0);
    const hasSort = Boolean(sortState && sheetData.rows.length > 1);

    if (!hasFilters && !hasSort) {
      return {
        rows: sheetData.rows,
        styleRows: sheetData.styleRows,
        rowHeights: rawRowHeights,
        merges: sheetData.merges,
        origRowIndices: sheetData.rows.map((_, i) => i),
      };
    }

    const total = sheetData.rows.length;
    const af = sheetData.autoFilter;

    // 1. Determine pinned top rows, body rows (filtered & sorted), and trailing rows
    const headerCount = af ? af.startRow + 1 : 1;
    const bodyEnd = af ? Math.min(total - 1, af.endRow) : total - 1;

    const bodyIndices: number[] = [];
    for (let r = headerCount; r <= bodyEnd; r++) {
      if (hasFilters) {
        const rowArr = sheetData.rows[r];
        let ok = true;
        for (const [fCol, allowed] of activeFilterEntries) {
          if (!allowed.has(rowArr?.[fCol] ?? '')) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
      }
      bodyIndices.push(r);
    }

    if (hasSort && sortState) {
      const { col, dir } = sortState;
      bodyIndices.sort((ia, ib) => {
        const cmp = compareExcelCells(
          sheetData.rows[ia]?.[col] ?? '',
          sheetData.rows[ib]?.[col] ?? '',
          dir
        );
        return cmp !== 0 ? cmp : ia - ib;
      });
    }

    const finalOrder: number[] = [];
    for (let r = 0; r < Math.min(headerCount, total); r++) finalOrder.push(r);
    for (const r of bodyIndices) finalOrder.push(r);
    for (let r = bodyEnd + 1; r < total; r++) finalOrder.push(r);

    const oldToNew = new Map<number, number>();
    finalOrder.forEach((oldIdx, newIdx) => oldToNew.set(oldIdx, newIdx));

    const outRows = finalOrder.map((i) => sheetData.rows[i]);
    const outStyleRows =
      sheetData.styleRows.length > 0
        ? finalOrder.map((i) => sheetData.styleRows[i] || [])
        : [];
    const outRowHeights = finalOrder.map((i) => rawRowHeights[i] || Math.round(24 * fontScale));

    const outMerges: MergeInfo[] = [];
    for (const m of sheetData.merges) {
      if (m.rowspan === 1) {
        const mappedRow = oldToNew.get(m.row);
        if (mappedRow !== undefined) {
          outMerges.push({ ...m, row: mappedRow });
        }
      } else if (!hasFilters && !hasSort) {
        outMerges.push(m);
      } else if (m.row + m.rowspan - 1 < headerCount) {
        // Keep header merges intact
        outMerges.push(m);
      }
    }

    const outFormulas: Record<string, string> = {};
    if (sheetData.formulas) {
      for (const [k, f] of Object.entries(sheetData.formulas)) {
        const comma = k.indexOf(',');
        if (comma === -1) continue;
        const oldR = Number(k.slice(0, comma));
        const mappedR = oldToNew.get(oldR);
        if (mappedR !== undefined) {
          outFormulas[`${mappedR},${k.slice(comma + 1)}`] = f;
        }
      }
    }

    return {
      rows: outRows,
      styleRows: outStyleRows,
      rowHeights: outRowHeights,
      merges: outMerges,
      origRowIndices: finalOrder,
      formulas: outFormulas,
    };
  }, [sheetData, rawRowHeights, sortState, columnFilters, fontScale]);

  // Streaming viewport page fetcher (LRU max 24 pages x 256 rows)
  const fetchStreamingPage = useCallback(
    async (pageIdx: number) => {
      if (!sheetData?.streamingMode || !sheetData.sessionId) return;
      if (pageIdx < 0) return;
      const startRow = pageIdx * EXCEL_PAGE_SIZE;
      if (startRow >= sheetData.totalRows) return;
      if (pageCacheRef.current.has(pageIdx) || inflightPagesRef.current.has(pageIdx)) return;

      const version = pageCacheVersionRef.current;
      inflightPagesRef.current.add(pageIdx);
      try {
        const page = await invoke<ExcelSheetRowsPage>('get_excel_sheet_rows', {
          sessionId: sheetData.sessionId,
          sheetName: sheetData.selectedSheet,
          startRow,
          count: EXCEL_PAGE_SIZE,
        });
        if (pageCacheVersionRef.current !== version) return;
        const cache = pageCacheRef.current;
        if (cache.size >= EXCEL_MAX_CACHED_PAGES) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(pageIdx, page);
        setStreamingTick((t) => t + 1);
      } catch (err) {
        console.error('get_excel_sheet_rows failed:', err);
      } finally {
        inflightPagesRef.current.delete(pageIdx);
      }
    },
    [sheetData?.streamingMode, sheetData?.sessionId, sheetData?.selectedSheet, sheetData?.totalRows]
  );

  const handleVisibleRowRangeChange = useCallback(
    (startRow: number, endRow: number) => {
      if (!isStreamingMode) return;
      const startPage = Math.max(0, Math.floor((startRow - 64) / EXCEL_PAGE_SIZE));
      const endPage = Math.floor((endRow + 64) / EXCEL_PAGE_SIZE);
      for (let p = startPage; p <= endPage; p++) {
        void fetchStreamingPage(p);
      }
    },
    [isStreamingMode, fetchStreamingPage]
  );

  const getStreamedRow = useCallback(
    (r: number): string[] | undefined => {
      if (!isStreamingMode) return displaySheet.rows[r];
      const p = Math.floor(r / EXCEL_PAGE_SIZE);
      const page = pageCacheRef.current.get(p);
      return page?.rows[r - p * EXCEL_PAGE_SIZE];
    },
    [isStreamingMode, displaySheet.rows, streamingTick]
  );

  const getStreamedStyleRow = useCallback(
    (r: number): number[] | undefined => {
      if (!isStreamingMode) return displaySheet.styleRows[r];
      const p = Math.floor(r / EXCEL_PAGE_SIZE);
      const page = pageCacheRef.current.get(p);
      return page?.styleRows?.[r];
    },
    [isStreamingMode, displaySheet.styleRows, streamingTick]
  );

  const getStreamedFormula = useCallback(
    (r: number, c: number): string | undefined => {
      if (!isStreamingMode) return displaySheet.formulas?.[`${r},${c}`] ?? sheetData?.formulas?.[`${r},${c}`];
      const p = Math.floor(r / EXCEL_PAGE_SIZE);
      const page = pageCacheRef.current.get(p);
      return page?.formulas?.[`${r},${c}`];
    },
    [isStreamingMode, displaySheet.formulas, sheetData?.formulas, streamingTick]
  );

  const getStreamedRawValue = useCallback(
    (r: number, c: number): string | undefined => {
      if (!isStreamingMode) {
        const origR = displaySheet.origRowIndices[r] ?? r;
        return sheetData?.rawCellValues?.[`${origR},${c}`];
      }
      const p = Math.floor(r / EXCEL_PAGE_SIZE);
      const page = pageCacheRef.current.get(p);
      return page?.rawCellValues?.[`${r},${c}`];
    },
    [isStreamingMode, displaySheet.origRowIndices, sheetData?.rawCellValues, streamingTick]
  );

  const handleColumnHeaderClick = useCallback(
    (col: number) => {
      setSortState((prev) => {
        const next: { col: number; dir: 'asc' | 'desc' } | null =
          !prev || prev.col !== col
            ? { col, dir: 'asc' }
            : prev.dir === 'asc'
              ? { col, dir: 'desc' }
              : null;

        if (isStreamingMode && sheetData?.sessionId) {
          void (async () => {
            try {
              await invoke('sort_excel_sheet', {
                sessionId: sheetData.sessionId,
                sheetName: sheetData.selectedSheet,
                col: next ? next.col : null,
                dir: next ? next.dir : null,
              });
              clearStreamingPageCache();
            } catch (err) {
              console.error('sort_excel_sheet failed:', err);
            }
          })();
        }
        return next;
      });
    },
    [isStreamingMode, sheetData?.sessionId, sheetData?.selectedSheet, clearStreamingPageCache]
  );

  // Rust full-sheet search in streaming mode (debounced)
  useEffect(() => {
    if (!isStreamingMode || !sheetData?.sessionId) {
      setStreamingSearchHits([]);
      return;
    }
    const q = searchQuery.trim();
    if (!q) {
      setStreamingSearchHits([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const res = await invoke<ExcelSearchResult>('search_excel_sheet', {
          sessionId: sheetData.sessionId,
          sheetName: sheetData.selectedSheet,
          query: q,
          maxHits: 5000,
        });
        if (!cancelled) {
          setStreamingSearchHits(res.hits);
        }
      } catch (err) {
        if (!cancelled) console.error('search_excel_sheet failed:', err);
      }
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isStreamingMode, sheetData?.sessionId, sheetData?.selectedSheet, searchQuery, sortState]);

  // Search matches across current (possibly sorted) sheet
  const searchMatches = useMemo<Array<{ row: number; col: number }>>(() => {
    if (isStreamingMode) return streamingSearchHits;
    const q = searchQuery.trim().toLowerCase();
    if (!q || !sheetData) return [];
    const hits: Array<{ row: number; col: number }> = [];
    const maxHits = 2000;
    for (let r = 0; r < displaySheet.rows.length; r++) {
      const rowArr = displaySheet.rows[r];
      if (!rowArr) continue;
      for (let c = 0; c < rowArr.length; c++) {
        if (rowArr[c] && rowArr[c].toLowerCase().includes(q)) {
          hits.push({ row: r, col: c });
          if (hits.length >= maxHits) return hits;
        }
      }
    }
    return hits;
  }, [isStreamingMode, streamingSearchHits, searchQuery, sheetData, displaySheet.rows]);

  const activeSearchMatch = useMemo(() => {
    if (searchMatches.length === 0) return undefined;
    const safeIdx = ((matchIndex % searchMatches.length) + searchMatches.length) % searchMatches.length;
    return searchMatches[safeIdx];
  }, [searchMatches, matchIndex]);

  const jumpMatch = (delta: number) => {
    if (searchMatches.length === 0) return;
    setMatchIndex((prev) => ((prev + delta) % searchMatches.length + searchMatches.length) % searchMatches.length);
  };

  // Active cell info for Formula Bar: shows formula when present, else actual raw cell content
  const activeCellInfo = useMemo(() => {
    if (!sheetData) return { ref: 'A1', value: '', formula: null as string | null };
    const r = selectedCell ? selectedCell.row : 0;
    const c = selectedCell ? selectedCell.col : 0;
    const origR = isStreamingMode ? r : (displaySheet.origRowIndices[r] ?? r);
    const rawVal = getStreamedRawValue(r, c);
    const formula = getStreamedFormula(r, c) ?? null;
    const cellVal = getStreamedRow(r)?.[c] ?? '';
    return {
      ref: `${colIndexToLetter(c + sheetData.colOffset)}${origR + 1 + sheetData.rowOffset}`,
      value: rawVal !== undefined ? rawVal : cellVal,
      formula,
    };
  }, [sheetData, isStreamingMode, displaySheet.origRowIndices, selectedCell, getStreamedRawValue, getStreamedFormula, getStreamedRow]);

  // Selection summary (Count / Sum / Avg / Max / Min across all Ctrl-selected cells & ranges)
  const selectionSummary = useMemo(() => {
    if (!sheetData || selectionRanges.length === 0) return null;

    const visited = new Set<string>();
    let totalCells = 0;
    let nonEmpty = 0;
    let numCount = 0;
    let sum = 0;
    let minVal = Infinity;
    let maxVal = -Infinity;
    const maxInspect = 20000;
    const totalRowCount = isStreamingMode ? sheetData.totalRows : displaySheet.rows.length;

    for (const range of selectionRanges) {
      const minR = Math.max(0, range.min.row);
      const maxR = Math.min(totalRowCount - 1, range.max.row);
      const minC = Math.max(0, range.min.col);
      const maxC = Math.min(sheetData.totalCols - 1, range.max.col);
      if (minR > maxR || minC > maxC) continue;

      for (let r = minR; r <= maxR && visited.size < maxInspect; r++) {
        const rowArr = getStreamedRow(r);
        if (!rowArr) continue;
        for (let c = minC; c <= maxC && visited.size < maxInspect; c++) {
          const key = `${r},${c}`;
          if (visited.has(key)) continue;
          visited.add(key);
          totalCells++;

          const rawOverride = getStreamedRawValue(r, c);
          const raw = (rawOverride !== undefined ? rawOverride : (rowArr[c] ?? '')).trim();
          if (!raw) continue;
          nonEmpty++;
          const cleaned = raw
            .replace(/^[₩$€£¥\s]+/, '')
            .replace(/[%\s]+$/, '')
            .replace(/,/g, '');
          if (/^[+-]?\d+(\.\d+)?$/.test(cleaned)) {
            const n = Number(cleaned);
            if (Number.isFinite(n)) {
              numCount++;
              sum += n;
              if (n < minVal) minVal = n;
              if (n > maxVal) maxVal = n;
            }
          }
        }
      }
    }

    if (numCount === 0 && totalCells <= 1) return null;

    return {
      nonEmpty,
      numCount,
      sum,
      avg: numCount > 0 ? sum / numCount : 0,
      min: numCount > 0 ? minVal : 0,
      max: numCount > 0 ? maxVal : 0,
    };
  }, [sheetData, isStreamingMode, displaySheet.rows.length, selectionRanges, getStreamedRow, getStreamedRawValue]);

  return (
    <div className="excel-viewer-root light-theme">
      {/* Frameless Titlebar */}
      <header
        className="excel-titlebar"
        onMouseDown={(e) => {
          if (e.button === 0 && e.detail === 1 && (e.target as HTMLElement).closest('button, input') === null) {
            getCurrentWindow().startDragging().catch(() => {});
          }
        }}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button, input') === null) {
            e.preventDefault();
            e.stopPropagation();
            void handleToggleMaximize();
          }
        }}
      >
        <div className="excel-titlebar-left">
          <img
            src={MHZIPY_FILE_ICONS.excel}
            alt="Excel Preview"
            draggable={false}
            style={{ width: 18, height: 18, objectFit: 'contain', flexShrink: 0 }}
          />
          <span className="excel-title-badge">EXCEL PREVIEW</span>
          <span className="excel-title-text" title={activeTab?.filePath || ''}>
            {activeTab ? activeTab.name : 'MHFiles Excel Preview'}
          </span>
        </div>

        <div className="excel-titlebar-actions">
          <button
            type="button"
            className="excel-tb-btn"
            onClick={() => setFontScale((s) => stepFontScale(s, -1))}
            title="Zoom Out (10% ~ 1000%, Ctrl + Wheel Down)"
          >
            A-
          </button>
          <button
            type="button"
            className="excel-tb-btn"
            onClick={() => setFontScale(1.0)}
            title="Reset Zoom (Ctrl + 0)"
            style={{ minWidth: '50px', fontVariantNumeric: 'tabular-nums' }}
          >
            {Math.round(fontScale * 100)}%
          </button>
          <button
            type="button"
            className="excel-tb-btn"
            onClick={() => setFontScale((s) => stepFontScale(s, 1))}
            title="Zoom In (10% ~ 1000%, Ctrl + Wheel Up)"
          >
            A+
          </button>
          <button
            type="button"
            className={`excel-tb-btn ${showFormulas ? 'active' : ''}`}
            onClick={() => setShowFormulas((v) => !v)}
            title="Toggle Show Formulas in Cells (Ctrl + `)"
            style={{ fontStyle: 'italic', fontWeight: 700, minWidth: '34px' }}
          >
            fx
          </button>
          {sortState && (
            <button
              type="button"
              className="excel-tb-btn active"
              onClick={() => setSortState(null)}
              title="Reset Sort to Original Order"
            >
              <span>
                Sort: {colIndexToLetter(sortState.col + (sheetData?.colOffset ?? 0))}{' '}
                {sortState.dir === 'asc' ? '▲' : '▼'} ✕
              </span>
            </button>
          )}
          {activeFilterCols.size > 0 && (
            <button
              type="button"
              className="excel-tb-btn active"
              onClick={() => {
                setColumnFilters({});
                setFilterPopup(null);
              }}
              title="Clear All Column Filters"
            >
              <span>
                Filter ({displaySheet.rows.length.toLocaleString()}/{sheetData?.rows.length.toLocaleString()}) ✕
              </span>
            </button>
          )}
          {activeTab && (
            <>
              <button
                type="button"
                className="excel-tb-btn"
                onClick={() =>
                  fetchTabSheet(activeTab.id, activeTab.filePath, activeTab.sheetData?.selectedSheet, true)
                }
                title="Reload File"
              >
                <RefreshCw size={13} />
              </button>
              <button
                type="button"
                className="excel-tb-btn"
                onClick={() => invoke('open_file', { path: activeTab.filePath }).catch(() => {})}
                title="Open with System App (Excel)"
              >
                <ExternalLink size={13} />
                <span>Open in Excel</span>
              </button>
            </>
          )}

          <button type="button" className="excel-win-btn" onClick={handleMinimize} title="Minimize">
            <Minus size={14} />
          </button>
          <button type="button" className="excel-win-btn" onClick={handleToggleMaximize} title="Maximize">
            <Square size={12} />
          </button>
          <button type="button" className="excel-win-btn close" onClick={handleClose} title="Close">
            <X size={15} />
          </button>
        </div>
      </header>

      {/* Multi-File Tab Strip (No + button) */}
      {tabs.length > 0 && (
        <div className="excel-file-tabs-bar">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`excel-file-tab ${tab.id === activeTabId ? 'active' : ''}`}
              onClick={() => {
                setActiveTabId(tab.id);
                setSelectedCell(null);
                setSelectionRanges([]);
                setSortState(null);
                setColumnFilters({});
                setFilterPopup(null);
                setMatchIndex(0);
              }}
              title={tab.filePath}
            >
              <img
                src={MHZIPY_FILE_ICONS.excel}
                alt=""
                draggable={false}
                style={{
                  width: 14,
                  height: 14,
                  objectFit: 'contain',
                  flexShrink: 0,
                  opacity: tab.id === activeTabId ? 1 : 0.65,
                }}
              />
              <span className="excel-file-tab-name">{tab.name}</span>
              <button
                type="button"
                className="excel-file-tab-close"
                onClick={(e) => handleCloseTab(tab.id, e)}
                title="Close tab (Ctrl+W)"
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Formula / Cell Preview + Search Bar */}
      {activeTab && (
        <div className="excel-formula-bar">
          <div className="excel-cell-ref" title="Selected Cell">
            {activeCellInfo.ref}
          </div>
          {activeCellInfo.formula && (
            <span
              title="Cell contains an Excel formula"
              style={{
                padding: '1px 6px',
                borderRadius: '4px',
                backgroundColor: 'rgba(16, 185, 129, 0.18)',
                border: '1px solid rgba(16, 185, 129, 0.45)',
                color: '#34d399',
                fontSize: '11px',
                fontWeight: 700,
                fontStyle: 'italic',
                flexShrink: 0,
              }}
            >
              fx
            </span>
          )}
          <div
            className="excel-cell-value"
            title={
              activeCellInfo.formula
                ? `${activeCellInfo.formula}  →  ${activeCellInfo.value}`
                : activeCellInfo.value
            }
          >
            {activeCellInfo.formula ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                <span style={{ fontFamily: 'Consolas, "Cascadia Mono", monospace', color: '#6ee7b7' }}>
                  {activeCellInfo.formula}
                </span>
                {activeCellInfo.value !== '' && (
                  <span style={{ color: '#94a3b8', fontSize: '11.5px', flexShrink: 0 }}>
                    → {activeCellInfo.value}
                  </span>
                )}
              </span>
            ) : (
              activeCellInfo.value || (
                <span style={{ color: '#475569', fontStyle: 'italic' }}>(empty)</span>
              )
            )}
          </div>

          <div className="excel-search-box">
            <Search size={12} color="#94a3b8" />
            <input
              ref={searchInputRef}
              type="text"
              className="excel-search-input"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setMatchIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  jumpMatch(e.shiftKey ? -1 : 1);
                }
              }}
              placeholder="Find in sheet (Ctrl+F)..."
            />
            {searchQuery.trim() && (
              <>
                <span className="excel-search-count">
                  {searchMatches.length === 0
                    ? '0/0'
                    : `${((matchIndex % searchMatches.length) + searchMatches.length) % searchMatches.length + 1}/${searchMatches.length}`}
                </span>
                <button
                  type="button"
                  className="excel-search-nav-btn"
                  onClick={() => jumpMatch(-1)}
                  title="Previous match (Shift+Enter)"
                >
                  <ChevronUp size={13} />
                </button>
                <button
                  type="button"
                  className="excel-search-nav-btn"
                  onClick={() => jumpMatch(1)}
                  title="Next match (Enter)"
                >
                  <ChevronDown size={13} />
                </button>
                <button
                  type="button"
                  className="excel-search-nav-btn"
                  onClick={() => setSearchQuery('')}
                  title="Clear search"
                >
                  <X size={12} />
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Main 2D-Virtualized Read-Only Grid Viewport */}
      <div className="excel-grid-viewport">
        {!activeTab ? (
          <div className="excel-drop-zone">
            <div className={`excel-drop-card ${isDraggingOver ? 'dragging' : ''}`}>
              <img
                src={MHZIPY_FILE_ICONS.excel}
                alt="Excel Preview"
                draggable={false}
                style={{ width: 48, height: 48, objectFit: 'contain' }}
              />
              <div style={{ fontSize: '16px', fontWeight: 700, color: '#f8fafc' }}>
                MHFiles Excel Preview
              </div>
              <div style={{ fontSize: '13px', color: '#94a3b8', lineHeight: 1.5 }}>
                Drag &amp; drop Excel / CSV files here (<code>.xlsx</code>, <code>.xls</code>,{' '}
                <code>.xlsm</code>, <code>.xlsb</code>, <code>.ods</code>, <code>.csv</code>)
                <br />
                or open from MHFiles File List.
              </div>
            </div>
          </div>
        ) : activeTab.loading ? (
          <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#38bdf8', fontSize: '13.5px' }}>
            Loading Excel sheet...
          </div>
        ) : activeTab.errorMsg ? (
          <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '10px', color: '#f87171', padding: '24px', textAlign: 'center' }}>
            <div style={{ fontWeight: 600 }}>Failed to load Excel preview</div>
            <div style={{ fontSize: '12.5px', color: '#94a3b8', maxWidth: '520px', wordBreak: 'break-word' }}>
              {activeTab.errorMsg}
            </div>
          </div>
        ) : sheetData ? (
          <ReadOnlyExcelGrid
            key={`${activeTab.id}:${sheetData.selectedSheet}`}
            rows={displaySheet.rows}
            totalRowsOverride={isStreamingMode ? sheetData.totalRows : undefined}
            totalCols={sheetData.totalCols}
            rowOffset={sheetData.rowOffset}
            colOffset={sheetData.colOffset}
            merges={displaySheet.merges}
            styles={sheetData.styles}
            styleRows={displaySheet.styleRows}
            colWidths={colWidths}
            rowHeights={displaySheet.rowHeights}
            rowHeightsSparse={isStreamingMode ? sheetData.rowHeightsSparse : undefined}
            defaultRowHeight={Math.max(16, Math.round(24 * fontScale))}
            getRow={isStreamingMode ? getStreamedRow : undefined}
            getStyleRow={isStreamingMode ? getStreamedStyleRow : undefined}
            getFormula={isStreamingMode ? getStreamedFormula : undefined}
            onVisibleRowRangeChange={isStreamingMode ? handleVisibleRowRangeChange : undefined}
            streamingTick={streamingTick}
            isDarkTheme={false}
            isNowrap={true}
            fontScale={fontScale}
            activeSearchMatch={activeSearchMatch}
            sortState={sortState}
            onColumnHeaderClick={handleColumnHeaderClick}
            autoFilter={sheetData.autoFilter || null}
            activeFilterCols={activeFilterCols}
            onOpenColumnFilter={handleOpenColumnFilter}
            drawings={sheetData.drawings || []}
            formulas={displaySheet.formulas}
            showFormulas={showFormulas}
            onPreviewDrawing={(src, title) => setPreviewDrawing({ src, title })}
            onSelectCell={setSelectedCell}
            onSelectionChange={setSelectionRanges}
          />
        ) : null}
      </div>

      {/* Bottom Sheet Tabs & Status Bar */}
      <footer className="excel-bottom-bar">
        <div className="excel-sheet-tabs">
          {sheetData?.sheetNames.map((name) => (
            <button
              key={name}
              type="button"
              className={`excel-sheet-tab ${name === sheetData.selectedSheet ? 'active' : ''}`}
              onClick={() => {
                if (activeTab && name !== sheetData.selectedSheet) {
                  setSortState(null);
                  setColumnFilters({});
                  setFilterPopup(null);
                  void fetchTabSheet(activeTab.id, activeTab.filePath, name);
                }
              }}
            >
              {name}
            </button>
          ))}
        </div>

        <div className="excel-status-info">
          {selectionSummary && (
            <>
              <span className="excel-status-pill">Count: {selectionSummary.nonEmpty.toLocaleString()}</span>
              {selectionSummary.numCount > 0 && (
                <>
                  <span className="excel-status-pill">
                    Sum: {selectionSummary.sum.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                  </span>
                  <span className="excel-status-pill">
                    Avg: {selectionSummary.avg.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                  </span>
                  <span className="excel-status-pill">
                    Max: {selectionSummary.max.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                  </span>
                  <span className="excel-status-pill">
                    Min: {selectionSummary.min.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                  </span>
                </>
              )}
            </>
          )}
          {sheetData && (
            <span>
              {sheetData.isLoadingMore
                ? '⏳ Loading more... · '
                : sheetData.streamingMode
                  ? '⚡ Streaming · '
                  : ''}
              {sheetData.totalRows.toLocaleString()} rows × {sheetData.totalCols.toLocaleString()} cols
              {typeof sheetData.openMs === 'number' ? ` (${sheetData.openMs.toLocaleString()}ms)` : ''}
            </span>
          )}
          <span style={{ color: '#64748b' }}>Ctrl+G Go to · Ctrl+C Copy</span>
        </div>
      </footer>

      {/* Excel AutoFilter Popup */}
      {filterPopup && sheetData?.autoFilter && (() => {
        const col = filterPopup.col;
        const q = filterSearch.trim().toLowerCase();
        const visibleOpts = q
          ? filterPopupValues.filter((v) => v.label.toLowerCase().includes(q))
          : filterPopupValues;
        const allVisibleChecked =
          visibleOpts.length > 0 && visibleOpts.every((v) => draftFilterValues.has(v.value));

        const toggleAllVisible = () => {
          setDraftFilterValues((prev) => {
            const next = new Set(prev);
            if (allVisibleChecked) {
              visibleOpts.forEach((v) => next.delete(v.value));
            } else {
              visibleOpts.forEach((v) => next.add(v.value));
            }
            return next;
          });
        };

        const applyFilter = () => {
          setColumnFilters((prev) => {
            const next = { ...prev };
            if (draftFilterValues.size >= filterPopupValues.length) {
              delete next[col];
            } else {
              next[col] = new Set(draftFilterValues);
            }
            return next;
          });
          setFilterPopup(null);
        };

        const clearColFilter = () => {
          setColumnFilters((prev) => {
            const next = { ...prev };
            delete next[col];
            return next;
          });
          setFilterPopup(null);
        };

        return (
          <div
            onMouseDown={() => setFilterPopup(null)}
            style={{ position: 'fixed', inset: 0, zIndex: 900 }}
          >
            <div
              onMouseDown={(e) => e.stopPropagation()}
              style={{
                position: 'fixed',
                left: filterPopup.x,
                top: filterPopup.y,
                width: '260px',
                backgroundColor: '#0f172a',
                color: '#f1f5f9',
                border: '1px solid rgba(56, 189, 248, 0.45)',
                borderRadius: '8px',
                boxShadow: '0 16px 36px rgba(0, 0, 0, 0.65)',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                fontSize: '12px',
              }}
            >
              {/* Quick Sort buttons (highlighted when active, click again to reset) */}
              <div style={{ padding: '6px', borderBottom: '1px solid rgba(255,255,255,0.08)', display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  className={`excel-tb-btn ${sortState?.col === col && sortState.dir === 'asc' ? 'active' : ''}`}
                  style={{ flex: 1 }}
                  onClick={() => {
                    setSortState((prev) =>
                      prev?.col === col && prev.dir === 'asc' ? null : { col, dir: 'asc' }
                    );
                    setFilterPopup(null);
                  }}
                >
                  ▲ Sort A → Z
                </button>
                <button
                  type="button"
                  className={`excel-tb-btn ${sortState?.col === col && sortState.dir === 'desc' ? 'active' : ''}`}
                  style={{ flex: 1 }}
                  onClick={() => {
                    setSortState((prev) =>
                      prev?.col === col && prev.dir === 'desc' ? null : { col, dir: 'desc' }
                    );
                    setFilterPopup(null);
                  }}
                >
                  ▼ Sort Z → A
                </button>
              </div>
              {sortState?.col === col && (
                <div style={{ padding: '0 6px 6px 6px', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
                  <button
                    type="button"
                    className="excel-tb-btn"
                    style={{ width: '100%' }}
                    onClick={() => {
                      setSortState(null);
                      setFilterPopup(null);
                    }}
                  >
                    ✕ Clear Sort (Original Order)
                  </button>
                </div>
              )}

              {/* Search box */}
              <div style={{ padding: '6px 8px', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
                <input
                  type="text"
                  value={filterSearch}
                  onChange={(e) => setFilterSearch(e.target.value)}
                  placeholder="Search values..."
                  autoFocus
                  style={{
                    width: '100%',
                    boxSizing: 'border-box',
                    padding: '4px 8px',
                    borderRadius: '5px',
                    border: '1px solid rgba(148,163,184,0.3)',
                    backgroundColor: '#1e293b',
                    color: '#f8fafc',
                    fontSize: '12px',
                    outline: 'none',
                  }}
                />
              </div>

              {/* Select All + Checklist */}
              <div style={{ maxHeight: '200px', overflowY: 'auto', padding: '4px 6px' }}>
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '7px',
                    padding: '4px 6px',
                    cursor: 'pointer',
                    fontWeight: 600,
                    color: '#38bdf8',
                    borderBottom: '1px solid rgba(255,255,255,0.06)',
                  }}
                >
                  <input type="checkbox" checked={allVisibleChecked} onChange={toggleAllVisible} />
                  <span>(Select All)</span>
                </label>

                {visibleOpts.map((opt) => (
                  <label
                    key={opt.value}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '7px',
                      padding: '3px 6px',
                      cursor: 'pointer',
                      color: '#e2e8f0',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={draftFilterValues.has(opt.value)}
                      onChange={() => {
                        setDraftFilterValues((prev) => {
                          const next = new Set(prev);
                          if (next.has(opt.value)) next.delete(opt.value);
                          else next.add(opt.value);
                          return next;
                        });
                      }}
                    />
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {opt.label}
                    </span>
                    <span style={{ fontSize: '11px', color: '#64748b' }}>({opt.count})</span>
                  </label>
                ))}
                {visibleOpts.length === 0 && (
                  <div style={{ padding: '12px', textAlign: 'center', color: '#64748b' }}>No matching values</div>
                )}
              </div>

              {/* Footer buttons */}
              <div
                style={{
                  padding: '6px 8px',
                  borderTop: '1px solid rgba(255,255,255,0.08)',
                  backgroundColor: '#111827',
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: '6px',
                }}
              >
                <button type="button" className="excel-tb-btn" onClick={clearColFilter}>
                  Clear
                </button>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button type="button" className="excel-tb-btn" onClick={() => setFilterPopup(null)}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="excel-tb-btn active"
                    onClick={applyFilter}
                    style={{ backgroundColor: '#2563eb', borderColor: '#3b82f6', color: '#fff', fontWeight: 600 }}
                  >
                    Apply
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Enlarged Chart / Image Lightbox Modal */}
      {previewDrawing && (
        <div
          onClick={() => setPreviewDrawing(null)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 1000,
            backgroundColor: 'rgba(2, 6, 23, 0.78)',
            backdropFilter: 'blur(4px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '28px',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              backgroundColor: '#0f172a',
              border: '1px solid rgba(148, 163, 184, 0.3)',
              borderRadius: '10px',
              maxWidth: '92vw',
              maxHeight: '90vh',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              boxShadow: '0 25px 60px rgba(0, 0, 0, 0.75)',
            }}
          >
            <div
              style={{
                padding: '8px 14px',
                borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
              }}
            >
              <span style={{ fontSize: '13px', fontWeight: 600, color: '#e2e8f0' }}>
                {previewDrawing.title}
              </span>
              <button
                type="button"
                className="excel-win-btn close"
                onClick={() => setPreviewDrawing(null)}
                title="Close (Esc)"
              >
                <X size={15} />
              </button>
            </div>
            <div
              style={{
                padding: '16px',
                backgroundColor: '#ffffff',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'auto',
              }}
            >
              <img
                src={previewDrawing.src}
                alt={previewDrawing.title}
                style={{
                  maxWidth: '84vw',
                  maxHeight: '78vh',
                  objectFit: 'contain',
                  display: 'block',
                }}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ExcelViewer;
