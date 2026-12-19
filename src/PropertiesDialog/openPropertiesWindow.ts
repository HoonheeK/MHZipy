import { invoke } from '@tauri-apps/api/core';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { getCurrentWindow } from '@tauri-apps/api/window';

/**
 * 선택한 파일/폴더(단일 또는 복수)의 Properties(속성) 창을 별도의 윈도우로 엽니다.
 */
export const openPropertiesWindow = async (paths: string[], title?: string) => {
  const cleanPaths = paths.map((p) => p.trim()).filter(Boolean);
  if (cleanPaths.length === 0) return;

  try {
    await invoke('open_properties_window', {
      paths: cleanPaths,
      title: title || null,
    });
    return;
  } catch (err) {
    console.warn('invoke open_properties_window fallback to WebviewWindow:', err);
  }

  try {
    let posX: number | undefined;
    let posY: number | undefined;
    try {
      const pos = await getCurrentWindow().outerPosition();
      posX = Math.max(0, pos.x + 80);
      posY = Math.max(0, pos.y + 60);
    } catch {}

    const jsonPaths = JSON.stringify(cleanPaths);
    const label = `properties-${Date.now()}`;
    new WebviewWindow(label, {
      url: `index.html?view=properties&paths=${encodeURIComponent(jsonPaths)}`,
      title: `${title || 'Properties'}`,
      width: 450,
      height: 510,
      minWidth: 380,
      minHeight: 420,
      decorations: false,
      ...(posX !== undefined && posY !== undefined ? { x: posX, y: posY } : {}),
    });
  } catch (err) {
    console.error('Failed to open Properties window:', err);
  }
};
