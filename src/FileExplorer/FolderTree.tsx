import { useState, useEffect, useRef, memo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { checkPathPermission } from '../command/fileOperations';
import { getDragPayload, consumeDragPayload, resolveExternalDropPaths, decideExternalDropOp } from '../utils/crossWindowDrag';
import { highlightFirstContextMenuItem } from './useContextMenuKeyboard';
import { openPropertiesWindow } from '../PropertiesDialog/openPropertiesWindow';

const folderNameCollator = new Intl.Collator(undefined, { numeric: true });

export function normalizeWinPath(p: string): string {
  if (!p) return '';
  if (p === 'My PC') return 'my pc';
  let norm = p.trim().replace(/\//g, '\\');
  // 드라이브 루트(예: C:\)가 아닌 경우 끝의 백슬래시 제거
  while (norm.length > 3 && norm.endsWith('\\')) {
    norm = norm.slice(0, -1);
  }
  if (/^[a-zA-Z]:$/.test(norm)) {
    norm += '\\';
  }
  return norm.toLowerCase();
}

export function cleanDisplayPath(p: string): string {
  if (!p) return '';
  if (p === 'My PC') return 'My PC';
  let cleaned = p.trim().replace(/\//g, '\\');
  while (cleaned.length > 3 && cleaned.endsWith('\\')) {
    cleaned = cleaned.slice(0, -1);
  }
  if (/^[a-zA-Z]:$/.test(cleaned)) {
    cleaned += '\\';
  }
  return cleaned;
}

export function getAncestorPaths(targetPath: string): string[] {
  const cleaned = cleanDisplayPath(targetPath);
  if (!cleaned || cleaned === 'My PC') return ['My PC'];

  const ancestors: string[] = ['My PC'];

  // Windows 드라이브 경로 (예: C:\Users\foo\bar)
  if (/^[a-zA-Z]:\\/.test(cleaned)) {
    const driveRoot = cleaned.slice(0, 3); // e.g. "C:\\"
    if (cleaned.length > 3) {
      ancestors.push(driveRoot);
      const restParts = cleaned.slice(3).split('\\').filter(Boolean);
      let acc = driveRoot.slice(0, 2); // "C:"
      // 자기 자신(마지막 세그먼트)을 제외한 조상 경로들만 추가
      for (let i = 0; i < restParts.length - 1; i++) {
        acc += '\\' + restParts[i];
        ancestors.push(acc);
      }
    }
    return ancestors;
  }

  // UNC 경로 (예: \\server\share\a\b)
  if (cleaned.startsWith('\\\\')) {
    const parts = cleaned.slice(2).split('\\').filter(Boolean);
    if (parts.length >= 2) {
      let acc = `\\\\${parts[0]}\\${parts[1]}`;
      if (parts.length > 2) {
        ancestors.push(acc);
        for (let i = 2; i < parts.length - 1; i++) {
          acc += '\\' + parts[i];
          ancestors.push(acc);
        }
      }
    }
    return ancestors;
  }

  return ancestors;
}

function isSameFolderList(
  prev: { name: string; path: string }[],
  next: { name: string; path: string }[]
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (prev[i].path !== next[i].path || prev[i].name !== next[i].name) return false;
  }
  return true;
}

export interface WebFolderBadgeInfo {
  wfName: string;
  isOpen: boolean;
  uploadUnlocked: boolean;
  safetyLevel: string;
  isCurrentTarget?: boolean;
  subpathLabel?: string;
}

export interface TreeRefreshSignal {
  seq: number;
  // null = full tree refresh (explicit F5 / Toolbar Refresh / cross-window broadcast)
  // string[] = normalized folder paths whose direct children should re-read
  paths: string[] | null;
}

export interface FolderTreeSharedState {
  activePath: string;
  selectedPaths: Set<string>;
  renamingPath: string | null;
}

function isSubtreeMatch(normAncestor: string, normTarget: string): boolean {
  if (!normAncestor || !normTarget) return false;
  if (normAncestor === 'my pc') return true;
  if (normTarget === normAncestor) return true;
  if (normAncestor.endsWith('\\')) return normTarget.startsWith(normAncestor);
  return normTarget.startsWith(normAncestor + '\\');
}

function subtreeSetDiffers(
  normSelf: string,
  prevSet?: Set<string>,
  nextSet?: Set<string>
): boolean {
  if (prevSet === nextSet) return false;
  if (prevSet) {
    for (const p of prevSet) {
      if (isSubtreeMatch(normSelf, p) && (!nextSet || !nextSet.has(p))) {
        return true;
      }
    }
  }
  if (nextSet) {
    for (const p of nextSet) {
      if (isSubtreeMatch(normSelf, p) && (!prevSet || !prevSet.has(p))) {
        return true;
      }
    }
  }
  return false;
}

function subtreeClipboardAffected(
  normSelf: string,
  clipboard?: { paths: string[]; op: 'copy' | 'move' } | null
): boolean {
  if (!clipboard || clipboard.op !== 'move') return false;
  for (const p of clipboard.paths) {
    if (isSubtreeMatch(normSelf, normalizeWinPath(p))) return true;
  }
  return false;
}

function subtreeBadgesDiffer(
  normSelf: string,
  prevBadges?: Record<string, WebFolderBadgeInfo>,
  nextBadges?: Record<string, WebFolderBadgeInfo>
): boolean {
  if (prevBadges === nextBadges) return false;
  if (prevBadges) {
    for (const key of Object.keys(prevBadges)) {
      if (isSubtreeMatch(normSelf, normalizeWinPath(key))) {
        if (!nextBadges || nextBadges[key] !== prevBadges[key]) return true;
      }
    }
  }
  if (nextBadges) {
    for (const key of Object.keys(nextBadges)) {
      if (isSubtreeMatch(normSelf, normalizeWinPath(key))) {
        if (!prevBadges || prevBadges[key] !== nextBadges[key]) return true;
      }
    }
  }
  return false;
}

interface FolderTreeProps {
  path: string;
  name: string;
  onSelect: (paths: string | string[], multi: boolean) => void;
  activePath?: string | null;
  selectedPaths: Set<string>;
  selectedPathsNormalized?: Set<string>;
  expandedPaths: Set<string>;
  expandedPathsNormalized?: Set<string>;
  scrollToTarget?: { path: string; seq: number } | null;
  onToggleExpand: (path: string) => void;
  onMove: (sourcePaths: string[], targetDir: string, op: 'move' | 'copy', isExternal?: boolean) => void;
  refreshTrigger?: number;
  treeRefreshSignal?: TreeRefreshSignal;
  treeStateRef?: React.RefObject<FolderTreeSharedState>;
  onContextMenu?: (e: React.MouseEvent, path: string) => void;
  clipboard?: { paths: string[]; op: 'copy' | 'move' } | null;
  editableFolders?: string[];
  readonlyFolders?: string[];
  allowedPaths?: string[];
  renamingPath?: string | null;
  onStartRename?: (path: string, currentName: string) => void;
  onFinishRename?: () => void;
  onCancelRename?: () => void;
  renameText?: string;
  onRenameTextChange?: (text: string) => void;
  showMessage?: (title: string, message: string) => void;
  webFolderBadges?: Record<string, WebFolderBadgeInfo>;
  isRoot?: boolean;
  depth?: number;
}

function areFolderTreePropsEqual(prev: FolderTreeProps, next: FolderTreeProps): boolean {
  if (
    prev.path !== next.path ||
    prev.name !== next.name ||
    prev.depth !== next.depth ||
    prev.isRoot !== next.isRoot ||
    prev.allowedPaths !== next.allowedPaths ||
    prev.editableFolders !== next.editableFolders ||
    prev.readonlyFolders !== next.readonlyFolders ||
    prev.onSelect !== next.onSelect ||
    prev.onToggleExpand !== next.onToggleExpand ||
    prev.onMove !== next.onMove ||
    prev.onContextMenu !== next.onContextMenu ||
    prev.onStartRename !== next.onStartRename ||
    prev.onFinishRename !== next.onFinishRename ||
    prev.onCancelRename !== next.onCancelRename ||
    prev.onRenameTextChange !== next.onRenameTextChange ||
    prev.showMessage !== next.showMessage ||
    prev.treeStateRef !== next.treeStateRef
  ) {
    return false;
  }

  const normSelf = normalizeWinPath(next.path);

  const prevExp = prev.expandedPathsNormalized
    ? prev.expandedPathsNormalized.has(normSelf)
    : prev.expandedPaths.has(next.path);
  const nextExp = next.expandedPathsNormalized
    ? next.expandedPathsNormalized.has(normSelf)
    : next.expandedPaths.has(next.path);
  if (prevExp !== nextExp) return false;

  const prevSel = prev.selectedPathsNormalized
    ? prev.selectedPathsNormalized.has(normSelf)
    : prev.selectedPaths.has(next.path);
  const nextSel = next.selectedPathsNormalized
    ? next.selectedPathsNormalized.has(normSelf)
    : next.selectedPaths.has(next.path);
  if (prevSel !== nextSel) return false;

  const prevCut = prev.clipboard?.op === 'move' && prev.clipboard.paths.includes(next.path);
  const nextCut = next.clipboard?.op === 'move' && next.clipboard.paths.includes(next.path);
  if (prevCut !== nextCut) return false;

  const prevRenSelf = prev.renamingPath === next.path;
  const nextRenSelf = next.renamingPath === next.path;
  if (prevRenSelf !== nextRenSelf) return false;
  if (nextRenSelf && prev.renameText !== next.renameText) return false;

  const prevScrollSelf = prev.scrollToTarget && normalizeWinPath(prev.scrollToTarget.path) === normSelf
    ? prev.scrollToTarget.seq
    : 0;
  const nextScrollSelf = next.scrollToTarget && normalizeWinPath(next.scrollToTarget.path) === normSelf
    ? next.scrollToTarget.seq
    : 0;
  if (prevScrollSelf !== nextScrollSelf) return false;

  const badgeKey = next.path.replace(/[\\/]+$/, '').toLowerCase();
  if (prev.webFolderBadges?.[badgeKey] !== next.webFolderBadges?.[badgeKey]) return false;

  // 접혀있는 노드는 자식이 렌더링되지 않으므로, activePath 자동 펼침 조건 외에는 리렌더 불필요
  if (!nextExp) {
    if (next.activePath && next.activePath !== prev.activePath) {
      const nextActiveNorm = normalizeWinPath(next.activePath);
      if (normSelf === 'my pc' || (nextActiveNorm !== normSelf && isSubtreeMatch(normSelf, nextActiveNorm))) {
        return false;
      }
    }
    return true;
  }

  // 펼쳐진 노드는 하위 서브트리에 영향을 주는 변경만 전파
  if (prev.treeRefreshSignal !== next.treeRefreshSignal) {
    if (!next.treeRefreshSignal || next.treeRefreshSignal.paths === null) return false;
    for (const targetNorm of next.treeRefreshSignal.paths) {
      if (isSubtreeMatch(normSelf, targetNorm)) return false;
    }
  } else if (prev.treeRefreshSignal === undefined && prev.refreshTrigger !== next.refreshTrigger) {
    return false;
  }

  if (subtreeSetDiffers(normSelf, prev.selectedPathsNormalized, next.selectedPathsNormalized)) {
    return false;
  }
  if (subtreeSetDiffers(normSelf, prev.expandedPathsNormalized, next.expandedPathsNormalized)) {
    return false;
  }

  if (prev.activePath !== next.activePath && next.activePath) {
    if (isSubtreeMatch(normSelf, normalizeWinPath(next.activePath))) return false;
  }

  if (prev.scrollToTarget !== next.scrollToTarget && next.scrollToTarget) {
    if (isSubtreeMatch(normSelf, normalizeWinPath(next.scrollToTarget.path))) return false;
  }

  if (prev.renamingPath !== next.renamingPath) {
    if (
      (prev.renamingPath && isSubtreeMatch(normSelf, normalizeWinPath(prev.renamingPath))) ||
      (next.renamingPath && isSubtreeMatch(normSelf, normalizeWinPath(next.renamingPath)))
    ) {
      return false;
    }
  } else if (next.renamingPath && prev.renameText !== next.renameText) {
    if (isSubtreeMatch(normSelf, normalizeWinPath(next.renamingPath))) return false;
  }

  if (prev.clipboard !== next.clipboard) {
    if (subtreeClipboardAffected(normSelf, prev.clipboard) || subtreeClipboardAffected(normSelf, next.clipboard)) {
      return false;
    }
  }

  if (subtreeBadgesDiffer(normSelf, prev.webFolderBadges, next.webFolderBadges)) {
    return false;
  }

  return true;
}

const FolderTree = memo(function FolderTree({ path, name, onSelect, activePath, selectedPaths, selectedPathsNormalized, expandedPaths, expandedPathsNormalized, scrollToTarget, onToggleExpand, onMove, refreshTrigger, treeRefreshSignal, treeStateRef, onContextMenu, clipboard, editableFolders, readonlyFolders, allowedPaths, renamingPath, onStartRename, onFinishRename, onCancelRename, renameText, onRenameTextChange, showMessage, webFolderBadges, isRoot: _isRoot, depth = 0 }: FolderTreeProps) {
  const isAncestorOf = (ancestor: string, descendant: string) => {
    const normAnc = normalizeWinPath(ancestor);
    const normDesc = normalizeWinPath(descendant);
    if (!normAnc || !normDesc) return false;
    if (!normDesc.startsWith(normAnc)) return false;
    if (normDesc.length === normAnc.length) return true;
    if (normAnc.endsWith('\\')) return true;
    return normDesc[normAnc.length] === '\\';
  };

  if (allowedPaths && path !== 'My PC' && !allowedPaths.some(allowed => isAncestorOf(path, allowed) || isAncestorOf(allowed, path))) {
    return null;
  }
  const [subFolders, setSubFolders] = useState<{ name: string; path: string }[]>([]);
  const [dragOverMode, setDragOverMode] = useState<'move' | 'copy' | null>(null);
  const nodeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!dragOverMode) return;
    const clear = () => setDragOverMode(null);
    window.addEventListener('dragend', clear);
    window.addEventListener('drop', clear);
    return () => {
      window.removeEventListener('dragend', clear);
      window.removeEventListener('drop', clear);
    };
  }, [dragOverMode]);

  const normalizedSelf = normalizeWinPath(path);
  const isExpanded = expandedPathsNormalized
    ? expandedPathsNormalized.has(normalizedSelf)
    : expandedPaths.has(path);
  const isSelected = selectedPathsNormalized
    ? selectedPathsNormalized.has(normalizedSelf)
    : selectedPaths.has(path);
  const isEditable = checkPathPermission(path, editableFolders, readonlyFolders);
  const isCut = clipboard?.op === 'move' && clipboard.paths.includes(path);
  const scrollTargetSeq = scrollToTarget && normalizeWinPath(scrollToTarget.path) === normalizedSelf
    ? scrollToTarget.seq
    : 0;

  useEffect(() => {
    if ((isSelected || scrollTargetSeq > 0) && nodeRef.current) {
      const timer = setTimeout(() => {
        if (!nodeRef.current) return;
        
        // 현재 포커스된 요소가 이 경로를 가진 폴더 노드인 경우 (마우스 클릭 또는 방향키 이동)
        // 단, Quick Access 등에서 명시적 스크롤 요청(scrollTargetSeq)이 온 경우에는 스크롤 수행
        const activeEl = document.activeElement as HTMLElement;
        if (!scrollTargetSeq && activeEl && activeEl.classList.contains('folder-tree-node') && normalizeWinPath(activeEl.dataset.path || '') === normalizedSelf) {
          return;
        }

        // 동일한 경로를 가진 모든 노드를 찾습니다 (예: OneDrive가 루트 및 C드라이브 하위에 모두 존재하는 경우)
        const allNodes = document.querySelectorAll('.folder-tree-node');
        const nodesForPath = Array.from(allNodes).filter(
          (node) => normalizeWinPath((node as HTMLElement).dataset.path || '') === normalizedSelf
        );
        
        // 화면이 위아래로 튀는 현상을 방지하기 위해 중복된 노드 중 첫 번째 노드만 스크롤합니다.
        if (nodesForPath.length > 0 && nodesForPath[0] === nodeRef.current) {
          // sticky 상위 폴더 헤더에 가려지지 않도록 center 정렬로 선명하게 노출
          nodeRef.current.scrollIntoView({
            block: scrollTargetSeq > 0 ? 'center' : 'nearest',
            inline: 'nearest',
            behavior: scrollTargetSeq > 0 ? 'smooth' : 'auto',
          });
        }
      }, 60);

      return () => clearTimeout(timer);
    }
  }, [isSelected, path, normalizedSelf, scrollTargetSeq]);

  // activePath가 변경되면 해당 경로의 부모 폴더들을 자동으로 펼침 (대소문자/슬래시 정규화 적용)
  useEffect(() => {
    if (!activePath) return;

    // My PC는 항상 펼침 (activePath가 있을 때)
    if (path === 'My PC') {
      if (!isExpanded) onToggleExpand(path);
      return;
    }

    // 현재 폴더가 activePath의 진조상 폴더인 경우 펼침
    const normActive = normalizeWinPath(activePath);
    if (normActive !== normalizedSelf && isAncestorOf(path, activePath)) {
      if (!isExpanded) {
        onToggleExpand(path);
      }
    }
  }, [activePath, path, normalizedSelf, isExpanded, onToggleExpand]);

  const lastLoadKeyRef = useRef<{ path: string; allowedPaths: string[] | undefined; seq: number } | null>(null);

  useEffect(() => {
    if (!isExpanded) {
      lastLoadKeyRef.current = null;
      return;
    }

    const currentSeq = treeRefreshSignal ? treeRefreshSignal.seq : (refreshTrigger ?? 0);
    const prev = lastLoadKeyRef.current;
    const isInitialOrPathChange = !prev || prev.path !== path || prev.allowedPaths !== allowedPaths;
    const isTargetedRefresh =
      !isInitialOrPathChange &&
      prev.seq !== currentSeq &&
      (treeRefreshSignal
        ? (treeRefreshSignal.paths === null || treeRefreshSignal.paths.includes(normalizedSelf))
        : true);

    if (!isInitialOrPathChange && !isTargetedRefresh) {
      return;
    }

    let isMounted = true;
    const loadSubFolders = async () => {
      try {
        if (path === 'My PC') {
          try {
            const drives = await invoke<string[]>('get_available_drives');
            const validDrives = drives.map((drive) => {
              let name = drive;
              if (drive.toLowerCase().includes('onedrive')) {
                name = drive.replace(/[/\\]$/, '').split(/[/\\]/).pop() || 'OneDrive';
              } else if (drive.endsWith(':\\') || drive.endsWith(':/')) {
                name = `Local Disk (${drive.replace(/[\\/]$/, '')})`;
              }
              return { name, path: drive };
            });

            if (isMounted) {
              lastLoadKeyRef.current = { path, allowedPaths, seq: currentSeq };
              let finalDrives = validDrives;
              if (allowedPaths && allowedPaths.length > 0) {
                // 필터링이 활성화된 경우 상위 조상 폴더(드라이브 등)를 거치지 않고,
                // 선택된 폴더들을 직접 'My PC'의 직속 하위로 렌더링합니다.
                finalDrives = allowedPaths.map(p => ({
                  name: p.replace(/[/\\]$/, '').split(/[/\\]/).pop() || p,
                  path: p
                }));
              }
              setSubFolders((prevList) => (isSameFolderList(prevList, finalDrives) ? prevList : finalDrives));
            }
          } catch (e) {
            console.error('Failed to get drives:', e);
          }
          return;
        }

        // 경량 하위 폴더 전용 커맨드 사용 (파일 제외 및 개별 stat/metadata 생략)
        const folders = await invoke<{ name: string; path: string }[]>('read_subdirectories', { path });
        if (!isMounted) return;

        lastLoadKeyRef.current = { path, allowedPaths, seq: currentSeq };
        // 이름순 정렬
        folders.sort((a, b) => folderNameCollator.compare(a.name, b.name));
        setSubFolders((prevList) => (isSameFolderList(prevList, folders) ? prevList : folders));
      } catch (error) {
        if (isMounted) {
          console.error(`Failed to read directory ${path}:`, error);
        }
      }
    };
    loadSubFolders();

    return () => {
      isMounted = false;
    };
  }, [isExpanded, path, normalizedSelf, refreshTrigger, treeRefreshSignal, allowedPaths]);

  const getRangePaths = (start: string, end: string): string[] => {
    const nodes = Array.from(document.querySelectorAll<HTMLElement>('.folder-tree-node'));
    const startIdx = nodes.findIndex(n => n.dataset.path === start);
    const endIdx = nodes.findIndex(n => n.dataset.path === end);
    if (startIdx === -1 || endIdx === -1) return [end];

    const low = Math.min(startIdx, endIdx);
    const high = Math.max(startIdx, endIdx);

    return nodes.slice(low, high + 1).map(n => n.dataset.path!).filter(Boolean);
  };

  const handleRenameInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation(); // Prevent tree navigation while renaming
    if (e.key === 'Enter') {
      onFinishRename?.();
    } else if (e.key === 'Escape') {
      onCancelRename?.();
    }
  };

  const handleKeyDown = async (e: React.KeyboardEvent) => {
    const liveRenamingPath = treeStateRef?.current ? treeStateRef.current.renamingPath : renamingPath;
    const liveSelectedPaths = treeStateRef?.current ? treeStateRef.current.selectedPaths : selectedPaths;
    const liveActivePath = treeStateRef?.current ? treeStateRef.current.activePath : activePath;
    if (liveRenamingPath) return; // Disable navigation if any item is being renamed.

    if (e.key === 'F2') {
      e.stopPropagation();
      if (liveSelectedPaths.size === 1 && liveSelectedPaths.has(path)) {
        if (isEditable) {
          onStartRename?.(path, name);
        } else {
          showMessage?.('Permission Error', 'You do not have permission to rename this item.');
        }
      }
      return;
    }

    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.code === 'KeyR' || e.key.toLowerCase() === 'r')) {
      e.preventDefault();
      e.stopPropagation();
      if (onContextMenu) {
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const syntheticEvent = {
          preventDefault: () => {},
          stopPropagation: () => {},
          clientX: Math.round(rect.left + 40),
          clientY: Math.round(rect.bottom + 2),
        } as React.MouseEvent;
        onContextMenu(syntheticEvent, path);
        highlightFirstContextMenuItem();
      }
      return;
    }

    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (path && path !== 'My PC') {
        const targets = liveSelectedPaths.has(path) && liveSelectedPaths.size > 0
          ? Array.from(liveSelectedPaths).filter((p) => p && p !== 'My PC')
          : [path];
        if (targets.length > 0) {
          openPropertiesWindow(targets);
        }
      }
      return;
    }

    if (e.altKey) return; // Allow Alt+Arrow navigation shortcuts (Alt+Left/Right/Up) to bubble up

    if (e.key === 'Tab') {
      if (e.shiftKey) {
        // Shift + Tab 키 입력 시 Quick Access 섹션으로 이동
        e.preventDefault();
        const quickAccessContainer = document.querySelector('.quick-access-section') as HTMLElement;
        if (quickAccessContainer) {
          quickAccessContainer.focus();
        }
      } else {
        // Tab 키 입력 시 하위 노드로 가지 않고 파일 리스트로 바로 이동
        e.preventDefault();
        const fileListContainer = document.querySelector('.mhz-explorer__files [tabindex="0"]') as HTMLElement;
        if (fileListContainer) {
          fileListContainer.focus();
        }
      }
      return;
    }

    if (e.key === 'ArrowRight') {
      e.stopPropagation();
      if (!isExpanded) onToggleExpand(path);
    } else if (e.key === 'ArrowLeft') {
      e.stopPropagation();
      if (isExpanded) {
        onToggleExpand(path);
      } else {
        // Parent 폴더로 이동 (DOM 탐색)
        const current = e.currentTarget as HTMLElement;
        const parentNode = current.parentElement?.parentElement?.previousElementSibling as HTMLElement;
        if (parentNode && parentNode.classList.contains('folder-tree-node')) {
          parentNode.focus();
        }
      }
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const nodes = Array.from(document.querySelectorAll('.folder-tree-node')) as HTMLElement[];
      const index = nodes.indexOf(e.currentTarget as HTMLElement);
      if (index !== -1) {
        const nextIndex = e.key === 'ArrowDown' ? index + 1 : index - 1;
        if (nextIndex >= 0 && nextIndex < nodes.length) {
          nodes[nextIndex].focus();

          if (e.shiftKey && liveActivePath) {
            const targetPath = nodes[nextIndex].dataset.path;
            if (targetPath) {
              const range = getRangePaths(liveActivePath, targetPath);
              onSelect(range, false); // Replace selection with range
            }
          } else {
            const targetPath = nodes[nextIndex].dataset.path;
            if (targetPath) onSelect(targetPath, false);
          }
        }
      }
    }
  };

  const handleToggle = (e: React.MouseEvent) => {
    const liveActivePath = treeStateRef?.current ? treeStateRef.current.activePath : activePath;

    if (e.shiftKey && liveActivePath) {
      const range = getRangePaths(liveActivePath, path);
      onSelect(range, false);
    } else if (e.ctrlKey || e.metaKey) {
      onSelect(path, true);
    } else {
      onSelect(path, false);
      onToggleExpand(path);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      const liveSelectedPaths = treeStateRef?.current ? treeStateRef.current.selectedPaths : selectedPaths;
      if (path && path !== 'My PC') {
        const targets = liveSelectedPaths.has(path) && liveSelectedPaths.size > 0
          ? Array.from(liveSelectedPaths).filter((p) => p && p !== 'My PC')
          : [path];
        if (targets.length > 0) {
          openPropertiesWindow(targets);
        }
      }
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverMode(null);
    const data = getDragPayload(e.dataTransfer);
    if (!data) {
      // Windows 탐색기 등 외부에서 드롭된 파일
      const droppedFiles = Array.from(e.dataTransfer.files || []);
      if (droppedFiles.length === 0) return;
      const ctrl = e.ctrlKey || e.metaKey;
      const shift = e.shiftKey;
      resolveExternalDropPaths(droppedFiles).then((externalPaths) => {
        if (externalPaths.length > 0) {
          onMove(externalPaths, path, decideExternalDropOp(externalPaths, path, ctrl, shift), true);
        }
      });
      return;
    }
    if (data) {
      consumeDragPayload();
      try {
        const parsed = JSON.parse(data);
        const paths = parsed.paths || parsed.files?.map((f: any) => f.path);
        if (Array.isArray(paths) && paths.length > 0) {
          const op = (e.ctrlKey || e.metaKey) ? 'copy' : 'move';
          onMove(paths, path, op);
        }
      } catch (err) {
        console.error('Failed to parse drop data', err);
      }
    }
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    // 선택되지 않은 항목 위에서 우클릭 시 해당 항목만 선택
    const liveSelectedPaths = treeStateRef?.current ? treeStateRef.current.selectedPaths : selectedPaths;
    if (!liveSelectedPaths.has(path)) {
      onSelect(path, false);
    }

    if (onContextMenu) {
      onContextMenu(e, path);
    }
  };

  // Sticky parent folder calculation:
  // Expanded folders stay sticky at the top while scrolling through their children
  const isSticky = isExpanded && depth <= 5;
  const stickyTop = depth * 28;
  const stickyZIndex = Math.max(10, 60 - depth);

  return (
    <div className="folder-tree-branch" style={{ width: '100%' }}>
      <div
        ref={nodeRef}
        className={`folder-tree-node ${isSelected ? 'selected' : ''} ${isSticky ? 'sticky' : ''} ${dragOverMode ? 'drag-over-target' : ''}`}
        data-path={path}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onFocus={() => onSelect(path, false)}
        onClick={handleToggle}
        onDoubleClick={handleDoubleClick}
        onDragOver={(e) => {
          if (!path || path === 'My PC') return;
          e.preventDefault();
          e.stopPropagation();
          const mode: 'move' | 'copy' = (e.ctrlKey || e.metaKey) ? 'copy' : 'move';
          e.dataTransfer.dropEffect = mode;
          setDragOverMode((prev) => (prev === mode ? prev : mode));
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragOverMode(null);
          }
        }}
        onDrop={handleDrop}
        onContextMenu={handleContextMenu}
        style={{
          cursor: 'pointer',
          userSelect: 'none',
          padding: `4px 6px 4px ${depth * 14 + 6}px`,
          display: 'flex',
          alignItems: 'center',
          whiteSpace: 'nowrap',
          outline: 'none',
          color: dragOverMode ? '#ffffff' : (!isEditable ? '#64748b' : 'inherit'),
          opacity: isCut ? 0.5 : 1,
          width: '100%',
          height: '28px',
          minHeight: '28px',
          boxSizing: 'border-box',
          ...(isSticky ? {
            position: 'sticky',
            top: `${stickyTop}px`,
            zIndex: stickyZIndex,
            backgroundColor: isSelected ? 'var(--mhz-bg-selected-opaque, #152d47)' : 'var(--mhz-bg-sidebar-opaque, #0f172a)',
            boxShadow: '0 2px 6px rgba(0, 0, 0, 0.5)',
            borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
            borderRadius: '0px',
          } : {}),
          ...(dragOverMode ? {
            backgroundColor: dragOverMode === 'copy' ? 'rgba(34, 197, 94, 0.28)' : 'rgba(14, 165, 233, 0.32)',
            border: dragOverMode === 'copy' ? '1.5px solid #4ade80' : '1.5px solid #38bdf8',
            boxShadow: dragOverMode === 'copy'
              ? 'inset 0 0 0 1px rgba(74, 222, 128, 0.35), 0 0 10px rgba(34, 197, 94, 0.28)'
              : 'inset 0 0 0 1px rgba(56, 189, 248, 0.4), 0 0 10px rgba(14, 165, 233, 0.32)',
            borderRadius: '5px',
          } : {})
        }}
      >
        {renamingPath === path ? (
          <>
            <span style={{ marginRight: '4px', flexShrink: 0 }}>{isExpanded ? '📂' : '📁'}</span>
            <input
              type="text"
              value={renameText}
              onChange={e => onRenameTextChange?.(e.target.value)}
              onKeyDown={handleRenameInputKeyDown}
              onBlur={() => onFinishRename?.()}
              onClick={e => e.stopPropagation()}
              onFocus={e => e.target.select()}
              autoFocus
              style={{ outline: 'none', border: '1px solid #007bff', padding: '1px', flex: 1, marginRight: '4px', height: '1.5em' }}
            />
          </>
        ) : (
          <>
            <span style={{ marginRight: '4px', flexShrink: 0 }}>{isExpanded ? '📂' : '📁'}</span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, fontWeight: dragOverMode ? 600 : undefined }}>{name}</span>
            {dragOverMode && (
              <span
                style={{
                  marginLeft: '6px',
                  padding: '0 5px',
                  borderRadius: '4px',
                  fontSize: '0.66rem',
                  fontWeight: 700,
                  letterSpacing: '0.02em',
                  flexShrink: 0,
                  backgroundColor: dragOverMode === 'copy' ? 'rgba(34, 197, 94, 0.25)' : 'rgba(56, 189, 248, 0.25)',
                  border: dragOverMode === 'copy' ? '1px solid #4ade80' : '1px solid #38bdf8',
                  color: dragOverMode === 'copy' ? '#bbf7d0' : '#e0f2fe',
                }}
              >
                {dragOverMode === 'copy' ? '+ Copy' : '→ Move'}
              </span>
            )}
            {(() => {
              const normKey = path.replace(/[\\/]+$/, '').toLowerCase();
              const wfBadge = webFolderBadges?.[normKey];
              if (!wfBadge) return null;
              return (
                <span
                  title={`Web Folder: ${wfBadge.wfName}\nWindow: ${wfBadge.isOpen ? 'OPEN' : 'Closed'}\nUpload: ${wfBadge.uploadUnlocked ? 'UNLOCKED' : 'LOCKED'}${wfBadge.isCurrentTarget ? '\nActive Download Target Folder' : ''}`}
                  style={{
                    marginLeft: '6px',
                    padding: '1px 5px',
                    borderRadius: '4px',
                    fontSize: '0.68rem',
                    fontWeight: 700,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '3px',
                    flexShrink: 0,
                    background: wfBadge.isCurrentTarget && wfBadge.isOpen
                      ? 'rgba(56, 189, 248, 0.22)'
                      : wfBadge.isOpen
                        ? 'rgba(34, 197, 94, 0.18)'
                        : 'rgba(148, 163, 184, 0.15)',
                    border: wfBadge.isCurrentTarget && wfBadge.isOpen
                      ? '1px solid rgba(56, 189, 248, 0.55)'
                      : wfBadge.isOpen
                        ? '1px solid rgba(34, 197, 94, 0.45)'
                        : '1px solid rgba(148, 163, 184, 0.3)',
                    color: wfBadge.isCurrentTarget && wfBadge.isOpen
                      ? '#7dd3fc'
                      : wfBadge.isOpen
                        ? '#86efac'
                        : '#94a3b8',
                  }}
                >
                  <span>{wfBadge.isOpen ? '🟢' : '🌐'}</span>
                  <span>{wfBadge.uploadUnlocked ? '🔓' : '🔒'}</span>
                  {wfBadge.isCurrentTarget && wfBadge.isOpen && <span>Target</span>}
                </span>
              );
            })()}
          </>
        )}
      </div>
      {isExpanded && (
        <div className="folder-tree-children" style={{ width: '100%' }}>
          {subFolders.map((folder) => (
            <FolderTree
              key={folder.path}
              path={folder.path}
              name={folder.name}
              depth={depth + 1}
              onSelect={onSelect}
              activePath={activePath}
              selectedPaths={selectedPaths}
              selectedPathsNormalized={selectedPathsNormalized}
              expandedPaths={expandedPaths}
              expandedPathsNormalized={expandedPathsNormalized}
              scrollToTarget={scrollToTarget}
              onToggleExpand={onToggleExpand}
              onMove={onMove}
              refreshTrigger={refreshTrigger}
              treeRefreshSignal={treeRefreshSignal}
              treeStateRef={treeStateRef}
              onContextMenu={onContextMenu}
              editableFolders={editableFolders}
              readonlyFolders={readonlyFolders}
              clipboard={clipboard}
              renamingPath={renamingPath}
              renameText={renameText}
              onRenameTextChange={onRenameTextChange}
              onStartRename={onStartRename}
              onFinishRename={onFinishRename}
              onCancelRename={onCancelRename}
              showMessage={showMessage}
              webFolderBadges={webFolderBadges}
            />
          ))}
        </div>
      )}
    </div>
  );
}, areFolderTreePropsEqual);

export default FolderTree;
