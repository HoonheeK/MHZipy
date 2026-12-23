import React, { useMemo, useRef, useState, useEffect, useCallback, memo } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { generateClipboardData } from './clipboardUtils';
import type { MergeInfo } from './DataGrid';
import { renderChartToImageDataUrl, ExcelChartInfo } from './chartToImage';
import { renderShapeToImageDataUrl, ExcelShapeInfo } from './shapeToSvg';

export interface ExcelAutoFilterRange {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

export interface ExcelFloatingDrawing {
  kind: 'image' | 'chart' | 'shape';
  fromRow: number;
  fromCol: number;
  toRow: number;
  toCol: number;
  fromColOffPx?: number | null;
  fromRowOffPx?: number | null;
  toColOffPx?: number | null;
  toRowOffPx?: number | null;
  widthPx?: number | null;
  heightPx?: number | null;
  imageDataUrl?: string | null;
  imageFilter?: string | null;
  imageBorder?: string | null;
  chart?: ExcelChartInfo | null;
  shape?: ExcelShapeInfo | null;
}

export interface ExcelBorderSide {
  style: string;
  color?: string | null;
}

export interface ExcelCellStyle {
  fontFamily?: string;
  fontSize?: number;
  fontColor?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  bgColor?: string;
  alignH?: string;
  alignV?: string;
  wrapText?: boolean;
  borderTop?: ExcelBorderSide;
  borderRight?: ExcelBorderSide;
  borderBottom?: ExcelBorderSide;
  borderLeft?: ExcelBorderSide;
}

export interface CellSelectionRange {
  min: { row: number; col: number };
  max: { row: number; col: number };
}

export interface ReadOnlyExcelGridProps {
  rows: string[][];
  totalRowsOverride?: number;
  totalCols: number;
  rowOffset: number;
  colOffset: number;
  merges: MergeInfo[];
  styles: ExcelCellStyle[];
  styleRows: number[][];
  colWidths: number[];
  rowHeights: number[];
  rowHeightsSparse?: Record<number, number>;
  defaultRowHeight?: number;
  getRow?: (rowIndex: number) => string[] | undefined;
  getStyleRow?: (rowIndex: number) => number[] | undefined;
  getFormula?: (rowIndex: number, colIndex: number) => string | undefined;
  onVisibleRowRangeChange?: (startRow: number, endRow: number) => void;
  streamingTick?: number;
  isDarkTheme: boolean;
  isNowrap: boolean;
  fontScale: number;
  activeSearchMatch?: { row: number; col: number };
  sortState?: { col: number; dir: 'asc' | 'desc' } | null;
  onColumnHeaderClick?: (col: number) => void;
  autoFilter?: ExcelAutoFilterRange | null;
  activeFilterCols?: Set<number>;
  onOpenColumnFilter?: (col: number, rect: DOMRect) => void;
  drawings?: ExcelFloatingDrawing[];
  formulas?: Record<string, string>;
  showFormulas?: boolean;
  onPreviewDrawing?: (src: string, title: string) => void;
  onSelectCell?: (cell: { row: number; col: number } | null) => void;
  onSelectionChange?: (ranges: CellSelectionRange[]) => void;
}

const ROW_HEADER_WIDTH = 48;
const COL_HEADER_HEIGHT = 26;

// WeakMap cache so Ctrl+Wheel zoom never re-generates SVG strings or encodeURIComponent for charts/shapes
const DRAWING_SVG_CACHE = new WeakMap<ExcelFloatingDrawing, { src: string; title: string }>();

function colIndexToLetter(index: number): string {
  let n = index;
  let result = '';
  while (n >= 0) {
    result = String.fromCharCode((n % 26) + 65) + result;
    n = Math.floor(n / 26) - 1;
  }
  return result;
}

function borderSideToCss(side: ExcelBorderSide | undefined, defaultColor: string): string | undefined {
  if (!side || !side.style || side.style === 'none') return undefined;
  const color = side.color || defaultColor;
  switch (side.style) {
    case 'medium':
      return `2px solid ${color}`;
    case 'thick':
      return `3px solid ${color}`;
    case 'dashed':
    case 'mediumDashed':
      return `1px dashed ${color}`;
    case 'dotted':
    case 'hair':
      return `1px dotted ${color}`;
    case 'double':
      return `3px double ${color}`;
    default:
      return `1px solid ${color}`;
  }
}

interface GridCellItemProps {
  row: number;
  col: number;
  top: number;
  left: number;
  width: number;
  height: number;
  text: string;
  baseStyle: React.CSSProperties;
  isSelected: boolean;
  isActive: boolean;
  isSearchHit: boolean;
  isMerged: boolean;
  isDarkTheme: boolean;
  overflowMaxWidth?: number;
  formula?: string;
  showFormulas?: boolean;
  hasAutoFilterBtn?: boolean;
  isFilterActive?: boolean;
  sortDir?: 'asc' | 'desc' | null;
  onOpenFilter?: (col: number, rect: DOMRect) => void;
  onMouseDown: (row: number, col: number, shiftKey: boolean, ctrlKey: boolean) => void;
  onMouseEnter: (row: number, col: number) => void;
}

const GridCellItem = memo(function GridCellItem({
  row,
  col,
  top,
  left,
  width,
  height,
  text,
  baseStyle,
  isSelected,
  isActive,
  isSearchHit,
  isMerged,
  isDarkTheme,
  overflowMaxWidth,
  formula,
  showFormulas,
  hasAutoFilterBtn,
  isFilterActive,
  sortDir,
  onOpenFilter,
  onMouseDown,
  onMouseEnter,
}: GridCellItemProps) {
  const selectionOverlay = isSearchHit
    ? isDarkTheme
      ? 'inset 0 0 0 2px #facc15'
      : 'inset 0 0 0 2px #eab308'
    : isActive
      ? 'inset 0 0 0 2px #2563eb'
      : undefined;

  const canOverflow = Boolean(overflowMaxWidth && overflowMaxWidth > width);
  const displayText = showFormulas && formula ? formula : text;
  const cellTitle = formula
    ? `fx: ${formula}${text ? `\nValue: ${text}` : ''}`
    : text.length > 40
      ? text
      : undefined;

  return (
    <div
      className="ro-excel-cell"
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest('.ro-excel-filter-btn')) return;
        if (e.button === 0) onMouseDown(row, col, e.shiftKey, e.ctrlKey || e.metaKey);
      }}
      onMouseEnter={() => onMouseEnter(row, col)}
      style={{
        ...baseStyle,
        position: 'absolute',
        top,
        left,
        width,
        height,
        paddingRight: hasAutoFilterBtn ? 22 : 6,
        overflow: canOverflow ? 'visible' : 'hidden',
        contain: canOverflow ? 'none' : 'layout style paint',
        zIndex: isActive ? 5 : canOverflow ? 3 : isMerged ? 2 : 1,
        fontFamily: showFormulas && formula ? 'Consolas, "Cascadia Mono", monospace' : baseStyle.fontFamily,
        color: showFormulas && formula ? '#047857' : baseStyle.color,
        backgroundColor: isSearchHit
          ? isDarkTheme
            ? 'rgba(234, 179, 8, 0.35)'
            : '#fef08a'
          : isSelected && !isActive
            ? isDarkTheme
              ? 'rgba(56, 189, 248, 0.22)'
              : 'rgba(37, 99, 235, 0.14)'
            : showFormulas && formula
              ? '#ecfdf5'
              : baseStyle.backgroundColor,
        boxShadow: selectionOverlay,
      }}
      title={cellTitle}
    >
      {formula && (
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: 0,
            height: 0,
            borderTop: '5px solid #10b981',
            borderRight: '5px solid transparent',
            pointerEvents: 'none',
          }}
        />
      )}
      <span
        className="ro-excel-cell-text"
        style={
          canOverflow
            ? {
                maxWidth: `${Math.max(width - 10, (overflowMaxWidth ?? width) - 10)}px`,
                textOverflow: 'clip',
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }
            : undefined
        }
      >
        {displayText}
      </span>
      {hasAutoFilterBtn && (() => {
        const isActiveCtrl = Boolean(isFilterActive || sortDir);
        const symbol =
          isFilterActive && sortDir === 'asc'
            ? '⧩▲'
            : isFilterActive && sortDir === 'desc'
              ? '⧩▼'
              : isFilterActive
                ? '⧩'
                : sortDir === 'asc'
                  ? '▲'
                  : sortDir === 'desc'
                    ? '▼'
                    : '▾';
        return (
          <button
            type="button"
            className="ro-excel-filter-btn"
            onClick={(e) => {
              e.stopPropagation();
              onOpenFilter?.(col, e.currentTarget.getBoundingClientRect());
            }}
            title={
              isActiveCtrl
                ? `Active (${isFilterActive ? 'Filtered' : ''}${isFilterActive && sortDir ? ' + ' : ''}${sortDir ? (sortDir === 'asc' ? 'Sorted A→Z' : 'Sorted Z→A') : ''}) — Click to control`
                : 'Sort / Filter'
            }
            style={{
              position: 'absolute',
              right: '2px',
              top: '50%',
              transform: 'translateY(-50%)',
              minWidth: '18px',
              height: '17px',
              padding: '0 3px',
              borderRadius: '3px',
              border: isActiveCtrl ? '1px solid #2563eb' : '1px solid rgba(100, 116, 139, 0.45)',
              backgroundColor: isActiveCtrl ? '#2563eb' : 'rgba(241, 245, 249, 0.92)',
              color: isActiveCtrl ? '#ffffff' : '#334155',
              fontSize: '9px',
              lineHeight: 1,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            {symbol}
          </button>
        );
      })()}
    </div>
  );
});

