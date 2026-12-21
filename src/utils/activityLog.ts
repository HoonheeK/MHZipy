import { invoke } from '@tauri-apps/api/core';

/**
 * Write an English file/folder operation entry to MHZipy's rotating `.log` file.
 * Fails silently so logging never interrupts user file operations.
 */
export function logActivity(action: string, detail: string, ok = true): void {
  invoke('write_activity_log', { action, ok, detail }).catch(() => {});
}
