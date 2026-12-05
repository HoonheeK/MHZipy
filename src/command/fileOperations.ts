import { invoke } from '@tauri-apps/api/core';

export interface ClipboardItem {
  paths: string[];
  op: 'copy' | 'move';
}

export const checkPathPermission = (
  targetPath: string,
  editableFolders: string[] = [],
  readonlyFolders: string[] = []
): boolean => {
  // If no rules are defined at all, allow by default for better usability.
  if (editableFolders.length === 0 && readonlyFolders.length === 0) {
    return true;
  }

  let closestRule: { path: string; type: 'allow' | 'deny' } | null = null;

  for (const rule of editableFolders) {
    if (targetPath === rule || targetPath.startsWith(rule + '\\') || targetPath.startsWith(rule + '/')) {
      if (!closestRule || rule.length > closestRule.path.length) {
        closestRule = { path: rule, type: 'allow' };
      }
    }
  }

  for (const rule of readonlyFolders) {
    if (targetPath === rule || targetPath.startsWith(rule + '\\') || targetPath.startsWith(rule + '/')) {
      if (!closestRule || rule.length > closestRule.path.length) {
        closestRule = { path: rule, type: 'deny' };
      }
    }
  }

  return closestRule?.type === 'allow';
};

export const deleteFiles = async (paths: string[]): Promise<boolean> => {
  if (paths.length === 0) return false;
  
  try {
    await invoke('delete_to_trash', { paths });
    return true;
  } catch (error) {
    console.error('Delete failed:', error);
    return false;
  }
};

export const pasteFiles = async (
  sourcePaths: string[],
  targetDir: string,
  op: 'copy' | 'move'
): Promise<string[]> => {
  if (sourcePaths.length === 0) return [];
  try {
    return await invoke<string[]>('paste_entries_batch', {
      sourcePaths,
      targetDir,
      op,
    });
  } catch (error) {
    console.error('Paste/Move failed:', error);
    throw error instanceof Error ? error : new Error(String(error));
  }
};