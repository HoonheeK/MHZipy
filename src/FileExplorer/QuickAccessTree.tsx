import React, { useState, useEffect, useMemo, useRef, useCallback, memo } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { cleanDisplayPath, normalizeWinPath } from './FolderTree';
import { highlightFirstContextMenuItem } from './useContextMenuKeyboard';
import { MarhHubProjectSpace, listMarhHubProjectSpaces } from './MarhHubBridge';
import { WebFolderItem } from '../WebFolder/WebFolderModals';
import { openPropertiesWindow } from '../PropertiesDialog/openPropertiesWindow';
import { getDragPayload, consumeDragPayload, resolveExternalDropPaths, decideExternalDropOp } from '../utils/crossWindowDrag';
import '../common/MessageDialog.css';

export interface QAGroupFolder {
  id: string;
  name: string;
  parentId: string | null;
}

export interface QAItemNode {
  id: string;
  path: string;
  alias?: string;
  parentId: string | null;
}

interface VisibleQANode {
  id: string;
  kind: 'group' | 'item';
  name: string;
  path?: string;
  parentId: string | null;
  depth: number;
  group?: QAGroupFolder;
  item?: QAItemNode;
}

interface QuickAccessTreeProps {
  quickAccessPaths: string[];
  selectedPath: string;
  filterQuickAccess: boolean;
  onToggleFilterQuickAccess: (checked: boolean) => void;
  onSelectPath: (path: string) => void;
  onUpdateQuickAccessPaths: (paths: string[]) => void;
  qaSearchQuery?: string;
  onQaSearchQueryChange?: (q: string) => void;
  webFolders?: WebFolderItem[];
  webFoldersCollapsed?: boolean;
  onSetWebFoldersCollapsed?: (collapsed: boolean) => void;
  onOpenWebFolder?: (wf: WebFolderItem) => void;
  onFocusedExternalIdChange?: (id: string | null) => void;
  onMove?: (sourcePaths: string[], targetDir: string, op: 'move' | 'copy', isExternal?: boolean) => void;
}

const STORAGE_KEY = 'mhz_qa_tree_v1';
const COLLAPSED_KEY = 'mhz_qa_section_collapsed';

