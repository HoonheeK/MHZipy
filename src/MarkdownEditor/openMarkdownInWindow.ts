import { invoke } from '@tauri-apps/api/core';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { message } from '@tauri-apps/plugin-dialog';
import i18n from '../i18n';

export interface MarkdownFileTarget {
  path: string;
  name: string;
}

/**
 * Open a Markdown or Text file in the Markdown Editor window.
 * By default reuses the active Markdown Editor window (multi-file Combobox).
 * Pass `{ forceNewWindow: true }` to open in a separate dedicated window.
 */
export const openMarkdownInWindow = async (
  file: MarkdownFileTarget,
  options?: { forceNewWindow?: boolean }
) => {
  const forceNewWindow = Boolean(options?.forceNewWindow);

  if (file.path) {
    try {
      await invoke('open_markdown_editor_window', {
        filePath: file.path,
        title: file.name,
        forceNewWindow,
      });
      return;
    } catch (err) {
      console.warn('invoke open_markdown_editor_window fallback to WebviewWindow:', err);
    }
  }

  const sanitizedPath = file.path.replace(/[^a-zA-Z0-9-_]/g, '_');
  const windowLabel = forceNewWindow
    ? `md-editor-${Date.now()}-${sanitizedPath.slice(-16)}`
    : `md-editor-${sanitizedPath}`;

  if (!forceNewWindow) {
    try {
      const existingWin = await WebviewWindow.getByLabel(windowLabel);
      if (existingWin) {
        await existingWin.unminimize();
        await existingWin.setFocus();
        return;
      }
    } catch {
      // window does not exist yet
    }
  }

  try {
    let posX: number | undefined;
    let posY: number | undefined;
    try {
      const currentWin = getCurrentWindow();
      const position = await currentWin.outerPosition();
      posX = Math.max(0, position.x + 40);
      posY = Math.max(0, position.y + 40);
    } catch (e) {
      console.warn('Failed to get current window position:', e);
    }

    const currentLang = i18n.language || 'en';
    const webview = new WebviewWindow(windowLabel, {
      url: `index.html?view=markdown-editor&filePath=${encodeURIComponent(file.path)}&title=${encodeURIComponent(file.name)}&lang=${encodeURIComponent(currentLang)}`,
      title: `${file.name} - MHFiles Markdown Editor`,
      width: 1080,
      height: 760,
      minWidth: 600,
      minHeight: 450,
      decorations: false,
      ...(posX !== undefined && posY !== undefined ? { x: posX, y: posY } : {}),
    });

    webview.once('tauri://error', (e) => {
      console.error('Markdown Editor Window creation error:', e);
    });
  } catch (error) {
    console.error('Failed to open Markdown Editor:', error);
    await message(`Failed to open Markdown Editor: ${String(error)}`, {
      title: 'Error',
      kind: 'error',
    });
  }
};

/**
 * 빈 Markdown Editor 윈도우를 엽니다 (드래그 앤 드롭으로 파일 열기 또는 이전 세션 복원용).
 */
export const openEmptyMarkdownEditor = async (options?: { forceNewWindow?: boolean }) => {
  const forceNewWindow = Boolean(options?.forceNewWindow);
  try {
    await invoke('open_empty_markdown_editor_window', { forceNewWindow });
    return;
  } catch (err) {
    console.warn('invoke open_empty_markdown_editor_window fallback to WebviewWindow:', err);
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

    const windowLabel = `md-editor-empty-${Date.now()}`;
    const webview = new WebviewWindow(windowLabel, {
      url: 'index.html?view=markdown-editor',
      title: 'MHFiles Markdown Editor',
      width: 1080,
      height: 760,
      minWidth: 600,
      minHeight: 450,
      decorations: false,
      ...(posX !== undefined && posY !== undefined ? { x: posX, y: posY } : {}),
    });

    webview.once('tauri://error', (e) => {
      console.error('Empty Markdown Editor window creation error:', e);
    });
  } catch (error) {
    console.error('Failed to open empty Markdown Editor:', error);
    await message(`Failed to open Markdown Editor: ${String(error)}`, {
      title: 'Error',
      kind: 'error',
    });
  }
};
