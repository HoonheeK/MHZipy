import React, { useState, useRef, useEffect, useCallback, useMemo, memo, forwardRef, useImperativeHandle } from "react";
import { flushSync } from 'react-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { generateClipboardData } from "./clipboardUtils";

// DataGrid 컴포넌트 정의
export type GridCell = string | React.ReactNode | { name: string | React.ReactNode;[key: string]: any };
export type GridData = GridCell[][];

// 병합 정보 타입 추가
export type MergeInfo = {
  row: number;
  col: number;
  rowspan: number;
  colspan: number;
};

// 정렬 타입
export type AlignType = "left" | "center" | "right";
export type VAlignType = "top" | "middle" | "bottom";
export type AlignConfig = {
  all?: AlignType;
  cols?: { [colIdx: number]: AlignType };
  rows?: { [rowIdx: number]: AlignType };
  cells?: { [key: string]: AlignType }; // "row,col": AlignType
  // vertical align 추가
  vAll?: VAlignType;
  vCols?: { [colIdx: number]: VAlignType };
  vRows?: { [rowIdx: number]: VAlignType };
  vCells?: { [key: string]: VAlignType }; // "row,col": VAlignType
};

export interface CellInputConfig {
  type: string; // 'text', 'select', 'checkbox', 'datetime-local', etc.
  options?: string[];
}

// DataGridProps에 merges 추가
export interface DataGridProps {
  data: GridData;
  onChange?: (data: GridData, changedCell?: { row: number; col: number }) => void; // 수정!
  readOnly?: boolean;
  merges?: MergeInfo[];
  align?: AlignConfig;
  cellBgColor?: (row: number, col: number) => string | undefined;
  name?: string; // 컴포넌트 이름
  selectedSearch?: { row: number; col: number };
  onSelect?: (row: number, col: number) => void;
  cellFontSize?: number;
  onCellContextMenu?: (
    event: React.MouseEvent<HTMLTableCellElement>,
    context: {
      row: number;
      col: number;
      selectionRect: { top: number; bottom: number; left: number; right: number; } | null;
      multiSelections?: { row: number; col: number }[];
    }
  ) => void;
  onCellClick?: (row: number, col: number, e: React.MouseEvent<HTMLTableCellElement>) => void;
  onKeyDown?: (e: KeyboardEvent, context: {
    selected: { row: number; col: number } | null;
    editing: { row: number; col: number } | null;
    selectionRect: { top: number; bottom: number; left: number; right: number; } | null;
    multiSelections?: { row: number; col: number }[];
  }) => void;
  cellInputConfig?: CellInputConfig;
  cellTooltip?: (row: number, col: number) => string | undefined;
  rowStyles?: React.CSSProperties[];
  stickyTopRows?: number;
  topOffset?: number;
  isCellEditable?: (row: number, col: number) => boolean;
  onSelectionChange?: (
    selection: { min: { row: number; col: number }; max: { row: number; col: number } } | null,
    multiSelections?: { row: number; col: number }[]
  ) => void;
  cellStyle?: (row: number, col: number) => React.CSSProperties | undefined;
  isNowrap?: boolean;
  hiddenCols?: number[];
  hiddenRows?: number[];
  frozenCols?: number;
  colWidths?: number[];
  onItemAdd?: (selectionRect: { top: number; bottom: number; left: number; right: number; } | null) => void;
  onItemAddChild?: (selectionRect: { top: number; bottom: number; left: number; right: number; } | null) => void;
  // Virtualization Props
  scrollElement?: HTMLElement | null;
  virtualized?: boolean;
  totalRows?: number;
  totalCols?: number;
  getCellContent?: (row: number, col: number) => GridCell;
  renderRowHeader?: (row: number) => React.ReactNode;
  frozenLeftOffset?: number; // Extra left offset for frozen columns (e.g. row handle column width)
  isActive?: boolean;
  minSelectableRow?: number;
  minSelectableCol?: number;
  hasExternalHeaders?: boolean;
  isExternalHeadersSelected?: boolean;
  onExternalHeadersSelectionChange?: (selected: boolean) => void;
  onPasteHeaders?: (headers: string[]) => void;
  renderCellEditor?: (
    row: number,
    col: number,
    initialValue: string,
    onComplete: (nextNav?: 'tab' | 'shift-tab') => void
  ) => React.ReactNode;
  isLoading?: boolean;
  loadingMessage?: string;
}

export interface DataGridHandle {
  selectAll: (includeExternalHeaders?: boolean) => void;
  getSelectionRect: () => { top: number; bottom: number; left: number; right: number } | null;
  setSelectionRect: (rect: { top: number; bottom: number; left: number; right: number } | null) => void;
  setSelected: (cell: { row: number; col: number } | null) => void;
}


function parseTsv(text: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentVal = "";
  let insideQuote = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const nextChar = text[i + 1];

    if (insideQuote) {
      if (char === '"') {
        if (nextChar === '"') {
          currentVal += '"';
          i++;
        } else {
          insideQuote = false;
        }
      } else {
        if (char === '\u000b') {
          currentVal += '\n';
        } else {
          currentVal += char;
        }
      }
    } else {
      if (char === '"') {
        insideQuote = true;
      } else if (char === '\t') {
        currentRow.push(currentVal);
        currentVal = "";
      } else if (char === '\n' || char === '\r') {
        currentRow.push(currentVal);
        rows.push(currentRow);
        currentRow = [];
        currentVal = "";
        if (char === '\r' && nextChar === '\n') {
          i++;
        }
      } else {
        if (char === '\u000b') {
          currentVal += '\n';
        } else {
          currentVal += char;
        }
      }
    }
  }
  if (currentVal || currentRow.length > 0) {
    currentRow.push(currentVal);
    rows.push(currentRow);
  }
  // Remove trailing empty row if it exists (common in clipboard data ending with newline)
  if (rows.length > 0) {
    const lastRow = rows[rows.length - 1];
    if (lastRow.length === 1 && lastRow[0] === "") {
      rows.pop();
    }
  }
  return rows;
}

// --- [Optimization] Memoized Cell Component ---
interface GridCellCompProps {
  rowIdx: number;
  colIdx: number;
  cell: GridCell;
  isSelected: boolean;
  isEditing: boolean;
  isReadOnly: boolean;
  alignType: AlignType;
  vAlignType: VAlignType;
  bgColor?: string;
  tooltip?: string;
  isHidden: boolean;
  isNowrap: boolean;
  cellFontSize?: number;
  stickyTop?: number;
  stickyLeft?: number;
  zIndex: number;
  shadows: string[];
  customStyle?: React.CSSProperties;
  merge?: { rowspan: number; colspan: number };
  // Edit props
  cellInputConfig?: CellInputConfig;
  editValue: string;
  shouldSelectOnFocus: boolean;
  // Handlers (Stable)
  onDoubleClick: (r: number, c: number) => void;
  onMouseDown: (e: React.MouseEvent<HTMLTableCellElement>, r: number, c: number) => void;
  onMouseOver: (r: number, c: number) => void;
  onContextMenu: (e: React.MouseEvent<HTMLTableCellElement>, r: number, c: number) => void;
  onClick: (r: number, c: number, e: React.MouseEvent<HTMLTableCellElement>) => void;
  onInputChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => void;
  onInputBlur: (save?: boolean, nextNav?: 'tab' | 'shift-tab') => void;
  onInputKeyDown: (e: React.KeyboardEvent<HTMLInputElement | HTMLSelectElement>) => void;
  renderCellEditor?: (
    row: number,
    col: number,
    initialValue: string,
    onComplete: (nextNav?: 'tab' | 'shift-tab') => void
  ) => React.ReactNode;
}

