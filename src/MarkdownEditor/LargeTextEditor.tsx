import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { invoke } from '@tauri-apps/api/core';

export interface LargeTextMeta {
  session_id: string;
  path: string;
  file_size: number;
  total_lines: number;
  encoding: string;
  line_ending: string;
  is_dirty: boolean;
  can_undo: boolean;
  can_redo: boolean;
  open_ms: number;
}

export interface LargeTextLine {
  line_number: number; // 1-based
  text: string;
  modified: boolean;
}

interface LargeTextLinesResponse {
  start_line: number;
  total_lines: number;
  lines: LargeTextLine[];
}

export interface LargeTextEditResult {
  total_lines: number;
  is_dirty: boolean;
  can_undo: boolean;
  can_redo: boolean;
  focus_line: number;
}

export interface LargeSearchMatch {
  line: number; // 0-based
  col: number;
  len: number;
}

export interface LargeSearchResult {
  matches: LargeSearchMatch[];
  total_found: number;
  truncated: boolean;
  elapsed_ms: number;
}

export interface LargeReplaceAllResult {
  replaced_count: number;
  total_lines: number;
  is_dirty: boolean;
  can_undo: boolean;
  can_redo: boolean;
  elapsed_ms: number;
}

export interface LargeTextEditorHandle {
  flushPendingEdit: () => Promise<boolean>;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  scrollToLine: (lineIndex: number, focusCol?: number) => void;
  invalidateCache: () => void;
  openGoToLine: () => void;
  getVisibleText: () => string;
}

interface LargeTextEditorProps {
  meta: LargeTextMeta;
  fontSize: number;
  wordWrap: boolean;
  readOnly?: boolean;
  searchMatches?: LargeSearchMatch[];
  activeMatchIndex?: number;
  onMetaChange: (patch: Partial<LargeTextMeta>) => void;
  onCursorChange: (pos: { line: number; col: number }) => void;
  onVisibleTextChange?: (text: string) => void;
  onRequestSave?: () => void;
}

