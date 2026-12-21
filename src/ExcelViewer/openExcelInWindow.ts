import { invoke } from '@tauri-apps/api/core';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { message } from '@tauri-apps/plugin-dialog';

export interface ExcelFileTarget {
  path: string;
  name: string;
}

export const EXCEL_PREVIEW_EXTENSIONS = new Set([
  'xlsx',
  'xls',
  'xlsm',
  'xlsb',
  'ods',
  'csv',
  'tsv',
]);

export function isExcelPreviewableFile(fileNameOrPath: string): boolean {
  if (!fileNameOrPath) return false;
  const dot = fileNameOrPath.lastIndexOf('.');
  if (dot < 0) return false;
  const ext = fileNameOrPath.slice(dot + 1).toLowerCase();
  return EXCEL_PREVIEW_EXTENSIONS.has(ext);
}

/**
 * Excel / CSV 파일을 별도의 독립 Excel Preview 윈도우(멀티 파일 탭 지원)로 엽니다.
 * 기본값은 기존 열린 Excel Preview 창에 새 탭으로 추가하며, forceNewWindow: true 시 별도 창으로 엽니다.
 */
export const openExcelInWindow = async (
  file: ExcelFileTarget,
  options?: { forceNewWindow?: boolean }
) => {
  if (!file.path) return;
  const forceNewWindow = Boolean(options?.forceNewWindow);

  try {
    await invoke('open_excel_preview_window', {
      filePath: file.path,
      title: file.name,
      forceNewWindow,
    });
    return;
  } catch (err) {
    console.warn('invoke open_excel_preview_window fallback to WebviewWindow:', err);
  }

  const windowLabel = `excel-viewer-${Date.now()}`;
  try {
    let posX: number | undefined;
    let posY: number | undefined;
    try {
      const currentWin = getCurrentWindow();
      const position = await currentWin.outerPosition();
      posX = Math.max(0, position.x + 40);
      posY = Math.max(0, position.y + 40);
    } catch {}

    const webview = new WebviewWindow(windowLabel, {
      url: `index.html?view=excel-viewer&filePath=${encodeURIComponent(file.path)}&title=${encodeURIComponent(file.name)}`,
      title: `${file.name} — MHFiles Excel Preview`,
      width: 1160,
      height: 760,
      minWidth: 640,
      minHeight: 440,
      decorations: false,
      ...(posX !== undefined && posY !== undefined ? { x: posX, y: posY } : {}),
    });

    webview.once('tauri://error', (e) => {
      console.error('Excel Preview Window creation error:', e);
    });
  } catch (error) {
    console.error('Failed to open Excel Preview:', error);
    await message(`Failed to open Excel Preview: ${String(error)}`, {
      title: 'Error',
      kind: 'error',
    });
  }
};

/**
 * 빈 Excel Preview 독립 윈도우를 엽니다 (드래그 앤 드롭 또는 파일 열기용).
 */
export const openEmptyExcelViewer = async (options?: { forceNewWindow?: boolean }) => {
  const forceNewWindow = Boolean(options?.forceNewWindow);
  try {
    await invoke('open_empty_excel_viewer_window', { forceNewWindow });
    return;
  } catch (err) {
    console.warn('invoke open_empty_excel_viewer_window fallback to WebviewWindow:', err);
  }

  try {
    new WebviewWindow(`excel-viewer-${Date.now()}`, {
      url: 'index.html?view=excel-viewer',
      title: 'MHFiles Excel Preview',
      width: 1160,
      height: 760,
      minWidth: 640,
      minHeight: 440,
      decorations: false,
      center: true,
    });
  } catch (error) {
    console.error('Failed to open empty Excel Preview:', error);
    await message(`Failed to open Excel Preview: ${String(error)}`, {
      title: 'Error',
      kind: 'error',
    });
  }
};