const GridCellComp = memo(({
  rowIdx, colIdx, cell, isSelected, isEditing, isReadOnly, alignType, vAlignType, bgColor, tooltip,
  isHidden, isNowrap, cellFontSize, stickyTop, stickyLeft, zIndex, shadows, customStyle, merge,
  cellInputConfig, editValue, shouldSelectOnFocus,
  onDoubleClick, onMouseDown, onMouseOver, onContextMenu, onClick,
  onInputChange, onInputBlur, onInputKeyDown,
  renderCellEditor
}: GridCellCompProps) => {
  // Render logic moved from DataGrid
  return (
    <td
      data-row={rowIdx}
      data-col={colIdx}
      data-align={alignType}
      data-valign={vAlignType}
      className={`border px-1 py-1 cursor-pointer relative ${isSelected ? "focus-within:shadow-none" : ""} ${isEditing ? "is-editing" : ""}`}
      style={{
        padding: 0,
        height: isNowrap ? "inherit" : "100%",
        position: (stickyTop !== undefined || stickyLeft !== undefined) ? "sticky" : "relative",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: isNowrap ? "nowrap" : "pre-wrap",
        lineHeight: 1.2,
        wordBreak: "break-all",
        borderWidth: 0,
        borderRightWidth: isHidden ? 0 : "1px",
        borderBottomWidth: "1px",
        borderStyle: "solid",
        borderColor: "#d1d5db",
        textAlign: alignType,
        background: bgColor,
        minWidth: isHidden ? 0 : "10px",
        width: isHidden ? 0 : undefined,
        display: isHidden ? "none" : undefined,
        minHeight: "16px",
        fontSize: cellFontSize ? `${cellFontSize}px` : undefined,
        verticalAlign: vAlignType,
        userSelect: "none",
        zIndex: zIndex,
        top: stickyTop,
        left: stickyLeft,
        ...customStyle,
        boxShadow: customStyle?.boxShadow && shadows.length > 0 ? `${shadows.join(", ")}, ${customStyle.boxShadow}` : (customStyle?.boxShadow || (shadows.length > 0 ? shadows.join(", ") : undefined)),
      }}
      rowSpan={merge ? merge.rowspan : 1}
      colSpan={merge ? merge.colspan : 1}
      onDoubleClick={() => onDoubleClick(rowIdx, colIdx)}
      onMouseDown={e => onMouseDown(e, rowIdx, colIdx)}
      onMouseOver={() => onMouseOver(rowIdx, colIdx)}
      onContextMenu={e => onContextMenu(e, rowIdx, colIdx)}
      onClick={(e) => onClick(rowIdx, colIdx, e)}
      title={tooltip}
    >
      {!isHidden && (isEditing ? (
        (renderCellEditor && renderCellEditor(rowIdx, colIdx, editValue, (nextNav?: 'tab' | 'shift-tab') => onInputBlur(false, nextNav))) ||
        (React.isValidElement(cell) && typeof cell.type !== 'string' && !(cell.props as any).useDefaultEditor) ||
          (typeof cell === 'object' && cell !== null && 'name' in cell && React.isValidElement((cell as any).name) && typeof (cell as any).name.type !== 'string' && !((cell as any).name.props as any).useDefaultEditor) ? (
          React.cloneElement((React.isValidElement(cell) ? cell : (cell as any).name) as React.ReactElement, {
            isEditing: true,
            onEditComplete: (nextNav?: 'tab' | 'shift-tab') => onInputBlur(false, nextNav),
            value: editValue, // 초기값(타이핑한 글자)을 커스텀 에디터에 전달
            shouldSelectOnFocus: shouldSelectOnFocus
          } as any)
        ) :
          cellInputConfig?.type === 'select' ? (
            <select
              className="w-full px-1 py-1 outline-none border-none bg-transparent absolute left-0 top-0 h-full"
              value={editValue}
              onChange={(e) => {
                onInputChange(e);
                // 즉시 값 확정을 위해 blur 이벤트 발생.
                // 상태 업데이트가 비동기이므로 e.target.value를 통해 최신값을 바로 전달하거나,
                // stateRef.current.editValue를 사용하기 위해 flushSync를 쓰는 것이 좋지만,
                // 여기서는 handleInputChange 내에서 setState를 호출한 직후이므로,
                // 다음 렌더링에 반영된 editValue를 handleInputBlur가 읽게 됩니다 (의존성 배열이 없으므로 항상 최신 stateRef 참조).
                setTimeout(() => onInputBlur(true), 0);
              }}
              onBlur={() => onInputBlur(true)}
              onKeyDown={onInputKeyDown}
              disabled={isReadOnly}
            >
              <option value="">(Select)</option>
              {cellInputConfig.options?.map((opt) => (
                <option key={opt} value={opt}>{opt}</option>
              ))}
            </select>
          ) : cellInputConfig?.type === 'checkbox' ? (
            <div className="flex items-center justify-center h-full bg-transparent">
              <input
                type="checkbox"
                className="w-4 h-4"
                checked={editValue === "true"}
                onChange={onInputChange}
                onBlur={() => onInputBlur(true)}
                onKeyDown={onInputKeyDown}
                disabled={isReadOnly}
              />
            </div>
          ) : (cellInputConfig?.type === 'color' || /^#[0-9A-Fa-f]{6}$/i.test(editValue)) ? (
            <div className="flex w-full h-full absolute left-0 top-0 bg-transparent items-center"
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                  onInputBlur(true);
                }
              }}
            >
              <input
                type="color"
                className="h-full w-8 p-0 border-none cursor-pointer"
                value={editValue}
                onChange={onInputChange}
                disabled={isReadOnly}
              />
              <input
                type="text"
                className="flex-1 px-1 py-1 outline-none border-none bg-transparent h-full"
                style={{ textAlign: alignType }}
                value={editValue}
                onChange={onInputChange}
                onKeyDown={onInputKeyDown}
                readOnly={isReadOnly}
              />
            </div>
          ) : (
            <input
              type={cellInputConfig?.type === 'datetime-local' ? 'datetime-local' : 'text'}
              className="w-full px-2 py-1 outline-none border-none bg-transparent absolute left-0 top-0"
              style={{ boxSizing: "border-box", width: "100%", height: "100%", background: "transparent", textAlign: alignType }}
              value={editValue}
              inputMode="text"
              onChange={onInputChange}
              onBlur={() => onInputBlur(true)}
              onKeyDown={onInputKeyDown}
              readOnly={isReadOnly}
              onPaste={(e) => {
                const text = e.clipboardData.getData('text');
                if (text && text.includes('\u000b')) {
                  e.preventDefault();
                  const newText = text.replace(/\u000b/g, '\n');
                  const target = e.target as HTMLInputElement;
                  const start = target.selectionStart || 0;
                  const end = target.selectionEnd || 0;
                  const val = target.value;
                  const newVal = val.slice(0, start) + newText + val.slice(end);
                  const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
                  nativeInputValueSetter?.call(target, newVal);
                  target.dispatchEvent(new Event('input', { bubbles: true }));
                }
              }}
              onFocus={(e) => {
                if (cellInputConfig?.type !== 'checkbox' && cellInputConfig?.type !== 'select') {
                  if (shouldSelectOnFocus) {
                    const target = e.target;
                    setTimeout(() => target.select(), 0);
                  }
                }
              }}
            />
          )
      ) : (
        <span
          className="px-1"
          style={{
            overflow: "hidden",
            textOverflow: isNowrap ? "ellipsis" : "clip",
            whiteSpace: isNowrap ? "nowrap" : "pre-wrap",
            textAlign: alignType,
            display: "flex",
            flexDirection: "column",
            justifyContent: vAlignType === "top" ? "flex-start" : vAlignType === "bottom" ? "flex-end" : "center",
            width: "100%",
            height: "100%",
          }}
          title={tooltip || (typeof cell === "string" ? cell : undefined)}
        >
          {typeof cell === "object" && cell !== null
            ? React.isValidElement(cell)
              ? cell
              : (cell as any).name
            : cell}
        </span>
      ))}
    </td>
  );
}, (prev, next) => {
  // Custom comparison for performance
  if (prev.isSelected !== next.isSelected) return false;
  if (prev.isEditing !== next.isEditing) return false;
  if (prev.cell !== next.cell) return false;
  if (prev.editValue !== next.editValue) return false;
  if (prev.isHidden !== next.isHidden) return false;
  if (prev.bgColor !== next.bgColor) return false;
  if (prev.stickyTop !== next.stickyTop) return false;
  if (prev.stickyLeft !== next.stickyLeft) return false;
  if (prev.zIndex !== next.zIndex) return false;
  if (prev.cellFontSize !== next.cellFontSize) return false;

  if (prev.alignType !== next.alignType) return false;
  if (prev.vAlignType !== next.vAlignType) return false;
  if (prev.isNowrap !== next.isNowrap) return false;
  if (prev.tooltip !== next.tooltip) return false;
  if (prev.isReadOnly !== next.isReadOnly) return false;
  if (prev.cellInputConfig !== next.cellInputConfig) return false;

  // customStyle deep comparison (shallow compare of properties)
  if (prev.customStyle !== next.customStyle) {
    if (!prev.customStyle && next.customStyle) return false;
    if (prev.customStyle && !next.customStyle) return false;
    if (prev.customStyle && next.customStyle) {
      const prevKeys = Object.keys(prev.customStyle);
      const nextKeys = Object.keys(next.customStyle);
      if (prevKeys.length !== nextKeys.length) return false;
      for (const key of prevKeys) {
        if ((prev.customStyle as any)[key] !== (next.customStyle as any)[key]) return false;
      }
    }
  }

  if (prev.merge?.rowspan !== next.merge?.rowspan) return false;
  if (prev.merge?.colspan !== next.merge?.colspan) return false;

  if (prev.shadows !== next.shadows) {
    if (prev.shadows.length !== next.shadows.length) return false;
    if (prev.shadows.length > 0 && prev.shadows.join() !== next.shadows.join()) return false;
  }

  return true;
});

const EMPTY_ARRAY: any[] = [];
const DEFAULT_DATA = [["a", "B"], ["c", "d"]];
const DEFAULT_ON_CHANGE = () => { };
const EMPTY_SHADOWS: string[] = [];
const SHADOW_SELECTED = ["inset 0 0 0 2px #1a7f37"];
const SHADOW_LAST_FROZEN_ROW = ["0 2px 0 #000000"];
const SHADOW_LAST_FROZEN_COL = ["2px 0 0 #000000"];
const SHADOW_SELECTED_FROZEN_ROW = ["inset 0 0 0 2px #1a7f37", "0 2px 0 #000000"];
const SHADOW_SELECTED_FROZEN_COL = ["inset 0 0 0 2px #1a7f37", "2px 0 0 #000000"];

