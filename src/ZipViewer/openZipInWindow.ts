import { invoke } from '@tauri-apps/api/core';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { message } from '@tauri-apps/plugin-dialog';

export interface ZipFileTarget {
  path: string;
  name: string;
}

/**
 * ZIP 파일을 별도의 전용 ZIP 뷰어 윈도우로 엽니다.
 */
export const openZipInWindow = async (file: ZipFileTarget) => {
  if (!file.path) return;

  try {
    await invoke('open_zip_viewer_window', {
      zipPath: file.path,
      title: file.name,
    });
    return;
  } catch (err) {
    console.warn('invoke open_zip_viewer_window fallback to WebviewWindow:', err);
  }

  const sanitizedPath = file.path.replace(/[^a-zA-Z0-9-_]/g, '_');
  const windowLabel = `zip-viewer-${sanitizedPath}`;

  try {
    const existingWin = await WebviewWindow.getByLabel(windowLabel);
    if (existingWin) {
      await existingWin.unminimize();
      await existingWin.setFocus();
      return;
    }
  } catch {
    // Window does not exist yet
  }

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
      url: `index.html?view=zip-viewer&filePath=${encodeURIComponent(file.path)}&title=${encodeURIComponent(file.name)}`,
      title: `${file.name} - MHFiles ZIP Viewer`,
      width: 760,
      height: 580,
      minWidth: 520,
      minHeight: 380,
      decorations: false,
      ...(posX !== undefined && posY !== undefined ? { x: posX, y: posY } : {}),
    });

    webview.once('tauri://error', (e) => {
      console.error('ZIP Viewer Window creation error:', e);
    });
  } catch (error) {
    console.error('Failed to open ZIP viewer:', error);
    await message(`Failed to open ZIP viewer: ${String(error)}`, {
      title: 'Error',
      kind: 'error',
    });
  }
};