const PAGE_SIZE = 128;
const MAX_CACHED_PAGES = 28;
const MAX_SCROLL_HEIGHT = 8_000_000;

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const LargeTextEditor = forwardRef<LargeTextEditorHandle, LargeTextEditorProps>(
  (
    {
      meta,
      fontSize,
      wordWrap,
      readOnly = false,
      searchMatches = [],
      activeMatchIndex = -1,
      onMetaChange,
      onCursorChange,
      onVisibleTextChange,
      onRequestSave,
    },
    ref
  ) => {
    const rowHeight = Math.max(16, Math.round(fontSize * 1.6));
    const totalLines = Math.max(1, meta.total_lines);

    const scrollerRef = useRef<HTMLDivElement>(null);
    const activeInputRef = useRef<HTMLInputElement>(null);

    const [viewportHeight, setViewportHeight] = useState<number>(600);
    const [scrollTop, setScrollTop] = useState<number>(0);

    // LRU page cache: pageIndex -> LargeTextLine[]
    const pageCacheRef = useRef<Map<number, LargeTextLine[]>>(new Map());
    const inflightRef = useRef<Set<number>>(new Set());
    const cacheVersionRef = useRef<number>(0);
    const [cacheTick, setCacheTick] = useState<number>(0);

    // Active line inline editing state
    const [activeLine, setActiveLine] = useState<number | null>(null);
    const [draftText, setDraftText] = useState<string>('');
    const [draftDirty, setDraftDirty] = useState<boolean>(false);
    const pendingCursorColRef = useRef<number | null>(null);

    const activeLineRef = useRef<number | null>(null);
    const draftTextRef = useRef<string>('');
    const draftDirtyRef = useRef<boolean>(false);
    activeLineRef.current = activeLine;
    draftTextRef.current = draftText;
    draftDirtyRef.current = draftDirty;

    // Go-to-line floating bar
    const [goToOpen, setGoToOpen] = useState<boolean>(false);
    const [goToValue, setGoToValue] = useState<string>('');
    const goToInputRef = useRef<HTMLInputElement>(null);

    // Floating scroll thumb line-number HUD
    const [scrollHudVisible, setScrollHudVisible] = useState<boolean>(false);
    const scrollHudTimerRef = useRef<number | null>(null);
    const prevScrollTopRef = useRef<number>(0);

    useEffect(() => {
      return () => {
        if (scrollHudTimerRef.current !== null) {
          window.clearTimeout(scrollHudTimerRef.current);
        }
      };
    }, []);

    // Compute scaled virtual scroll geometry
    const visibleCount = Math.max(1, Math.ceil(viewportHeight / rowHeight) + 2);
    const logicalHeight = totalLines * rowHeight;
    const isScaled = logicalHeight > MAX_SCROLL_HEIGHT;
    const spacerHeight = isScaled ? MAX_SCROLL_HEIGHT : Math.max(logicalHeight, viewportHeight);

    const { firstVisibleLine, subPixelOffset } = useMemo(() => {
      if (!isScaled) {
        const first = Math.max(0, Math.min(totalLines - 1, Math.floor(scrollTop / rowHeight)));
        const sub = scrollTop - first * rowHeight;
        return { firstVisibleLine: first, subPixelOffset: sub };
      }
      const maxScrollTop = Math.max(1, spacerHeight - viewportHeight);
      const maxTopLine = Math.max(0, totalLines - Math.max(1, Math.floor(viewportHeight / rowHeight)));
      const ratio = Math.max(0, Math.min(1, scrollTop / maxScrollTop));
      const exactLine = ratio * maxTopLine;
      const first = Math.max(0, Math.min(totalLines - 1, Math.floor(exactLine)));
      const sub = (exactLine - first) * rowHeight;
      return { firstVisibleLine: first, subPixelOffset: sub };
    }, [isScaled, scrollTop, rowHeight, totalLines, spacerHeight, viewportHeight]);

    const lastVisibleLine = Math.min(totalLines, firstVisibleLine + visibleCount + 1);

    // Gutter width dynamically adapts to total line digit count
    const gutterWidth = useMemo(() => {
      const digits = String(totalLines).length;
      return Math.max(54, digits * Math.ceil(fontSize * 0.65) + 22);
    }, [totalLines, fontSize]);

    // Observe viewport height
    useEffect(() => {
      const el = scrollerRef.current;
      if (!el) return;
      const updateHeight = () => {
        setViewportHeight(el.clientHeight || 600);
      };
      updateHeight();
      const ro = new ResizeObserver(updateHeight);
      ro.observe(el);
      return () => ro.disconnect();
    }, []);

    const clearCache = useCallback(() => {
      cacheVersionRef.current += 1;
      pageCacheRef.current.clear();
      inflightRef.current.clear();
      setCacheTick((t) => t + 1);
    }, []);

    // Reset cache when session changes
    useEffect(() => {
      clearCache();
      setActiveLine(null);
      setDraftText('');
      setDraftDirty(false);
      setScrollTop(0);
      if (scrollerRef.current) {
        scrollerRef.current.scrollTop = 0;
      }
    }, [meta.session_id, clearCache]);

    // Fetch a page of 128 lines from Rust
    const fetchPage = useCallback(
      async (pageIdx: number) => {
        if (pageIdx < 0) return;
        const startLine = pageIdx * PAGE_SIZE;
        if (startLine >= totalLines) return;
        if (pageCacheRef.current.has(pageIdx) || inflightRef.current.has(pageIdx)) return;

        const version = cacheVersionRef.current;
        inflightRef.current.add(pageIdx);
        try {
          const res = await invoke<LargeTextLinesResponse>('large_text_get_lines', {
            sessionId: meta.session_id,
            startLine,
            count: PAGE_SIZE,
          });
          if (cacheVersionRef.current !== version) return;

          // LRU eviction
          const cache = pageCacheRef.current;
          if (cache.size >= MAX_CACHED_PAGES) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey !== undefined) {
              cache.delete(oldestKey);
            }
          }
          cache.set(pageIdx, res.lines);
          setCacheTick((t) => t + 1);
        } catch (err) {
          console.error('large_text_get_lines failed:', err);
        } finally {
          inflightRef.current.delete(pageIdx);
        }
      },
      [meta.session_id, totalLines]
    );

    // Ensure visible pages + 1 overscan page above/below are loaded
    useEffect(() => {
      const startPage = Math.max(0, Math.floor((firstVisibleLine - 32) / PAGE_SIZE));
      const endPage = Math.floor((lastVisibleLine + 32) / PAGE_SIZE);
      for (let p = startPage; p <= endPage; p++) {
        void fetchPage(p);
      }
    }, [firstVisibleLine, lastVisibleLine, fetchPage, cacheTick]);

    // Helper to look up a line from cache
    const getCachedLine = useCallback(
      (lineIdx: number): LargeTextLine | null => {
        const p = Math.floor(lineIdx / PAGE_SIZE);
        const page = pageCacheRef.current.get(p);
        if (!page) return null;
        return page[lineIdx - p * PAGE_SIZE] ?? null;
      },
      []
    );

    // Fetch a single line directly if not cached
    const fetchSingleLineText = useCallback(
      async (lineIdx: number): Promise<string> => {
        const cached = getCachedLine(lineIdx);
        if (cached) return cached.text;
        try {
          const res = await invoke<LargeTextLinesResponse>('large_text_get_lines', {
            sessionId: meta.session_id,
            startLine: lineIdx,
            count: 1,
          });
          return res.lines[0]?.text ?? '';
        } catch {
          return '';
        }
      },
      [getCachedLine, meta.session_id]
    );

    // Commit pending draft edit on activeLine to Rust
    const flushPendingEdit = useCallback(async (): Promise<boolean> => {
      const lineIdx = activeLineRef.current;
      if (lineIdx === null || !draftDirtyRef.current) return false;
      const textToCommit = draftTextRef.current;
      setDraftDirty(false);
      draftDirtyRef.current = false;

      try {
        const res = await invoke<LargeTextEditResult>('large_text_replace_lines', {
          sessionId: meta.session_id,
          startLine: lineIdx,
          deleteCount: 1,
          newLines: [textToCommit],
        });
        // Update cached line immediately for zero-flicker UX
        const p = Math.floor(lineIdx / PAGE_SIZE);
        const page = pageCacheRef.current.get(p);
        if (page) {
          const offset = lineIdx - p * PAGE_SIZE;
          if (page[offset]) {
            page[offset] = {
              line_number: lineIdx + 1,
              text: textToCommit,
              modified: true,
            };
          }
        }
        onMetaChange({
          total_lines: res.total_lines,
          is_dirty: res.is_dirty,
          can_undo: res.can_undo,
          can_redo: res.can_redo,
        });
        setCacheTick((t) => t + 1);
        return true;
      } catch (err) {
        console.error('Failed to commit line edit:', err);
        return false;
      }
    }, [meta.session_id, onMetaChange]);

    // Scroll to a specific 0-based line index
    const scrollToLine = useCallback(
      (lineIndex: number, focusCol?: number) => {
        const clamped = Math.max(0, Math.min(totalLines - 1, lineIndex));
        const el = scrollerRef.current;
        if (el) {
          const visibleLines = Math.max(1, Math.floor(viewportHeight / rowHeight));
          // Center target line if outside current viewport
          if (clamped < firstVisibleLine + 2 || clamped >= firstVisibleLine + visibleLines - 2) {
            const targetTopLine = Math.max(0, clamped - Math.floor(visibleLines / 3));
            if (!isScaled) {
              el.scrollTop = targetTopLine * rowHeight;
            } else {
              const maxScrollTop = Math.max(1, spacerHeight - viewportHeight);
              const maxTopLine = Math.max(1, totalLines - visibleLines);
              el.scrollTop = Math.round((targetTopLine / maxTopLine) * maxScrollTop);
            }
          }
        }
        if (focusCol !== undefined && !readOnly) {
          void (async () => {
            await flushPendingEdit();
            const txt = await fetchSingleLineText(clamped);
            pendingCursorColRef.current = Math.max(0, Math.min(txt.length, focusCol));
            setActiveLine(clamped);
            setDraftText(txt);
            setDraftDirty(false);
            onCursorChange({ line: clamped + 1, col: Math.min(txt.length, focusCol) + 1 });
          })();
        }
      },
      [
        totalLines,
        viewportHeight,
        rowHeight,
        firstVisibleLine,
        isScaled,
        spacerHeight,
        readOnly,
        flushPendingEdit,
        fetchSingleLineText,
        onCursorChange,
      ]
    );

    const activateLine = useCallback(
      async (lineIdx: number, col?: number) => {
        if (readOnly) {
          onCursorChange({ line: lineIdx + 1, col: (col ?? 0) + 1 });
          return;
        }
        if (activeLineRef.current !== null && activeLineRef.current !== lineIdx) {
          await flushPendingEdit();
        }
        const txt = await fetchSingleLineText(lineIdx);
        pendingCursorColRef.current = col !== undefined ? Math.max(0, Math.min(txt.length, col)) : txt.length;
        setActiveLine(lineIdx);
        setDraftText(txt);
        setDraftDirty(false);
        onCursorChange({ line: lineIdx + 1, col: (pendingCursorColRef.current ?? 0) + 1 });
      },
      [readOnly, flushPendingEdit, fetchSingleLineText, onCursorChange]
    );

    // Focus the inline input whenever activeLine changes
    useEffect(() => {
      if (activeLine === null) return;
      const inp = activeInputRef.current;
      if (inp) {
        inp.focus({ preventScroll: true });
        if (pendingCursorColRef.current !== null) {
          const c = pendingCursorColRef.current;
          inp.setSelectionRange(c, c);
          pendingCursorColRef.current = null;
        }
      }
    }, [activeLine, cacheTick]);

    const handleUndo = useCallback(async () => {
      await flushPendingEdit();
      try {
        const res = await invoke<LargeTextEditResult>('large_text_undo', {
          sessionId: meta.session_id,
        });
        clearCache();
        setActiveLine(null);
        setDraftDirty(false);
        onMetaChange({
          total_lines: res.total_lines,
          is_dirty: res.is_dirty,
          can_undo: res.can_undo,
          can_redo: res.can_redo,
        });
        scrollToLine(res.focus_line);
      } catch (err) {
        console.error('large_text_undo failed:', err);
      }
    }, [flushPendingEdit, meta.session_id, clearCache, onMetaChange, scrollToLine]);

    const handleRedo = useCallback(async () => {
      await flushPendingEdit();
      try {
        const res = await invoke<LargeTextEditResult>('large_text_redo', {
          sessionId: meta.session_id,
        });
        clearCache();
        setActiveLine(null);
        setDraftDirty(false);
        onMetaChange({
          total_lines: res.total_lines,
          is_dirty: res.is_dirty,
          can_undo: res.can_undo,
          can_redo: res.can_redo,
        });
        scrollToLine(res.focus_line);
      } catch (err) {
        console.error('large_text_redo failed:', err);
      }
    }, [flushPendingEdit, meta.session_id, clearCache, onMetaChange, scrollToLine]);

    const getVisibleText = useCallback(() => {
      const out: string[] = [];
      for (let i = firstVisibleLine; i < lastVisibleLine; i++) {
        if (i === activeLineRef.current) {
          out.push(draftTextRef.current);
        } else {
          const l = getCachedLine(i);
          if (l) out.push(l.text);
        }
      }
      return out.join('\n');
    }, [firstVisibleLine, lastVisibleLine, getCachedLine]);

    // Notify parent of visible text for live Markdown preview (debounced)
    useEffect(() => {
      if (!onVisibleTextChange) return;
      const timer = window.setTimeout(() => {
        onVisibleTextChange(getVisibleText());
      }, 120);
      return () => window.clearTimeout(timer);
    }, [firstVisibleLine, lastVisibleLine, cacheTick, draftText, onVisibleTextChange, getVisibleText]);

    useImperativeHandle(
      ref,
      () => ({
        flushPendingEdit,
        undo: handleUndo,
        redo: handleRedo,
        scrollToLine,
        invalidateCache: clearCache,
        openGoToLine: () => {
          setGoToValue(String((activeLineRef.current ?? firstVisibleLine) + 1));
          setGoToOpen(true);
          window.setTimeout(() => {
            goToInputRef.current?.focus();
            goToInputRef.current?.select();
          }, 20);
        },
        getVisibleText,
      }),
      [flushPendingEdit, handleUndo, handleRedo, scrollToLine, clearCache, firstVisibleLine, getVisibleText]
    );

    // Keyboard shortcuts for Go to Line (Ctrl+G)
    useEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g') {
          e.preventDefault();
          setGoToValue(String((activeLineRef.current ?? firstVisibleLine) + 1));
          setGoToOpen(true);
          window.setTimeout(() => {
            goToInputRef.current?.focus();
            goToInputRef.current?.select();
          }, 20);
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [firstVisibleLine]);

    // Handle keyboard inside active inline editor
    const handleInputKeyDown = async (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (activeLine === null) return;
      const inp = e.currentTarget;
      const selStart = inp.selectionStart ?? 0;
      const selEnd = inp.selectionEnd ?? 0;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        await flushPendingEdit();
        onRequestSave?.();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        await handleUndo();
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))
      ) {
        e.preventDefault();
        await handleRedo();
        return;
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        const next = draftText.slice(0, selStart) + '  ' + draftText.slice(selEnd);
        setDraftText(next);
        setDraftDirty(true);
        window.requestAnimationFrame(() => {
          inp.setSelectionRange(selStart + 2, selStart + 2);
        });
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        const before = draftText.slice(0, selStart);
        const after = draftText.slice(selEnd);
        setDraftDirty(false);
        draftDirtyRef.current = false;
        try {
          const res = await invoke<LargeTextEditResult>('large_text_replace_lines', {
            sessionId: meta.session_id,
            startLine: activeLine,
            deleteCount: 1,
            newLines: [before, after],
          });
          clearCache();
          onMetaChange({
            total_lines: res.total_lines,
            is_dirty: res.is_dirty,
            can_undo: res.can_undo,
            can_redo: res.can_redo,
          });
          const nextLine = activeLine + 1;
          pendingCursorColRef.current = 0;
          setActiveLine(nextLine);
          setDraftText(after);
          scrollToLine(nextLine);
          onCursorChange({ line: nextLine + 1, col: 1 });
        } catch (err) {
          console.error('Enter split failed:', err);
        }
        return;
      }

      if (e.key === 'Backspace' && selStart === 0 && selEnd === 0 && activeLine > 0) {
        e.preventDefault();
        const prevIdx = activeLine - 1;
        const prevText = await fetchSingleLineText(prevIdx);
        const joined = prevText + draftText;
        setDraftDirty(false);
        draftDirtyRef.current = false;
        try {
          const res = await invoke<LargeTextEditResult>('large_text_replace_lines', {
            sessionId: meta.session_id,
            startLine: prevIdx,
            deleteCount: 2,
            newLines: [joined],
          });
          clearCache();
          onMetaChange({
            total_lines: res.total_lines,
            is_dirty: res.is_dirty,
            can_undo: res.can_undo,
            can_redo: res.can_redo,
          });
          pendingCursorColRef.current = prevText.length;
          setActiveLine(prevIdx);
          setDraftText(joined);
          scrollToLine(prevIdx);
          onCursorChange({ line: prevIdx + 1, col: prevText.length + 1 });
        } catch (err) {
          console.error('Backspace join failed:', err);
        }
        return;
      }

      if (
        e.key === 'Delete' &&
        selStart === draftText.length &&
        selEnd === draftText.length &&
        activeLine + 1 < totalLines
      ) {
        e.preventDefault();
        const nextText = await fetchSingleLineText(activeLine + 1);
        const joined = draftText + nextText;
        const caretPos = draftText.length;
        setDraftDirty(false);
        draftDirtyRef.current = false;
        try {
          const res = await invoke<LargeTextEditResult>('large_text_replace_lines', {
            sessionId: meta.session_id,
            startLine: activeLine,
            deleteCount: 2,
            newLines: [joined],
          });
          clearCache();
          onMetaChange({
            total_lines: res.total_lines,
            is_dirty: res.is_dirty,
            can_undo: res.can_undo,
            can_redo: res.can_redo,
          });
          pendingCursorColRef.current = caretPos;
          setDraftText(joined);
          onCursorChange({ line: activeLine + 1, col: caretPos + 1 });
        } catch (err) {
          console.error('Delete join failed:', err);
        }
        return;
      }

      if (e.key === 'ArrowUp' && activeLine > 0) {
        e.preventDefault();
        const target = activeLine - 1;
        await activateLine(target, selStart);
        scrollToLine(target);
        return;
      }

      if (e.key === 'ArrowDown' && activeLine + 1 < totalLines) {
        e.preventDefault();
        const target = activeLine + 1;
        await activateLine(target, selStart);
        scrollToLine(target);
        return;
      }

      if (e.key === 'PageUp') {
        e.preventDefault();
        const step = Math.max(1, Math.floor(viewportHeight / rowHeight) - 2);
        const target = Math.max(0, activeLine - step);
        await activateLine(target, selStart);
        scrollToLine(target);
        return;
      }

      if (e.key === 'PageDown') {
        e.preventDefault();
        const step = Math.max(1, Math.floor(viewportHeight / rowHeight) - 2);
        const target = Math.min(totalLines - 1, activeLine + step);
        await activateLine(target, selStart);
        scrollToLine(target);
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        await flushPendingEdit();
        setActiveLine(null);
      }
    };

    // Multi-line paste support
    const handleInputPaste = async (e: React.ClipboardEvent<HTMLInputElement>) => {
      if (activeLine === null) return;
      const pasted = e.clipboardData.getData('text/plain');
      if (!pasted.includes('\n') && !pasted.includes('\r')) return;

      e.preventDefault();
      const inp = e.currentTarget;
      const selStart = inp.selectionStart ?? 0;
      const selEnd = inp.selectionEnd ?? 0;
      const before = draftText.slice(0, selStart);
      const after = draftText.slice(selEnd);
      const parts = pasted.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
      parts[0] = before + parts[0];
      const lastCol = parts[parts.length - 1].length;
      parts[parts.length - 1] = parts[parts.length - 1] + after;

      setDraftDirty(false);
      draftDirtyRef.current = false;
      try {
        const res = await invoke<LargeTextEditResult>('large_text_replace_lines', {
          sessionId: meta.session_id,
          startLine: activeLine,
          deleteCount: 1,
          newLines: parts,
        });
        clearCache();
        onMetaChange({
          total_lines: res.total_lines,
          is_dirty: res.is_dirty,
          can_undo: res.can_undo,
          can_redo: res.can_redo,
        });
        const targetLine = activeLine + parts.length - 1;
        pendingCursorColRef.current = lastCol;
        setActiveLine(targetLine);
        setDraftText(parts[parts.length - 1]);
        scrollToLine(targetLine);
        onCursorChange({ line: targetLine + 1, col: lastCol + 1 });
      } catch (err) {
        console.error('Multi-line paste failed:', err);
      }
    };

    // Map search matches by line index for O(1) highlight lookup per visible row
    const matchesByLine = useMemo(() => {
      const map = new Map<number, Array<{ col: number; len: number; idx: number }>>();
      for (let i = 0; i < searchMatches.length; i++) {
        const m = searchMatches[i];
        let arr = map.get(m.line);
        if (!arr) {
          arr = [];
          map.set(m.line, arr);
        }
        arr.push({ col: m.col, len: m.len, idx: i });
      }
      return map;
    }, [searchMatches]);

    const renderHighlightedText = (text: string, lineIdx: number) => {
      const lineMatches = matchesByLine.get(lineIdx);
      if (!lineMatches || lineMatches.length === 0) {
        return text || '\u00A0';
      }
      const parts: React.ReactNode[] = [];
      let cursor = 0;
      for (const m of lineMatches) {
        if (m.col > cursor) {
          parts.push(text.slice(cursor, m.col));
        }
        const isCurrent = m.idx === activeMatchIndex;
        parts.push(
          <mark
            key={`${lineIdx}_${m.col}_${m.idx}`}
            className={
              isCurrent
                ? 'mhz-md-search-highlight mhz-md-search-highlight-active'
                : 'mhz-md-search-highlight'
            }
          >
            {text.slice(m.col, m.col + m.len)}
          </mark>
        );
        cursor = m.col + m.len;
      }
      if (cursor < text.length) {
        parts.push(text.slice(cursor));
      }
      return parts;
    };

    // Smooth wheel scrolling when scaled (for >360,000 lines)
    const handleWheel = useCallback(
      (e: React.WheelEvent<HTMLDivElement>) => {
        if (!isScaled || e.ctrlKey || e.metaKey) return;
        const el = scrollerRef.current;
        if (!el) return;
        e.preventDefault();
        const linesPerNotch = Math.sign(e.deltaY) * Math.max(1, Math.round(Math.abs(e.deltaY) / 30));
        const visibleLines = Math.max(1, Math.floor(viewportHeight / rowHeight));
        const maxTopLine = Math.max(1, totalLines - visibleLines);
        const nextTopLine = Math.max(0, Math.min(maxTopLine, firstVisibleLine + linesPerNotch));
        const maxScrollTop = Math.max(1, spacerHeight - viewportHeight);
        el.scrollTop = Math.round((nextTopLine / maxTopLine) * maxScrollTop);
      },
      [isScaled, viewportHeight, rowHeight, totalLines, firstVisibleLine, spacerHeight]
    );

    const visibleRows: number[] = [];
    for (let i = firstVisibleLine; i < lastVisibleLine; i++) {
      visibleRows.push(i);
    }

    const maxScrollTop = Math.max(1, spacerHeight - viewportHeight);
    const scrollRatio = Math.max(0, Math.min(1, scrollTop / maxScrollTop));

    const handleScrollerScroll = useCallback(
      (e: React.UIEvent<HTMLDivElement>) => {
        const nextTop = e.currentTarget.scrollTop;
        setScrollTop(nextTop);
        if (Math.abs(nextTop - prevScrollTopRef.current) >= 1) {
          prevScrollTopRef.current = nextTop;
          setScrollHudVisible(true);
          if (scrollHudTimerRef.current !== null) {
            window.clearTimeout(scrollHudTimerRef.current);
          }
          scrollHudTimerRef.current = window.setTimeout(() => {
            setScrollHudVisible(false);
            scrollHudTimerRef.current = null;
          }, 900);
        }
      },
      []
    );

    return (
      <div className="mhz-lt-root">
        {/* Compact Large-File Info Banner */}
        <div className="mhz-lt-banner">
          <span className="mhz-lt-badge">⚡ Rust Virtual Mode</span>
          <span className="mhz-lt-info">
            {formatByteSize(meta.file_size)} · {totalLines.toLocaleString()} lines · opened in{' '}
            {meta.open_ms}ms (viewport-only streaming)
          </span>
          <button
            type="button"
            className="mhz-lt-goto-btn"
            onClick={() => {
              setGoToValue(String((activeLine ?? firstVisibleLine) + 1));
              setGoToOpen((v) => !v);
              window.setTimeout(() => {
                goToInputRef.current?.focus();
                goToInputRef.current?.select();
              }, 20);
            }}
            title="Go to Line (Ctrl+G)"
          >
            Go to Line (Ctrl+G)
          </button>
        </div>

        {/* Floating Go to Line Bar */}
        {goToOpen && (
          <form
            className="mhz-lt-goto-bar"
            onSubmit={(e) => {
              e.preventDefault();
              const parsed = parseInt(goToValue.trim(), 10);
              if (!Number.isNaN(parsed) && parsed >= 1) {
                const target = Math.min(totalLines - 1, parsed - 1);
                scrollToLine(target, 0);
              }
              setGoToOpen(false);
            }}
          >
            <span>Line (1–{totalLines.toLocaleString()}):</span>
            <input
              ref={goToInputRef}
              type="number"
              min={1}
              max={totalLines}
              value={goToValue}
              onChange={(e) => setGoToValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setGoToOpen(false);
              }}
              className="mhz-lt-goto-input"
            />
            <button type="submit" className="mhz-lt-goto-submit">
              Jump
            </button>
            <button
              type="button"
              className="mhz-lt-goto-cancel"
              onClick={() => setGoToOpen(false)}
            >
              ×
            </button>
          </form>
        )}

        {/* Virtualized Scroll Container */}
        <div
          ref={scrollerRef}
          className="mhz-lt-scroller"
          onScroll={handleScrollerScroll}
          onWheel={handleWheel}
        >
          <div className="mhz-lt-spacer" style={{ height: `${spacerHeight}px` }}>
            <div className="mhz-lt-viewport" style={{ height: `${viewportHeight}px` }}>
              <div
                className="mhz-lt-rows"
                style={{
                  transform: `translateY(${-subPixelOffset}px)`,
                  fontSize: `${fontSize}px`,
                  lineHeight: `${rowHeight}px`,
                }}
              >
                {visibleRows.map((lineIdx) => {
                  const cached = getCachedLine(lineIdx);
                  const isActive = activeLine === lineIdx;
                  const isModified = cached?.modified ?? false;

                  return (
                    <div
                      key={lineIdx}
                      className={`mhz-lt-row ${isActive ? 'active' : ''} ${
                        isModified ? 'modified' : ''
                      }`}
                      style={{ height: `${rowHeight}px` }}
                      onClick={() => {
                        if (!isActive) {
                          void activateLine(lineIdx);
                        }
                      }}
                    >
                      <div
                        className="mhz-lt-gutter"
                        style={{ width: `${gutterWidth}px` }}
                      >
                        {isModified && <span className="mhz-lt-mod-dot" title="Modified" />}
                        <span>{lineIdx + 1}</span>
                      </div>

                      <div className={`mhz-lt-cell ${wordWrap ? 'wrap' : ''}`}>
                        {isActive ? (
                          <input
                            ref={activeInputRef}
                            type="text"
                            className="mhz-lt-input"
                            style={{
                              fontSize: `${fontSize}px`,
                              lineHeight: `${rowHeight}px`,
                              height: `${rowHeight}px`,
                            }}
                            value={draftText}
                            spellCheck={false}
                            onChange={(e) => {
                              setDraftText(e.target.value);
                              setDraftDirty(true);
                              onCursorChange({
                                line: lineIdx + 1,
                                col: (e.target.selectionStart ?? 0) + 1,
                              });
                            }}
                            onSelect={(e) => {
                              onCursorChange({
                                line: lineIdx + 1,
                                col: (e.currentTarget.selectionStart ?? 0) + 1,
                              });
                            }}
                            onKeyDown={(e) => void handleInputKeyDown(e)}
                            onPaste={(e) => void handleInputPaste(e)}
                            onBlur={() => {
                              void flushPendingEdit();
                            }}
                          />
                        ) : cached ? (
                          <span className="mhz-lt-text">
                            {renderHighlightedText(cached.text, lineIdx)}
                          </span>
                        ) : (
                          <span className="mhz-lt-loading-line">&nbsp;</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* Floating Scrollbar Line-Number Indicator */}
        <div
          className={`mhz-scroll-line-hud ${scrollHudVisible ? 'visible' : ''}`}
          style={{
            top: `calc(34px + ${Math.round(scrollRatio * Math.max(0, viewportHeight - 46))}px)`,
          }}
        >
          <span className="mhz-scroll-line-hud-label">Ln</span>
          <strong className="mhz-scroll-line-hud-num">
            {(firstVisibleLine + 1).toLocaleString()}
          </strong>
          <span className="mhz-scroll-line-hud-sep">/</span>
          <span className="mhz-scroll-line-hud-total">{totalLines.toLocaleString()}</span>
          <span className="mhz-scroll-line-hud-pct">
            {Math.round(scrollRatio * 100)}%
          </span>
        </div>
      </div>
    );
  }
);

LargeTextEditor.displayName = 'LargeTextEditor';