export const DataGrid = forwardRef<DataGridHandle, DataGridProps>(({
  data = DEFAULT_DATA,
  onChange = DEFAULT_ON_CHANGE,
  readOnly = false,
  merges = EMPTY_ARRAY,
  align = undefined,
  cellBgColor,
  selectedSearch,
  onSelect,
  onCellContextMenu,
  onCellClick,
  renderRowHeader,
  cellFontSize = 14,
  onKeyDown,
  cellInputConfig,
  cellTooltip,
  rowStyles,
  stickyTopRows = 0,
  topOffset = 0,
  isCellEditable,
  onSelectionChange,
  cellStyle,
  isNowrap = true,
  hiddenCols = EMPTY_ARRAY,
  hiddenRows = EMPTY_ARRAY,
  frozenCols = 0,
  colWidths,
  onItemAdd,
  onItemAddChild,
  scrollElement,
  virtualized = false,
  totalRows,
  totalCols,
  getCellContent,
  frozenLeftOffset = 0,
  isActive = true,
  minSelectableRow = 0,
  minSelectableCol = 0,
  hasExternalHeaders = false,
  isExternalHeadersSelected = false,
  onExternalHeadersSelectionChange,
  onPasteHeaders,
  renderCellEditor,
}, ref) => {


  // merges prop이 있으면 내부 merges로 사용
  const [internalMerges, setInternalMerges] = useState<MergeInfo[]>(merges ?? []);
  useEffect(() => {
    if (merges) setInternalMerges(merges);
  }, [merges]);

  const [editing, setEditing] = useState<{ row: number; col: number } | null>(null);
  const [editValue, setEditValue] = useState<string>("");
  const [selected, setSelected] = useState<{ row: number; col: number } | null>(null);
  const [dragStart, setDragStart] = useState<{ row: number; col: number } | null>(null);
  const [dragEnd, setDragEnd] = useState<{ row: number; col: number } | null>(null);
  const [multiSelections, setMultiSelections] = useState<{ row: number; col: number }[]>([]);
  const [selectionRect, setSelectionRect] = useState<{
    top: number;
    bottom: number;
    left: number;
    right: number;
  } | null>(null);

  useImperativeHandle(ref, () => ({
    selectAll: (includeExternalHeaders = false) => {
      const rowCount = virtualized ? (totalRows ?? 0) : data.length;
      const colCount = virtualized ? (totalCols ?? 0) : (data[0]?.length ?? 0);
      if (rowCount > 0 && colCount > 0) {
        setSelectionRect({
          top: 0,
          bottom: rowCount - 1,
          left: 0,
          right: colCount - 1,
        });
        setSelected({ row: 0, col: 0 });
        if (hasExternalHeaders && onExternalHeadersSelectionChange) {
          onExternalHeadersSelectionChange(includeExternalHeaders);
        }
      }
    },
    getSelectionRect: () => selectionRect,
    setSelectionRect: (newRect) => setSelectionRect(newRect),
    setSelected: (cell) => setSelected(cell),
  }), [virtualized, totalRows, totalCols, data, hasExternalHeaders, onExternalHeadersSelectionChange, selectionRect]);

  // const tableRef = useRef<HTMLTableElement>(null);
  const isDragging = useRef(false);
  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const shouldSelectOnFocus = useRef(false);
  const lastCtrlATimeRef = useRef<number>(0);

  // [Optimization] State Ref for Event Handlers
  // 이벤트 핸들러에서 최신 상태를 참조하기 위해 ref 사용 (핸들러 재생성 방지)
  const stateRef = useRef({
    selected, editing, selectionRect, dragStart, dragEnd, data, readOnly, isCellEditable, virtualized, totalRows, totalCols, multiSelections, cellBgColor, onKeyDown, isActive, internalMerges, onChange, editValue, hasExternalHeaders, isExternalHeadersSelected, onExternalHeadersSelectionChange, onPasteHeaders, getCellContent
  });
  useEffect(() => {
    stateRef.current = {
      selected, editing, selectionRect, dragStart, dragEnd, data, readOnly, isCellEditable, virtualized, totalRows, totalCols, multiSelections, cellBgColor, onKeyDown, isActive, internalMerges, onChange, editValue, hasExternalHeaders, isExternalHeadersSelected, onExternalHeadersSelectionChange, onPasteHeaders, getCellContent
    };
  }, [selected, editing, selectionRect, dragStart, dragEnd, data, readOnly, isCellEditable, virtualized, totalRows, totalCols, multiSelections, cellBgColor, onKeyDown, isActive, internalMerges, onChange, editValue, hasExternalHeaders, isExternalHeadersSelected, onExternalHeadersSelectionChange, onPasteHeaders, getCellContent]);

  // Handle data size changes to keep selection within bounds
  useEffect(() => {
    if (selected) {
      let changed = false;
      let newRow = selected.row;
      let newCol = selected.col;
      
      const maxRow = virtualized ? (totalRows ?? data.length) - 1 : data.length - 1;
      const maxCol = virtualized ? (totalCols ?? (data[0]?.length || 0)) - 1 : (data[0]?.length || 0) - 1;

      if (newRow > maxRow) {
        newRow = Math.max(0, maxRow);
        changed = true;
      }
      if (newCol > maxCol) {
        newCol = Math.max(0, maxCol);
        changed = true;
      }

      if (changed && maxRow >= 0 && maxCol >= 0) {
        setSelected({ row: newRow, col: newCol });
        setSelectionRect({ top: newRow, bottom: newRow, left: newCol, right: newCol });
      } else if (maxRow < 0 || maxCol < 0) {
         setSelected(null);
         setSelectionRect(null);
      }
    }
  }, [data.length, data[0]?.length, virtualized, totalRows, totalCols, selected]);


  // Virtualization
  const rowVirtualizer = virtualized ? useVirtualizer({
    count: totalRows ?? data.length,
    getScrollElement: () => scrollElement ?? tbodyRef.current?.closest('.overflow-auto') ?? null,
    estimateSize: (i) => {
      const h = rowStyles?.[i]?.height;
      return typeof h === 'number' ? h : 24;
    },
    overscan: 10,
  }) : null;

  // Horizontal windowing state for large column counts (> 40 columns)
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(1920);

  useEffect(() => {
    const sc = scrollElement ?? tbodyRef.current?.closest('.overflow-auto') ?? null;
    if (!sc) return;

    let rafId: number | null = null;
    const handleScroll = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        setScrollLeft(sc.scrollLeft);
        setViewportWidth(sc.clientWidth || 1920);
        rafId = null;
      });
    };

    setScrollLeft(sc.scrollLeft);
    setViewportWidth(sc.clientWidth || 1920);

    sc.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleScroll, { passive: true });
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      sc.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleScroll);
    };
  }, [scrollElement]);


  useEffect(() => {
    if (selectedSearch) {
      setSelected(selectedSearch);
      setSelectionRect({
        top: selectedSearch.row,
        bottom: selectedSearch.row,
        left: selectedSearch.col,
        right: selectedSearch.col,
      });
    }
  }, [selectedSearch]);

  const onSelectionChangeRef = useRef(onSelectionChange);
  useEffect(() => {
    onSelectionChangeRef.current = onSelectionChange;
  }, [onSelectionChange]);

  const lastEmittedSelectionRef = useRef<{ min: { row: number; col: number }, max: { row: number; col: number } } | null>(null);

  useEffect(() => {
    if (onSelectionChangeRef.current) {
      // Skip emitting if the current selection exactly matches the programmatic selectedSearch
      if (
        selectedSearch &&
        selectionRect &&
        selectionRect.top === selectedSearch.row &&
        selectionRect.bottom === selectedSearch.row &&
        selectionRect.left === selectedSearch.col &&
        selectionRect.right === selectedSearch.col
      ) {
        return;
      }
      
      const toEmit = selectionRect ? {
        min: { row: selectionRect.top, col: selectionRect.left },
        max: { row: selectionRect.bottom, col: selectionRect.right },
      } : null;

      // Prevent duplicate emits
      const last = lastEmittedSelectionRef.current;
      if (toEmit === null && last === null && multiSelections.length === 0) {
        return;
      }
      if (
        toEmit && last &&
        toEmit.min.row === last.min.row &&
        toEmit.min.col === last.min.col &&
        toEmit.max.row === last.max.row &&
        toEmit.max.col === last.max.col &&
        multiSelections.length === 0
      ) {
        return;
      }

      lastEmittedSelectionRef.current = toEmit;

      if (selectionRect || multiSelections.length > 0) {
        onSelectionChangeRef.current(toEmit, multiSelections);
      } else {
        onSelectionChangeRef.current(null, []);
      }
    }
  }, [selectionRect, multiSelections, selectedSearch]);

  // 선택된 셀로 스크롤 이동
  useEffect(() => {
    if (selected && tbodyRef.current && !virtualized) {
      const cell = tbodyRef.current.querySelector(`td[data-row="${selected.row}"][data-col="${selected.col}"]`);
      if (cell) {
        cell.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }
  }, [selected, virtualized]);

  // 선택 영역 계산
  const getSelectionRect = useCallback(() => {
    // Use ref values if called inside stable handlers, but here we use state for rendering
    // This function is used in render and effects, so it depends on state.
    // However, for event handlers, we should use the ref values.
    // Let's keep this for render logic.
    if (dragStart && dragEnd) {
      const top = Math.min(dragStart.row, dragEnd.row);
      const bottom = Math.max(dragStart.row, dragEnd.row);
      const left = Math.min(dragStart.col, dragEnd.col);
      const right = Math.max(dragStart.col, dragEnd.col);
      return { top, bottom, left, right };
    }
    if (selectionRect) return selectionRect;
    if (selected) {
      return {
        top: selected.row,
        bottom: selected.row,
        left: selected.col,
        right: selected.col,
      };
    }
    return null;
  }, [dragStart, dragEnd, selectionRect, selected]);
  const currentRect = getSelectionRect();

  // Helper to get cell value (virtualized or not)
  const getCellValue = useCallback((r: number, c: number) => {
    if (virtualized && getCellContent) {
      return getCellContent(r, c);
    }
    return data[r]?.[c];
  }, [virtualized, getCellContent, data]);

  // 셀 병합 정보 확인
  const mergeMap = useMemo(() => {
    const map = new Map<string, MergeInfo & { isRoot: boolean }>();
    for (const merge of internalMerges) {
      for (let r = merge.row; r < merge.row + merge.rowspan; r++) {
        for (let c = merge.col; c < merge.col + merge.colspan; c++) {
          map.set(`${r},${c}`, {
            ...merge,
            isRoot: r === merge.row && c === merge.col,
          });
        }
      }
    }
    return map;
  }, [internalMerges]);

  const getMergeInfo = useCallback((row: number, col: number) => {
    if (mergeMap.size === 0) return null;
    return mergeMap.get(`${row},${col}`) || null;
  }, [mergeMap]);

  const getMergeRoot = useCallback((row: number, col: number): { row: number; col: number } => {
    const currentMerges = stateRef.current.internalMerges || internalMerges;
    for (const merge of currentMerges) {
      if (
        row >= merge.row &&
        row < merge.row + merge.rowspan &&
        col >= merge.col &&
        col < merge.col + merge.colspan
      ) {
        return { row: merge.row, col: merge.col };
      }
    }
    return { row, col };
  }, [internalMerges]);

  const moveToNextCell = useCallback((shift = false) => {
    const { selected, data, virtualized, totalRows, totalCols } = stateRef.current;
    if (!selected) return;

    let { row, col } = selected;
    const rowCount = virtualized ? (totalRows ?? 0) : data.length;
    const colCount = virtualized ? (totalCols ?? 0) : (data[0]?.length ?? 0);
    if (rowCount === 0 || colCount === 0) return;

    let targetRow = row;
    let targetCol = col;
    let found = false;

    if (shift) {
      while (!found) {
        if (targetCol > 0) {
          targetCol -= 1;
        } else if (targetRow > 0) {
          targetRow -= 1;
          targetCol = colCount - 1;
        } else {
          break;
        }
        if (!hiddenCols.includes(targetCol)) {
          found = true;
        }
      }
    } else {
      while (!found) {
        const merge = getMergeInfo(targetRow, targetCol);
        const step = merge ? (merge.col + merge.colspan - targetCol) : 1;
        if (targetCol + step < colCount) {
          targetCol += step;
        } else if (targetRow + 1 < rowCount) {
          targetRow += 1;
          targetCol = 0;
        } else {
          break;
        }
        if (!hiddenCols.includes(targetCol)) {
          found = true;
        }
      }
    }

    if (!found) return;

    const root = getMergeRoot(targetRow, targetCol);
    setSelected(root);
    setDragStart(root);
    setDragEnd(root);
    setSelectionRect({
      top: root.row,
      bottom: root.row,
      left: root.col,
      right: root.col,
    });
    onSelect?.(root.row, root.col);
  }, [getMergeInfo, getMergeRoot, onSelect, hiddenCols]);

  // [Optimization] Stable KeyDown Handler
  // F2 편집 진입, Ctrl+C/V
  useEffect(() => {
    const handleKeyDown = async (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;

      // Ref에서 최신 상태 가져오기
      const {
        selected, editing, selectionRect: _rect, dragStart, data, readOnly, virtualized, totalRows, totalCols, multiSelections,
        onKeyDown: currentOnKeyDown, cellBgColor: currentCellBgColor, isActive: currentIsActive,
        hasExternalHeaders: currentHasExternalHeaders, isExternalHeadersSelected: currentIsExternalHeadersSelected,
        onExternalHeadersSelectionChange: currentOnExternalHeadersSelectionChange, onPasteHeaders: currentOnPasteHeaders
      } = stateRef.current;

      if (!currentIsActive) return;

      // 입력 요소(input, textarea 등)에 포커스가 있을 때는 그리드 키보드 이벤트 무시
      const target = e.target as HTMLElement;
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable || target.closest('.interactive-cell-content')) {
        return;
      }

      const rect = _rect || (selected ? { top: selected.row, bottom: selected.row, left: selected.col, right: selected.col } : null);

      // 외부 핸들러 호출 (Override 가능)
      if (currentOnKeyDown) {
        currentOnKeyDown(e, { selected, editing, selectionRect: rect, multiSelections });
        if (e.defaultPrevented) return; // 외부에서 처리했으면 기본 동작 중단
      }

      if (readOnly) return;
      // SELECT 요소에서 타이핑 시 DataGrid 편집 모드 진입 방지 (단, F2는 허용)
      if (target.tagName === "SELECT" && e.key !== "F2") return;

      if (
        selected &&
        !editing &&
        (e.key === "F2" || (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) || e.key === "Process")
      ) {
        const isMultiSelect = rect && (rect.top !== rect.bottom || rect.left !== rect.right);
        if (isMultiSelect) return; // 복수 선택 시 편집 모드 진입 방지

        const { isCellEditable: currentIsCellEditable, readOnly: currentReadOnly, data: currentData } = stateRef.current;
        let isReadOnly = currentReadOnly;
        if (!isReadOnly) {
          const bg = currentCellBgColor ? currentCellBgColor(selected.row, selected.col) : undefined;
          if (bg === "#d3d3d3") isReadOnly = true;
          if (currentIsCellEditable && !currentIsCellEditable(selected.row, selected.col)) isReadOnly = true;
        }
        if (isReadOnly) return;

        let targetSelected = selected;
        let cellValue = currentData[targetSelected.row]?.[targetSelected.col];
        if (cellValue && typeof cellValue === "object" && "isParentAboveProxy" in cellValue) {
          console.log("[DataGrid Edit] Detected proxy cell. Target ID:", (cellValue as any).id);
          const targetId = (cellValue as any).id;
          const parentColIdx = currentData[targetSelected.row].findIndex(c => {
            const match = c && typeof c === "object" && (c as any).id === targetId && !("isParentAboveProxy" in c) && (c as any).isTree;
            if (c && typeof c === "object" && (c as any).id === targetId) {
              console.log("[DataGrid Edit] Checking column for parent. match:", match, "c:", c);
            }
            return match;
          });
          
          if (parentColIdx !== -1) {
            console.log("[DataGrid Edit] Found actual parent at colIdx:", parentColIdx);
            
            // Resolve to merge root (if parent cell is vertically merged)
            let finalRow = targetSelected.row;
            if (stateRef.current.internalMerges) {
              for (const merge of stateRef.current.internalMerges) {
                if (
                  finalRow >= merge.row &&
                  finalRow < merge.row + merge.rowspan &&
                  parentColIdx >= merge.col &&
                  parentColIdx < merge.col + merge.colspan
                ) {
                  finalRow = merge.row;
                  break;
                }
              }
            }
            
            targetSelected = { row: finalRow, col: parentColIdx };
            cellValue = currentData[targetSelected.row]?.[targetSelected.col];
            setSelected(targetSelected);
            onSelect?.(targetSelected.row, targetSelected.col);
          } else {
            console.warn("[DataGrid Edit] Could not find actual parent tree cell in the same row.");
            return;
          }
        }

        const isTypeToEdit = e.key !== "F2" && e.key !== "Enter";
        let initialValue = "";

        if (!isTypeToEdit) {
          if (typeof cellValue === "string") {
            initialValue = cellValue;
          } else if (cellValue && typeof cellValue === "object" && "name" in cellValue) {
            const nameVal = (cellValue as any).name;
            if (React.isValidElement(nameVal) && nameVal.props && "value" in (nameVal.props as any)) {
              initialValue = String((nameVal.props as any).value);
            } else {
              initialValue = typeof nameVal === 'string' ? nameVal : "";
            }
          } else if (typeof cellValue === "number" || typeof cellValue === "boolean") {
            initialValue = String(cellValue);
          } else if (React.isValidElement(cellValue) && cellValue.props) {
            if ("value" in (cellValue.props as any)) {
              initialValue = String((cellValue.props as any).value);
            } else if ("data-cell-text" in (cellValue.props as any)) {
              initialValue = String((cellValue.props as any)["data-cell-text"]);
            }
          }
        } else {
          // Type to Edit: 키 입력으로 편집 모드 진입 시, 입력한 키를 초기값으로 설정
          initialValue = e.key === "Process" ? "" : e.key;
          if (e.key !== "Process") {
            e.preventDefault();
          }
        }

        shouldSelectOnFocus.current = !isTypeToEdit;

        flushSync(() => {
          setEditing(targetSelected);
          setEditValue(initialValue);
        });

        // 렌더링 사이클 이후 안전하게 포커스를 주어 커스텀 에디터(Select, Date 등)가 즉시 닫히는 현상을 방지합니다.
        setTimeout(() => {
          if (tbodyRef.current) {
            const cell = tbodyRef.current.querySelector(`td[data-row="${targetSelected.row}"][data-col="${targetSelected.col}"]`);
            // 커스텀 에디터의 특수 입력창이나 컬러 피커는 강제 포커스에서 제외합니다.
            const input = cell?.querySelector('input:not([type="color"]), select, textarea') as HTMLElement;
            if (input && document.activeElement !== input) {
              input.focus();
              if (isTypeToEdit && (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) {
                const len = input.value.length;
                input.setSelectionRange?.(len, len);
              }
            }
          }
        }, 0);

        // Enter키로 편집 모드 진입 시 네비게이션 방지
        if (e.key === "Enter") return;
      }

      // Ctrl+A (전체 선택: 1회 누르면 교차부 전체, 다시 누르거나 빠르게 2회 누르면 Matrix 전체)
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        try { window.getSelection()?.removeAllRanges(); } catch {}
        const rowCount = virtualized ? (totalRows ?? 0) : data.length;
        const colCount = virtualized ? (totalCols ?? 0) : (data[0]?.length ?? 0);
        if (rowCount > 0 && colCount > 0) {
          const currentRect = rect;
          const now = Date.now();
          const isQuickDoubleA = now - lastCtrlATimeRef.current < 1000;
          lastCtrlATimeRef.current = now;

          if (currentHasExternalHeaders) {
            const isAllBodySelected =
              currentRect &&
              currentRect.top === 0 &&
              currentRect.bottom === rowCount - 1 &&
              currentRect.left === 0 &&
              currentRect.right === colCount - 1 &&
              multiSelections.length === 0;

            if (currentIsExternalHeadersSelected) {
              // 이미 헤더/행번호까지 전체 선택된 상태에서 다시 Ctrl+A -> 본문만 선택으로 토글
              currentOnExternalHeadersSelectionChange?.(false);
              setSelectionRect({
                top: 0,
                bottom: rowCount - 1,
                left: 0,
                right: colCount - 1,
              });
              if (!selected) setSelected({ row: 0, col: 0 });
            } else if (isAllBodySelected || isQuickDoubleA) {
              // 2번째 Ctrl+A 또는 빠르게 2회(Ctrl+A+A): 헤더 및 행 번호까지 전체 선택
              currentOnExternalHeadersSelectionChange?.(true);
              setSelectionRect({
                top: 0,
                bottom: rowCount - 1,
                left: 0,
                right: colCount - 1,
              });
              if (!selected) setSelected({ row: 0, col: 0 });
            } else {
              // 1번째 Ctrl+A: 본문 데이터 전체 선택
              currentOnExternalHeadersSelectionChange?.(false);
              setSelectionRect({
                top: 0,
                bottom: rowCount - 1,
                left: 0,
                right: colCount - 1,
              });
              if (!selected) setSelected({ row: 0, col: 0 });
            }
            setDragStart(null);
            setDragEnd(null);
            setMultiSelections([]);
            return;
          }

          const hasSeparateHeaders = minSelectableRow > 0 || minSelectableCol > 0;

          const isIntersectionSelected =
            hasSeparateHeaders &&
            currentRect &&
            currentRect.top === minSelectableRow &&
            currentRect.bottom === rowCount - 1 &&
            currentRect.left === minSelectableCol &&
            currentRect.right === colCount - 1 &&
            multiSelections.length === 0;

          const isEntireTableSelected =
            currentRect &&
            currentRect.top === 0 &&
            currentRect.bottom === rowCount - 1 &&
            currentRect.left === 0 &&
            currentRect.right === colCount - 1 &&
            multiSelections.length === 0;

          if (isEntireTableSelected && hasSeparateHeaders) {
            // 이미 전체 선택된 상태에서 다시 Ctrl+A를 누르면 교차부로 토글
            setSelectionRect({
              top: minSelectableRow,
              bottom: rowCount - 1,
              left: minSelectableCol,
              right: colCount - 1,
            });
            if (!selected) setSelected({ row: minSelectableRow, col: minSelectableCol });
          } else if (isIntersectionSelected || isQuickDoubleA) {
            // 2번째 Ctrl+A 또는 Ctrl+A+A: 헤더를 포함한 Matrix 전체 선택
            setSelectionRect({
              top: 0,
              bottom: rowCount - 1,
              left: 0,
              right: colCount - 1,
            });
            if (!selected) setSelected({ row: 0, col: 0 });
          } else {
            // 1번째 Ctrl+A: 교차부 전체 선택 (헤더 분리가 없는 경우 전체 선택)
            setSelectionRect({
              top: minSelectableRow,
              bottom: rowCount - 1,
              left: minSelectableCol,
              right: colCount - 1,
            });
            if (!selected) setSelected({ row: minSelectableRow, col: minSelectableCol });
          }
          setDragStart(null);
          setDragEnd(null);
          setMultiSelections([]);
        }
        return;
      }

      // Ctrl+E (항목 추가)
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        if (e.shiftKey) {
          onItemAddChild?.(rect);
        } else {
          onItemAdd?.(rect);
        }
        // return; // 제거: onKeyDown 이벤트 전파 허용
      }

      // Ctrl+C (복사: Excel 및 Text(Tab 분리) 호환 클립보드 복사)
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
        const rowsToCopy: number[] = [];
        const colsToCopy: number[] = [];

        if (multiSelections && multiSelections.length > 0) {
          const rowSet = new Set<number>();
          const colSet = new Set<number>();
          multiSelections.forEach(c => {
            rowSet.add(c.row);
            colSet.add(c.col);
          });
          rowsToCopy.push(...Array.from(rowSet).sort((a, b) => a - b));
          colsToCopy.push(...Array.from(colSet).sort((a, b) => a - b));
        } else if (rect) {
          const { top, bottom, left, right } = rect;
          for (let r = top; r <= bottom; r++) rowsToCopy.push(r);
          for (let c = left; c <= right; c++) colsToCopy.push(c);
        }

        if (rowsToCopy.length > 0 && colsToCopy.length > 0) {
          e.preventDefault();

          const visibleColsToCopy = colsToCopy.filter(c => !hiddenCols.includes(c));
          if (visibleColsToCopy.length === 0) return;

          // Use ref values to access up-to-date data and internalMerges
          const currentData = stateRef.current.data;
          const currentMerges = stateRef.current.internalMerges;
          const currentGetCellContent = stateRef.current.virtualized ? stateRef.current.getCellContent : undefined;
          const clipboardData = generateClipboardData(currentData, rowsToCopy, visibleColsToCopy, currentMerges, currentGetCellContent);

          const copyToClipboard = async () => {
            let copied = false;
            // 1. Web Clipboard API: text/html과 text/plain(TSV)을 동시에 등록하여 Excel과 Text 편집기 모두 완벽 호환
            if (navigator.clipboard && navigator.clipboard.write && typeof ClipboardItem !== 'undefined') {
              try {
                await navigator.clipboard.write([
                  new ClipboardItem({
                    "text/html": new Blob([clipboardData.html], { type: "text/html" }),
                    "text/plain": new Blob([clipboardData.text], { type: "text/plain" }),
                  }),
                ]);
                copied = true;
              } catch (err) {
                console.warn("navigator.clipboard.write failed, trying writeHtml:", err);
              }
            }

            // 2. Fallback: text/plain
            if (!copied) {
              try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                  await navigator.clipboard.writeText(clipboardData.text);
                }
              } catch (err) {
                console.error("Failed to write to clipboard:", err);
              }
            }
          };

          copyToClipboard();
        }
      }
      // Ctrl+V (붙여넣기)
      if (!readOnly && selected && rect && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") {
        e.preventDefault();
        try {
          const clip = await navigator.clipboard.readText();
          if (clip) {
            let clipData = parseTsv(clip);
            if (clipData.length === 0) return;

            // 스마트 붙여넣기: 클립보드 데이터에 "No." 열 및 헤더 행이 포함되어 있는지 감지
            if (currentHasExternalHeaders && clipData.length > 1) {
              const firstCell = clipData[0]?.[0]?.trim().toLowerCase();
              const isHeaderNo = firstCell === "no." || firstCell === "no" || firstCell === "#" || firstCell === "순번";
              const isCol0SequentialNumbers = clipData.slice(1).every((row, idx) => {
                const val = row[0]?.trim();
                return val === String(idx + 1);
              });

              if (isHeaderNo && isCol0SequentialNumbers) {
                const extractedHeaders = clipData[0].slice(1);
                // (0, 0)에서 붙여넣거나 전체 선택 상태인 경우 헤더 업데이트 콜백 호출
                if (rect.top === 0 && rect.left === 0 && currentOnPasteHeaders) {
                  currentOnPasteHeaders(extractedHeaders);
                }
                // No. 열과 헤더 행을 제거하여 순수 데이터만 붙여넣기 대상으로 설정
                clipData = clipData.slice(1).map(r => r.slice(1));
                if (clipData.length === 0 || clipData[0]?.length === 0) return;
              }
            }

            const clipHeight = clipData.length;
            const clipWidth = clipData[0]?.length ?? 0;

            const { top, bottom, left, right } = rect;
            const selHeight = Math.max(1, bottom - top + 1);
            const selWidth = Math.max(1, right - left + 1);
            const gridRowCount = virtualized ? (totalRows ?? 0) : data.length;
            const gridColCount = virtualized ? (totalCols ?? 0) : (data[0]?.length ?? 0);

            // 전체 선택 또는 단일 셀 선택 시 클립보드 크기만큼 확장 (타일링 방지)
            const isEntireTable =
              top === 0 &&
              left === 0 &&
              bottom === gridRowCount - 1 &&
              right === gridColCount - 1;
            const isSingleCell = selHeight === 1 && selWidth === 1;
            const targetHeight = (isSingleCell || isEntireTable) ? clipHeight : selHeight;
            // 선택 영역의 너비가 1인 경우(단일 열 선택) 또는 전체 선택인 경우 클립보드 너비만큼 확장
            const targetWidth = (selWidth === 1 || isEntireTable) ? clipWidth : selWidth;

            if (left + targetWidth > gridColCount) {
              console.warn("The number of columns to paste exceeds the table range. Paste operation cancelled.");
              return;
            }

            // 붙여넣기 행 개수 체크 및 부족한 행 추가 (Virtualization 모드에서는 행 추가 미지원 가정)
            let newData = virtualized ? [] : data.map(rowArr => [...rowArr]);
            if (!virtualized) {
              const requiredRows = top + targetHeight;
              while (newData.length < requiredRows) {
                newData.push(Array(gridColCount).fill(""));
              }
            }

            const failures: string[] = [];
            let successCount = 0;

            // 데이터 붙여넣기 (반복 적용 및 유효성 검사)
            for (let r = 0; r < targetHeight; r++) {
              for (let c = 0; c < targetWidth; c++) {
                const targetRow = top + r;
                const targetCol = left + c;

                if (targetCol >= gridColCount) continue;

                if (isCellReadOnly(targetRow, targetCol)) {
                  failures.push(`[Row ${targetRow + 1}, Col ${targetCol + 1}] Read-only cell`);
                  continue;
                }

                const srcR = r % clipHeight;
                const srcC = c % clipWidth;
                const pastedVal = clipData[srcR][srcC] ?? "";

                // 유효성 검사 (Select, MultiSelect)
                const cellValue = getCellValue(targetRow, targetCol);
                let isValid = true;
                let reason = "";

                if (React.isValidElement(cellValue) && cellValue.props) {
                  const props = cellValue.props as any;
                  if (props.inputType === 'select' && Array.isArray(props.options)) {
                    if (pastedVal !== "" && !props.options.includes(pastedVal)) {
                      isValid = false;
                      reason = `Invalid value: '${pastedVal}'`;
                    }
                  } else if (props.inputType === 'multiselect' && Array.isArray(props.options)) {
                    const items = pastedVal.split(',').map((s: string) => s.trim()).filter((s: string) => s !== "");
                    const invalidItems = items.filter((item: string) => !props.options.includes(item));
                    if (invalidItems.length > 0) {
                      isValid = false;
                      reason = `Invalid value: '${invalidItems.join(", ")}'`;
                    }
                  }
                }

                if (!isValid) {
                  failures.push(`[Row ${targetRow + 1}, Col ${targetCol + 1}] ${reason}`);
                  continue;
                }

                if (virtualized) {
                  // Virtualized mode: call onChange for each cell (or batch if supported)
                  // Here we simulate batch by calling onChange multiple times or we need a bulk update API
                  // For now, let's assume onChange handles single cell update if newData is not passed fully
                  // But onChange signature is (data, changedCell).
                  // In virtualized mode, we might need a different callback or just call onChange with null data and the change?
                  // Let's assume onChange handles it.
                  // Actually, for virtualized, we can't pass full newData.
                  // We will call onChange with a placeholder and the specific cell change.
                  // Ideally, we should batch these.
                  onChange?.([], { row: targetRow, col: targetCol }); // This is incomplete for bulk paste in virtual mode
                  // To properly support bulk paste in virtual mode, we need a bulk update prop.
                  // For now, we skip bulk paste in virtual mode or implement single cell updates.
                } else {
                  newData[targetRow][targetCol] = pastedVal;
                }
                successCount++;
              }
            }

            if (failures.length > 0) {
              console.warn(`Paste result: ${successCount} succeeded, ${failures.length} failed`);
            }

            if (successCount > 0 && !virtualized) {
              onChange?.(newData);
            }
          }
        } catch (err) {
          console.error("Failed to read clipboard content:", err);
        }
      }
      // DELETE 키: 선택 영역 내용 삭제
      if (rect && e.key === "Delete") {
        e.preventDefault();
        const { top, bottom, left, right } = rect;
        const newData = virtualized ? [] : data.map(rowArr => [...rowArr]);
        for (let r = top; r <= bottom; r++) {
          for (let c = left; c <= right; c++) {
            if (!isCellReadOnly(r, c)) {
              if (!virtualized) {
                if (newData[r]?.[c] !== undefined) newData[r][c] = "";
              } else {
                onChange?.([], { row: r, col: c }); // Placeholder for virtual delete
              }
            }
          }
        }
        if (!virtualized) onChange?.(newData);
      }

      // Escape to clear selection
      if (e.key === "Escape" && !editing) {
        setSelected(null);
        setSelectionRect(null);
        setDragStart(null);
        setDragEnd(null);
        setMultiSelections([]);
        e.preventDefault();
        return;
      }

      // Arrow key navigation
      if (selected && !editing) {
        if (e.altKey && (e.key.startsWith("Arrow") || e.key === "Enter")) return;
        let { row, col } = selected;
        const rowCount = virtualized ? (totalRows ?? 0) : data.length;
        const colCount = virtualized ? (totalCols ?? 0) : (data[0]?.length ?? 0);

        switch (e.key) {
          case "ArrowDown":
          case "Enter": {
            const merge = getMergeInfo(row, col);
            if (merge) {
              // merge 영역의 마지막 행으로 이동
              row = merge.row + merge.rowspan;
              if (row >= rowCount) row = rowCount - 1;
            } else {
              row = Math.min(rowCount - 1, row + 1);
            }
            break;
          }
          case "ArrowUp": {
            const merge = getMergeInfo(row, col);
            if (merge && !merge.isRoot) {
              // merge 영역의 root로 이동
              row = merge.row;
            } else {
              row = Math.max(0, row - 1);
            }
            break;
          }
          case "ArrowLeft":
            col = Math.max(0, col - 1);
            break;
          case "Tab":
            e.preventDefault();
            moveToNextCell(e.shiftKey);
            return;
          case "ArrowRight": {
            const merge = getMergeInfo(row, col);
            if (merge) {
              col = Math.min(colCount - 1, merge.col + merge.colspan);
            } else {
              col = Math.min(colCount - 1, col + 1);
            }
            break;
          }
        }

        const root = getMergeRoot(row, col);

        if (e.key.startsWith("Arrow") || e.key === "Enter") {
          if (e.shiftKey && e.key.startsWith("Arrow")) {
            const anchor = dragStart ?? selected;
            stateRef.current.dragStart = anchor;
            stateRef.current.selected = root;
            setDragStart(anchor);
            setDragEnd(root);
            setSelected(root);
            const newRect = {
              top: Math.min(anchor.row, root.row),
              bottom: Math.max(anchor.row, root.row),
              left: Math.min(anchor.col, root.col),
              right: Math.max(anchor.col, root.col),
            };
            stateRef.current.selectionRect = newRect;
            setSelectionRect(newRect);
          } else {
            stateRef.current.selected = root;
            stateRef.current.dragStart = root;
            stateRef.current.dragEnd = root;
            setSelected(root);
            setDragStart(root);
            setDragEnd(root);
            const newRect = {
              top: root.row,
              bottom: root.row,
              left: root.col,
              right: root.col,
            };
            stateRef.current.selectionRect = newRect;
            setSelectionRect(newRect);
          }
          e.preventDefault();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onChange, onKeyDown, getCellValue, moveToNextCell]); // Dependencies reduced significantly

  // dsm 모드에서 No가 동일한 셀은 입력 불가
  function isCellReadOnly(row: number, col: number): boolean {
    // dsm 모드 판별: cellBgColor가 DSM 셀에 회색을 반환하는 경우
    if (cellBgColor) {
      const bg = cellBgColor(row, col);
      // DSM No 교차 셀은 "#d3d3d3"로 반환됨
      if (bg === "#d3d3d3") return true;
    }
    if (isCellEditable && !isCellEditable(row, col)) return true;
    return readOnly;
  }

  const handleCellDoubleClick = useCallback((row: number, col: number) => {
    if (isCellReadOnly(row, col)) return;
    
    let targetRow = row;
    let targetCol = col;
    let cellValue = getCellValue(row, col);

    if (cellValue && typeof cellValue === "object" && "isParentAboveProxy" in cellValue) {
      console.log("[DataGrid DoubleClick] Detected proxy cell. Target ID:", (cellValue as any).id);
      const targetId = (cellValue as any).id;
      const currentData = stateRef.current.data;
      const parentColIdx = currentData[targetRow]?.findIndex(c => {
        const match = c && typeof c === "object" && (c as any).id === targetId && !("isParentAboveProxy" in c) && (c as any).isTree;
        if (c && typeof c === "object" && (c as any).id === targetId) {
          console.log("[DataGrid DoubleClick] Checking column for parent. match:", match, "c:", c);
        }
        return match;
      }) ?? -1;
      
      if (parentColIdx !== -1) {
        console.log("[DataGrid DoubleClick] Found actual parent at colIdx:", parentColIdx);
        
        // Resolve to merge root (if parent cell is vertically merged)
        let finalRow = targetRow;
        if (stateRef.current.internalMerges) {
          for (const merge of stateRef.current.internalMerges) {
            if (
              finalRow >= merge.row &&
              finalRow < merge.row + merge.rowspan &&
              parentColIdx >= merge.col &&
              parentColIdx < merge.col + merge.colspan
            ) {
              finalRow = merge.row;
              break;
            }
          }
        }
        
        targetRow = finalRow;
        targetCol = parentColIdx;
        cellValue = getCellValue(targetRow, targetCol);
        setSelected({ row: targetRow, col: targetCol });
        onSelect?.(targetRow, targetCol);
      } else {
        console.warn("[DataGrid DoubleClick] Could not find actual parent tree cell in the same row.");
        return;
      }
    }

    setEditing({ row: targetRow, col: targetCol });

    let initialValue = "";
    if (typeof cellValue === "string") {
      initialValue = cellValue;
    } else if (cellValue && typeof cellValue === "object" && "name" in cellValue) {
      const nameVal = (cellValue as any).name;
      if (React.isValidElement(nameVal) && nameVal.props && "value" in (nameVal.props as any)) {
        initialValue = String((nameVal.props as any).value);
      } else {
        initialValue = typeof nameVal === 'string' ? nameVal : "";
      }
    } else if (typeof cellValue === "number" || typeof cellValue === "boolean") {
      initialValue = String(cellValue);
    } else if (React.isValidElement(cellValue) && cellValue.props) {
      if ("value" in (cellValue.props as any)) {
        initialValue = String((cellValue.props as any).value);
      } else if ("data-cell-text" in (cellValue.props as any)) {
        initialValue = String((cellValue.props as any)["data-cell-text"]);
      }
    }
    setEditValue(initialValue);
    shouldSelectOnFocus.current = true;
  }, [getCellValue, isCellEditable, readOnly, cellBgColor]);

  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const target = e.target as HTMLInputElement;
    if (target.type === "checkbox") {
      setEditValue(target.checked ? "true" : "false");
    } else {
      setEditValue(target.value);
    }
  }, []);

  const handleInputBlur = useCallback((save = true, nextNav?: 'tab' | 'shift-tab') => {
    // Use ref to get current editing state inside callback to avoid stale closures if passed to child
    const { editing, data, virtualized } = stateRef.current;

    if (editing) {
      if (save && virtualized) {
        // Virtualized mode: pass empty data but valid changedCell
        onChange?.([], { row: editing.row, col: editing.col });
        const sparseData: any[][] = [];
        sparseData[editing.row] = [];
        sparseData[editing.row][editing.col] = stateRef.current.editValue;
        stateRef.current.onChange?.(sparseData, { row: editing.row, col: editing.col });
      } else if (save) {
        const newData = data.map(rowArr => [...rowArr]);
        const merge = stateRef.current.internalMerges?.find(
          (m) =>
            editing.row >= m.row &&
            editing.row < m.row + m.rowspan &&
            editing.col >= m.col &&
            editing.col < m.col + m.colspan
        );

        if (merge) {
          for (let r = merge.row; r < merge.row + merge.rowspan; r++) {
            for (let c = merge.col; c < merge.col + merge.colspan; c++) {
              if (newData[r] && newData[r][c] !== undefined) {
                newData[r][c] = stateRef.current.editValue;
              }
            }
          }
          stateRef.current.onChange?.(newData); // 병합 영역 전체 업데이트를 위해 changedCell 생략 (Bulk Update 트리거)
        } else {
          newData[editing.row][editing.col] = stateRef.current.editValue;
          stateRef.current.onChange?.(newData, { row: editing.row, col: editing.col }); // 위치 정보도 함께 전달
        }
      }
      setEditing(null);
      stateRef.current.editing = null; // 동기적으로 업데이트하여 이벤트 버블링 시 중복 호출 방지

      if (nextNav) {
        moveToNextCell(nextNav === 'shift-tab');
      }
    }
  }, [moveToNextCell, onChange]);

  const handleInputKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement | HTMLSelectElement>) => {
    // IME 입력 중(조합 중)일 때는 Enter 키가 조합 완료 역할을 해야 하므로,
    // 여기서 이벤트를 가로채서 편집을 종료(blur)해버리면 안 됩니다.
    if (e.nativeEvent.isComposing) return;

    if (e.key === "Enter") {
      handleInputBlur(true);
      e.preventDefault();
    } else if (e.key === "Tab") {
      e.preventDefault();
      handleInputBlur(true, e.shiftKey ? 'shift-tab' : 'tab');
    } else if (e.key === "Escape") {
      setEditing(null);
    }
  }, [handleInputBlur]);

  // 셀 클릭(선택)
  const handleCellMouseDown = useCallback((
    e: React.MouseEvent<HTMLTableCellElement, MouseEvent>,
    row: number,
    col: number
  ) => {
    if (e.button !== 0) return;

    const { editing, selected, selectionRect, dragStart } = stateRef.current;

    // 다른 셀을 클릭하면 이전 셀의 편집 모드 확정 및 종료
    if (editing && (editing.row !== row || editing.col !== col)) {
      handleInputBlur(true);
    }

    // 클릭된 요소가 인터랙티브한지 확인 (Select, Input, 또는 .interactive-cell-content 클래스)
    const target = e.target as HTMLElement;
    const isInteractive =
      target.tagName === "SELECT" ||
      target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "A" ||
      target.closest(".interactive-cell-content");

    if (e.shiftKey && selected) {
      setMultiSelections([]);
      const anchor = dragStart ?? selected;
      setDragStart(anchor);
      setDragEnd({ row, col });
      setSelected({ row, col });
      const top = Math.min(anchor.row, row);
      const bottom = Math.max(anchor.row, row);
      const left = Math.min(anchor.col, col);
      const right = Math.max(anchor.col, col);
      stateRef.current.dragStart = anchor;
      stateRef.current.dragEnd = { row, col };
      stateRef.current.selected = { row, col };
      stateRef.current.selectionRect = { top, bottom, left, right };
      setSelectionRect({ top, bottom, left, right });
      return;
    }

    if (e.ctrlKey || e.metaKey) {
      if (isInteractive) return;

      setMultiSelections(prev => {
        const existingIdx = prev.findIndex(s => s.row === row && s.col === col);
        if (existingIdx >= 0) {
          return prev.filter((_, i) => i !== existingIdx);
        } else {
          return [...prev, { row, col }];
        }
      });
      setSelected({ row, col });
      return;
    }

    setMultiSelections([]);

    if (!selected || selected.row !== row || selected.col !== col) {
      setSelected({ row, col });
    }

    if (!isInteractive) {
      isDragging.current = true;
      setSelectionRect(null);
      setDragStart({ row, col });
      setDragEnd({ row, col });

      const onMouseUp = () => {
        window.removeEventListener("mouseup", onMouseUp);
        if (!isDragging.current) return;
        isDragging.current = false;

        // 함수형 업데이트를 사용하여 최신 상태(currentDragStart, currentDragEnd)에 접근합니다.
        setDragStart(currentDragStart => {
          setDragEnd(currentDragEnd => {
            if (currentDragStart && currentDragEnd) {
              const top = Math.min(currentDragStart.row, currentDragEnd.row);
              const bottom = Math.max(currentDragStart.row, currentDragEnd.row);
              const left = Math.min(currentDragStart.col, currentDragEnd.col);
              const right = Math.max(currentDragStart.col, currentDragEnd.col);
              setSelectionRect({ top, bottom, left, right });
              setSelected({ row: top, col: left });
            }
            return null; // dragEnd 리셋
          });
          return null; // dragStart 리셋
        });
      };
      window.addEventListener("mouseup", onMouseUp);
    } else {
      // 인터랙티브 요소인 경우 드래그 선택 방지하고 현재 셀만 선택 영역으로 설정
      if (!selectionRect || selectionRect.top !== row || selectionRect.bottom !== row || selectionRect.left !== col || selectionRect.right !== col) {
        setSelectionRect({ top: row, bottom: row, left: col, right: col });
      }
      setDragStart(null);
      setDragEnd(null);
    }
  }, []);

  // 드래그 중
  const handleCellMouseOver = useCallback((row: number, col: number) => {
    if (isDragging.current) {
      setDragEnd({ row, col });
    }
  }, []);

  const handleCellClick = useCallback((row: number, col: number, e: React.MouseEvent<HTMLTableCellElement>) => {
    // ...기존 선택 처리...
    onSelect?.(row, col);
    onCellClick?.(row, col, e);
  }, [onSelect, onCellClick]);

  // 셀의 선택 상태 확인
  const isCellSelected = (row: number, col: number) => {
    if (currentRect) {
      const { top, bottom, left, right } = currentRect;
      if (row >= top && row <= bottom && col >= left && col <= right) return true;
    }
    if (multiSelections.length > 0) {
      return multiSelections.some((s: { row: number; col: number }) => s.row === row && s.col === col);
    }
    return false;
  };


  // 컨텍스트 메뉴(우클릭)
  const handleContextMenu = useCallback((
    e: React.MouseEvent<HTMLTableCellElement, MouseEvent>,
    row: number,
    col: number
  ) => {
    e.preventDefault();
    const { dragStart, dragEnd, selectionRect, selected } = stateRef.current;

    let rect = selectionRect;
    if (dragStart && dragEnd) {
      const top = Math.min(dragStart.row, dragEnd.row);
      const bottom = Math.max(dragStart.row, dragEnd.row);
      const left = Math.min(dragStart.col, dragEnd.col);
      const right = Math.max(dragStart.col, dragEnd.col);
      rect = { top, bottom, left, right };
    } else if (selected) {
      rect = { top: selected.row, bottom: selected.row, left: selected.col, right: selected.col };
    }
    const isClickInsideSelection =
      rect &&
      row >= rect.top &&
      row <= rect.bottom &&
      col >= rect.left &&
      col <= rect.right;

    // 클릭한 위치가 현재 선택 영역 밖이면, 선택 영역을 현재 셀로 변경
    if (!isClickInsideSelection) {
      const newSelection = { row, col };
      setSelected(newSelection);
      const newRect = {
        top: row,
        bottom: row,
        left: col,
        right: col,
      };
      setSelectionRect(newRect);
      setDragStart(null);
      setDragEnd(null);
      rect = newRect;
    }
    onCellContextMenu?.(e, { row, col, selectionRect: rect, multiSelections });
  }, [onCellContextMenu, multiSelections]);

  // 셀 정렬 계산
  const getCellAlign = (row: number, col: number): AlignType => {
    if (!align) return "center";
    if (align.cells && align.cells[`${row},${col}`]) return align.cells[`${row},${col}`];
    if (align.rows && align.rows[row] !== undefined) return align.rows[row];
    if (align.cols && align.cols[col] !== undefined) return align.cols[col];
    if (align.all) return align.all;
    return "center";
  };

  const getCellVAlign = (row: number, col: number): VAlignType => {
    if (!align) return "middle";
    if (align.vCells && align.vCells[`${row},${col}`]) return align.vCells[`${row},${col}`];
    if (align.vRows && align.vRows[row] !== undefined) return align.vRows[row];
    if (align.vCols && align.vCols[col] !== undefined) return align.vCols[col];
    if (align.vAll) return align.vAll;
    return "middle";
  };

  // Sticky Top 계산 헬퍼
  const getStickyTop = (rowIndex: number) => {
    if (rowIndex >= stickyTopRows) return undefined;
    let top = topOffset;
    for (let i = 0; i < rowIndex; i++) {
      if (hiddenRows.includes(i)) continue;
      const h = rowStyles?.[i]?.height;
      top += (typeof h === 'number' ? h : 32);
    }
    return top;
  };

  const getStickyLeft = (colIndex: number) => {
    if (colIndex >= frozenCols) return undefined;
    let left = frozenLeftOffset;
    for (let i = 0; i < colIndex; i++) {
      if (hiddenCols.includes(i)) continue;
      left += colWidths?.[i] ?? 0;
    }
    return left;
  };

  const lastVisibleFrozenRowIdx = useMemo(() => {
    for (let i = stickyTopRows - 1; i >= 0; i--) {
      if (!hiddenRows.includes(i)) return i;
    }
    return -1;
  }, [stickyTopRows, hiddenRows]);

  const lastVisibleFrozenColIdx = useMemo(() => {
    for (let i = frozenCols - 1; i >= 0; i--) {
      if (!hiddenCols.includes(i)) return i;
    }
    return -1;
  }, [frozenCols, hiddenCols]);

  // Render Cell Content
  const renderCell = (rowIdx: number, colIdx: number, virtualWindow?: { startRow: number; endRow: number }) => {
    const rawMerge = getMergeInfo(rowIdx, colIdx);
    let merge: { rowspan: number; colspan: number } | undefined = undefined;

    if (rawMerge) {
      if (virtualWindow) {
        // Virtual Merge Windowing: 가상화 뷰포트 내 동적 앵커링 & 클리핑
        const effectiveStartRow = Math.max(rawMerge.row, virtualWindow.startRow);
        const effectiveEndRow = Math.min(rawMerge.row + rawMerge.rowspan - 1, virtualWindow.endRow);
        const isRoot = (rowIdx === effectiveStartRow) && (colIdx === rawMerge.col);

        if (!isRoot) return null;

        const effectiveRowspan = Math.max(1, effectiveEndRow - effectiveStartRow + 1);
        merge = {
          rowspan: effectiveRowspan,
          colspan: rawMerge.colspan,
        };
      } else {
        if (!rawMerge.isRoot) return null;
        if (rawMerge.colspan < 1 || rawMerge.rowspan < 1) return null;
        merge = { rowspan: rawMerge.rowspan, colspan: rawMerge.colspan };
      }
    }

    const contentRow = rawMerge ? rawMerge.row : rowIdx;
    const contentCol = rawMerge ? rawMerge.col : colIdx;
    const cell = getCellValue(contentRow, contentCol);
    const isSelected = isCellSelected(rowIdx, colIdx);
    const alignType = getCellAlign(contentRow, contentCol);
    const vAlignType = getCellVAlign(contentRow, contentCol);
    const bgColor = cellBgColor ? cellBgColor(contentRow, contentCol) : undefined;
    const tooltip = cellTooltip ? cellTooltip(contentRow, contentCol) : undefined;
    const isStickyRow = rowIdx < stickyTopRows;
    const stickyTop = isStickyRow ? getStickyTop(rowIdx) : undefined;
    const isStickyCol = colIdx < frozenCols;
    const stickyLeft = isStickyCol ? getStickyLeft(colIdx) : undefined;
    const customStyle = cellStyle ? cellStyle(contentRow, contentCol) : undefined;
    const isHidden = hiddenCols.includes(colIdx);
    const isLastFrozenRow = isStickyRow && rowIdx === lastVisibleFrozenRowIdx;
    const isLastFrozenCol = isStickyCol && colIdx === lastVisibleFrozenColIdx;
    const isEditingCell = editing && editing.row === rowIdx && editing.col === colIdx;

    let zIndex = 1;
    if (isStickyRow && isStickyCol) zIndex = 110;
    else if (isStickyRow) zIndex = 90;
    else if (isStickyCol) zIndex = 80;
    if (isSelected) zIndex += 1;

    let shadows = EMPTY_SHADOWS;
    if (isSelected && !isEditingCell) {
      if (isLastFrozenRow) shadows = SHADOW_SELECTED_FROZEN_ROW;
      else if (isLastFrozenCol) shadows = SHADOW_SELECTED_FROZEN_COL;
      else shadows = SHADOW_SELECTED;
    } else if (isLastFrozenRow) {
      shadows = SHADOW_LAST_FROZEN_ROW;
    } else if (isLastFrozenCol) {
      shadows = SHADOW_LAST_FROZEN_COL;
    }

    // Use Memoized GridCellComp
    return (
      <GridCellComp
        key={colIdx}
        rowIdx={rowIdx}
        colIdx={colIdx}
        cell={cell}
        isSelected={isSelected}
        isEditing={!!isEditingCell}
        isReadOnly={isCellReadOnly(rowIdx, colIdx)}
        alignType={alignType}
        vAlignType={vAlignType}
        bgColor={bgColor}
        tooltip={tooltip}
        isHidden={isHidden}
        isNowrap={isNowrap}
        cellFontSize={cellFontSize}
        stickyTop={stickyTop}
        stickyLeft={stickyLeft}
        zIndex={zIndex}
        shadows={shadows}
        customStyle={customStyle}
        merge={merge}
        cellInputConfig={cellInputConfig}
        editValue={editValue}
        shouldSelectOnFocus={shouldSelectOnFocus.current}
        onDoubleClick={handleCellDoubleClick}
        onMouseDown={handleCellMouseDown}
        onMouseOver={handleCellMouseOver}
        onContextMenu={handleContextMenu}
        onClick={handleCellClick}
        onInputChange={handleInputChange}
        onInputBlur={handleInputBlur}
        onInputKeyDown={handleInputKeyDown}
        renderCellEditor={renderCellEditor}
      />
    );
  };

  if (virtualized && rowVirtualizer) {
    const virtualRows = rowVirtualizer.getVirtualItems();

    // Calculate padding for virtualization
    const paddingTop = virtualRows.length > 0 ? virtualRows[0].start : 0;
    const paddingBottom = virtualRows.length > 0 ? rowVirtualizer.getTotalSize() - virtualRows[virtualRows.length - 1].end : 0;

    const colCountToRender = totalCols ?? (data[0]?.length || 0);
    const totalTableCols = colCountToRender + (renderRowHeader ? 1 : 0);

    // Compute column windowing when colCountToRender > 40 to prevent rendering 17,500+ DOM cells
    const {
      frozenColIndices,
      leftSpacerSpan,
      leftSpacerWidth,
      visibleColIndices,
      rightSpacerSpan,
      rightSpacerWidth
    } = (() => {
      if (colCountToRender <= 40) {
        return {
          frozenColIndices: [] as number[],
          leftSpacerSpan: 0,
          leftSpacerWidth: 0,
          visibleColIndices: Array.from({ length: colCountToRender }, (_, i) => i),
          rightSpacerSpan: 0,
          rightSpacerWidth: 0
        };
      }

      const frozenCount = Math.min(frozenCols || 0, colCountToRender);
      const frozenColsArr = Array.from({ length: frozenCount }, (_, i) => i);
      const getColW = (i: number) => colWidths?.[i] ?? 120;

      const overscanPx = 360; // 3 extra columns overscan
      const visibleStartX = Math.max(0, scrollLeft - overscanPx);
      const visibleEndX = scrollLeft + viewportWidth + overscanPx;

      let currentX = 0;
      let startCol = frozenCount;
      let endCol = colCountToRender - 1;
      let foundStart = false;

      for (let c = frozenCount; c < colCountToRender; c++) {
        const colW = getColW(c);
        const colEndX = currentX + colW;

        if (!foundStart && colEndX >= visibleStartX) {
          startCol = c;
          foundStart = true;
        }

        if (currentX >= visibleEndX) {
          endCol = Math.max(startCol, c - 1);
          break;
        }

        currentX = colEndX;
      }

      if (editing && editing.col >= frozenCount && editing.col < colCountToRender) {
        startCol = Math.min(startCol, editing.col);
        endCol = Math.max(endCol, editing.col);
      }

      const leftSpan = startCol - frozenCount;
      let leftWidth = 0;
      for (let i = frozenCount; i < startCol; i++) {
        leftWidth += getColW(i);
      }

      const visibleColsArr: number[] = [];
      for (let i = startCol; i <= endCol; i++) {
        visibleColsArr.push(i);
      }

      const rightSpan = colCountToRender - 1 - endCol;
      let rightWidth = 0;
      for (let i = endCol + 1; i < colCountToRender; i++) {
        rightWidth += getColW(i);
      }

      return {
        frozenColIndices: frozenColsArr,
        leftSpacerSpan: leftSpan,
        leftSpacerWidth: leftWidth,
        visibleColIndices: visibleColsArr,
        rightSpacerSpan: rightSpan,
        rightSpacerWidth: rightWidth
      };
    })();

    const virtualWindow = virtualRows.length > 0 ? {
      startRow: virtualRows[0].index,
      endRow: virtualRows[virtualRows.length - 1].index,
    } : undefined;

    return (
      <tbody ref={tbodyRef}>
        {paddingTop > 0 && (
          <tr>
            <td style={{ height: `${paddingTop}px`, border: 0, padding: 0 }} colSpan={totalTableCols} />
          </tr>
        )}
        {virtualRows.map((virtualRow) => {
          const rowIdx = virtualRow.index;
          const isRowHidden = hiddenRows.includes(rowIdx);

          return (
            <tr key={rowIdx} style={{ ...rowStyles?.[rowIdx], display: isRowHidden ? "none" : undefined }}>
              {renderRowHeader && renderRowHeader(rowIdx)}
              {/* Frozen columns: always rendered */}
              {frozenColIndices.map(colIdx => (
                <React.Fragment key={colIdx}>
                  {renderCell(rowIdx, colIdx, virtualWindow)}
                </React.Fragment>
              ))}
              {/* Left spacer for off-screen columns */}
              {leftSpacerSpan > 0 && (
                <td
                  colSpan={leftSpacerSpan}
                  style={{
                    width: `${leftSpacerWidth}px`,
                    minWidth: `${leftSpacerWidth}px`,
                    maxWidth: `${leftSpacerWidth}px`,
                    padding: 0,
                    margin: 0,
                    border: 0,
                    borderBottom: "1px solid #d1d5db",
                    height: "inherit",
                    pointerEvents: "none"
                  }}
                />
              )}
              {/* Visible columns in the horizontal viewport */}
              {visibleColIndices.map(colIdx => (
                <React.Fragment key={colIdx}>
                  {renderCell(rowIdx, colIdx, virtualWindow)}
                </React.Fragment>
              ))}
              {/* Right spacer for off-screen columns */}
              {rightSpacerSpan > 0 && (
                <td
                  colSpan={rightSpacerSpan}
                  style={{
                    width: `${rightSpacerWidth}px`,
                    minWidth: `${rightSpacerWidth}px`,
                    maxWidth: `${rightSpacerWidth}px`,
                    padding: 0,
                    margin: 0,
                    border: 0,
                    borderBottom: "1px solid #d1d5db",
                    height: "inherit",
                    pointerEvents: "none"
                  }}
                />
              )}
            </tr>
          );
        })}
        {paddingBottom > 0 && (
          <tr>
            <td style={{ height: `${paddingBottom}px`, border: 0, padding: 0 }} colSpan={totalTableCols} />
          </tr>
        )}
      </tbody>
    );
  }

  return (
    <tbody ref={tbodyRef}>
      {data.map((row, rowIdx) => {
        const isRowHidden = hiddenRows.includes(rowIdx);
        return (
          <tr key={rowIdx} style={{ ...rowStyles?.[rowIdx], display: isRowHidden ? "none" : undefined }}>
            {renderRowHeader && renderRowHeader(rowIdx)}
            <React.Fragment>
              {row.map((_, colIdx) => (
                <React.Fragment key={colIdx}>
                  {renderCell(rowIdx, colIdx)}
                </React.Fragment>
              ))}
            </React.Fragment>
          </tr>
        )
      })}
    </tbody>
  );
});

export default DataGrid;
