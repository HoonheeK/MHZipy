import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { open as openFileDialog, save as saveFileDialog } from '@tauri-apps/plugin-dialog';
import { PDFDocument } from 'pdf-lib';
import { consumeDragPayload, getDragPayload, resolveExternalDropPaths } from '../utils/crossWindowDrag';
import './PdfMergeDialog.css';

interface MergePdfItem {
  id: string;
  path: string;
  name: string;
  pageCount: number | null;
}

interface PdfMergeDialogProps {
  isOpen: boolean;
  initialPaths: string[];
  defaultDir: string;
  onClose: () => void;
  onMerged: (outputPath: string) => void;
}

let pdfjsModulePromise: Promise<any> | null = null;

async function getPdfJs(): Promise<any> {
  if (!pdfjsModulePromise) {
    pdfjsModulePromise = (async () => {
      // Vite dev 서버에서는 public/ 폴더의 .mjs 파일을 직접 import() 하면 500 오류가 발생하므로
      // fetch + Blob URL로 로드하여 dev/production 모두에서 안전하게 동작하도록 처리
      const [mainRes, workerRes] = await Promise.all([
        fetch('/lib/pdfjs/pdf.min.mjs'),
        fetch('/lib/pdfjs/pdf.worker.min.mjs'),
      ]);
      if (!mainRes.ok) {
        throw new Error(`Failed to load pdf.min.mjs (${mainRes.status})`);
      }
      if (!workerRes.ok) {
        throw new Error(`Failed to load pdf.worker.min.mjs (${workerRes.status})`);
      }
      const [mainCode, workerCode] = await Promise.all([mainRes.text(), workerRes.text()]);
      const mainBlobUrl = URL.createObjectURL(new Blob([mainCode], { type: 'text/javascript' }));
      const workerBlobUrl = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));

      const pdfjsLib = await import(/* @vite-ignore */ mainBlobUrl);
      URL.revokeObjectURL(mainBlobUrl);
      if (pdfjsLib?.GlobalWorkerOptions) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = workerBlobUrl;
      }
      return pdfjsLib;
    })().catch((err) => {
      pdfjsModulePromise = null;
      throw err;
    });
  }
  return pdfjsModulePromise;
}

function getFileNameFromPath(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
}

function getParentDirFromPath(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('\\'), filePath.lastIndexOf('/'));
  return idx > 0 ? filePath.slice(0, idx) : '';
}

function isPdfPath(filePath: string): boolean {
  return filePath.toLowerCase().endsWith('.pdf');
}

async function readPdfBytes(filePath: string): Promise<Uint8Array> {
  const isWindows = navigator.userAgent.includes('Windows');
  const protocolPrefix = isWindows ? 'http://pdf-data.localhost/' : 'pdf-data://localhost/';
  try {
    const res = await fetch(protocolPrefix + encodeURIComponent(filePath));
    if (res.ok) {
      const ab = await res.arrayBuffer();
      if (ab && ab.byteLength > 0) {
        return new Uint8Array(ab);
      }
    }
  } catch {
    // fallback to Tauri invoke
  }

  const raw = await invoke<number[]>('read_binary_file', { path: filePath });
  if (!raw || raw.length === 0) {
    throw new Error(`Unable to read file: ${getFileNameFromPath(filePath)}`);
  }
  return new Uint8Array(raw);
}

