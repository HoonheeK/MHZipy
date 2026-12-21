import { invoke } from '@tauri-apps/api/core';
import { mkdir, writeTextFile } from '@tauri-apps/plugin-fs';
import { logActivity } from './activityLog';

export type UndoableAction =
  | { type: 'rename'; from: string; to: string }
  | { type: 'move'; pairs: { from: string; to: string }[] }
  | { type: 'copy'; sourcePaths: string[]; targetDir: string; createdPaths: string[] }
  | { type: 'delete'; paths: string[] }
  | { type: 'create_folder'; path: string }
  | { type: 'create_file'; path: string };

export interface UndoRedoResult {
  action: UndoableAction;
  label: string;
  affectedDirs: string[];
  selectPaths?: string[];
}

const MAX_HISTORY = 50;
const undoStack: UndoableAction[] = [];
const redoStack: UndoableAction[] = [];
let inFlight = false;

function getParentDir(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('\\'), cleaned.lastIndexOf('/'));
  if (idx <= 0) return cleaned;
  const parent = cleaned.slice(0, idx);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent;
}

function getBaseName(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('\\'), cleaned.lastIndexOf('/'));
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function uniqueDirs(paths: string[]): string[] {
  const map = new Map<string, string>();
  for (const p of paths) {
    if (!p) continue;
    const key = p.replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '');
    if (!map.has(key)) map.set(key, p);
  }
  return Array.from(map.values());
}

function describeAction(action: UndoableAction): string {
  switch (action.type) {
    case 'rename':
      return `Rename "${getBaseName(action.from)}" → "${getBaseName(action.to)}"`;
    case 'move':
      return action.pairs.length === 1
        ? `Move "${getBaseName(action.pairs[0].from)}"`
        : `Move ${action.pairs.length} items`;
    case 'copy':
      return action.createdPaths.length === 1
        ? `Copy "${getBaseName(action.createdPaths[0])}"`
        : `Copy ${action.createdPaths.length} items`;
    case 'delete':
      return action.paths.length === 1
        ? `Delete "${getBaseName(action.paths[0])}"`
        : `Delete ${action.paths.length} items`;
    case 'create_folder':
      return `Create folder "${getBaseName(action.path)}"`;
    case 'create_file':
      return `Create file "${getBaseName(action.path)}"`;
  }
}

export function pushUndoAction(action: UndoableAction) {
  undoStack.push(action);
  if (undoStack.length > MAX_HISTORY) {
    undoStack.shift();
  }
  // New operation clears redo stack
  redoStack.length = 0;
}

export function canUndo(): boolean {
  return undoStack.length > 0;
}

export function canRedo(): boolean {
  return redoStack.length > 0;
}

export async function performUndo(): Promise<UndoRedoResult | null> {
  if (inFlight || undoStack.length === 0) return null;
  inFlight = true;
  const action = undoStack.pop()!;
  try {
    let affectedDirs: string[] = [];
    let selectPaths: string[] | undefined;

    switch (action.type) {
      case 'rename': {
        await invoke('move_exact_pairs', { pairs: [[action.to, action.from]] });
        affectedDirs = uniqueDirs([getParentDir(action.from), getParentDir(action.to)]);
        selectPaths = [action.from];
        break;
      }
      case 'move': {
        const reversePairs = action.pairs.map((p) => [p.to, p.from]);
        await invoke('move_exact_pairs', { pairs: reversePairs });
        affectedDirs = uniqueDirs([
          ...action.pairs.map((p) => getParentDir(p.from)),
          ...action.pairs.map((p) => getParentDir(p.to)),
        ]);
        selectPaths = action.pairs.map((p) => p.from);
        break;
      }
      case 'copy': {
        // Move copied items to Recycle Bin
        await invoke('delete_to_trash', { paths: action.createdPaths });
        affectedDirs = uniqueDirs([action.targetDir, ...action.createdPaths.map(getParentDir)]);
        break;
      }
      case 'delete': {
        const restored = await invoke<string[]>('restore_from_trash', { paths: action.paths });
        affectedDirs = uniqueDirs(action.paths.map(getParentDir));
        selectPaths = restored.length > 0 ? restored : action.paths;
        break;
      }
      case 'create_folder':
      case 'create_file': {
        await invoke('delete_to_trash', { paths: [action.path] });
        affectedDirs = uniqueDirs([getParentDir(action.path)]);
        break;
      }
    }

    redoStack.push(action);
    const label = describeAction(action);
    logActivity('UNDO', label);
    return { action, label, affectedDirs, selectPaths };
  } catch (err) {
    // Keep action on undo stack if undo failed
    undoStack.push(action);
    logActivity('UNDO', `${describeAction(action)} | error="${String(err)}"`, false);
    throw err;
  } finally {
    inFlight = false;
  }
}

export async function performRedo(): Promise<UndoRedoResult | null> {
  if (inFlight || redoStack.length === 0) return null;
  inFlight = true;
  const action = redoStack.pop()!;
  try {
    let affectedDirs: string[] = [];
    let selectPaths: string[] | undefined;

    switch (action.type) {
      case 'rename': {
        await invoke('move_exact_pairs', { pairs: [[action.from, action.to]] });
        affectedDirs = uniqueDirs([getParentDir(action.from), getParentDir(action.to)]);
        selectPaths = [action.to];
        break;
      }
      case 'move': {
        const forwardPairs = action.pairs.map((p) => [p.from, p.to]);
        await invoke('move_exact_pairs', { pairs: forwardPairs });
        affectedDirs = uniqueDirs([
          ...action.pairs.map((p) => getParentDir(p.from)),
          ...action.pairs.map((p) => getParentDir(p.to)),
        ]);
        selectPaths = action.pairs.map((p) => p.to);
        break;
      }
      case 'copy': {
        const created = await invoke<string[]>('paste_entries_batch', {
          sourcePaths: action.sourcePaths,
          targetDir: action.targetDir,
          op: 'copy',
        });
        action.createdPaths = created;
        affectedDirs = uniqueDirs([action.targetDir]);
        selectPaths = created;
        break;
      }
      case 'delete': {
        await invoke('delete_to_trash', { paths: action.paths });
        affectedDirs = uniqueDirs(action.paths.map(getParentDir));
        break;
      }
      case 'create_folder': {
        await mkdir(action.path);
        affectedDirs = uniqueDirs([getParentDir(action.path)]);
        selectPaths = [action.path];
        break;
      }
      case 'create_file': {
        await writeTextFile(action.path, '');
        affectedDirs = uniqueDirs([getParentDir(action.path)]);
        selectPaths = [action.path];
        break;
      }
    }

    undoStack.push(action);
    const label = describeAction(action);
    logActivity('REDO', label);
    return { action, label, affectedDirs, selectPaths };
  } catch (err) {
    redoStack.push(action);
    logActivity('REDO', `${describeAction(action)} | error="${String(err)}"`, false);
    throw err;
  } finally {
    inFlight = false;
  }
}
