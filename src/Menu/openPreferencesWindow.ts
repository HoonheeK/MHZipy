import { invoke } from '@tauri-apps/api/core';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';

/**
 * Preferences(환경설정) 창을 MHZipy 메인 윈도우와 독립된 별도 OS 윈도우로 엽니다.
 * 이미 열려 있으면 기존 Preferences 창에 포커스를 맞춥니다.
 */
export const openPreferencesWindow = async () => {
  try {
    await invoke('open_preferences_window');
    return;
  } catch (err) {
    console.warn('invoke open_preferences_window fallback to WebviewWindow:', err);
  }

  try {
    const existing = await WebviewWindow.getByLabel('preferences');
    if (existing) {
      await existing.unminimize().catch(() => {});
      await existing.show().catch(() => {});
      await existing.setFocus().catch(() => {});
      return;
    }

    new WebviewWindow('preferences', {
      url: 'index.html?view=preferences',
      title: 'Preferences — MHFiles',
      width: 660,
      height: 620,
      minWidth: 480,
      minHeight: 440,
      decorations: false,
      resizable: true,
      center: true,
    });
  } catch (err) {
    console.error('Failed to open Preferences window:', err);
  }
};