function makeItem(filePath: string): MergePdfItem {
  return {
    id: `pdf_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
    path: filePath,
    name: getFileNameFromPath(filePath),
    pageCount: null,
  };
}

export const PdfMergeDialog: React.FC<PdfMergeDialogProps> = ({
  isOpen,
  initialPaths,
  defaultDir,
  onClose,
  onMerged,
}) => {
  const [items, setItems] = useState<MergePdfItem[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);

  const [outputPath, setOutputPath] = useState<string>('');
  const [isDragOver, setIsDragOver] = useState(false);
  const [notice, setNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [isMerging, setIsMerging] = useState(false);
  const [mergeProgress, setMergeProgress] = useState<string>('');

  // Preview state
  const [previewPageNum, setPreviewPageNum] = useState(1);
  const [previewTotalPages, setPreviewTotalPages] = useState(0);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewWrapRef = useRef<HTMLDivElement | null>(null);
  const previewPdfDocRef = useRef<any>(null);
  const previewRenderTaskRef = useRef<any>(null);
  const previewLoadTokenRef = useRef(0);
  const pageCountRequestedRef = useRef<Set<string>>(new Set());
  const listZoneRef = useRef<HTMLDivElement | null>(null);

  // Initialize when opened
  useEffect(() => {
    if (!isOpen) return;
    pageCountRequestedRef.current.clear();
    const pdfOnly = initialPaths.filter(isPdfPath);
    const created = pdfOnly.map(makeItem);
    setItems(created);

    if (created.length > 0) {
      setSelectedIds(new Set([created[0].id]));
      setAnchorId(created[0].id);
      setPreviewId(created[0].id);
    } else {
      setSelectedIds(new Set());
      setAnchorId(null);
      setPreviewId(null);
    }

    const baseDir = defaultDir || (created[0] ? getParentDirFromPath(created[0].path) : '');
    const sep = baseDir.includes('/') && !baseDir.includes('\\') ? '/' : '\\';
    const cleanDir = baseDir.replace(/[\\/]+$/, '');
    const firstBase = created[0] ? created[0].name.replace(/\.pdf$/i, '') : 'merged';
    setOutputPath(cleanDir ? `${cleanDir}${sep}${firstBase}_merged.pdf` : `${firstBase}_merged.pdf`);
    setNotice(null);
    setIsMerging(false);
    setMergeProgress('');
  }, [isOpen, initialPaths, defaultDir]);

  // Lazily fetch page counts for items
  useEffect(() => {
    if (!isOpen || items.length === 0) return;
    let cancelled = false;

    const loadMissingCounts = async () => {
      const pdfjsLib = await getPdfJs().catch(() => null);
      if (!pdfjsLib || cancelled) return;

      for (const item of items) {
        if (cancelled) break;
        if (item.pageCount !== null || pageCountRequestedRef.current.has(item.id)) continue;
        pageCountRequestedRef.current.add(item.id);
        try {
          const bytes = await readPdfBytes(item.path);
          if (cancelled) break;
          const task = pdfjsLib.getDocument({
            data: bytes.slice().buffer,
            cMapUrl: '/lib/pdfjs/cmaps/',
            cMapPacked: true,
          });
          const doc = await task.promise;
          const count = doc.numPages;
          await doc.destroy();
          if (!cancelled) {
            setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, pageCount: count } : it)));
          }
        } catch {
          if (!cancelled) {
            setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, pageCount: -1 } : it)));
          }
        }
      }
    };

    loadMissingCounts();
    return () => {
      cancelled = true;
    };
  }, [isOpen, items]);

  const previewItem = useMemo(
    () => items.find((it) => it.id === previewId) || null,
    [items, previewId]
  );

  // Load preview PDF document when previewItem changes
  useEffect(() => {
    if (!isOpen) {
      if (previewPdfDocRef.current) {
        previewPdfDocRef.current.destroy().catch(() => {});
        previewPdfDocRef.current = null;
      }
      return;
    }

    const token = ++previewLoadTokenRef.current;

    const cleanupPrev = async () => {
      if (previewRenderTaskRef.current) {
        try {
          previewRenderTaskRef.current.cancel();
        } catch {}
        previewRenderTaskRef.current = null;
      }
      if (previewPdfDocRef.current) {
        try {
          await previewPdfDocRef.current.destroy();
        } catch {}
        previewPdfDocRef.current = null;
      }
    };

    if (!previewItem) {
      cleanupPrev();
      setPreviewTotalPages(0);
      setPreviewPageNum(1);
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }

    const loadDoc = async () => {
      setPreviewLoading(true);
      setPreviewError(null);
      await cleanupPrev();
      if (token !== previewLoadTokenRef.current) return;

      try {
        const pdfjsLib = await getPdfJs();
        const bytes = await readPdfBytes(previewItem.path);
        if (token !== previewLoadTokenRef.current) return;

        const loadingTask = pdfjsLib.getDocument({
          data: bytes.slice().buffer,
          cMapUrl: '/lib/pdfjs/cmaps/',
          cMapPacked: true,
        });
        const doc = await loadingTask.promise;
        if (token !== previewLoadTokenRef.current) {
          await doc.destroy();
          return;
        }
        previewPdfDocRef.current = doc;
        setPreviewTotalPages(doc.numPages);
        setPreviewPageNum(1);
        setPreviewLoading(false);
      } catch (err) {
        if (token !== previewLoadTokenRef.current) return;
        setPreviewTotalPages(0);
        setPreviewPageNum(1);
        setPreviewError(`Preview unavailable: ${err instanceof Error ? err.message : String(err)}`);
        setPreviewLoading(false);
      }
    };

    loadDoc();
    return () => {
      previewLoadTokenRef.current++;
    };
  }, [isOpen, previewItem?.id, previewItem?.path]);

  // Render current preview page onto canvas
  useEffect(() => {
    if (!isOpen || previewLoading || previewError || !previewPdfDocRef.current || previewTotalPages === 0) {
      return;
    }

    let cancelled = false;

    const renderPage = async () => {
      const doc = previewPdfDocRef.current;
      const canvas = canvasRef.current;
      const wrap = previewWrapRef.current;
      if (!doc || !canvas || !wrap) return;

      if (previewRenderTaskRef.current) {
        try {
          previewRenderTaskRef.current.cancel();
        } catch {}
        previewRenderTaskRef.current = null;
      }

      try {
        const page = await doc.getPage(Math.max(1, Math.min(previewPageNum, doc.numPages)));
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1 });
        const availW = Math.max(200, wrap.clientWidth - 36);
        const availH = Math.max(200, wrap.clientHeight - 36);
        const fitScale = Math.min(availW / baseViewport.width, availH / baseViewport.height, 2.0);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        const viewport = page.getViewport({ scale: fitScale });
        const renderViewport = page.getViewport({ scale: fitScale * dpr });

        canvas.width = Math.max(1, Math.floor(renderViewport.width));
        canvas.height = Math.max(1, Math.floor(renderViewport.height));
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const renderTask = page.render({ canvasContext: ctx, viewport: renderViewport });
        previewRenderTaskRef.current = renderTask;
        await renderTask.promise;
      } catch (err: any) {
        if (err?.name !== 'RenderingCancelledException' && !cancelled) {
          setPreviewError(`Failed to render page: ${err?.message || String(err)}`);
        }
      }
    };

    renderPage();
    return () => {
      cancelled = true;
    };
  }, [isOpen, previewLoading, previewError, previewTotalPages, previewPageNum]);

  // Add candidate paths (PDF only)
  const addPdfPaths = useCallback((rawPaths: string[]) => {
    if (!rawPaths || rawPaths.length === 0) return;
    const validPdfs = rawPaths.filter(isPdfPath);
    const rejectedCount = rawPaths.length - validPdfs.length;

    if (rejectedCount > 0) {
      setNotice({
        text:
          validPdfs.length > 0
            ? `Added ${validPdfs.length} PDF(s). Ignored ${rejectedCount} non-PDF file(s).`
            : `Only PDF files can be added. Ignored ${rejectedCount} non-PDF file(s).`,
        isError: validPdfs.length === 0,
      });
    } else {
      setNotice(null);
    }

    if (validPdfs.length === 0) return;

    const newItems = validPdfs.map(makeItem);
    setItems((prev) => [...prev, ...newItems]);
    setSelectedIds(new Set(newItems.map((it) => it.id)));
    setAnchorId(newItems[0].id);
    setPreviewId(newItems[0].id);
  }, []);

  // Multi-select click handler
  const handleItemClick = (e: React.MouseEvent, item: MergePdfItem) => {
    e.stopPropagation();
    setPreviewId(item.id);

    if (e.shiftKey && anchorId) {
      const anchorIdx = items.findIndex((it) => it.id === anchorId);
      const clickIdx = items.findIndex((it) => it.id === item.id);
      if (anchorIdx !== -1 && clickIdx !== -1) {
        const start = Math.min(anchorIdx, clickIdx);
        const end = Math.max(anchorIdx, clickIdx);
        const rangeIds = items.slice(start, end + 1).map((it) => it.id);
        setSelectedIds(new Set(rangeIds));
        return;
      }
    }

    if (e.ctrlKey || e.metaKey) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(item.id)) {
          next.delete(item.id);
        } else {
          next.add(item.id);
        }
        return next;
      });
      setAnchorId(item.id);
      return;
    }

    setSelectedIds(new Set([item.id]));
    setAnchorId(item.id);
  };

  // Multi-select Move Up
  const canMoveUp = useMemo(() => {
    if (selectedIds.size === 0 || items.length < 2) return false;
    for (let i = 1; i < items.length; i++) {
      if (selectedIds.has(items[i].id) && !selectedIds.has(items[i - 1].id)) {
        return true;
      }
    }
    return false;
  }, [items, selectedIds]);

  const handleMoveUp = useCallback(() => {
    setItems((prev) => {
      const next = [...prev];
      let moved = false;
      for (let i = 1; i < next.length; i++) {
        if (selectedIds.has(next[i].id) && !selectedIds.has(next[i - 1].id)) {
          const tmp = next[i - 1];
          next[i - 1] = next[i];
          next[i] = tmp;
          moved = true;
        }
      }
      return moved ? next : prev;
    });
  }, [selectedIds]);

  // Multi-select Move Down
  const canMoveDown = useMemo(() => {
    if (selectedIds.size === 0 || items.length < 2) return false;
    for (let i = items.length - 2; i >= 0; i--) {
      if (selectedIds.has(items[i].id) && !selectedIds.has(items[i + 1].id)) {
        return true;
      }
    }
    return false;
  }, [items, selectedIds]);

  const handleMoveDown = useCallback(() => {
    setItems((prev) => {
      const next = [...prev];
      let moved = false;
      for (let i = next.length - 2; i >= 0; i--) {
        if (selectedIds.has(next[i].id) && !selectedIds.has(next[i + 1].id)) {
          const tmp = next[i + 1];
          next[i + 1] = next[i];
          next[i] = tmp;
          moved = true;
        }
      }
      return moved ? next : prev;
    });
  }, [selectedIds]);

  // Multi-select Delete
  const handleDeleteSelected = useCallback(() => {
    if (selectedIds.size === 0) return;
    setItems((prev) => {
      const firstRemovedIdx = prev.findIndex((it) => selectedIds.has(it.id));
      const remaining = prev.filter((it) => !selectedIds.has(it.id));
      if (remaining.length === 0) {
        setSelectedIds(new Set());
        setAnchorId(null);
        setPreviewId(null);
      } else {
        const nextIdx = Math.min(Math.max(0, firstRemovedIdx), remaining.length - 1);
        const nextFocus = remaining[nextIdx];
        setSelectedIds(new Set([nextFocus.id]));
        setAnchorId(nextFocus.id);
        if (!remaining.some((it) => it.id === previewId)) {
          setPreviewId(nextFocus.id);
        }
      }
      return remaining;
    });
  }, [selectedIds, previewId]);

  // Add PDF via system file picker
  const handleAddPdfFiles = async () => {
    try {
      const picked = await openFileDialog({
        multiple: true,
        title: 'Select PDF Files to Merge',
        filters: [{ name: 'PDF Files', extensions: ['pdf'] }],
      });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      addPdfPaths(paths);
    } catch (err) {
      console.error('Failed to open PDF file picker:', err);
    }
  };

  // Browse output path
  const handleBrowseOutput = async () => {
    try {
      const chosen = await saveFileDialog({
        title: 'Save Merged PDF As',
        defaultPath: outputPath || undefined,
        filters: [{ name: 'PDF File', extensions: ['pdf'] }],
      });
      if (chosen) {
        setOutputPath(chosen.toLowerCase().endsWith('.pdf') ? chosen : `${chosen}.pdf`);
      }
    } catch (err) {
      console.error('Failed to open save dialog:', err);
    }
  };

  // Drag & Drop handlers (Windows File Explorer + cross-window MHZipy drag)
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsDragOver(false);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);

    // 1. Cross-window / internal MHZipy drag payload
    const payloadStr = getDragPayload(e.dataTransfer);
    if (payloadStr) {
      consumeDragPayload();
      try {
        const parsed = JSON.parse(payloadStr);
        if (Array.isArray(parsed?.paths) && parsed.paths.length > 0) {
          addPdfPaths(parsed.paths);
          return;
        }
      } catch {
        // ignore invalid payload
      }
    }

    // 2. External Windows Explorer drop (WebView2 native File objects -> full paths)
    const droppedFiles = Array.from(e.dataTransfer.files || []);
    if (droppedFiles.length > 0) {
      const resolvedPaths = await resolveExternalDropPaths(droppedFiles);
      if (resolvedPaths.length > 0) {
        addPdfPaths(resolvedPaths);
      } else {
        setNotice({
          text: 'Could not read dropped file paths. Please use the "+ Add PDF" button.',
          isError: true,
        });
      }
    }
  };

  // Keyboard shortcuts inside dialog
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (e.key === 'Escape' && !isMerging) {
        e.preventDefault();
        onClose();
        return;
      }
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedIds.size > 0 && !isMerging) {
        e.preventDefault();
        handleDeleteSelected();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelectedIds(new Set(items.map((it) => it.id)));
      } else if (e.altKey && e.key === 'ArrowUp' && canMoveUp && !isMerging) {
        e.preventDefault();
        handleMoveUp();
      } else if (e.altKey && e.key === 'ArrowDown' && canMoveDown && !isMerging) {
        e.preventDefault();
        handleMoveDown();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isMerging, selectedIds, items, canMoveUp, canMoveDown, onClose, handleDeleteSelected, handleMoveUp, handleMoveDown]);

  // Execute PDF Merge
  const handleMerge = async () => {
    if (items.length < 2) {
      setNotice({ text: 'At least 2 PDF files are required to merge.', isError: true });
      return;
    }
    const trimmedOut = outputPath.trim();
    if (!trimmedOut) {
      setNotice({ text: 'Please specify an output file path.', isError: true });
      return;
    }
    const finalOutPath = trimmedOut.toLowerCase().endsWith('.pdf') ? trimmedOut : `${trimmedOut}.pdf`;

    setIsMerging(true);
    setNotice(null);
    setMergeProgress(`Preparing (${items.length} files)...`);

    try {
      const mergedPdf = await PDFDocument.create();
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        setMergeProgress(`Merging ${i + 1} / ${items.length}: ${item.name}`);
        const bytes = await readPdfBytes(item.path);
        const srcPdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
        const copiedPages = await mergedPdf.copyPages(srcPdf, srcPdf.getPageIndices());
        copiedPages.forEach((p) => mergedPdf.addPage(p));
      }

      setMergeProgress('Saving merged PDF...');
      const mergedBytes = await mergedPdf.save();
      await invoke('save_pdf_bytes', {
        outputPath: finalOutPath,
        data: Array.from(mergedBytes),
      });

      setIsMerging(false);
      setMergeProgress('');
      onMerged(finalOutPath);
      onClose();
    } catch (err) {
      console.error('PDF Merge failed:', err);
      setIsMerging(false);
      setMergeProgress('');
      setNotice({
        text: `Merge failed: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      });
    }
  };

  if (!isOpen) return null;

  const totalPagesSum = items.reduce((acc, it) => (it.pageCount && it.pageCount > 0 ? acc + it.pageCount : acc), 0);

  return createPortal(
    <div
      className="pdf-merge-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isMerging) onClose();
      }}
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <div className="pdf-merge-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <div className="pdf-merge-header">
          <div className="pdf-merge-title">
            <span>📑</span>
            <span>Merge PDF Files</span>
            <span className="pdf-merge-subtitle">
              ({items.length} file{items.length === 1 ? '' : 's'}
              {totalPagesSum > 0 ? `, ${totalPagesSum} pages` : ''})
            </span>
          </div>
          <button
            type="button"
            className="pdf-merge-close-btn"
            onClick={onClose}
            disabled={isMerging}
            title="Close"
          >
            ✕
          </button>
        </div>

        <div className="pdf-merge-body">
          {/* Left Pane: Reorderable Multi-select PDF List + External Drop Zone */}
          <div className="pdf-merge-list-pane">
            <div className="pdf-merge-list-toolbar">
              <button
                type="button"
                className="pdf-merge-tool-btn"
                onClick={handleAddPdfFiles}
                disabled={isMerging}
                title="Add PDF files"
              >
                + Add PDF
              </button>
              <button
                type="button"
                className="pdf-merge-tool-btn"
                onClick={handleMoveUp}
                disabled={!canMoveUp || isMerging}
                title="Move selected up (Alt+Up)"
              >
                ↑ Up
              </button>
              <button
                type="button"
                className="pdf-merge-tool-btn"
                onClick={handleMoveDown}
                disabled={!canMoveDown || isMerging}
                title="Move selected down (Alt+Down)"
              >
                ↓ Down
              </button>
              <button
                type="button"
                className="pdf-merge-tool-btn danger"
                onClick={handleDeleteSelected}
                disabled={selectedIds.size === 0 || isMerging}
                title="Remove selected (Delete)"
              >
                🗑️ Remove
              </button>
            </div>

            <div
              ref={listZoneRef}
              className={`pdf-merge-drop-zone ${isDragOver ? 'drag-over' : ''}`}
              tabIndex={0}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              onClick={() => {
                setSelectedIds(new Set());
              }}
            >
              {items.map((item, idx) => {
                const isSelected = selectedIds.has(item.id);
                const isPreviewing = previewId === item.id;
                return (
                  <div
                    key={item.id}
                    className={`pdf-merge-item ${isSelected ? 'selected' : ''} ${isPreviewing ? 'previewing' : ''}`}
                    onClick={(e) => handleItemClick(e, item)}
                    title={item.path}
                  >
                    <span className="pdf-merge-item-index">{idx + 1}</span>
                    <div className="pdf-merge-item-info">
                      <span className="pdf-merge-item-name">{item.name}</span>
                      <span className="pdf-merge-item-path">{item.path}</span>
                    </div>
                    <span className="pdf-merge-item-pages">
                      {item.pageCount === null ? '...' : item.pageCount < 0 ? '?' : `${item.pageCount}p`}
                    </span>
                  </div>
                );
              })}

              <div className="pdf-merge-drop-hint">
                Drop PDF files here from Explorer to add them.<br />
                Use Ctrl / Shift + Click for multi-selection.
              </div>
            </div>

            {notice && (
              <div className={`pdf-merge-notice ${notice.isError ? 'error' : ''}`}>
                <span>{notice.text}</span>
                <button
                  type="button"
                  style={{ background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: '12px' }}
                  onClick={() => setNotice(null)}
                >
                  ✕
                </button>
              </div>
            )}
          </div>

          {/* Right Pane: Live PDF Preview */}
          <div className="pdf-merge-preview-pane">
            <div className="pdf-merge-preview-header">
              <span className="pdf-merge-preview-filename" title={previewItem?.path || ''}>
                {previewItem ? `Preview: ${previewItem.name}` : 'Preview'}
              </span>
              <div className="pdf-merge-preview-nav">
                <button
                  type="button"
                  className="pdf-merge-tool-btn"
                  disabled={!previewItem || previewPageNum <= 1 || previewLoading}
                  onClick={() => setPreviewPageNum((p) => Math.max(1, p - 1))}
                  title="Previous Page"
                >
                  ◀
                </button>
                <span className="pdf-merge-preview-page-label">
                  {previewTotalPages > 0 ? `${previewPageNum} / ${previewTotalPages}` : '- / -'}
                </span>
                <button
                  type="button"
                  className="pdf-merge-tool-btn"
                  disabled={!previewItem || previewPageNum >= previewTotalPages || previewLoading}
                  onClick={() => setPreviewPageNum((p) => Math.min(previewTotalPages, p + 1))}
                  title="Next Page"
                >
                  ▶
                </button>
              </div>
            </div>

            <div ref={previewWrapRef} className="pdf-merge-preview-canvas-wrap">
              {!previewItem ? (
                <div className="pdf-merge-preview-placeholder">
                  Select a PDF from the list to preview it.
                </div>
              ) : previewLoading ? (
                <div className="pdf-merge-preview-placeholder">Loading preview...</div>
              ) : previewError ? (
                <div className="pdf-merge-preview-placeholder" style={{ color: '#fca5a5' }}>
                  {previewError}
                </div>
              ) : (
                <canvas ref={canvasRef} />
              )}
            </div>
          </div>
        </div>

        <div className="pdf-merge-footer">
          <div className="pdf-merge-output-group">
            <span className="pdf-merge-output-label">Output:</span>
            <input
              type="text"
              className="pdf-merge-output-input"
              value={outputPath}
              onChange={(e) => setOutputPath(e.target.value)}
              disabled={isMerging}
              placeholder="Output merged PDF path..."
            />
            <button
              type="button"
              className="pdf-merge-tool-btn"
              onClick={handleBrowseOutput}
              disabled={isMerging}
              title="Choose output location"
            >
              Browse...
            </button>
          </div>

          <div className="pdf-merge-actions">
            {isMerging && (
              <span style={{ fontSize: '12px', color: '#38bdf8', marginRight: '4px' }}>
                {mergeProgress || 'Merging...'}
              </span>
            )}
            <button
              type="button"
              className="pdf-merge-btn cancel"
              onClick={onClose}
              disabled={isMerging}
            >
              Cancel
            </button>
            <button
              type="button"
              className="pdf-merge-btn primary"
              onClick={handleMerge}
              disabled={items.length < 2 || isMerging}
            >
              {isMerging ? 'Merging...' : `Merge (${items.length})`}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