export const ReadOnlyExcelGrid: React.FC<ReadOnlyExcelGridProps> = ({
  rows,
  totalRowsOverride,
  totalCols,
  rowOffset,
  colOffset,
  merges,
  styles,
  styleRows,
  colWidths,
  rowHeights,
  rowHeightsSparse,
  defaultRowHeight,
  getRow,
  getStyleRow,
  getFormula,
  onVisibleRowRangeChange,
  streamingTick,
  isDarkTheme,
  isNowrap,
  fontScale,
  activeSearchMatch,
  sortState,
  onColumnHeaderClick,
  autoFilter,
  activeFilterCols,
  onOpenColumnFilter,
  drawings = [],
  formulas,
  showFormulas = false,
  onPreviewDrawing,
  onSelectCell,
  onSelectionChange,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<{ row: number; col: number } | null>(null);
  const [focusCell, setFocusCell] = useState<{ row: number; col: number } | null>(null);
  const [extraRanges, setExtraRanges] = useState<CellSelectionRange[]>([]);
  const isDraggingRef = useRef(false);

  // Floating scrollbar row-number HUD
  const [scrollHud, setScrollHud] = useState<{ visible: boolean; ratio: number }>({
    visible: false,
    ratio: 0,
  });
  const scrollHudTimerRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef<number>(0);

  // Ctrl+G Go to Row / Cell floating bar
  const [goToOpen, setGoToOpen] = useState<boolean>(false);
  const [goToValue, setGoToValue] = useState<string>('');
  const goToInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      if (scrollHudTimerRef.current !== null) {
        window.clearTimeout(scrollHudTimerRef.current);
      }
    };
  }, []);

  const rowCount = Math.max(1, totalRowsOverride ?? rows.length);
  const colCount = Math.max(1, totalCols);
  const fallbackRowH = defaultRowHeight ?? Math.max(16, Math.round(24 * fontScale));
  const getRowH = useCallback(
    (r: number) => {
      if (rowHeightsSparse) {
        const h = rowHeightsSparse[r];
        return h && h > 0 ? Math.round(h * fontScale) : fallbackRowH;
      }
      return rowHeights[r] || fallbackRowH;
    },
    [rowHeightsSparse, rowHeights, fontScale, fallbackRowH]
  );

  // Prefix sums for O(1) cell coordinates & merged cell dimensions
  const colOffsets = useMemo(() => {
    const arr = new Float64Array(colCount + 1);
    for (let c = 0; c < colCount; c++) {
      arr[c + 1] = arr[c] + (colWidths[c] || 96);
    }
    return arr;
  }, [colCount, colWidths]);

  const rowOffsets = useMemo(() => {
    const arr = new Float64Array(rowCount + 1);
    for (let r = 0; r < rowCount; r++) {
      arr[r + 1] = arr[r] + getRowH(r);
    }
    return arr;
  }, [rowCount, getRowH]);

  const totalGridWidth = colOffsets[colCount];
  const totalGridHeight = rowOffsets[rowCount];

  // Compute floating image/chart pixel rects (and extend canvas if drawings go beyond last cell)
  const resolvedDrawings = useMemo(() => {
    const defaultColW = 96 * fontScale;
    const defaultRowH = 24 * fontScale;
    const getX = (c: number) =>
      c <= colCount ? colOffsets[c] : totalGridWidth + (c - colCount) * defaultColW;
    const getY = (r: number) =>
      r <= rowCount ? rowOffsets[r] : totalGridHeight + (r - rowCount) * defaultRowH;

    return drawings
      .map((d, idx) => {
        const left = getX(d.fromCol) + (d.fromColOffPx ? d.fromColOffPx * fontScale : 0);
        const top = getY(d.fromRow) + (d.fromRowOffPx ? d.fromRowOffPx * fontScale : 0);
        const right = getX(d.toCol) + (d.toColOffPx ? d.toColOffPx * fontScale : 0);
        const bottom = getY(d.toRow) + (d.toRowOffPx ? d.toRowOffPx * fontScale : 0);
        const rawW = d.widthPx ? d.widthPx * fontScale : right - left;
        const rawH = d.heightPx ? d.heightPx * fontScale : bottom - top;
        const minW = d.kind === 'chart' ? 120 : 8;
        const minH = d.kind === 'chart' ? 80 : 8;
        const width = Math.max(minW, rawW);
        const height = Math.max(minH, rawH);

        let src = d.imageDataUrl || '';
        let title = 'Embedded Image';
        if ((d.kind === 'chart' && d.chart) || (d.kind === 'shape' && d.shape)) {
          const cached = DRAWING_SVG_CACHE.get(d);
          if (cached) {
            src = cached.src;
            title = cached.title;
          } else {
            const safeScale = fontScale > 0.05 ? fontScale : 1;
            const baseW = Math.max(minW, width / safeScale);
            const baseH = Math.max(minH, height / safeScale);
            if (d.kind === 'chart' && d.chart) {
              src = renderChartToImageDataUrl(d.chart, baseW, baseH);
              title = d.chart.title || `Chart (${d.chart.chartType})`;
            } else if (d.kind === 'shape' && d.shape) {
              src = renderShapeToImageDataUrl(d.shape, baseW, baseH, 1, true);
              title = d.shape.text?.trim() || `Shape (${d.shape.prstGeom})`;
            }
            if (src) {
              DRAWING_SVG_CACHE.set(d, { src, title });
            }
          }
        }
        if (!src) return null;
        return {
          key: `drawing-${idx}`,
          left,
          top,
          width,
          height,
          src,
          title,
          kind: d.kind,
          imageFilter: d.imageFilter,
          imageBorder: d.imageBorder,
          shape: d.shape,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [drawings, colCount, rowCount, colOffsets, rowOffsets, totalGridWidth, totalGridHeight, fontScale]);

  const canvasWidth = useMemo(() => {
    let maxW = totalGridWidth;
    for (const d of resolvedDrawings) {
      if (d.left + d.width + 16 > maxW) maxW = d.left + d.width + 16;
    }
    return maxW;
  }, [totalGridWidth, resolvedDrawings]);

  const canvasHeight = useMemo(() => {
    let maxH = totalGridHeight;
    for (const d of resolvedDrawings) {
      if (d.top + d.height + 16 > maxH) maxH = d.top + d.height + 16;
    }
    return maxH;
  }, [totalGridHeight, resolvedDrawings]);

  // Merge lookup maps: anchor map + covered-by-merge skip set
  const { mergeMap, coveredSet } = useMemo(() => {
    const mMap = new Map<string, MergeInfo>();
    const cSet = new Set<string>();
    for (const m of merges) {
      if (m.row >= rowCount || m.col >= colCount) continue;
      mMap.set(`${m.row},${m.col}`, m);
      const endR = Math.min(rowCount - 1, m.row + m.rowspan - 1);
      const endC = Math.min(colCount - 1, m.col + m.colspan - 1);
      for (let r = m.row; r <= endR; r++) {
        for (let c = m.col; c <= endC; c++) {
          if (r !== m.row || c !== m.col) {
            cSet.add(`${r},${c}`);
          }
        }
      }
    }
    return { mergeMap: mMap, coveredSet: cSet };
  }, [merges, rowCount, colCount]);

  // Pre-compute CSS style palette ONCE per sheet (zero per-cell object allocations during scroll!)
  const stylePalette = useMemo<React.CSSProperties[]>(() => {
    const defaultGridBorder = isDarkTheme ? 'rgba(148, 163, 184, 0.16)' : '#e2e8f0';
    const defaultExcelBorder = isDarkTheme ? '#64748b' : '#334155';
    const defaultBg = isDarkTheme ? '#0b1120' : '#ffffff';
    const defaultText = isDarkTheme ? '#e2e8f0' : '#111827';

    const buildCss = (st?: ExcelCellStyle): React.CSSProperties => {
      const css: React.CSSProperties = {
        backgroundColor: st?.bgColor || defaultBg,
        color: st?.fontColor || (st?.bgColor ? '#111827' : defaultText),
        fontFamily: st?.fontFamily
          ? `"${st.fontFamily}", "Malgun Gothic", "Segoe UI", sans-serif`
          : '"Malgun Gothic", "Segoe UI", sans-serif',
        fontSize: `${Math.round(((st?.fontSize ?? 10.5) * 1.333 * fontScale) * 10) / 10}px`,
        fontWeight: st?.bold ? 700 : 400,
        fontStyle: st?.italic ? 'italic' : 'normal',
        textDecoration:
          st?.underline && st?.strike
            ? 'underline line-through'
            : st?.underline
              ? 'underline'
              : st?.strike
                ? 'line-through'
                : 'none',
        justifyContent:
          st?.alignH === 'center'
            ? 'center'
            : st?.alignH === 'right'
              ? 'flex-end'
              : 'flex-start',
        alignItems:
          st?.alignV === 'top'
            ? 'flex-start'
            : st?.alignV === 'bottom'
              ? 'flex-end'
              : 'center',
        whiteSpace: !isNowrap || st?.wrapText ? 'pre-wrap' : 'nowrap',
        borderRight: borderSideToCss(st?.borderRight, defaultExcelBorder) || `1px solid ${defaultGridBorder}`,
        borderBottom: borderSideToCss(st?.borderBottom, defaultExcelBorder) || `1px solid ${defaultGridBorder}`,
        borderTop: borderSideToCss(st?.borderTop, defaultExcelBorder),
        borderLeft: borderSideToCss(st?.borderLeft, defaultExcelBorder),
      };
      return css;
    };

    if (styles.length === 0) {
      return [buildCss(undefined)];
    }
    return styles.map((st) => buildCss(st));
  }, [styles, isDarkTheme, isNowrap, fontScale]);

  // 2D Virtualizers (Rows + Columns)
  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: getRowH,
    overscan: 8,
  });

  const colVirtualizer = useVirtualizer({
    horizontal: true,
    count: colCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => colWidths[i] || 96,
    overscan: 4,
  });

  // Re-measure virtualizers immediately whenever zoom (colWidths/rowHeights) changes
  useEffect(() => {
    rowVirtualizer.measure();
    colVirtualizer.measure();
  }, [getRowH, colWidths, rowVirtualizer, colVirtualizer]);

  // Global Ctrl+G shortcut to open Go to Row / Cell bar
  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        const curRow = (focusCell?.row ?? 0) + 1 + rowOffset;
        setGoToValue(String(curRow));
        setGoToOpen(true);
        window.setTimeout(() => {
          goToInputRef.current?.focus();
          goToInputRef.current?.select();
        }, 20);
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [focusCell, rowOffset]);

  // Scroll to active search match when it changes
  useEffect(() => {
    if (!activeSearchMatch) return;
    rowVirtualizer.scrollToIndex(activeSearchMatch.row, { align: 'center' });
    colVirtualizer.scrollToIndex(activeSearchMatch.col, { align: 'center' });
    setExtraRanges([]);
    setAnchor(activeSearchMatch);
    setFocusCell(activeSearchMatch);
    onSelectCell?.(activeSearchMatch);
  }, [activeSearchMatch]);

  // Normalized active selection rect
  const selectionRect = useMemo<CellSelectionRange | null>(() => {
    if (!anchor || !focusCell) return null;
    return {
      min: {
        row: Math.min(anchor.row, focusCell.row),
        col: Math.min(anchor.col, focusCell.col),
      },
      max: {
        row: Math.max(anchor.row, focusCell.row),
        col: Math.max(anchor.col, focusCell.col),
      },
    };
  }, [anchor, focusCell]);

  const allRanges = useMemo<CellSelectionRange[]>(() => {
    return selectionRect ? [...extraRanges, selectionRect] : extraRanges;
  }, [extraRanges, selectionRect]);

  useEffect(() => {
    onSelectionChange?.(allRanges);
  }, [allRanges, onSelectionChange]);

  useEffect(() => {
    const onMouseUp = () => {
      isDraggingRef.current = false;
    };
    window.addEventListener('mouseup', onMouseUp);
    return () => window.removeEventListener('mouseup', onMouseUp);
  }, []);

  const handleCellMouseDown = useCallback(
    (row: number, col: number, shiftKey: boolean, ctrlKey: boolean) => {
      if (ctrlKey) {
        if (selectionRect) {
          setExtraRanges((prev) => [...prev, selectionRect]);
        }
        setAnchor({ row, col });
        setFocusCell({ row, col });
        isDraggingRef.current = true;
      } else if (shiftKey && anchor) {
        setFocusCell({ row, col });
      } else {
        setExtraRanges([]);
        setAnchor({ row, col });
        setFocusCell({ row, col });
        isDraggingRef.current = true;
      }
      onSelectCell?.({ row, col });
    },
    [anchor, selectionRect, onSelectCell]
  );

  const handleCellMouseEnter = useCallback((row: number, col: number) => {
    if (isDraggingRef.current) {
      setFocusCell({ row, col });
    }
  }, []);

  // Keyboard navigation + Ctrl+C (TSV + HTML table with merged cells)
  const handleKeyDown = useCallback(
    async (e: React.KeyboardEvent<HTMLDivElement>) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        if (!selectionRect) return;
        e.preventDefault();
        const rowsToCopy: number[] = [];
        const colsToCopy: number[] = [];
        for (let r = selectionRect.min.row; r <= selectionRect.max.row; r++) rowsToCopy.push(r);
        for (let c = selectionRect.min.col; c <= selectionRect.max.col; c++) colsToCopy.push(c);
        const clip = generateClipboardData(
          rows,
          rowsToCopy,
          colsToCopy,
          merges,
          (r, c) => (getRow ? getRow(r) : rows[r])?.[c] ?? ''
        );
        try {
          if (navigator.clipboard && 'write' in navigator.clipboard && typeof ClipboardItem !== 'undefined') {
            await navigator.clipboard.write([
              new ClipboardItem({
                'text/html': new Blob([clip.html], { type: 'text/html' }),
                'text/plain': new Blob([clip.text], { type: 'text/plain' }),
              }),
            ]);
            return;
          }
        } catch {}
        try {
          await navigator.clipboard.writeText(clip.text);
        } catch {}
        return;
      }

      if (!focusCell) return;
      let { row, col } = focusCell;
      let moved = false;
      if (e.key === 'ArrowDown') {
        row = Math.min(rowCount - 1, row + 1);
        moved = true;
      } else if (e.key === 'ArrowUp') {
        row = Math.max(0, row - 1);
        moved = true;
      } else if (e.key === 'ArrowRight' || (e.key === 'Tab' && !e.shiftKey)) {
        col = Math.min(colCount - 1, col + 1);
        moved = true;
      } else if (e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey)) {
        col = Math.max(0, col - 1);
        moved = true;
      }

      if (moved) {
        e.preventDefault();
        if (!e.shiftKey) {
          setExtraRanges([]);
          setAnchor({ row, col });
        }
        setFocusCell({ row, col });
        onSelectCell?.({ row, col });
        rowVirtualizer.scrollToIndex(row, { align: 'auto' });
        colVirtualizer.scrollToIndex(col, { align: 'auto' });
      }
    },
    [selectionRect, focusCell, rows, merges, rowCount, colCount, onSelectCell, rowVirtualizer, colVirtualizer]
  );

  const virtualRows = rowVirtualizer.getVirtualItems();
  const virtualCols = colVirtualizer.getVirtualItems();

  const visRowStart = virtualRows.length > 0 ? virtualRows[0].index : 0;
  const visRowEnd = virtualRows.length > 0 ? virtualRows[virtualRows.length - 1].index : 0;
  const visColStart = virtualCols.length > 0 ? virtualCols[0].index : 0;
  const visColEnd = virtualCols.length > 0 ? virtualCols[virtualCols.length - 1].index : 0;

  // Notify parent of visible row range for Rust streaming page fetches
  useEffect(() => {
    onVisibleRowRangeChange?.(visRowStart, visRowEnd);
  }, [visRowStart, visRowEnd, onVisibleRowRangeChange, streamingTick]);

  const handleGridScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (Math.abs(el.scrollTop - lastScrollTopRef.current) >= 1) {
      lastScrollTopRef.current = el.scrollTop;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const ratio = maxScroll > 0 ? Math.max(0, Math.min(1, el.scrollTop / maxScroll)) : 0;
      setScrollHud({ visible: true, ratio });
      if (scrollHudTimerRef.current !== null) {
        window.clearTimeout(scrollHudTimerRef.current);
      }
      scrollHudTimerRef.current = window.setTimeout(() => {
        setScrollHud((prev) => ({ ...prev, visible: false }));
        scrollHudTimerRef.current = null;
      }, 900);
    }
  }, []);

  const handleGoToSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const raw = goToValue.trim().toUpperCase();
      if (!raw) {
        setGoToOpen(false);
        return;
      }
      // Supports "C150000" or plain "150000"
      const m = raw.match(/^([A-Z]+)?(\d+)$/);
      if (m) {
        let targetCol = focusCell?.col ?? 0;
        if (m[1]) {
          let colNum = 0;
          for (let i = 0; i < m[1].length; i++) {
            colNum = colNum * 26 + (m[1].charCodeAt(i) - 64);
          }
          targetCol = Math.max(0, Math.min(colCount - 1, colNum - 1 - colOffset));
        }
        const parsedRow = parseInt(m[2], 10);
        if (!Number.isNaN(parsedRow) && parsedRow >= 1) {
          const targetRow = Math.max(0, Math.min(rowCount - 1, parsedRow - 1 - rowOffset));
          rowVirtualizer.scrollToIndex(targetRow, { align: 'center' });
          colVirtualizer.scrollToIndex(targetCol, { align: 'center' });
          setExtraRanges([]);
          setAnchor({ row: targetRow, col: targetCol });
          setFocusCell({ row: targetRow, col: targetCol });
          onSelectCell?.({ row: targetRow, col: targetCol });
        }
      }
      setGoToOpen(false);
    },
    [goToValue, focusCell, colCount, colOffset, rowCount, rowOffset, rowVirtualizer, colVirtualizer, onSelectCell]
  );

  // Include any merged cell whose anchor is above/left of viewport but whose span intersects viewport
  const extraVisibleMerges = useMemo(() => {
    const extras: MergeInfo[] = [];
    for (const m of merges) {
      if (m.row >= rowCount || m.col >= colCount) continue;
      const mEndR = m.row + m.rowspan - 1;
      const mEndC = m.col + m.colspan - 1;
      const intersects =
        mEndR >= visRowStart && m.row <= visRowEnd && mEndC >= visColStart && m.col <= visColEnd;
      const anchorInViewport =
        m.row >= visRowStart && m.row <= visRowEnd && m.col >= visColStart && m.col <= visColEnd;
      if (intersects && !anchorInViewport) {
        extras.push(m);
      }
    }
    return extras;
  }, [merges, rowCount, colCount, visRowStart, visRowEnd, visColStart, visColEnd]);

  const headerBg = isDarkTheme ? '#1e293b' : '#f1f5f9';
  const headerBorder = isDarkTheme ? 'rgba(148, 163, 184, 0.22)' : '#cbd5e1';
  const headerText = isDarkTheme ? '#94a3b8' : '#475569';

  const renderCell = (r: number, c: number, merge?: MergeInfo) => {
    const rowspan = merge ? Math.min(merge.rowspan, rowCount - r) : 1;
    const colspan = merge ? Math.min(merge.colspan, colCount - c) : 1;
    const top = rowOffsets[r];
    const left = colOffsets[c];
    const width = colOffsets[c + colspan] - left;
    const height = rowOffsets[r + rowspan] - top;

    const rowArr = getRow ? getRow(r) : rows[r];
    const styleArr = getStyleRow ? getStyleRow(r) : styleRows[r];
    const styleIdx = styleArr?.[c] ?? 0;
    const baseStyle = stylePalette[styleIdx] || stylePalette[0];
    const text = rowArr?.[c] ?? '';

    const isSelected = allRanges.some(
      (rng) =>
        r >= rng.min.row &&
        r <= rng.max.row &&
        c >= rng.min.col &&
        c <= rng.max.col
    );
    const isActive = Boolean(focusCell && focusCell.row === r && focusCell.col === c);
    const isSearchHit = Boolean(activeSearchMatch && activeSearchMatch.row === r && activeSearchMatch.col === c);
    const hasAutoFilterBtn = Boolean(
      autoFilter &&
        r === autoFilter.startRow &&
        c >= autoFilter.startCol &&
        c <= autoFilter.endCol
    );
    const isFilterActive = hasAutoFilterBtn && Boolean(activeFilterCols?.has(c));
    const cellSortDir = hasAutoFilterBtn && sortState && sortState.col === c ? sortState.dir : null;

    // Excel-style text overflow (spill) into adjacent empty cells when Wrap Text is off
    let overflowMaxWidth: number | undefined;
    if (text.length > 0 && !merge && !hasAutoFilterBtn && baseStyle.whiteSpace === 'nowrap') {
      const isCellEmpty = (colIdx: number) => {
        if (colIdx < 0 || colIdx >= colCount) return false;
        const v = rowArr?.[colIdx];
        if (v && v.length > 0) return false;
        const k = `${r},${colIdx}`;
        if (coveredSet.has(k) || mergeMap.has(k)) return false;
        return true;
      };
      const align = baseStyle.justifyContent;
      const maxSpanCols = 24;
      if (align === 'flex-end') {
        let extraLeft = 0;
        for (let nc = c - 1; nc >= Math.max(0, c - maxSpanCols); nc--) {
          if (!isCellEmpty(nc)) break;
          extraLeft += colOffsets[nc + 1] - colOffsets[nc];
        }
        if (extraLeft > 0) overflowMaxWidth = width + extraLeft;
      } else if (align === 'center') {
        let extraLeft = 0;
        for (let nc = c - 1; nc >= Math.max(0, c - maxSpanCols); nc--) {
          if (!isCellEmpty(nc)) break;
          extraLeft += colOffsets[nc + 1] - colOffsets[nc];
        }
        let extraRight = 0;
        for (let nc = c + 1; nc <= Math.min(colCount - 1, c + maxSpanCols); nc++) {
          if (!isCellEmpty(nc)) break;
          extraRight += colOffsets[nc + 1] - colOffsets[nc];
        }
        const sym = Math.min(extraLeft, extraRight) * 2;
        if (sym > 0) overflowMaxWidth = width + sym;
      } else {
        let extraRight = 0;
        for (let nc = c + 1; nc <= Math.min(colCount - 1, c + maxSpanCols); nc++) {
          if (!isCellEmpty(nc)) break;
          extraRight += colOffsets[nc + 1] - colOffsets[nc];
        }
        if (extraRight > 0) overflowMaxWidth = width + extraRight;
      }
    }

    const cellFormula = getFormula ? getFormula(r, c) : formulas?.[`${r},${c}`];

    return (
      <GridCellItem
        key={`${r},${c}`}
        row={r}
        col={c}
        top={top}
        left={left}
        width={width}
        height={height}
        text={text}
        baseStyle={baseStyle}
        isSelected={isSelected}
        isActive={isActive}
        isSearchHit={isSearchHit}
        isMerged={Boolean(merge)}
        isDarkTheme={isDarkTheme}
        overflowMaxWidth={overflowMaxWidth}
        formula={cellFormula}
        showFormulas={showFormulas}
        hasAutoFilterBtn={hasAutoFilterBtn}
        isFilterActive={isFilterActive}
        sortDir={cellSortDir}
        onOpenFilter={onOpenColumnFilter}
        onMouseDown={handleCellMouseDown}
        onMouseEnter={handleCellMouseEnter}
      />
    );
  };

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden' }}>
    <div
      ref={scrollRef}
      className="ro-excel-scroll"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onScroll={handleGridScroll}
    >
      <div
        style={{
          position: 'relative',
          width: canvasWidth + ROW_HEADER_WIDTH,
          height: canvasHeight + COL_HEADER_HEIGHT,
        }}
      >
        {/* Top-Left Corner Header */}
        <div
          style={{
            position: 'sticky',
            top: 0,
            left: 0,
            width: ROW_HEADER_WIDTH,
            height: COL_HEADER_HEIGHT,
            zIndex: 30,
            backgroundColor: headerBg,
            borderRight: `1px solid ${headerBorder}`,
            borderBottom: `1px solid ${headerBorder}`,
            boxSizing: 'border-box',
          }}
        />

        {/* Sticky Column Headers (A, B, C...) — Click to Sort like Excel */}
        <div
          style={{
            position: 'sticky',
            top: 0,
            marginTop: -COL_HEADER_HEIGHT,
            marginLeft: ROW_HEADER_WIDTH,
            width: totalGridWidth,
            height: COL_HEADER_HEIGHT,
            zIndex: 20,
          }}
        >
          {virtualCols.map((vc) => {
            const c = vc.index;
            const isColSelected = allRanges.some(
              (rng) => c >= rng.min.col && c <= rng.max.col
            );
            const isSorted = sortState && sortState.col === c;
            return (
              <div
                key={c}
                onClick={() => onColumnHeaderClick?.(c)}
                title={`Click to sort column ${colIndexToLetter(c + colOffset)} (Asc → Desc → Original)`}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: colOffsets[c],
                  width: colOffsets[c + 1] - colOffsets[c],
                  height: COL_HEADER_HEIGHT,
                  backgroundColor: isSorted
                    ? isDarkTheme
                      ? 'rgba(37, 99, 235, 0.35)'
                      : '#dbeafe'
                    : isColSelected
                      ? isDarkTheme
                        ? 'rgba(56, 189, 248, 0.25)'
                        : '#e0f2fe'
                      : headerBg,
                  color: isSorted
                    ? '#1d4ed8'
                    : isColSelected
                      ? (isDarkTheme ? '#38bdf8' : '#1d4ed8')
                      : headerText,
                  borderRight: `1px solid ${headerBorder}`,
                  borderBottom: `1px solid ${headerBorder}`,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '4px',
                  fontSize: '11.5px',
                  fontWeight: 700,
                  fontFamily: 'Consolas, "Cascadia Mono", monospace',
                  boxSizing: 'border-box',
                  userSelect: 'none',
                  cursor: onColumnHeaderClick ? 'pointer' : 'default',
                }}
              >
                <span>{colIndexToLetter(c + colOffset)}</span>
                {isSorted && (
                  <span style={{ fontSize: '9px', lineHeight: 1 }}>
                    {sortState.dir === 'asc' ? '▲' : '▼'}
                  </span>
                )}
              </div>
            );
          })}
        </div>

        {/* Sticky Row Numbers (1, 2, 3...) */}
        <div
          style={{
            position: 'sticky',
            left: 0,
            width: ROW_HEADER_WIDTH,
            height: totalGridHeight,
            zIndex: 20,
            pointerEvents: 'none',
          }}
        >
          {virtualRows.map((vr) => {
            const r = vr.index;
            const isRowSelected = allRanges.some(
              (rng) => r >= rng.min.row && r <= rng.max.row
            );
            return (
              <div
                key={r}
                style={{
                  position: 'absolute',
                  top: rowOffsets[r],
                  left: 0,
                  width: ROW_HEADER_WIDTH,
                  height: rowOffsets[r + 1] - rowOffsets[r],
                  backgroundColor: isRowSelected
                    ? isDarkTheme
                      ? 'rgba(56, 189, 248, 0.25)'
                      : '#dbeafe'
                    : headerBg,
                  color: isRowSelected ? (isDarkTheme ? '#38bdf8' : '#1d4ed8') : headerText,
                  borderRight: `1px solid ${headerBorder}`,
                  borderBottom: `1px solid ${headerBorder}`,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '11.5px',
                  fontWeight: 600,
                  fontFamily: 'Consolas, "Cascadia Mono", monospace',
                  boxSizing: 'border-box',
                  userSelect: 'none',
                }}
              >
                {r + 1 + rowOffset}
              </div>
            );
          })}
        </div>

        {/* Virtualized Data Cells Layer */}
        <div
          style={{
            position: 'absolute',
            top: COL_HEADER_HEIGHT,
            left: ROW_HEADER_WIDTH,
            width: totalGridWidth,
            height: totalGridHeight,
          }}
        >
          {extraVisibleMerges.map((m) => renderCell(m.row, m.col, m))}
          {virtualRows.map((vr) => {
            const r = vr.index;
            return virtualCols.map((vc) => {
              const c = vc.index;
              const key = `${r},${c}`;
              if (coveredSet.has(key)) return null;
              const merge = mergeMap.get(key);
              return renderCell(r, c, merge);
            });
          })}

          {/* Floating Embedded Images, Charts & Shape Objects (exact XML z-order) */}
          {resolvedDrawings.map((d) => {
            if (d.kind === 'shape' && d.shape) {
              const renderRichTextBox = (
                sh: ExcelShapeInfo,
                boxStyle: React.CSSProperties,
                keyPrefix: string
              ) => {
                const hasParagraphs = Boolean(sh.paragraphs && sh.paragraphs.length > 0);
                if (!hasParagraphs && (!sh.text || !sh.text.trim())) return null;
                const defaultFill = sh.noFill ? 'none' : sh.fillColor || '#4472C4';
                const isDarkHex = (hex: string) => {
                  const h = hex.replace('#', '');
                  if (h.length !== 6) return false;
                  const r = parseInt(h.slice(0, 2), 16);
                  const g = parseInt(h.slice(2, 4), 16);
                  const b = parseInt(h.slice(4, 6), 16);
                  return r * 0.299 + g * 0.587 + b * 0.114 < 128;
                };
                const fallbackTextColor =
                  sh.textColor ||
                  (defaultFill !== 'none' && isDarkHex(defaultFill) ? '#ffffff' : '#111827');
                const justifyContent =
                  sh.alignV === 'bottom'
                    ? 'flex-end'
                    : sh.alignV === 'center'
                      ? 'center'
                      : 'flex-start';
                const defaultAlignH =
                  (sh.alignH as 'left' | 'center' | 'right' | undefined) || 'left';
                const baseFontPx = Math.max(
                  6,
                  Math.min(240, (sh.fontSize ?? 11) * 1.333 * fontScale)
                );

                return (
                  <div
                    key={keyPrefix}
                    style={{
                      ...boxStyle,
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent,
                      padding: `${Math.max(2, 4 * fontScale)}px ${Math.max(3, 7 * fontScale)}px`,
                      boxSizing: 'border-box',
                      overflow: 'hidden',
                      fontFamily: 'Calibri, "Malgun Gothic", "Segoe UI", "Segoe UI Symbol", sans-serif',
                      fontSize: `${baseFontPx}px`,
                      lineHeight: 1.3,
                      color: fallbackTextColor,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {hasParagraphs
                      ? sh.paragraphs!.map((para, pIdx) => (
                          <div
                            key={`${keyPrefix}-p-${pIdx}`}
                            style={{
                              textAlign:
                                (para.alignH as 'left' | 'center' | 'right' | undefined) ||
                                defaultAlignH,
                              minHeight: para.runs.length === 0 ? '0.9em' : undefined,
                            }}
                          >
                            {para.runs.map((run, rIdx) => {
                              const deco =
                                run.underline && run.strike
                                  ? 'underline line-through'
                                  : run.underline
                                    ? 'underline'
                                    : run.strike
                                      ? 'line-through'
                                      : undefined;
                              return (
                                <span
                                  key={`${keyPrefix}-r-${pIdx}-${rIdx}`}
                                  style={{
                                    color: run.color || fallbackTextColor,
                                    fontFamily: run.fontFamily
                                      ? `"${run.fontFamily}", "Malgun Gothic", "Segoe UI Symbol", sans-serif`
                                      : undefined,
                                    fontWeight:
                                      run.bold !== undefined && run.bold !== null
                                        ? run.bold
                                          ? 700
                                          : 400
                                        : sh.bold
                                          ? 700
                                          : 400,
                                    fontStyle: run.italic ? 'italic' : 'normal',
                                    textDecoration: deco,
                                    fontSize: run.fontSize
                                      ? `${Math.max(6, Math.min(240, run.fontSize * 1.333 * fontScale))}px`
                                      : undefined,
                                  }}
                                >
                                  {run.text}
                                </span>
                              );
                            })}
                          </div>
                        ))
                      : sh.text}
                  </div>
                );
              };

              return (
                <div
                  key={d.key}
                  style={{
                    position: 'absolute',
                    left: d.left,
                    top: d.top,
                    width: d.width,
                    height: d.height,
                    zIndex: 10,
                    pointerEvents: 'none',
                    overflow: 'visible',
                  }}
                >
                  <img
                    src={d.src}
                    alt={d.title}
                    draggable={false}
                    style={{
                      position: 'absolute',
                      inset: 0,
                      width: '100%',
                      height: '100%',
                      objectFit: 'fill',
                      display: 'block',
                    }}
                  />
                  {d.shape.shapeKind === 'group' && d.shape.children
                    ? d.shape.children.map((child, cIdx) =>
                        renderRichTextBox(
                          child,
                          {
                            position: 'absolute',
                            left: `${(child.relX ?? 0) * 100}%`,
                            top: `${(child.relY ?? 0) * 100}%`,
                            width: `${(child.relW ?? 1) * 100}%`,
                            height: `${(child.relH ?? 1) * 100}%`,
                          },
                          `${d.key}-c-${cIdx}`
                        )
                      )
                    : renderRichTextBox(
                        d.shape,
                        { position: 'absolute', inset: 0 },
                        `${d.key}-txt`
                      )}
                </div>
              );
            }

            if (d.kind === 'image') {
              return (
                <div
                  key={d.key}
                  onClick={() => onPreviewDrawing?.(d.src, d.title)}
                  title={`${d.title} (Click to enlarge)`}
                  style={{
                    position: 'absolute',
                    left: d.left,
                    top: d.top,
                    width: d.width,
                    height: d.height,
                    zIndex: 10,
                    backgroundColor: 'transparent',
                    border: d.imageBorder || undefined,
                    boxSizing: 'border-box',
                    overflow: 'hidden',
                    cursor: 'zoom-in',
                  }}
                >
                  <img
                    src={d.src}
                    alt={d.title}
                    draggable={false}
                    style={{
                      width: '100%',
                      height: '100%',
                      objectFit: 'fill',
                      display: 'block',
                      filter: d.imageFilter || undefined,
                    }}
                  />
                </div>
              );
            }

            return (
              <div
                key={d.key}
                onClick={() => onPreviewDrawing?.(d.src, d.title)}
                title={`${d.title} (Click to enlarge)`}
                style={{
                  position: 'absolute',
                  left: d.left,
                  top: d.top,
                  width: d.width,
                  height: d.height,
                  zIndex: 10,
                  backgroundColor: '#ffffff',
                  borderRadius: '6px',
                  boxShadow: '0 4px 14px rgba(15, 23, 42, 0.16)',
                  overflow: 'hidden',
                  cursor: 'zoom-in',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <img
                  src={d.src}
                  alt={d.title}
                  draggable={false}
                  style={{
                    width: '100%',
                    height: '100%',
                    objectFit: 'fill',
                    display: 'block',
                  }}
                />
              </div>
            );
          })}
        </div>
      </div>

      {/* Floating Scrollbar Row-Number Indicator HUD */}
      <div
        className={`ro-excel-scroll-hud ${scrollHud.visible ? 'visible' : ''}`}
        style={{
          top: `calc(${COL_HEADER_HEIGHT + 8}px + ${scrollHud.ratio} * (100% - ${COL_HEADER_HEIGHT + 44}px))`,
        }}
      >
        <span className="ro-excel-scroll-hud-label">Row</span>
        <strong className="ro-excel-scroll-hud-num">
          {(visRowStart + 1 + rowOffset).toLocaleString()}
        </strong>
        <span className="ro-excel-scroll-hud-sep">/</span>
        <span className="ro-excel-scroll-hud-total">
          {(rowCount + rowOffset).toLocaleString()}
        </span>
        <span className="ro-excel-scroll-hud-pct">
          {Math.round(scrollHud.ratio * 100)}%
        </span>
      </div>

      {/* Ctrl+G Go to Row / Cell Bar */}
      {goToOpen && (
        <form className="ro-excel-goto-bar" onSubmit={handleGoToSubmit}>
          <span>Go to (e.g. 150000 or C500):</span>
          <input
            ref={goToInputRef}
            type="text"
            value={goToValue}
            onChange={(e) => setGoToValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setGoToOpen(false);
            }}
            className="ro-excel-goto-input"
          />
          <button type="submit" className="ro-excel-goto-submit">
            Jump
          </button>
          <button
            type="button"
            className="ro-excel-goto-cancel"
            onClick={() => setGoToOpen(false)}
          >
            ×
          </button>
        </form>
      )}
    </div>
    </div>
  );
};

export default ReadOnlyExcelGrid;
