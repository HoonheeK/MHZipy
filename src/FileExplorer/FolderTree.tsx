import { useState, useEffect, useRef, memo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { checkPathPermission } from '../command/fileOperations';
import { getDragPayload, consumeDragPayload, resolveExternalDropPaths, decideExternalDropOp } from '../utils/crossWindowDrag';

const folderNameCollator = new Intl.Collator(undefined, { numeric: true });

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

interface FolderTreeProps {
  path: string;
  name: string;
  onSelect: (paths: string | string[], multi: boolean) => void;
  activePath?: string | null;
  selectedPaths: Set<string>;
  expandedPaths: Set<string>;
  onToggleExpand: (path: string) => void;
  onMove: (sourcePaths: string[], targetDir: string, op: 'move' | 'copy') => void;
  refreshTrigger?: number;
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

const FolderTree = memo(function FolderTree({ path, name, onSelect, activePath, selectedPaths, expandedPaths, onToggleExpand, onMove, refreshTrigger, onContextMenu, clipboard, editableFolders, readonlyFolders, allowedPaths, renamingPath, onStartRename, onFinishRename, onCancelRename, renameText, onRenameTextChange, showMessage, webFolderBadges, isRoot: _isRoot, depth = 0 }: FolderTreeProps) {
  const isAncestorOf = (ancestor: string, descendant: string) => {
    if (!descendant.startsWith(ancestor)) return false;
    if (descendant.length === ancestor.length) return true;

    const ancestorHasSlash = ancestor.endsWith('\\') || ancestor.endsWith('/');
    if (ancestorHasSlash) {
      return true;
    }

    const sep = descendant[ancestor.length];
    return sep === '\\' || sep === '/';
  };

  if (allowedPaths && path !== 'My PC' && !allowedPaths.some(allowed => isAncestorOf(path, allowed) || isAncestorOf(allowed, path))) {
    return null;
  }
  const [subFolders, setSubFolders] = useState<{ name: string; path: string }[]>([]);
  const nodeRef = useRef<HTMLDivElement>(null);

  const isExpanded = expandedPaths.has(path);
  const isSelected = selectedPaths.has(path);
  const isEditable = checkPathPermission(path, editableFolders, readonlyFolders);
  const isCut = clipboard?.op === 'move' && clipboard.paths.includes(path);

  useEffect(() => {
    if (isSelected && nodeRef.current) {
      const timer = setTimeout(() => {
        if (!nodeRef.current) return;
        
        // 현재 포커스된 요소가 이 경로를 가진 폴더 노드인 경우 (마우스 클릭 또는 방향키 이동)
        // 브라우저가 포커스 이동 시 자동으로 스크롤하므로 수동 스크롤을 생략합니다.
        const activeEl = document.activeElement as HTMLElement;
        if (activeEl && activeEl.classList.contains('folder-tree-node') && activeEl.dataset.path === path) {
          return;
        }

        // 동일한 경로를 가진 모든 노드를 찾습니다 (예: OneDrive가 루트 및 C드라이브 하위에 모두 존재하는 경우)
        const allNodes = document.querySelectorAll('.folder-tree-node');
        const nodesForPath = Array.from(allNodes).filter(
          (node) => (node as HTMLElement).dataset.path === path
        );
        
        // 화면이 위아래로 튀는 현상을 방지하기 위해 중복된 노드 중 첫 번째 노드만 스크롤합니다.
        if (nodesForPath.length > 0 && nodesForPath[0] === nodeRef.current) {
          nodeRef.current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      }, 50);

      return () => clearTimeout(timer);
    }
  }, [isSelected, path]);

  // activePath가 변경되면 해당 경로의 부모 폴더들을 자동으로 펼침
  useEffect(() => {
    if (!activePath) return;

    // My PC는 항상 펼침 (activePath가 있을 때)
    if (path === 'My PC') {
      if (!isExpanded) onToggleExpand(path);
      return;
    }

    // 현재 폴더가 activePath의 조상 폴더인 경우 펼침
    if (activePath.startsWith(path) && activePath !== path) {
      const charAfterPath = activePath[path.length];
      const isBoundary = path.endsWith('\\') || path.endsWith('/') || charAfterPath === '\\' || charAfterPath === '/';

      if (isBoundary && !isExpanded) {
        onToggleExpand(path);
      }
    }
  }, [activePath, path, isExpanded, onToggleExpand]);

  useEffect(() => {
    let isMounted = true;
    if (isExpanded) {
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
                let finalDrives = validDrives;
                if (allowedPaths && allowedPaths.length > 0) {
                  // 필터링이 활성화된 경우 상위 조상 폴더(드라이브 등)를 거치지 않고, 
                  // 선택된 폴더들을 직접 'My PC'의 직속 하위로 렌더링합니다.
                  finalDrives = allowedPaths.map(p => ({
                    name: p.replace(/[/\\]$/, '').split(/[/\\]/).pop() || p,
                    path: p
                  }));
                }
                setSubFolders((prev) => (isSameFolderList(prev, finalDrives) ? prev : finalDrives));
              }
            } catch (e) {
              console.error('Failed to get drives:', e);
            }
            return;
          }

          // 경량 하위 폴더 전용 커맨드 사용 (파일 제외 및 개별 stat/metadata 생략)
          const folders = await invoke<{ name: string; path: string }[]>('read_subdirectories', { path });
          if (!isMounted) return;

          // 이름순 정렬
          folders.sort((a, b) => folderNameCollator.compare(a.name, b.name));
          setSubFolders((prev) => (isSameFolderList(prev, folders) ? prev : folders));
        } catch (error) {
          if (isMounted) {
            console.error(`Failed to read directory ${path}:`, error);
          }
        }
      };
      loadSubFolders();
    }
    return () => {
      isMounted = false;
    };
  }, [isExpanded, path, refreshTrigger, allowedPaths]);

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
    if (renamingPath) return; // Disable navigation if any item is being renamed.

    if (e.key === 'F2') {
      e.stopPropagation();
      if (selectedPaths.size === 1 && selectedPaths.has(path)) {
        if (isEditable) {
          onStartRename?.(path, name);
        } else {
          showMessage?.('Permission Error', 'You do not have permission to rename this item.');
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

          if (e.shiftKey && activePath) {
            const targetPath = nodes[nextIndex].dataset.path;
            if (targetPath) {
              const range = getRangePaths(activePath, targetPath);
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
    if (e.shiftKey && activePath) {
      const range = getRangePaths(activePath, path);
      onSelect(range, false);
    } else if (e.ctrlKey || e.metaKey) {
      onSelect(path, true);
    } else {
      onSelect(path, false);
      onToggleExpand(path);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const data = getDragPayload(e.dataTransfer);
    if (!data) {
      // Windows 탐색기 등 외부에서 드롭된 파일
      const droppedFiles = Array.from(e.dataTransfer.files || []);
      if (droppedFiles.length === 0) return;
      const ctrl = e.ctrlKey || e.metaKey;
      const shift = e.shiftKey;
      resolveExternalDropPaths(droppedFiles).then((externalPaths) => {
        if (externalPaths.length > 0) {
          onMove(externalPaths, path, decideExternalDropOp(externalPaths, path, ctrl, shift));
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
    if (!selectedPaths.has(path)) {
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
        className={`folder-tree-node ${isSelected ? 'selected' : ''} ${isSticky ? 'sticky' : ''}`}
        data-path={path}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onFocus={() => onSelect(path, false)}
        onClick={handleToggle}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = (e.ctrlKey || e.metaKey) ? 'copy' : 'move';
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
          color: !isEditable ? '#64748b' : 'inherit',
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
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{name}</span>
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
              expandedPaths={expandedPaths}
              onToggleExpand={onToggleExpand}
              onMove={onMove}
              refreshTrigger={refreshTrigger}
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
});

export default FolderTree;