export const QuickAccessTree: React.FC<QuickAccessTreeProps> = memo(({
  quickAccessPaths,
  selectedPath,
  filterQuickAccess,
  onToggleFilterQuickAccess,
  onSelectPath,
  onUpdateQuickAccessPaths,
  qaSearchQuery: controlledSearchQuery,
  onQaSearchQueryChange,
  webFolders = [],
  webFoldersCollapsed = false,
  onSetWebFoldersCollapsed,
  onOpenWebFolder,
  onFocusedExternalIdChange,
  onMove,
}) => {
  const { t } = useTranslation();

  const [isSectionCollapsed, setIsSectionCollapsed] = useState<boolean>(() => {
    return localStorage.getItem(COLLAPSED_KEY) === '1';
  });

  const [marhhubProjects, setMarhhubProjects] = useState<MarhHubProjectSpace[]>([]);
  const [marhhubCollapsed, setMarhhubCollapsed] = useState<boolean>(false);

  const loadMarhHubProjects = useCallback(async () => {
    const spaces = await listMarhHubProjectSpaces();
    setMarhhubProjects(spaces);
  }, []);

  useEffect(() => {
    loadMarhHubProjects();
    const onFocusRefresh = () => {
      loadMarhHubProjects();
    };
    window.addEventListener('focus', onFocusRefresh);
    return () => window.removeEventListener('focus', onFocusRefresh);
  }, [loadMarhHubProjects]);

  const [groups, setGroups] = useState<QAGroupFolder[]>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.groups)) return parsed.groups;
      }
    } catch {}
    return [];
  });

  const [items, setItems] = useState<QAItemNode[]>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.items)) return parsed.items;
      }
    } catch {}
    return quickAccessPaths.map((p, idx) => ({
      id: `qa_item_${idx}_${Date.now()}`,
      path: p,
      parentId: null,
    }));
  });

  const [expandedGroupIds, setExpandedGroupIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.expandedGroupIds)) {
          return new Set(parsed.expandedGroupIds);
        }
      }
    } catch {}
    return new Set();
  });

  // Selection & Focus state
  const [selectedItemIds, setSelectedItemIds] = useState<Set<string>>(new Set());
  const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(new Set());
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [anchorItemId, setAnchorItemId] = useState<string | null>(null);
  const [anchorGroupId, setAnchorGroupId] = useState<string | null>(null);
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);

  // Clipboard (Ctrl+C / Ctrl+X / Ctrl+V)
  const [qaClipboard, setQaClipboard] = useState<{
    itemIds: string[];
    op: 'copy' | 'cut';
  } | null>(null);

  // Drag & Drop state
  const [dragOverGroupId, setDragOverGroupId] = useState<string | 'ROOT' | null>(null);
  const [dragReorderTarget, setDragReorderTarget] = useState<{
    targetId: string;
    position: 'before' | 'after' | 'inside';
  } | null>(null);
  const [dragOverFileTarget, setDragOverFileTarget] = useState<{ id: string; op: 'move' | 'copy' } | null>(null);

  useEffect(() => {
    if (!dragOverFileTarget && !dragOverGroupId && !dragReorderTarget) return;
    const clear = () => {
      setDragOverFileTarget(null);
      setDragOverGroupId(null);
      setDragReorderTarget(null);
    };
    window.addEventListener('dragend', clear);
    window.addEventListener('drop', clear);
    return () => {
      window.removeEventListener('dragend', clear);
      window.removeEventListener('drop', clear);
    };
  }, [dragOverFileTarget, dragOverGroupId, dragReorderTarget]);

  // Inline Rename state
  const [renamingNodeId, setRenamingNodeId] = useState<string | null>(null);
  const [renamingText, setRenamingText] = useState<string>('');

  // Quick Access Search state (controlled by FileExplorer if provided)
  const [localQaSearchQuery, setLocalQaSearchQuery] = useState<string>('');
  const qaSearchQuery = controlledSearchQuery !== undefined ? controlledSearchQuery : localQaSearchQuery;
  const setQaSearchQuery = useCallback(
    (q: string) => {
      if (onQaSearchQueryChange) onQaSearchQueryChange(q);
      else setLocalQaSearchQuery(q);
    },
    [onQaSearchQueryChange]
  );
  const qaSearchInputRef = useRef<HTMLInputElement>(null);

  // Context Menu state
  const [qaMenu, setQaMenu] = useState<{
    x: number;
    y: number;
    targetKind: 'group' | 'item' | 'root';
    targetId: string | null;
  } | null>(null);

  // Marquee range selection state
  const [marquee, setMarquee] = useState<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);

  const [missingItemDialog, setMissingItemDialog] = useState<{
    item: QAItemNode;
    draftPath: string;
    errorMsg: string;
    isChecking: boolean;
  } | null>(null);
  const checkSeqRef = useRef(0);

  const containerRef = useRef<HTMLDivElement>(null);
  const nodeElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const marqueeStartRef = useRef<{ startX: number; startY: number } | null>(null);

  const persistTreeMeta = useCallback(
    (nextGroups: QAGroupFolder[], nextItems: QAItemNode[], nextExpanded: Set<string>) => {
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({
            groups: nextGroups,
            items: nextItems,
            expandedGroupIds: Array.from(nextExpanded),
          })
        );
      } catch {}
    },
    []
  );

  // Keep items synchronized when external quickAccessPaths changes (e.g. "Add to Quick Access" from FileList/FolderTree)
  useEffect(() => {
    setItems((prevItems) => {
      const existingPaths = new Set(prevItems.map((it) => it.path));
      const incomingSet = new Set(quickAccessPaths);

      let changed = false;
      // Remove items whose path was removed externally
      let next = prevItems.filter((it) => {
        if (!incomingSet.has(it.path)) {
          changed = true;
          return false;
        }
        return true;
      });

      // Add newly added paths into activeGroupId (or root)
      for (const p of quickAccessPaths) {
        if (!existingPaths.has(p)) {
          changed = true;
          next.push({
            id: `qa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            path: p,
            parentId: activeGroupId,
          });
        }
      }

      if (changed) {
        persistTreeMeta(groups, next, expandedGroupIds);
        return next;
      }
      return prevItems;
    });
  }, [quickAccessPaths]);

  // Close context menu on outside click
  useEffect(() => {
    if (!qaMenu) return;
    const close = () => setQaMenu(null);
    window.addEventListener('mousedown', close);
    window.addEventListener('mhz-close-context-menu', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('mhz-close-context-menu', close);
    };
  }, [qaMenu]);

  const toggleSectionCollapsed = () => {
    setIsSectionCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0');
      } catch {}
      return next;
    });
  };

  // Build Flattened Visible Tree Nodes (supports search filtering across alias, folder name, path, and group name)
  const visibleNodes = useMemo<VisibleQANode[]>(() => {
    const result: VisibleQANode[] = [];
    const validGroupIds = new Set(groups.map((g) => g.id));
    const q = qaSearchQuery.trim().toLowerCase();

    if (!q) {
      const traverse = (parentId: string | null, depth: number) => {
        const childGroups = groups.filter(
          (g) => (g.parentId && validGroupIds.has(g.parentId) ? g.parentId : null) === parentId
        );

        for (const grp of childGroups) {
          result.push({
            id: grp.id,
            kind: 'group',
            name: grp.name,
            parentId,
            depth,
            group: grp,
          });
          if (expandedGroupIds.has(grp.id)) {
            traverse(grp.id, depth + 1);
          }
        }

        const childItems = items.filter(
          (it) => (it.parentId && validGroupIds.has(it.parentId) ? it.parentId : null) === parentId
        );
        for (const it of childItems) {
          const defaultName = it.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || it.path;
          result.push({
            id: it.id,
            kind: 'item',
            name: it.alias || defaultName,
            path: it.path,
            parentId,
            depth,
            item: it,
          });
        }
      };

      traverse(null, 0);
      return result;
    }

    // Filtered mode: include matching items/groups + their ancestor groups (auto-expanded)
    const isPathQuery = q.includes('\\') || q.includes('/');
    const queryTokens = q.split(/\s+/).filter(Boolean);
    const matchesText = (texts: Array<string | undefined | null>, fullPath?: string) => {
      const candidates = texts.filter(Boolean).map((s) => s!.toLowerCase());
      if (isPathQuery && fullPath) {
        candidates.push(fullPath.toLowerCase().replace(/\//g, '\\'));
      }
      const haystack = candidates.join(' ');
      const normalizedTokens = isPathQuery ? queryTokens.map((tok) => tok.replace(/\//g, '\\')) : queryTokens;
      return normalizedTokens.every((tok) => haystack.includes(tok));
    };

    const itemMatches = (it: QAItemNode) => {
      const defaultName = it.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || it.path;
      return matchesText([it.alias, defaultName], it.path);
    };

    const groupHasMatchCache = new Map<string, boolean>();
    const groupMatchesOrHasMatch = (groupId: string): boolean => {
      if (groupHasMatchCache.has(groupId)) return groupHasMatchCache.get(groupId)!;
      const grp = groups.find((g) => g.id === groupId);
      if (!grp) return false;
      if (matchesText([grp.name])) {
        groupHasMatchCache.set(groupId, true);
        return true;
      }
      const hasDirectItem = items.some(
        (it) => (it.parentId && validGroupIds.has(it.parentId) ? it.parentId : null) === groupId && itemMatches(it)
      );
      if (hasDirectItem) {
        groupHasMatchCache.set(groupId, true);
        return true;
      }
      const hasChildGroup = groups.some(
        (g) => (g.parentId && validGroupIds.has(g.parentId) ? g.parentId : null) === groupId && groupMatchesOrHasMatch(g.id)
      );
      groupHasMatchCache.set(groupId, hasChildGroup);
      return hasChildGroup;
    };

    const traverseFiltered = (parentId: string | null, depth: number, ancestorMatched: boolean) => {
      const childGroups = groups.filter(
        (g) => (g.parentId && validGroupIds.has(g.parentId) ? g.parentId : null) === parentId
      );

      for (const grp of childGroups) {
        const selfMatches = matchesText([grp.name]);
        if (!ancestorMatched && !groupMatchesOrHasMatch(grp.id)) continue;
        result.push({
          id: grp.id,
          kind: 'group',
          name: grp.name,
          parentId,
          depth,
          group: grp,
        });
        traverseFiltered(grp.id, depth + 1, ancestorMatched || selfMatches);
      }

      const childItems = items.filter(
        (it) => (it.parentId && validGroupIds.has(it.parentId) ? it.parentId : null) === parentId
      );
      for (const it of childItems) {
        if (!ancestorMatched && !itemMatches(it)) continue;
        const defaultName = it.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || it.path;
        result.push({
          id: it.id,
          kind: 'item',
          name: it.alias || defaultName,
          path: it.path,
          parentId,
          depth,
          item: it,
        });
      }
    };

    traverseFiltered(null, 0, false);
    return result;
  }, [groups, items, expandedGroupIds, qaSearchQuery]);

  // Filtered MarhHub Projects (respects Quick Access search query)
  const filteredMarhHubProjects = useMemo(() => {
    const q = qaSearchQuery.trim().toLowerCase();
    if (!q) return marhhubProjects;
    const isPathQuery = q.includes('\\') || q.includes('/');
    const tokens = q.split(/\s+/).filter(Boolean).map((tok) => (isPathQuery ? tok.replace(/\//g, '\\') : tok));
    return marhhubProjects.filter((proj) => {
      const folderName = proj.mhzipyRootFolder.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
      const parts = [proj.name, proj.code || '', folderName];
      if (isPathQuery) parts.push(proj.mhzipyRootFolder.replace(/\//g, '\\'));
      const haystack = parts.join(' ').toLowerCase();
      return tokens.every((tok) => haystack.includes(tok));
    });
  }, [marhhubProjects, qaSearchQuery]);

  // Filtered Web Folders (respects Quick Access search query)
  const filteredWebFolders = useMemo(() => {
    const q = qaSearchQuery.trim().toLowerCase();
    if (!q) return webFolders;
    const isPathQuery = q.includes('\\') || q.includes('/');
    const tokens = q.split(/\s+/).filter(Boolean).map((tok) => (isPathQuery ? tok.replace(/\//g, '\\') : tok));
    return webFolders.filter((wf) => {
      const parts = [wf.name];
      if (isPathQuery) {
        parts.push(wf.url);
        if (wf.linkedLocalPath) parts.push(wf.linkedLocalPath.replace(/\//g, '\\'));
      }
      const haystack = parts.join(' ').toLowerCase();
      return tokens.every((tok) => haystack.includes(tok));
    });
  }, [webFolders, qaSearchQuery]);

  // Unified navigable node list: Quick Access -> MarhHub Projects -> Web Folders
  type UnifiedNavNode =
    | { id: string; kind: 'qa'; qaNode: VisibleQANode }
    | { id: '__section_marhhub__'; kind: 'marhhub-header' }
    | { id: string; kind: 'marhhub-item'; project: MarhHubProjectSpace }
    | { id: '__section_webfolders__'; kind: 'webfolder-header' }
    | { id: string; kind: 'webfolder-item'; webFolder: WebFolderItem };

  const unifiedNavNodes = useMemo<UnifiedNavNode[]>(() => {
    const list: UnifiedNavNode[] = [];
    for (const n of visibleNodes) {
      list.push({ id: n.id, kind: 'qa', qaNode: n });
    }
    const isSearching = qaSearchQuery.trim().length > 0;
    if (filteredMarhHubProjects.length > 0) {
      list.push({ id: '__section_marhhub__', kind: 'marhhub-header' });
      if (isSearching || !marhhubCollapsed) {
        for (const proj of filteredMarhHubProjects) {
          list.push({ id: `mh_${proj.id}`, kind: 'marhhub-item', project: proj });
        }
      }
    }
    if (filteredWebFolders.length > 0) {
      list.push({ id: '__section_webfolders__', kind: 'webfolder-header' });
      if (isSearching || !webFoldersCollapsed) {
        for (const wf of filteredWebFolders) {
          list.push({ id: `wf_${wf.id}`, kind: 'webfolder-item', webFolder: wf });
        }
      }
    }
    return list;
  }, [visibleNodes, filteredMarhHubProjects, marhhubCollapsed, filteredWebFolders, webFoldersCollapsed, qaSearchQuery]);

  // Notify FileExplorer when focus moves onto/off Web Folders external nodes
  useEffect(() => {
    if (!onFocusedExternalIdChange) return;
    if (focusedNodeId && (focusedNodeId === '__section_webfolders__' || focusedNodeId.startsWith('wf_'))) {
      onFocusedExternalIdChange(focusedNodeId);
    } else {
      onFocusedExternalIdChange(null);
    }
  }, [focusedNodeId, onFocusedExternalIdChange]);

  // Marquee Selection Mouse Move / Up (rAF throttled, listeners bound once per drag)
  const isMarqueeActive = marquee !== null;
  useEffect(() => {
    if (!isMarqueeActive || !marqueeStartRef.current) return;

    const { startX, startY } = marqueeStartRef.current;
    // 드래그 시작 시점에 아이템 rect를 1회 캐싱하여 mousemove마다 강제 레이아웃(reflow) 방지
    const cachedRects: { id: string; left: number; right: number; top: number; bottom: number }[] = [];
    for (const node of visibleNodes) {
      if (node.kind !== 'item') continue;
      const el = nodeElementsRef.current.get(node.id);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      cachedRects.push({ id: node.id, left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    }

    let rafId: number | null = null;
    let latestClientX = startX;
    let latestClientY = startY;
    let lastHitKey = '';

    const handleMouseMove = (e: MouseEvent) => {
      latestClientX = e.clientX;
      latestClientY = e.clientY;
      if (rafId !== null) return;

      rafId = requestAnimationFrame(() => {
        rafId = null;
        setMarquee({ startX, startY, curX: latestClientX, curY: latestClientY });

        const minX = Math.min(startX, latestClientX);
        const maxX = Math.max(startX, latestClientX);
        const minY = Math.min(startY, latestClientY);
        const maxY = Math.max(startY, latestClientY);

        const hitIds: string[] = [];
        for (const r of cachedRects) {
          if (r.left <= maxX && r.right >= minX && r.top <= maxY && r.bottom >= minY) {
            hitIds.push(r.id);
          }
        }
        if (hitIds.length > 0) {
          const hitKey = hitIds.join('\0');
          if (hitKey !== lastHitKey) {
            lastHitKey = hitKey;
            setSelectedItemIds(new Set(hitIds));
          }
        }
      });
    };

    const handleMouseUp = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      marqueeStartRef.current = null;
      setMarquee(null);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isMarqueeActive, visibleNodes]);

  const syncPathsToConfig = (nextItems: QAItemNode[]) => {
    const uniquePaths = Array.from(new Set(nextItems.map((it) => it.path)));
    onUpdateQuickAccessPaths(uniquePaths);
  };

  const handleCreateGroup = (parentId: string | null = null) => {
    if (isSectionCollapsed) {
      setIsSectionCollapsed(false);
      try {
        localStorage.setItem(COLLAPSED_KEY, '0');
      } catch {}
    }
    const newGroup: QAGroupFolder = {
      id: `qa_grp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: 'New Folder',
      parentId,
    };
    const nextGroups = [...groups, newGroup];
    const nextExpanded = new Set(expandedGroupIds);
    nextExpanded.add(newGroup.id);
    if (parentId) nextExpanded.add(parentId);

    setGroups(nextGroups);
    setExpandedGroupIds(nextExpanded);
    setActiveGroupId(newGroup.id);
    setFocusedNodeId(newGroup.id);
    setRenamingNodeId(newGroup.id);
    setRenamingText(newGroup.name);
    persistTreeMeta(nextGroups, items, nextExpanded);
  };

  const handleCopyItems = useCallback(() => {
    const ids = Array.from(selectedItemIds);
    if (ids.length === 0) return;
    setQaClipboard({ itemIds: ids, op: 'copy' });
  }, [selectedItemIds]);

  const handleCutItems = useCallback(() => {
    const ids = Array.from(selectedItemIds);
    if (ids.length === 0) return;
    setQaClipboard({ itemIds: ids, op: 'cut' });
  }, [selectedItemIds]);

  const handlePasteItems = useCallback(
    (targetGroupId: string | null) => {
      if (!qaClipboard || qaClipboard.itemIds.length === 0) return;

      if (qaClipboard.op === 'cut') {
        const cutSet = new Set(qaClipboard.itemIds);
        const nextItems = items.map((it) =>
          cutSet.has(it.id) ? { ...it, parentId: targetGroupId } : it
        );
        const nextExpanded = new Set(expandedGroupIds);
        if (targetGroupId) nextExpanded.add(targetGroupId);
        setItems(nextItems);
        setExpandedGroupIds(nextExpanded);
        setQaClipboard(null);
        persistTreeMeta(groups, nextItems, nextExpanded);
      } else {
        const sources = items.filter((it) => qaClipboard.itemIds.includes(it.id));
        if (sources.length === 0) return;
        const now = Date.now();
        const clones: QAItemNode[] = sources.map((src, idx) => ({
          ...src,
          id: `qa_${now}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
          parentId: targetGroupId,
        }));
        const nextItems = [...items, ...clones];
        const nextExpanded = new Set(expandedGroupIds);
        if (targetGroupId) nextExpanded.add(targetGroupId);
        setItems(nextItems);
        setExpandedGroupIds(nextExpanded);
        setSelectedItemIds(new Set(clones.map((c) => c.id)));
        persistTreeMeta(groups, nextItems, nextExpanded);
      }
    },
    [qaClipboard, items, groups, expandedGroupIds, persistTreeMeta]
  );

  const handleDeleteNodes = useCallback(
    (targetKind?: 'group' | 'item', explicitId?: string) => {
      if (targetKind === 'group' && explicitId) {
        const delGroups = new Set<string>([explicitId]);
        let added = true;
        while (added) {
          added = false;
          for (const g of groups) {
            if (g.parentId && delGroups.has(g.parentId) && !delGroups.has(g.id)) {
              delGroups.add(g.id);
              added = true;
            }
          }
        }
        const nextGroups = groups.filter((g) => !delGroups.has(g.id));
        // Move items inside deleted group to root so user doesn't accidentally lose all bookmarks, or delete if explicit
        const nextItems = items.filter((it) => !it.parentId || !delGroups.has(it.parentId));
        setGroups(nextGroups);
        setItems(nextItems);
        persistTreeMeta(nextGroups, nextItems, expandedGroupIds);
        syncPathsToConfig(nextItems);
        return;
      }

      const idsToDelete =
        explicitId && !selectedItemIds.has(explicitId)
          ? new Set([explicitId])
          : new Set(selectedItemIds);
      if (idsToDelete.size === 0) return;

      const nextItems = items.filter((it) => !idsToDelete.has(it.id));
      setItems(nextItems);
      setSelectedItemIds(new Set());
      persistTreeMeta(groups, nextItems, expandedGroupIds);
      syncPathsToConfig(nextItems);
    },
    [groups, items, selectedItemIds, expandedGroupIds, persistTreeMeta]
  );

  const handleStartRename = (nodeId: string, currentName: string) => {
    setRenamingNodeId(nodeId);
    setRenamingText(currentName);
  };

  const handleFinishRename = () => {
    if (!renamingNodeId) return;
    const clean = renamingText.trim();

    if (groups.some((g) => g.id === renamingNodeId)) {
      if (clean) {
        const nextGroups = groups.map((g) => (g.id === renamingNodeId ? { ...g, name: clean } : g));
        setGroups(nextGroups);
        persistTreeMeta(nextGroups, items, expandedGroupIds);
      }
    } else {
      // 빈 문자열로 저장하면 사용자 지정 별칭(alias)을 해제하고 원래 폴더명으로 복원
      const nextItems = items.map((it) =>
        it.id === renamingNodeId ? { ...it, alias: clean || undefined } : it
      );
      setItems(nextItems);
      persistTreeMeta(groups, nextItems, expandedGroupIds);
    }
    setRenamingNodeId(null);
  };

  const handleResetItemAlias = (itemId: string) => {
    const nextItems = items.map((it) => (it.id === itemId ? { ...it, alias: undefined } : it));
    setItems(nextItems);
    persistTreeMeta(groups, nextItems, expandedGroupIds);
  };

  const openQuickAccessItem = useCallback(async (item: QAItemNode) => {
    const seq = ++checkSeqRef.current;
    try {
      const missing = await invoke<string[]>('check_paths_exist', { paths: [item.path] });
      if (seq !== checkSeqRef.current) return;
      if (missing.length > 0) {
        setMissingItemDialog({
          item,
          draftPath: item.path,
          errorMsg: '',
          isChecking: false,
        });
        return;
      }
    } catch {
      // 확인 실패 시 기본 이동 시도
    }
    if (seq !== checkSeqRef.current) return;
    onSelectPath(item.path);
  }, [onSelectPath]);

  const handleBrowseMissingPath = async () => {
    if (!missingItemDialog) return;
    try {
      const selectedDir = await open({
        directory: true,
        multiple: false,
        title: t('explorer.qaSelectReplacementFolder', { defaultValue: 'Select Folder' }),
      });
      if (typeof selectedDir === 'string' && selectedDir.trim()) {
        const cleaned = cleanDisplayPath(selectedDir);
        setMissingItemDialog((prev) =>
          prev ? { ...prev, draftPath: cleaned, errorMsg: '' } : null
        );
      }
    } catch (e) {
      console.error('Failed to open folder picker:', e);
    }
  };

  const handleSaveMissingItemPath = async () => {
    if (!missingItemDialog) return;
    const cleaned = cleanDisplayPath(missingItemDialog.draftPath);
    if (!cleaned) {
      setMissingItemDialog((prev) =>
        prev
          ? {
              ...prev,
              errorMsg: t('explorer.qaPathEmptyError', {
                defaultValue: 'Please enter a valid folder path.',
              }),
            }
          : null
      );
      return;
    }

    const normNew = normalizeWinPath(cleaned);
    const duplicate = items.some(
      (it) => it.id !== missingItemDialog.item.id && normalizeWinPath(it.path) === normNew
    );
    if (duplicate) {
      setMissingItemDialog((prev) =>
        prev
          ? {
              ...prev,
              errorMsg: t('explorer.qaPathDuplicateError', {
                defaultValue: 'This folder is already registered in Quick Access.',
              }),
            }
          : null
      );
      return;
    }

    setMissingItemDialog((prev) => (prev ? { ...prev, isChecking: true, errorMsg: '' } : null));
    try {
      const missing = await invoke<string[]>('check_paths_exist', { paths: [cleaned] });
      if (missing.length > 0) {
        setMissingItemDialog((prev) =>
          prev
            ? {
                ...prev,
                isChecking: false,
                errorMsg: t('explorer.qaPathStillMissingError', {
                  defaultValue: 'The entered folder path does not exist.',
                }),
              }
            : null
        );
        return;
      }
    } catch {
      // 확인 실패 시 저장 진행
    }

    const targetId = missingItemDialog.item.id;
    const nextItems = items.map((it) => (it.id === targetId ? { ...it, path: cleaned } : it));
    setItems(nextItems);
    persistTreeMeta(groups, nextItems, expandedGroupIds);
    syncPathsToConfig(nextItems);
    setMissingItemDialog(null);
    onSelectPath(cleaned);
  };

  const handleDeleteMissingItem = () => {
    if (!missingItemDialog) return;
    const targetId = missingItemDialog.item.id;
    const nextItems = items.filter((it) => it.id !== targetId);
    setItems(nextItems);
    setSelectedItemIds((prev) => {
      if (!prev.has(targetId)) return prev;
      const next = new Set(prev);
      next.delete(targetId);
      return next;
    });
    if (focusedNodeId === targetId) setFocusedNodeId(null);
    persistTreeMeta(groups, nextItems, expandedGroupIds);
    syncPathsToConfig(nextItems);
    setMissingItemDialog(null);
  };

  const handleNodeClick = (e: React.MouseEvent, node: VisibleQANode) => {
    e.stopPropagation();
    containerRef.current?.focus();

    if (node.kind === 'group') {
      setActiveGroupId(node.id);
      setFocusedNodeId(node.id);
      setSelectedItemIds(new Set());

      if (e.shiftKey && anchorGroupId) {
        const groupNodes = visibleNodes.filter((v) => v.kind === 'group');
        const aIdx = groupNodes.findIndex((v) => v.id === anchorGroupId);
        const tIdx = groupNodes.findIndex((v) => v.id === node.id);
        if (aIdx !== -1 && tIdx !== -1) {
          const start = Math.min(aIdx, tIdx);
          const end = Math.max(aIdx, tIdx);
          const range = new Set<string>();
          for (let i = start; i <= end; i++) {
            range.add(groupNodes[i].id);
          }
          setSelectedGroupIds(range);
          return;
        }
      }

      if (e.ctrlKey || e.metaKey) {
        setSelectedGroupIds((prev) => {
          const next = new Set(prev);
          if (next.has(node.id)) next.delete(node.id);
          else next.add(node.id);
          return next;
        });
        setAnchorGroupId(node.id);
        return;
      }

      setSelectedGroupIds(new Set([node.id]));
      setAnchorGroupId(node.id);
      setExpandedGroupIds((prev) => {
        const next = new Set(prev);
        if (next.has(node.id)) next.delete(node.id);
        else next.add(node.id);
        persistTreeMeta(groups, items, next);
        return next;
      });
      return;
    }

    const item = node.item!;
    setSelectedGroupIds(new Set());
    setActiveGroupId(item.parentId ?? null);
    setFocusedNodeId(item.id);
    openQuickAccessItem(item);

    if (e.shiftKey && anchorItemId) {
      const itemNodes = visibleNodes.filter((v) => v.kind === 'item');
      const aIdx = itemNodes.findIndex((v) => v.id === anchorItemId);
      const tIdx = itemNodes.findIndex((v) => v.id === item.id);
      if (aIdx !== -1 && tIdx !== -1) {
        const start = Math.min(aIdx, tIdx);
        const end = Math.max(aIdx, tIdx);
        const range = new Set<string>();
        for (let i = start; i <= end; i++) {
          range.add(itemNodes[i].id);
        }
        setSelectedItemIds(range);
        return;
      }
    }

    if (e.ctrlKey || e.metaKey) {
      setSelectedItemIds((prev) => {
        const next = new Set(prev);
        if (next.has(item.id)) next.delete(item.id);
        else next.add(item.id);
        return next;
      });
      setAnchorItemId(item.id);
      return;
    }

    setSelectedItemIds(new Set([item.id]));
    setAnchorItemId(item.id);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (renamingNodeId) return;
    if (e.key === 'Tab') return; // Allow FileExplorer Tab focus ring to handle Tab
    e.stopPropagation();

    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.code === 'KeyR' || e.key.toLowerCase() === 'r')) {
      e.preventDefault();
      window.dispatchEvent(new Event('mhz-close-context-menu'));
      const focused = focusedNodeId ? visibleNodes.find((v) => v.id === focusedNodeId) : null;
      if (focused) {
        const el = nodeElementsRef.current.get(focused.id);
        const rect = el?.getBoundingClientRect() || containerRef.current?.getBoundingClientRect();
        setQaMenu({
          x: rect ? Math.round(rect.left + 40) : 120,
          y: rect ? Math.round(rect.bottom + 2) : 120,
          targetKind: focused.kind,
          targetId: focused.id,
        });
      } else {
        const rect = containerRef.current?.getBoundingClientRect();
        setQaMenu({
          x: rect ? Math.round(rect.left + 24) : 120,
          y: rect ? Math.round(rect.top + 24) : 120,
          targetKind: 'root',
          targetId: null,
        });
      }
      highlightFirstContextMenuItem();
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      handleCopyItems();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'x') {
      e.preventDefault();
      handleCutItems();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      handlePasteItems(activeGroupId);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.code === 'KeyN' || e.key.toLowerCase() === 'n')) {
      e.preventDefault();
      e.stopPropagation();
      handleCreateGroup(activeGroupId);
      return;
    }
    if (e.key === 'Delete') {
      e.preventDefault();
      const focused = visibleNodes.find((v) => v.id === focusedNodeId);
      if (focused?.kind === 'group') {
        handleDeleteNodes('group', focused.id);
      } else {
        handleDeleteNodes('item');
      }
      return;
    }
    if (e.key === 'F2' && focusedNodeId) {
      e.preventDefault();
      const focused = visibleNodes.find((v) => v.id === focusedNodeId);
      if (focused) {
        handleStartRename(focused.id, focused.name);
      }
      return;
    }

    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'Enter' && focusedNodeId) {
      e.preventDefault();
      const nav = unifiedNavNodes.find((v) => v.id === focusedNodeId);
      if (nav?.kind === 'qa' && nav.qaNode.kind === 'item' && nav.qaNode.path) {
        openPropertiesWindow([nav.qaNode.path]);
      } else if (nav?.kind === 'marhhub-item' && nav.project.mhzipyRootFolder) {
        openPropertiesWindow([nav.project.mhzipyRootFolder]);
      }
      return;
    }

    if (e.key === 'Enter' && focusedNodeId) {
      e.preventDefault();
      const nav = unifiedNavNodes.find((v) => v.id === focusedNodeId);
      if (!nav) return;
      if (nav.kind === 'qa') {
        if (nav.qaNode.kind === 'item' && nav.qaNode.item) {
          openQuickAccessItem(nav.qaNode.item);
        } else if (nav.qaNode.kind === 'group') {
          const nextExpanded = new Set(expandedGroupIds);
          if (nextExpanded.has(nav.qaNode.id)) nextExpanded.delete(nav.qaNode.id);
          else nextExpanded.add(nav.qaNode.id);
          setExpandedGroupIds(nextExpanded);
          persistTreeMeta(groups, items, nextExpanded);
        }
      } else if (nav.kind === 'marhhub-header') {
        setMarhhubCollapsed((v) => !v);
      } else if (nav.kind === 'marhhub-item') {
        onSelectPath(nav.project.mhzipyRootFolder);
      } else if (nav.kind === 'webfolder-header') {
        onSetWebFoldersCollapsed?.(!webFoldersCollapsed);
      } else if (nav.kind === 'webfolder-item') {
        onOpenWebFolder?.(nav.webFolder);
      }
      return;
    }

    if (e.key === 'ArrowRight' && focusedNodeId) {
      e.preventDefault();
      const curIdx = unifiedNavNodes.findIndex((v) => v.id === focusedNodeId);
      const nav = unifiedNavNodes[curIdx];
      if (!nav) return;
      if (nav.kind === 'qa' && nav.qaNode.kind === 'group') {
        if (!expandedGroupIds.has(nav.qaNode.id)) {
          const nextExpanded = new Set(expandedGroupIds);
          nextExpanded.add(nav.qaNode.id);
          setExpandedGroupIds(nextExpanded);
          persistTreeMeta(groups, items, nextExpanded);
        } else if (curIdx + 1 < unifiedNavNodes.length) {
          const next = unifiedNavNodes[curIdx + 1];
          if (next.kind === 'qa' && next.qaNode.parentId === nav.qaNode.id) {
            setFocusedNodeId(next.id);
            if (next.qaNode.kind === 'group') {
              setActiveGroupId(next.qaNode.id);
              setSelectedItemIds(new Set());
            } else {
              setActiveGroupId(next.qaNode.parentId);
              setSelectedItemIds(new Set([next.qaNode.id]));
              setAnchorItemId(next.qaNode.id);
            }
            nodeElementsRef.current.get(next.id)?.scrollIntoView({ block: 'nearest' });
          }
        }
      } else if (nav.kind === 'marhhub-header') {
        if (marhhubCollapsed) {
          setMarhhubCollapsed(false);
        } else if (curIdx + 1 < unifiedNavNodes.length && unifiedNavNodes[curIdx + 1].kind === 'marhhub-item') {
          const next = unifiedNavNodes[curIdx + 1];
          setFocusedNodeId(next.id);
          nodeElementsRef.current.get(next.id)?.scrollIntoView({ block: 'nearest' });
        }
      } else if (nav.kind === 'webfolder-header') {
        if (webFoldersCollapsed) {
          onSetWebFoldersCollapsed?.(false);
        } else if (curIdx + 1 < unifiedNavNodes.length && unifiedNavNodes[curIdx + 1].kind === 'webfolder-item') {
          const next = unifiedNavNodes[curIdx + 1];
          setFocusedNodeId(next.id);
          document.querySelector(`[data-qa-nav-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
        }
      }
      return;
    }

    if (e.key === 'ArrowLeft' && focusedNodeId) {
      e.preventDefault();
      const nav = unifiedNavNodes.find((v) => v.id === focusedNodeId);
      if (!nav) return;
      if (nav.kind === 'qa') {
        if (nav.qaNode.kind === 'group' && expandedGroupIds.has(nav.qaNode.id)) {
          const nextExpanded = new Set(expandedGroupIds);
          nextExpanded.delete(nav.qaNode.id);
          setExpandedGroupIds(nextExpanded);
          persistTreeMeta(groups, items, nextExpanded);
          return;
        }
        if (nav.qaNode.parentId) {
          const parentNode = visibleNodes.find((v) => v.id === nav.qaNode.parentId);
          if (parentNode) {
            setFocusedNodeId(parentNode.id);
            setActiveGroupId(parentNode.id);
            setSelectedItemIds(new Set());
            nodeElementsRef.current.get(parentNode.id)?.scrollIntoView({ block: 'nearest' });
          }
        }
      } else if (nav.kind === 'marhhub-header' && !marhhubCollapsed) {
        setMarhhubCollapsed(true);
      } else if (nav.kind === 'marhhub-item') {
        setFocusedNodeId('__section_marhhub__');
        nodeElementsRef.current.get('__section_marhhub__')?.scrollIntoView({ block: 'nearest' });
      } else if (nav.kind === 'webfolder-header' && !webFoldersCollapsed) {
        onSetWebFoldersCollapsed?.(true);
      } else if (nav.kind === 'webfolder-item') {
        setFocusedNodeId('__section_webfolders__');
        document.querySelector('[data-qa-nav-id="__section_webfolders__"]')?.scrollIntoView({ block: 'nearest' });
      }
      return;
    }

    // Move selected item(s) or group(s) up/down via Ctrl+ArrowUp / Ctrl+ArrowDown
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      const dir: 'up' | 'down' = e.key === 'ArrowUp' ? 'up' : 'down';

      const moveSiblings = <T extends { id: string; parentId: string | null }>(
        list: T[],
        selectedIds: Set<string>
      ): T[] | null => {
        if (selectedIds.size === 0) return null;
        const validGroupSet = new Set(groups.map((g) => g.id));
        const normParent = (pid: string | null) => (pid && validGroupSet.has(pid) ? pid : null);

        // Group indices by parentId
        const byParent = new Map<string, number[]>();
        list.forEach((entry, idx) => {
          const pKey = normParent(entry.parentId) ?? '__ROOT__';
          let arr = byParent.get(pKey);
          if (!arr) {
            arr = [];
            byParent.set(pKey, arr);
          }
          arr.push(idx);
        });

        const next = [...list];
        let movedAny = false;

        byParent.forEach((indices) => {
          if (indices.length < 2) return;
          if (dir === 'up') {
            for (let i = 1; i < indices.length; i++) {
              const curIdx = indices[i];
              const prevIdx = indices[i - 1];
              if (selectedIds.has(next[curIdx].id) && !selectedIds.has(next[prevIdx].id)) {
                const tmp = next[prevIdx];
                next[prevIdx] = next[curIdx];
                next[curIdx] = tmp;
                movedAny = true;
              }
            }
          } else {
            for (let i = indices.length - 2; i >= 0; i--) {
              const curIdx = indices[i];
              const nextIdx = indices[i + 1];
              if (selectedIds.has(next[curIdx].id) && !selectedIds.has(next[nextIdx].id)) {
                const tmp = next[nextIdx];
                next[nextIdx] = next[curIdx];
                next[curIdx] = tmp;
                movedAny = true;
              }
            }
          }
        });

        return movedAny ? next : null;
      };

      const focusedQa = focusedNodeId ? visibleNodes.find((v) => v.id === focusedNodeId) : null;
      const shouldMoveGroups =
        selectedGroupIds.size > 0 || (focusedQa?.kind === 'group' && selectedItemIds.size === 0);

      if (shouldMoveGroups) {
        const targetGroupIds =
          selectedGroupIds.size > 0
            ? selectedGroupIds
            : focusedQa?.kind === 'group'
              ? new Set([focusedQa.id])
              : new Set<string>();
        const nextGroups = moveSiblings(groups, targetGroupIds);
        if (nextGroups) {
          setGroups(nextGroups);
          persistTreeMeta(nextGroups, items, expandedGroupIds);
          if (focusedNodeId) {
            requestAnimationFrame(() => {
              nodeElementsRef.current.get(focusedNodeId)?.scrollIntoView({ block: 'nearest' });
            });
          }
        }
      } else {
        const targetItemIds =
          selectedItemIds.size > 0
            ? selectedItemIds
            : focusedQa?.kind === 'item'
              ? new Set([focusedQa.id])
              : new Set<string>();
        const nextItems = moveSiblings(items, targetItemIds);
        if (nextItems) {
          setItems(nextItems);
          persistTreeMeta(groups, nextItems, expandedGroupIds);
          onUpdateQuickAccessPaths(nextItems.map((it) => it.path));
          if (focusedNodeId) {
            requestAnimationFrame(() => {
              nodeElementsRef.current.get(focusedNodeId)?.scrollIntoView({ block: 'nearest' });
            });
          }
        }
      }
      return;
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (unifiedNavNodes.length === 0) return;

      const curIdx = unifiedNavNodes.findIndex((v) => v.id === focusedNodeId);
      let nextIdx: number;
      if (curIdx === -1) {
        nextIdx = e.key === 'ArrowDown' ? 0 : unifiedNavNodes.length - 1;
      } else {
        nextIdx =
          e.key === 'ArrowDown'
            ? Math.min(unifiedNavNodes.length - 1, curIdx + 1)
            : Math.max(0, curIdx - 1);
      }

      const nextNav = unifiedNavNodes[nextIdx];
      if (!nextNav) return;

      setFocusedNodeId(nextNav.id);

      const el =
        nodeElementsRef.current.get(nextNav.id) ||
        (document.querySelector(`[data-qa-nav-id="${nextNav.id}"]`) as HTMLElement | null);
      el?.scrollIntoView({ block: 'nearest' });

      if (nextNav.kind === 'qa') {
        const nextNode = nextNav.qaNode;
        if (nextNode.kind === 'group') {
          setActiveGroupId(nextNode.id);
          if (e.shiftKey) {
            setSelectedItemIds(new Set());
            const groupNodes = visibleNodes.filter((v) => v.kind === 'group');
            const gNextIdx = groupNodes.findIndex((v) => v.id === nextNode.id);
            const effAnchor = anchorGroupId || nextNode.id;
            if (!anchorGroupId) setAnchorGroupId(effAnchor);
            const aIdx = groupNodes.findIndex((v) => v.id === effAnchor);
            if (aIdx !== -1 && gNextIdx !== -1) {
              const start = Math.min(aIdx, gNextIdx);
              const end = Math.max(aIdx, gNextIdx);
              const range = new Set<string>();
              for (let i = start; i <= end; i++) {
                range.add(groupNodes[i].id);
              }
              setSelectedGroupIds(range);
            }
          } else {
            setSelectedItemIds(new Set());
            setSelectedGroupIds(new Set([nextNode.id]));
            setAnchorGroupId(nextNode.id);
          }
        } else {
          setActiveGroupId(nextNode.parentId);
          setSelectedGroupIds(new Set());
          if (e.shiftKey) {
            const itemNodes = visibleNodes.filter((v) => v.kind === 'item');
            const itemNextIdx = itemNodes.findIndex((v) => v.id === nextNode.id);
            const effAnchor = anchorItemId || nextNode.id;
            if (!anchorItemId) setAnchorItemId(effAnchor);
            const aIdx = itemNodes.findIndex((v) => v.id === effAnchor);
            if (aIdx !== -1 && itemNextIdx !== -1) {
              const start = Math.min(aIdx, itemNextIdx);
              const end = Math.max(aIdx, itemNextIdx);
              const range = new Set<string>();
              for (let i = start; i <= end; i++) {
                range.add(itemNodes[i].id);
              }
              setSelectedItemIds(range);
            }
          } else {
            setSelectedItemIds(new Set([nextNode.id]));
            setAnchorItemId(nextNode.id);
          }
        }
      } else {
        setSelectedItemIds(new Set());
        setSelectedGroupIds(new Set());
      }
    }
  };

  const isDescendantGroup = (candidateId: string, ancestorId: string): boolean => {
    let cur: string | null = candidateId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      if (cur === ancestorId) return true;
      seen.add(cur);
      const grp = groups.find((g) => g.id === cur);
      cur = grp?.parentId ?? null;
    }
    return false;
  };

  const handleDragStart = (e: React.DragEvent, item: QAItemNode) => {
    let dragIds = Array.from(selectedItemIds);
    if (!selectedItemIds.has(item.id)) {
      dragIds = [item.id];
      setSelectedItemIds(new Set([item.id]));
      setSelectedGroupIds(new Set());
      setAnchorItemId(item.id);
    }
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-mhz-qa-items', JSON.stringify(dragIds));
  };

  const handleGroupDragStart = (e: React.DragEvent, grp: QAGroupFolder) => {
    let dragIds = Array.from(selectedGroupIds);
    if (!selectedGroupIds.has(grp.id)) {
      dragIds = [grp.id];
      setSelectedGroupIds(new Set([grp.id]));
      setSelectedItemIds(new Set());
      setAnchorGroupId(grp.id);
    }
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-mhz-qa-groups', JSON.stringify(dragIds));
  };

  const isInternalQaItemDrag = (dt: DataTransfer) => {
    return Array.from(dt.types || []).includes('application/x-mhz-qa-items');
  };

  const isInternalQaGroupDrag = (dt: DataTransfer) => {
    return Array.from(dt.types || []).includes('application/x-mhz-qa-groups');
  };

  const isInternalQaDrag = (dt: DataTransfer) => {
    return isInternalQaItemDrag(dt) || isInternalQaGroupDrag(dt);
  };

  const handleDropFilesOnFolder = (e: React.DragEvent, targetFolderPath: string) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverFileTarget(null);
    setDragOverGroupId(null);

    if (!onMove || !targetFolderPath) return;

    const data = getDragPayload(e.dataTransfer);
    if (!data) {
      const droppedFiles = Array.from(e.dataTransfer.files || []);
      if (droppedFiles.length === 0) return;
      const ctrl = e.ctrlKey || e.metaKey;
      const shift = e.shiftKey;
      resolveExternalDropPaths(droppedFiles).then((externalPaths) => {
        if (externalPaths.length > 0) {
          onMove(externalPaths, targetFolderPath, decideExternalDropOp(externalPaths, targetFolderPath, ctrl, shift), true);
        }
      });
      return;
    }

    consumeDragPayload();
    try {
      const parsed = JSON.parse(data);
      const paths = parsed.paths || parsed.files?.map((f: any) => f.path);
      if (Array.isArray(paths) && paths.length > 0) {
        const op: 'move' | 'copy' = (e.ctrlKey || e.metaKey) ? 'copy' : 'move';
        onMove(paths, targetFolderPath, op);
      }
    } catch (err) {
      console.error('Failed to parse drop data in QuickAccessTree', err);
    }
  };

  const handleDropOnGroup = (
    e: React.DragEvent,
    targetGroupId: string | null,
    reorderPos?: { targetId: string; targetKind: 'group' | 'item'; position: 'before' | 'after' | 'inside' }
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverGroupId(null);
    setDragReorderTarget(null);
    setDragOverFileTarget(null);

    // 1. Reorder / nest Quick Access Group Folder(s)
    const rawGroups = e.dataTransfer.getData('application/x-mhz-qa-groups');
    if (rawGroups) {
      try {
        const dragIds: string[] = JSON.parse(rawGroups);
        if (!Array.isArray(dragIds) || dragIds.length === 0) return;

        // Filter out invalid drops (self or descendant)
        const targetId = reorderPos?.targetKind === 'group' ? reorderPos.targetId : targetGroupId;
        const validDragIds = dragIds.filter(
          (did) => !targetId || (did !== targetId && !isDescendantGroup(targetId, did))
        );
        if (validDragIds.length === 0) return;
        const dragSet = new Set(validDragIds);

        if (reorderPos && reorderPos.targetKind === 'group' && reorderPos.position !== 'inside') {
          const targetGrp = groups.find((g) => g.id === reorderPos.targetId);
          if (!targetGrp) return;
          const destParentId = targetGrp.parentId;
          const moving = groups
            .filter((g) => dragSet.has(g.id))
            .map((g) => ({ ...g, parentId: destParentId }));
          const remaining = groups.filter((g) => !dragSet.has(g.id));
          const insertIdx = remaining.findIndex((g) => g.id === reorderPos.targetId);
          if (insertIdx === -1) return;
          const finalIdx = reorderPos.position === 'after' ? insertIdx + 1 : insertIdx;
          const nextGroups = [
            ...remaining.slice(0, finalIdx),
            ...moving,
            ...remaining.slice(finalIdx),
          ];
          setGroups(nextGroups);
          persistTreeMeta(nextGroups, items, expandedGroupIds);
          return;
        }

        // Nest inside targetGroupId (or move to ROOT when null)
        const destParent = targetId ?? null;
        const nextGroups = groups.map((g) =>
          dragSet.has(g.id) ? { ...g, parentId: destParent } : g
        );
        const nextExpanded = new Set(expandedGroupIds);
        if (destParent) nextExpanded.add(destParent);
        setGroups(nextGroups);
        setExpandedGroupIds(nextExpanded);
        persistTreeMeta(nextGroups, items, nextExpanded);
      } catch {}
      return;
    }

    // 2. Reorder / move Quick Access Item(s)
    const raw = e.dataTransfer.getData('application/x-mhz-qa-items');
    if (!raw) return;
    try {
      const dragIds: string[] = JSON.parse(raw);
      if (!Array.isArray(dragIds) || dragIds.length === 0) return;
      const dragSet = new Set(dragIds);

      if (reorderPos && reorderPos.targetKind === 'item' && reorderPos.position !== 'inside') {
        if (dragSet.has(reorderPos.targetId)) return;
        const targetItem = items.find((it) => it.id === reorderPos.targetId);
        if (!targetItem) return;
        const destParentId = targetItem.parentId;
        const moving = items
          .filter((it) => dragSet.has(it.id))
          .map((it) => ({ ...it, parentId: destParentId }));
        const remaining = items.filter((it) => !dragSet.has(it.id));
        const insertIdx = remaining.findIndex((it) => it.id === reorderPos.targetId);
        if (insertIdx === -1) return;
        const finalIdx = reorderPos.position === 'after' ? insertIdx + 1 : insertIdx;
        const nextItems = [
          ...remaining.slice(0, finalIdx),
          ...moving,
          ...remaining.slice(finalIdx),
        ];
        setItems(nextItems);
        setActiveGroupId(destParentId);
        persistTreeMeta(groups, nextItems, expandedGroupIds);
        onUpdateQuickAccessPaths(nextItems.map((it) => it.path));
        return;
      }

      const nextItems = items.map((it) =>
        dragSet.has(it.id) ? { ...it, parentId: targetGroupId } : it
      );
      const nextExpanded = new Set(expandedGroupIds);
      if (targetGroupId) nextExpanded.add(targetGroupId);
      setItems(nextItems);
      setExpandedGroupIds(nextExpanded);
      setActiveGroupId(targetGroupId);
      persistTreeMeta(groups, nextItems, nextExpanded);
    } catch {}
  };

  return (
    <div style={{ marginBottom: '4px' }}>
      {/* Quick Access Header */}
      <div className="quick-access-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: '4px', overflow: 'hidden' }}>
          <span>📌</span>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {t('explorer.quickAccess', { defaultValue: 'Quick Access' })}
          </span>
        </span>

        <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0 }}>
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              cursor: 'pointer',
              fontWeight: 'normal',
              color: 'var(--mhz-text-dim)',
              fontSize: '0.74rem',
            }}
            title="Show only Quick Access folders in tree"
          >
            <input
              type="checkbox"
              checked={filterQuickAccess}
              onChange={(e) => onToggleFilterQuickAccess(e.target.checked)}
              style={{ marginRight: '3px' }}
              tabIndex={-1}
            />
            <span>{t('explorer.filterTree', { defaultValue: 'Filter' })}</span>
          </label>

          <button
            type="button"
            onClick={() => handleCreateGroup(null)}
            title="Create New Classification Folder in Quick Access (Ctrl+Shift+N)"
            style={{
              background: 'rgba(56, 189, 248, 0.14)',
              border: '1px solid rgba(56, 189, 248, 0.35)',
              color: '#38bdf8',
              borderRadius: '4px',
              padding: '1px 5px',
              fontSize: '0.72rem',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            + Folder
          </button>

          <button
            type="button"
            onClick={toggleSectionCollapsed}
            title={isSectionCollapsed ? 'Expand Quick Access' : 'Collapse Quick Access'}
            style={{
              background: 'rgba(148, 163, 184, 0.12)',
              border: '1px solid rgba(148, 163, 184, 0.25)',
              color: '#cbd5e1',
              borderRadius: '4px',
              padding: '1px 5px',
              fontSize: '0.7rem',
              cursor: 'pointer',
              lineHeight: 1.2,
            }}
          >
            {isSectionCollapsed ? '▶' : '▼'}
          </button>
        </div>
      </div>

      {/* Quick Access Search Input */}
      {!isSectionCollapsed && (
        <div
          style={{
            padding: '2px 6px 5px 6px',
            display: 'flex',
            alignItems: 'center',
            position: 'relative',
          }}
        >
          <input
            ref={qaSearchInputRef}
            data-mhz-tab-stop="qa-search"
            type="text"
            value={qaSearchQuery}
            onChange={(e) => setQaSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Tab') return; // Handled by FileExplorer Tab focus ring
              e.stopPropagation();
              if (e.key === 'Escape') {
                if (qaSearchQuery) {
                  setQaSearchQuery('');
                }
                return;
              }
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (unifiedNavNodes.length > 0) {
                  const first = unifiedNavNodes[0];
                  setFocusedNodeId(first.id);
                  if (first.kind === 'qa') {
                    if (first.qaNode.kind === 'group') {
                      setActiveGroupId(first.qaNode.id);
                      setSelectedItemIds(new Set());
                    } else {
                      setActiveGroupId(first.qaNode.parentId);
                      setSelectedItemIds(new Set([first.qaNode.id]));
                      setAnchorItemId(first.qaNode.id);
                    }
                  }
                  nodeElementsRef.current.get(first.id)?.scrollIntoView({ block: 'nearest' });
                }
                containerRef.current?.focus();
                return;
              }
              if (e.key === 'Enter') {
                e.preventDefault();
                const firstActionable = unifiedNavNodes.find(
                  (n) =>
                    (n.kind === 'qa' && n.qaNode.kind === 'item') ||
                    n.kind === 'marhhub-item' ||
                    n.kind === 'webfolder-item'
                );
                if (firstActionable) {
                  setFocusedNodeId(firstActionable.id);
                  if (firstActionable.kind === 'qa' && firstActionable.qaNode.item) {
                    setSelectedItemIds(new Set([firstActionable.id]));
                    openQuickAccessItem(firstActionable.qaNode.item);
                  } else if (firstActionable.kind === 'marhhub-item') {
                    onSelectPath(firstActionable.project.mhzipyRootFolder);
                  } else if (firstActionable.kind === 'webfolder-item') {
                    onOpenWebFolder?.(firstActionable.webFolder);
                  }
                  containerRef.current?.focus();
                } else if (unifiedNavNodes.length > 0) {
                  setFocusedNodeId(unifiedNavNodes[0].id);
                  containerRef.current?.focus();
                }
              }
            }}
            placeholder={t('explorer.searchQuickAccess', { defaultValue: 'Search Quick Access...' })}
            style={{
              width: '100%',
              padding: '3px 22px 3px 8px',
              fontSize: '0.76rem',
              backgroundColor: 'rgba(15, 23, 42, 0.72)',
              color: '#e2e8f0',
              border: '1px solid rgba(148, 163, 184, 0.22)',
              borderRadius: '5px',
              outline: 'none',
              boxSizing: 'border-box',
            }}
          />
          {qaSearchQuery && (
            <button
              type="button"
              tabIndex={-1}
              onClick={() => {
                setQaSearchQuery('');
                qaSearchInputRef.current?.focus();
              }}
              title="Clear search"
              style={{
                position: 'absolute',
                right: '10px',
                border: 'none',
                background: 'transparent',
                color: '#94a3b8',
                fontSize: '11px',
                cursor: 'pointer',
                padding: '0 2px',
              }}
            >
              ✕
            </button>
          )}
        </div>
      )}

      {/* Collapsible Quick Access Tree Body */}
      {!isSectionCollapsed && (
        <div
          ref={containerRef}
          data-mhz-tab-stop="qa-tree"
          tabIndex={0}
          onFocus={() => {
            if (visibleNodes.length === 0) return;
            const hasFocused = focusedNodeId && visibleNodes.some((n) => n.id === focusedNodeId);
            if (!hasFocused) {
              const matchingCurrent = visibleNodes.find(
                (n) => n.kind === 'item' && n.path && normalizeWinPath(n.path) === normalizeWinPath(selectedPath)
              );
              const target = matchingCurrent || visibleNodes[0];
              setFocusedNodeId(target.id);
              if (target.kind === 'group') {
                setActiveGroupId(target.id);
              } else {
                setActiveGroupId(target.parentId);
                setSelectedItemIds(new Set([target.id]));
                setAnchorItemId(target.id);
              }
              nodeElementsRef.current.get(target.id)?.scrollIntoView({ block: 'nearest' });
            }
          }}
          onKeyDown={handleKeyDown}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            const target = e.target as HTMLElement;
            if (target.closest('[data-qa-node="true"]')) return;
            containerRef.current?.focus();
            marqueeStartRef.current = { startX: e.clientX, startY: e.clientY };
            setMarquee({
              startX: e.clientX,
              startY: e.clientY,
              curX: e.clientX,
              curY: e.clientY,
            });
          }}
          onDragOver={(e) => {
            if (isInternalQaDrag(e.dataTransfer)) {
              e.preventDefault();
              setDragOverGroupId('ROOT');
            }
          }}
          onDragLeave={(e) => {
            if (e.currentTarget === e.target) setDragOverGroupId(null);
          }}
          onDrop={(e) => handleDropOnGroup(e, null)}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setQaMenu({
              x: e.clientX,
              y: e.clientY,
              targetKind: 'root',
              targetId: null,
            });
          }}
          style={{
            outline: 'none',
            padding: '2px 0 6px 0',
            borderRadius: '5px',
            backgroundColor: dragOverGroupId === 'ROOT' ? 'rgba(56, 189, 248, 0.08)' : 'transparent',
          }}
        >
          {visibleNodes.length === 0 ? (
            <div
              style={{
                padding: '5px 8px',
                fontSize: '0.76rem',
                color: 'var(--mhz-text-dim)',
                fontStyle: 'italic',
              }}
            >
              Right-click any folder → Add to Quick Access
            </div>
          ) : (
            visibleNodes.map((node) => {
              const isGroup = node.kind === 'group';
              const isExpanded = isGroup && (qaSearchQuery.trim().length > 0 || expandedGroupIds.has(node.id));
              const isMultiSelected = isGroup
                ? selectedGroupIds.has(node.id)
                : selectedItemIds.has(node.id);
              const isCurrentPath = !isGroup && node.path === selectedPath;
              const isActiveGrp = isGroup && activeGroupId === node.id;
              const isFocusedNode = focusedNodeId === node.id;
              const isCut =
                !isGroup && qaClipboard?.op === 'cut' && qaClipboard.itemIds.includes(node.id);
              const reorderPosForNode =
                dragReorderTarget?.targetId === node.id ? dragReorderTarget.position : null;
              const isDragOver =
                (isGroup && dragOverGroupId === node.id) || reorderPosForNode === 'inside';
              const fileDropOp = !isGroup && dragOverFileTarget?.id === node.id ? dragOverFileTarget.op : null;

              return (
                <div
                  key={node.id}
                  data-qa-node="true"
                  ref={(el) => {
                    if (el) nodeElementsRef.current.set(node.id, el);
                    else nodeElementsRef.current.delete(node.id);
                  }}
                  draggable={renamingNodeId !== node.id}
                  onDragStart={(e) => {
                    if (isGroup && node.group) handleGroupDragStart(e, node.group);
                    else if (!isGroup && node.item) handleDragStart(e, node.item);
                  }}
                  onDragOver={(e) => {
                    if (!isGroup && node.path && onMove && !isInternalQaDrag(e.dataTransfer)) {
                      e.preventDefault();
                      e.stopPropagation();
                      const op: 'move' | 'copy' = (e.ctrlKey || e.metaKey) ? 'copy' : 'move';
                      e.dataTransfer.dropEffect = op;
                      setDragOverGroupId(null);
                      setDragReorderTarget(null);
                      setDragOverFileTarget((prev) => (prev?.id === node.id && prev.op === op ? prev : { id: node.id, op }));
                      return;
                    }
                    if (isInternalQaDrag(e.dataTransfer)) {
                      e.preventDefault();
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      const ratio = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
                      if (isInternalQaGroupDrag(e.dataTransfer)) {
                        if (isGroup) {
                          const pos: 'before' | 'after' | 'inside' =
                            ratio < 0.3 ? 'before' : ratio > 0.7 ? 'after' : 'inside';
                          setDragOverGroupId(null);
                          setDragReorderTarget({ targetId: node.id, position: pos });
                        } else {
                          setDragReorderTarget(null);
                          setDragOverGroupId(node.parentId ?? 'ROOT');
                        }
                      } else {
                        // Dragging QA item(s)
                        if (isGroup) {
                          setDragReorderTarget(null);
                          setDragOverGroupId(node.id);
                        } else {
                          const pos: 'before' | 'after' = ratio < 0.5 ? 'before' : 'after';
                          setDragOverGroupId(null);
                          setDragReorderTarget({ targetId: node.id, position: pos });
                        }
                      }
                    }
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setDragOverFileTarget((prev) => (prev?.id === node.id ? null : prev));
                      setDragReorderTarget((prev) => (prev?.targetId === node.id ? null : prev));
                    }
                  }}
                  onDrop={(e) => {
                    if (!isGroup && node.path && onMove && !isInternalQaDrag(e.dataTransfer)) {
                      handleDropFilesOnFolder(e, node.path);
                      return;
                    }
                    const rect = e.currentTarget.getBoundingClientRect();
                    const ratio = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
                    if (isInternalQaGroupDrag(e.dataTransfer)) {
                      if (isGroup) {
                        const pos: 'before' | 'after' | 'inside' =
                          ratio < 0.3 ? 'before' : ratio > 0.7 ? 'after' : 'inside';
                        handleDropOnGroup(e, node.id, {
                          targetId: node.id,
                          targetKind: 'group',
                          position: pos,
                        });
                      } else {
                        handleDropOnGroup(e, node.parentId ?? null);
                      }
                    } else {
                      if (isGroup) {
                        handleDropOnGroup(e, node.id);
                      } else {
                        const pos: 'before' | 'after' = ratio < 0.5 ? 'before' : 'after';
                        handleDropOnGroup(e, node.parentId ?? null, {
                          targetId: node.id,
                          targetKind: 'item',
                          position: pos,
                        });
                      }
                    }
                  }}
                  onClick={(e) => handleNodeClick(e, node)}
                  onDoubleClick={(e) => {
                    if (!isGroup && node.path && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
                      e.preventDefault();
                      e.stopPropagation();
                      openPropertiesWindow([node.path]);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    containerRef.current?.focus();
                    if (!isGroup && node.item) {
                      if (!selectedItemIds.has(node.id)) {
                        setSelectedItemIds(new Set([node.id]));
                        setAnchorItemId(node.id);
                      }
                      setActiveGroupId(node.parentId);
                      setFocusedNodeId(node.id);
                      setQaMenu({
                        x: e.clientX,
                        y: e.clientY,
                        targetKind: 'item',
                        targetId: node.id,
                      });
                    } else {
                      setActiveGroupId(node.id);
                      setFocusedNodeId(node.id);
                      setQaMenu({
                        x: e.clientX,
                        y: e.clientY,
                        targetKind: 'group',
                        targetId: node.id,
                      });
                    }
                  }}
                  className={`qa-item ${isCurrentPath || isMultiSelected || isFocusedNode ? 'selected' : ''}`}
                  style={{
                    paddingLeft: `${node.depth * 14 + 6}px`,
                    opacity: isCut ? 0.45 : 1,
                    color: fileDropOp ? '#ffffff' : undefined,
                    backgroundColor: fileDropOp
                      ? (fileDropOp === 'copy' ? 'rgba(34, 197, 94, 0.28)' : 'rgba(14, 165, 233, 0.34)')
                      : isDragOver
                        ? 'rgba(56, 189, 248, 0.25)'
                        : isFocusedNode
                          ? 'rgba(2, 132, 199, 0.36)'
                          : isMultiSelected
                            ? 'rgba(2, 132, 199, 0.28)'
                            : isActiveGrp
                              ? 'rgba(30, 41, 59, 0.7)'
                              : undefined,
                    border: fileDropOp
                      ? (fileDropOp === 'copy' ? '1.5px solid #4ade80' : '1.5px solid #38bdf8')
                      : isDragOver
                        ? '1px dashed #38bdf8'
                        : isFocusedNode
                          ? '1px solid rgba(56, 189, 248, 0.75)'
                          : isMultiSelected
                            ? '1px solid rgba(56, 189, 248, 0.45)'
                            : '1px solid transparent',
                    borderTop:
                      reorderPosForNode === 'before' ? '2px solid #38bdf8' : undefined,
                    borderBottom:
                      reorderPosForNode === 'after' ? '2px solid #38bdf8' : undefined,
                    boxShadow: fileDropOp
                      ? (fileDropOp === 'copy'
                          ? 'inset 0 0 0 1px rgba(74, 222, 128, 0.35), 0 0 10px rgba(34, 197, 94, 0.28)'
                          : 'inset 0 0 0 1px rgba(56, 189, 248, 0.4), 0 0 10px rgba(14, 165, 233, 0.32)')
                      : undefined,
                  }}
                  title={
                    isGroup
                      ? `Category Group: ${node.name}`
                      : node.item?.alias
                        ? `${node.item.alias}\n${node.path}`
                        : node.path
                  }
                >
                  <span style={{ flexShrink: 0 }}>
                    {isGroup ? (isExpanded ? '📂' : '📁') : '📌'}
                  </span>

                  {renamingNodeId === node.id ? (
                    <input
                      type="text"
                      value={renamingText}
                      onChange={(e) => setRenamingText(e.target.value)}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Enter') handleFinishRename();
                        else if (e.key === 'Escape') setRenamingNodeId(null);
                      }}
                      onBlur={handleFinishRename}
                      onClick={(e) => e.stopPropagation()}
                      autoFocus
                      style={{
                        flex: 1,
                        padding: '1px 5px',
                        borderRadius: '4px',
                        border: '1px solid #38bdf8',
                        backgroundColor: '#020617',
                        color: '#f8fafc',
                        fontSize: '0.78rem',
                        outline: 'none',
                      }}
                    />
                  ) : (
                    <span
                      style={{
                        flex: 1,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontWeight: fileDropOp ? 600 : (isGroup ? 700 : 500),
                        color: isGroup ? '#fcd34d' : undefined,
                      }}
                    >
                      {node.name}
                    </span>
                  )}
                  {fileDropOp && (
                    <span
                      style={{
                        marginLeft: '4px',
                        padding: '0 5px',
                        borderRadius: '4px',
                        fontSize: '0.64rem',
                        fontWeight: 700,
                        flexShrink: 0,
                        backgroundColor: fileDropOp === 'copy' ? 'rgba(34, 197, 94, 0.25)' : 'rgba(56, 189, 248, 0.25)',
                        border: fileDropOp === 'copy' ? '1px solid #4ade80' : '1px solid #38bdf8',
                        color: fileDropOp === 'copy' ? '#bbf7d0' : '#e0f2fe',
                      }}
                    >
                      {fileDropOp === 'copy' ? '+ Copy' : '→ Move'}
                    </span>
                  )}
                </div>
              );
            })
          )}

          {marquee &&
            createPortal(
              <div
                style={{
                  position: 'fixed',
                  left: Math.min(marquee.startX, marquee.curX),
                  top: Math.min(marquee.startY, marquee.curY),
                  width: Math.abs(marquee.curX - marquee.startX),
                  height: Math.abs(marquee.curY - marquee.startY),
                  backgroundColor: 'rgba(56, 189, 248, 0.18)',
                  border: '1px solid #38bdf8',
                  pointerEvents: 'none',
                  zIndex: 9999,
                }}
              />,
              document.body
            )}
        </div>
      )}

      {/* Synced MarhHub Project Spaces (Right-aligned Refresh + Collapse matching Web Folders) */}
      {filteredMarhHubProjects.length > 0 && (
        <div style={{ marginTop: '6px', borderTop: '1px solid rgba(148, 163, 184, 0.14)', paddingTop: '5px' }}>
          <div
            ref={(el) => {
              if (el) nodeElementsRef.current.set('__section_marhhub__', el);
              else nodeElementsRef.current.delete('__section_marhhub__');
            }}
            className="quick-access-title"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '4px',
              borderRadius: '5px',
              backgroundColor:
                focusedNodeId === '__section_marhhub__' ? 'rgba(2, 132, 199, 0.28)' : undefined,
              border:
                focusedNodeId === '__section_marhhub__'
                  ? '1px solid rgba(56, 189, 248, 0.75)'
                  : '1px solid transparent',
            }}
          >
            <span
              onClick={() => {
                setFocusedNodeId('__section_marhhub__');
                setMarhhubCollapsed((v) => !v);
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                overflow: 'hidden',
                cursor: 'pointer',
                color: '#7dd3fc',
              }}
            >
              <span>🗂️</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                MarhHub Projects ({filteredMarhHubProjects.length})
              </span>
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
              <button
                type="button"
                tabIndex={-1}
                title="Refresh MarhHub Projects"
                onClick={(e) => {
                  e.stopPropagation();
                  loadMarhHubProjects();
                }}
                style={{
                  background: 'rgba(56, 189, 248, 0.14)',
                  border: '1px solid rgba(56, 189, 248, 0.35)',
                  color: '#38bdf8',
                  borderRadius: '4px',
                  padding: '1px 5px',
                  fontSize: '0.72rem',
                  cursor: 'pointer',
                  lineHeight: 1.2,
                }}
              >
                ↻
              </button>
              <button
                type="button"
                tabIndex={-1}
                title={marhhubCollapsed ? 'Expand MarhHub Projects' : 'Collapse MarhHub Projects'}
                onClick={(e) => {
                  e.stopPropagation();
                  setMarhhubCollapsed((v) => !v);
                }}
                style={{
                  background: 'rgba(148, 163, 184, 0.12)',
                  border: '1px solid rgba(148, 163, 184, 0.25)',
                  color: '#cbd5e1',
                  borderRadius: '4px',
                  padding: '1px 5px',
                  fontSize: '0.7rem',
                  cursor: 'pointer',
                  lineHeight: 1.2,
                }}
              >
                {marhhubCollapsed && qaSearchQuery.trim().length === 0 ? '▶' : '▼'}
              </button>
            </div>
          </div>
          {(!marhhubCollapsed || qaSearchQuery.trim().length > 0) && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1px', padding: '2px 4px' }}>
              {filteredMarhHubProjects.map((proj) => {
                const mhNodeId = `mh_${proj.id}`;
                const isSelected =
                  selectedPath &&
                  normalizeWinPath(selectedPath) === normalizeWinPath(proj.mhzipyRootFolder);
                const isFocusedMh = focusedNodeId === mhNodeId;
                const mhDropOp = dragOverFileTarget?.id === mhNodeId ? dragOverFileTarget.op : null;
                return (
                  <div
                    key={proj.id}
                    ref={(el) => {
                      if (el) nodeElementsRef.current.set(mhNodeId, el);
                      else nodeElementsRef.current.delete(mhNodeId);
                    }}
                    className={`mhz-qa-node ${isSelected || isFocusedMh ? 'selected' : ''}`}
                    onClick={() => {
                      setFocusedNodeId(mhNodeId);
                      onSelectPath(proj.mhzipyRootFolder);
                    }}
                    onDoubleClick={(e) => {
                      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
                        e.preventDefault();
                        e.stopPropagation();
                        openPropertiesWindow([proj.mhzipyRootFolder]);
                      }
                    }}
                    onDragOver={(e) => {
                      if (onMove && !isInternalQaDrag(e.dataTransfer)) {
                        e.preventDefault();
                        e.stopPropagation();
                        const op: 'move' | 'copy' = (e.ctrlKey || e.metaKey) ? 'copy' : 'move';
                        e.dataTransfer.dropEffect = op;
                        setDragOverFileTarget((prev) => (prev?.id === mhNodeId && prev.op === op ? prev : { id: mhNodeId, op }));
                      }
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setDragOverFileTarget((prev) => (prev?.id === mhNodeId ? null : prev));
                      }
                    }}
                    onDrop={(e) => {
                      if (onMove && !isInternalQaDrag(e.dataTransfer)) {
                        handleDropFilesOnFolder(e, proj.mhzipyRootFolder);
                      }
                    }}
                    title={`${proj.name} (${proj.code})\n${proj.mhzipyRootFolder}`}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '4px 8px',
                      borderRadius: '5px',
                      cursor: 'pointer',
                      fontSize: '0.78rem',
                      color: mhDropOp || isSelected || isFocusedMh ? '#ffffff' : '#cbd5e1',
                      backgroundColor: mhDropOp
                        ? (mhDropOp === 'copy' ? 'rgba(34, 197, 94, 0.28)' : 'rgba(14, 165, 233, 0.34)')
                        : isFocusedMh
                          ? 'rgba(2, 132, 199, 0.38)'
                          : isSelected
                            ? 'rgba(2, 132, 199, 0.28)'
                            : 'transparent',
                      border: mhDropOp
                        ? (mhDropOp === 'copy' ? '1.5px solid #4ade80' : '1.5px solid #38bdf8')
                        : isFocusedMh
                          ? '1px solid rgba(56, 189, 248, 0.8)'
                          : isSelected
                            ? '1px solid rgba(56, 189, 248, 0.45)'
                            : '1px solid transparent',
                    }}
                  >
                    <span style={{ flexShrink: 0, fontSize: '0.76rem' }}>🗂️</span>
                    <span
                      style={{
                        flex: 1,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontWeight: 500,
                      }}
                    >
                      {proj.name}
                    </span>
                    {proj.code && (
                      <span
                        style={{
                          fontSize: '0.66rem',
                          color: '#38bdf8',
                          backgroundColor: 'rgba(56, 189, 248, 0.12)',
                          padding: '0 4px',
                          borderRadius: '3px',
                          flexShrink: 0,
                        }}
                      >
                        {proj.code}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Right-Click Context Menu (English + Right-Aligned Shortcuts) */}
      {qaMenu &&
        createPortal(
          <div
            className="context-menu"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              left: Math.min(qaMenu.x, window.innerWidth - 230),
              top: Math.min(qaMenu.y, window.innerHeight - 250),
              width: '220px',
              backgroundColor: '#0f172a',
              border: '1px solid rgba(56, 189, 248, 0.4)',
              borderRadius: '8px',
              boxShadow: '0 14px 32px rgba(0, 0, 0, 0.72)',
              padding: '5px',
              zIndex: 9999,
              fontSize: '0.79rem',
              color: '#f1f5f9',
            }}
          >
            <div
              className="context-menu-item"
              onClick={() => {
                const parentGrp = qaMenu.targetKind === 'group' ? qaMenu.targetId : null;
                setQaMenu(null);
                handleCreateGroup(parentGrp);
              }}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '6px 10px',
                borderRadius: '5px',
                cursor: 'pointer',
              }}
            >
              <span>📁 New Folder</span>
              <span style={{ color: '#64748b', fontSize: '0.72rem' }}>Ctrl+Shift+N</span>
            </div>

            <div style={{ height: '1px', backgroundColor: 'rgba(148, 163, 184, 0.16)', margin: '4px 0' }} />

            <div
              className={`context-menu-item ${selectedItemIds.size > 0 ? '' : 'disabled'}`}
              onClick={() => {
                if (selectedItemIds.size === 0) return;
                setQaMenu(null);
                handleCutItems();
              }}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '6px 10px',
                borderRadius: '5px',
                cursor: selectedItemIds.size > 0 ? 'pointer' : 'not-allowed',
                opacity: selectedItemIds.size > 0 ? 1 : 0.4,
              }}
            >
              <span>✂️ Cut (Move)</span>
              <span style={{ color: '#64748b', fontSize: '0.72rem' }}>Ctrl+X</span>
            </div>

            <div
              className={`context-menu-item ${selectedItemIds.size > 0 ? '' : 'disabled'}`}
              onClick={() => {
                if (selectedItemIds.size === 0) return;
                setQaMenu(null);
                handleCopyItems();
              }}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '6px 10px',
                borderRadius: '5px',
                cursor: selectedItemIds.size > 0 ? 'pointer' : 'not-allowed',
                opacity: selectedItemIds.size > 0 ? 1 : 0.4,
              }}
            >
              <span>📋 Copy</span>
              <span style={{ color: '#64748b', fontSize: '0.72rem' }}>Ctrl+C</span>
            </div>

            <div
              className={`context-menu-item ${qaClipboard ? '' : 'disabled'}`}
              onClick={() => {
                if (!qaClipboard) return;
                const destGrp =
                  qaMenu.targetKind === 'group'
                    ? qaMenu.targetId
                    : qaMenu.targetKind === 'root'
                      ? null
                      : activeGroupId;
                setQaMenu(null);
                handlePasteItems(destGrp);
              }}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '6px 10px',
                borderRadius: '5px',
                cursor: qaClipboard ? 'pointer' : 'not-allowed',
                opacity: qaClipboard ? 1 : 0.4,
              }}
            >
              <span>📥 Paste</span>
              <span style={{ color: '#64748b', fontSize: '0.72rem' }}>Ctrl+V</span>
            </div>

            <div style={{ height: '1px', backgroundColor: 'rgba(148, 163, 184, 0.16)', margin: '4px 0' }} />

            {qaMenu.targetId && (
              <>
                <div
                  className="context-menu-item"
                  onClick={() => {
                    const targetId = qaMenu.targetId!;
                    const node = visibleNodes.find((v) => v.id === targetId);
                    setQaMenu(null);
                    if (node) handleStartRename(node.id, node.name);
                  }}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    padding: '6px 10px',
                    borderRadius: '5px',
                    cursor: 'pointer',
                  }}
                >
                  <span>
                    {qaMenu.targetKind === 'item'
                      ? '✏️ Rename Display Name'
                      : '✏️ Rename Group'}
                  </span>
                  <span style={{ color: '#64748b', fontSize: '0.72rem' }}>F2</span>
                </div>
                {qaMenu.targetKind === 'item' && items.find((i) => i.id === qaMenu.targetId)?.alias && (
                  <div
                    className="context-menu-item"
                    onClick={() => {
                      const targetId = qaMenu.targetId!;
                      setQaMenu(null);
                      handleResetItemAlias(targetId);
                    }}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '6px 10px',
                      borderRadius: '5px',
                      cursor: 'pointer',
                      color: '#94a3b8',
                    }}
                  >
                    <span>↺ Reset Original Name</span>
                  </div>
                )}
              </>
            )}

            <div
              className="context-menu-item delete"
              onClick={() => {
                const kind = qaMenu.targetKind;
                const targetId = qaMenu.targetId;
                setQaMenu(null);
                if (kind === 'group' && targetId) {
                  handleDeleteNodes('group', targetId);
                } else {
                  handleDeleteNodes('item', targetId || undefined);
                }
              }}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '6px 10px',
                borderRadius: '5px',
                cursor: 'pointer',
                color: '#f87171',
                fontWeight: 600,
              }}
            >
              <span>🗑️ Delete</span>
              <span style={{ color: '#fca5a5', fontSize: '0.72rem', fontWeight: 400 }}>Del</span>
            </div>
          </div>,
          document.body
        )}

      {/* Missing Quick Access Folder Dialog (Edit / Save / Delete) */}
      {missingItemDialog &&
        createPortal(
          <div
            className="message-dialog-overlay"
            onClick={() => setMissingItemDialog(null)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setMissingItemDialog(null);
              }
            }}
          >
            <div
              className="message-dialog"
              style={{ width: '520px', maxWidth: '92vw' }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="message-dialog-header" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span>⚠️</span>
                <span>
                  {t('explorer.qaFolderNotFoundTitle', {
                    defaultValue: 'Quick Access Folder Not Found',
                  })}
                </span>
              </div>
              <div className="message-dialog-body" style={{ whiteSpace: 'normal', wordBreak: 'normal' }}>
                <p style={{ margin: '0 0 12px 0', color: '#cbd5e1', lineHeight: 1.55, whiteSpace: 'pre-line' }}>
                  {t('explorer.qaFolderNotFoundDesc', {
                    defaultValue:
                      'The selected folder does not exist. It may have been moved, renamed, or deleted. You can edit the folder path below and save, or remove it from Quick Access.',
                  })}
                </p>

                {missingItemDialog.item.alias && (
                  <div style={{ marginBottom: '10px', fontSize: '0.82rem', color: '#94a3b8' }}>
                    {t('explorer.qaAliasLabel', { defaultValue: 'Name:' })}{' '}
                    <strong style={{ color: '#e2e8f0' }}>{missingItemDialog.item.alias}</strong>
                  </div>
                )}

                <label
                  style={{
                    display: 'block',
                    marginBottom: '6px',
                    fontSize: '0.82rem',
                    fontWeight: 600,
                    color: '#94a3b8',
                  }}
                >
                  {t('explorer.qaFolderPathLabel', { defaultValue: 'Folder Path' })}
                </label>

                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  <input
                    type="text"
                    value={missingItemDialog.draftPath}
                    onChange={(e) =>
                      setMissingItemDialog((prev) =>
                        prev ? { ...prev, draftPath: e.target.value, errorMsg: '' } : null
                      )
                    }
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleSaveMissingItemPath();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setMissingItemDialog(null);
                      }
                    }}
                    autoFocus
                    style={{
                      flex: 1,
                      padding: '8px 10px',
                      borderRadius: '6px',
                      border: missingItemDialog.errorMsg
                        ? '1px solid #f87171'
                        : '1px solid rgba(148, 163, 184, 0.35)',
                      backgroundColor: '#020617',
                      color: '#f8fafc',
                      fontSize: '0.88rem',
                      outline: 'none',
                    }}
                  />
                  <button
                    type="button"
                    className="message-dialog-button cancel"
                    onClick={handleBrowseMissingPath}
                    style={{ padding: '8px 12px', flexShrink: 0 }}
                  >
                    {t('explorer.qaBrowse', { defaultValue: 'Browse...' })}
                  </button>
                </div>

                {missingItemDialog.errorMsg && (
                  <div
                    style={{
                      marginTop: '8px',
                      fontSize: '0.82rem',
                      color: '#f87171',
                      fontWeight: 500,
                    }}
                  >
                    {missingItemDialog.errorMsg}
                  </div>
                )}
              </div>

              <div
                className="message-dialog-footer"
                style={{ justifyContent: 'space-between', alignItems: 'center' }}
              >
                <button
                  type="button"
                  onClick={handleDeleteMissingItem}
                  className="message-dialog-button cancel"
                  style={{
                    backgroundColor: 'rgba(239, 68, 68, 0.16)',
                    border: '1px solid rgba(248, 113, 113, 0.45)',
                    color: '#fca5a5',
                  }}
                >
                  {t('explorer.qaDeleteItem', { defaultValue: 'Delete from Quick Access' })}
                </button>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    type="button"
                    onClick={() => setMissingItemDialog(null)}
                    className="message-dialog-button cancel"
                  >
                    {t('common.cancel', { defaultValue: 'Cancel' })}
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveMissingItemPath}
                    disabled={missingItemDialog.isChecking}
                    className="message-dialog-button ok"
                  >
                    {t('explorer.qaSavePath', { defaultValue: 'Save' })}
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
});

export default QuickAccessTree;

