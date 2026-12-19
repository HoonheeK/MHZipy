import { invoke } from '@tauri-apps/api/core';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { message } from '@tauri-apps/plugin-dialog';

export interface PdfFile {
  path: string;
  name: string;
}

/**
 * Acrobat PDF 스타일의 별도 Modeless 인쇄 다이얼로그 윈도우를 엽니다.
 *
 * @param file 인쇄할 PDF 파일 정보 (경로 및 이름)
 * @param currentPage 현재 표시 중인 페이지 번호 (기본값: 1)
 * @param totalPages 전체 페이지 수 (기본값: 1)
 * @param storageId IndexedDB 캐시 키 (선택)
 */
export const openPdfPrintDialog = async (
  file: PdfFile,
  currentPage = 1,
  totalPages = 1,
  storageId = ''
) => {
  try {
    await invoke('open_pdf_print_dialog', {
      pdfPath: file.path,
      storageId,
      title: file.name,
      currentPage,
      totalPages,
      password: null,
    });
    return;
  } catch (err) {
    console.warn('invoke open_pdf_print_dialog fallback to WebviewWindow:', err);
  }

  const cleanKey = (file.path || file.name).replace(/[^a-zA-Z0-9-_]/g, '').slice(-16);
  const pathHash = hashPathString(file.path || file.name);
  const dialogLabel = `pdf-print-dialog-${cleanKey || 'doc'}-${pathHash}`;

  try {
    const existingWin = await WebviewWindow.getByLabel(dialogLabel);
    if (existingWin) {
      await existingWin.setFocus();
      return;
    }
  } catch (e) {}

  try {
    let posX: number | undefined;
    let posY: number | undefined;
    try {
      const currentWin = getCurrentWindow();
      const position = await currentWin.outerPosition();
      posX = position.x + 60;
      posY = position.y + 45;
    } catch (e) {}

    const url = `print-dialog.html?pdfPath=${encodeURIComponent(file.path)}&storageId=${encodeURIComponent(storageId)}&title=${encodeURIComponent(file.name)}&currentPage=${currentPage}&totalPages=${totalPages}`;
    const printWin = new WebviewWindow(dialogLabel, {
      url,
      title: `Print - ${file.name}`,
      width: 960,
      height: 710,
      minWidth: 820,
      minHeight: 580,
      decorations: false,
      resizable: true,
      ...(posX !== undefined && posY !== undefined ? { x: posX, y: posY } : {}),
    });

    printWin.once('tauri://error', (e) => {
      console.error('Print dialog window creation error:', e);
    });
  } catch (error) {
    console.error('Failed to open print dialog:', error);
    await message(`Failed to open print dialog: ${String(error)}`, {
      title: 'Print Error',
      kind: 'error',
    });
  }
};

/**
 * PDF 파일을 새 창에서 엽니다.
 * PDF 렌더링을 처리하는 `viewer.html`을 사용합니다.
 * 이 함수는 PDFWorker.tsx의 구현을 참고하여 작성되었습니다.
 *
 * @param file PDF 파일의 경로와 이름을 포함하는 객체.
 */
/**
 * 문자열의 고유 해시값을 계산합니다 (한글/특수문자 경로 지원용).
 */
const hashPathString = (str: string): string => {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash) ^ str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(16);
};

export const openPdfInWindow = async (
  file: PdfFile,
  options?: { forceNewWindow?: boolean }
) => {
  const forceNewWindow = Boolean(options?.forceNewWindow);

  // Rust 백엔드의 활성/예열된(Pre-warmed) PDF 뷰어 윈도우 재사용 (forceNewWindow가 true면 별도 새 창 생성)
  if (file.path) {
    try {
      await invoke('open_pdf_viewer_window', {
        pdfPath: file.path,
        title: file.name,
        forceNewWindow,
      });
      return;
    } catch (err) {
      console.warn('invoke open_pdf_viewer_window fallback to WebviewWindow:', err);
    }
  }

  const cleanKey = (file.path || file.name).replace(/[^a-zA-Z0-9-_]/g, '').slice(-16);
  const pathHash = hashPathString(file.path || file.name);
  const windowLabel = forceNewWindow
    ? `pdf-viewer-${Date.now()}-${pathHash}`
    : `pdf-viewer-${cleanKey || 'doc'}-${pathHash}`;

  try {
    const existingWin = await WebviewWindow.getByLabel(windowLabel);
    if (existingWin) {
      await existingWin.setFocus();
      return;
    }
  } catch (e) {
  }

  try {
    // 현재 창의 위치를 가져와서 같은 모니터에 새 창을 띄움
    let posX: number | undefined;
    let posY: number | undefined;
    try {
      const currentWin = getCurrentWindow();
      const position = await currentWin.outerPosition();
      posX = position.x + 50;
      posY = position.y + 50;
    } catch (e) {
      console.warn('현재 창 위치를 가져올 수 없습니다:', e);
    }

    const webview = new WebviewWindow(windowLabel, {
      url: `viewer.html?pdfPath=${encodeURIComponent(file.path)}&title=${encodeURIComponent(file.name)}`,
      title: file.name,
      width: 1100,
      height: 850,
      minWidth: 500,
      minHeight: 400,
      decorations: false,
      ...(posX !== undefined && posY !== undefined ? { x: posX, y: posY } : {})
    });

    webview.once('tauri://error', function (e) {
      console.error('Window creation error:', e);
    });

    console.log(`PDF 뷰어 윈도우 시작됨: ${file.name}`);
  } catch (error) {
    console.error('Failed to open PDF file:', error);
    await message(`Failed to open PDF file: ${String(error)}`, {
      title: 'Error',
      kind: 'error'
    });
  }
};

/**
 * 빈 PDF 뷰어 윈도우를 엽니다 (드래그 앤 드롭으로 PDF 열기 또는 이전 세션 복원용).
 */
export const openEmptyPdfViewer = async (options?: { forceNewWindow?: boolean }) => {
  const forceNewWindow = Boolean(options?.forceNewWindow);
  try {
    await invoke('open_empty_pdf_viewer_window', { forceNewWindow });
    return;
  } catch (err) {
    console.warn('invoke open_empty_pdf_viewer_window fallback to WebviewWindow:', err);
  }

  try {
    let posX: number | undefined;
    let posY: number | undefined;
    try {
      const currentWin = getCurrentWindow();
      const position = await currentWin.outerPosition();
      posX = position.x + 50;
      posY = position.y + 50;
    } catch {}

    const windowLabel = `pdf-viewer-empty-${Date.now()}`;
    const webview = new WebviewWindow(windowLabel, {
      url: 'viewer.html',
      title: 'PDF Viewer',
      width: 1100,
      height: 850,
      minWidth: 500,
      minHeight: 400,
      decorations: false,
      ...(posX !== undefined && posY !== undefined ? { x: posX, y: posY } : {}),
    });

    webview.once('tauri://error', (e) => {
      console.error('Empty PDF Viewer window creation error:', e);
    });
  } catch (error) {
    console.error('Failed to open empty PDF Viewer:', error);
    await message(`Failed to open PDF Viewer: ${String(error)}`, {
      title: 'Error',
      kind: 'error',
    });
  }
};