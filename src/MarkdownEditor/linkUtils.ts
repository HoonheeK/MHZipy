import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Block } from './markdownBlockUtils';
import { openMarkdownInWindow } from './openMarkdownInWindow';
import { openImageInWindow } from '../ImageViewer/openImageInWindow';
import { openVideoInWindow } from '../VideoPlayer/openVideoInWindow';

/**
 * Unicode/Korean-safe slugifier for Markdown headings & anchors.
 */
export const slugifyHeading = (raw: string): string => {
  if (!raw) return '';
  const stripped = raw
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\u200B/g, '')
    .replace(/[`*_~[\]()]/g, '')
    .trim();
  return stripped
    .toLowerCase()
    .replace(/[^\w\s\uAC00-\uD7A3\u3040-\u30FF\u4E00-\u9FFF-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
};

/**
 * Strip inline HTML/Markdown formatting to produce clean display text.
 */
export const stripHtmlAndMarkdown = (raw: string): string => {
  if (!raw) return '';
  return raw
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\u200B/g, '')
    .trim();
};

/**
 * Resolve a relative file path against the current document's directory.
 */
export const resolveRelativeLinkPath = (href: string, baseDir?: string): string => {
  const cleaned = href.trim().replace(/^file:\/\/\/?/i, '');
  if (!cleaned) return '';

  // Already absolute Windows path (C:\... or \\server\...) or POSIX absolute
  if (/^[a-zA-Z]:[\\/]/.test(cleaned) || cleaned.startsWith('\\\\')) {
    return cleaned.replace(/\//g, '\\');
  }

  if (!baseDir) {
    return cleaned.replace(/\//g, '\\');
  }

  const baseNorm = baseDir.replace(/\//g, '\\').replace(/\\+$/, '');
  const parts = baseNorm.split('\\');
  const relParts = cleaned.replace(/\//g, '\\').split('\\');

  for (const part of relParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 1) parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('\\');
};

/**
 * Compute a relative path from `baseDir` to `targetPath` (if on the same Windows drive).
 */
export const toRelativePathIfPossible = (targetPath: string, baseDir?: string): string => {
  if (!baseDir) return targetPath;
  const normBase = baseDir.replace(/\//g, '\\').replace(/\\+$/, '');
  const normTarget = targetPath.replace(/\//g, '\\').replace(/\\+$/, '');

  const baseDrive = normBase.slice(0, 2).toLowerCase();
  const targetDrive = normTarget.slice(0, 2).toLowerCase();
  if (!/^[a-z]:$/.test(baseDrive) || baseDrive !== targetDrive) {
    return normTarget;
  }

  const baseParts = normBase.split('\\');
  const targetParts = normTarget.split('\\');

  let common = 0;
  while (
    common < baseParts.length &&
    common < targetParts.length &&
    baseParts[common].toLowerCase() === targetParts[common].toLowerCase()
  ) {
    common++;
  }

  const upCount = baseParts.length - common;
  const downParts = targetParts.slice(common);
  const relParts: string[] = [];
  for (let i = 0; i < upCount; i++) relParts.push('..');
  relParts.push(...downParts);

  if (relParts.length === 0) return '.';
  const joined = relParts.join('/');
  return joined.startsWith('.') ? joined : `./${joined}`;
};

/**
 * Smoothly scroll to an anchor/heading element in WYSIWYG or Preview DOM
 * and flash a temporary highlight ring.
 */
export const scrollToAnchorInDOM = (anchorId: string, blocks?: Block[]): boolean => {
  if (!anchorId) return false;

  let decoded = anchorId;
  try {
    decoded = decodeURIComponent(anchorId);
  } catch {}
  const targetSlug = slugifyHeading(decoded);

  const findEl = (): HTMLElement | null => {
    // 1. Direct ID match (Preview headings or custom anchors)
    const direct =
      document.getElementById(anchorId) ||
      document.getElementById(decoded) ||
      (targetSlug ? document.getElementById(targetSlug) : null) ||
      document.getElementById(`md-heading-${targetSlug}`);
    if (direct) return direct;

    // 2. Data attribute match on WYSIWYG block rows
    const byAttr =
      (document.querySelector(`[data-heading-slug="${CSS.escape(targetSlug)}"]`) as HTMLElement | null) ||
      (document.querySelector(`[data-custom-id="${CSS.escape(decoded)}"]`) as HTMLElement | null) ||
      (document.querySelector(`[data-block-id="${CSS.escape(decoded)}"]`) as HTMLElement | null);
    if (byAttr) return byAttr;

    // 3. Match via blocks metadata
    if (blocks && blocks.length > 0) {
      const matchedBlock = blocks.find((b) => {
        if (b.customId && (b.customId === anchorId || b.customId === decoded)) return true;
        if (b.id === anchorId || b.id === decoded) return true;
        if (/^h[1-6]$/.test(b.type)) {
          const slug = slugifyHeading(b.html || '');
          return slug === targetSlug || slug === decoded.toLowerCase();
        }
        return false;
      });
      if (matchedBlock) {
        return (
          (document.querySelector(`[data-block-id="${matchedBlock.id}"]`) as HTMLElement | null) ||
          document.getElementById(`edit-${matchedBlock.id}`)
        );
      }
    }

    return null;
  };

  const element = findEl();
  if (element) {
    element.scrollIntoView({ behavior: 'smooth', block: 'center' });
    element.classList.add('mhz-md-anchor-flash');
    window.setTimeout(() => {
      element.classList.remove('mhz-md-anchor-flash');
    }, 1500);
    return true;
  }

  return false;
};

const MD_EXTS = new Set(['md', 'markdown', 'mdown', 'mkdn', 'mdx', 'txt', 'text', 'log']);
const IMG_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'bmp', 'ico', 'tiff', 'tif', 'gif', 'svg', 'avif', 'jfif']);
const VID_EXTS = new Set(['mp4', 'mkv', 'webm', 'mov', 'avi', 'wmv', 'flv', 'm4v', '3gp', 'ts', 'asf', 'rmvb', 'mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac', 'wma']);

/**
 * Universal link navigation handler for MHZipy Markdown Editor:
 * - Same-document anchors (#heading / #custom-id)
 * - Web / Email URLs (http://, https://, mailto:, www.*)
 * - Local files & folders (auto-opens MD/PDF/Image/Video in MHZipy built-in viewers, else OS default)
 */
export const navigateToLink = async (
  rawHref: string,
  baseDir?: string,
  blocks?: Block[]
): Promise<void> => {
  if (!rawHref) return;
  const href = rawHref.trim();
  if (!href) return;

  // 1. Same-document anchor link (#anchor)
  if (href.startsWith('#')) {
    scrollToAnchorInDOM(href.slice(1), blocks);
    return;
  }

  // 2. External Web / Mailto URL
  if (/^(https?:\/\/|mailto:)/i.test(href)) {
    try {
      await openUrl(href);
    } catch {
      try {
        await invoke('open_file', { path: href });
      } catch (e) {
        console.error('[MarkdownLink] Failed to open external URL:', e);
      }
    }
    return;
  }

  // 3. Bare domain fallback (e.g. www.example.com)
  if (/^www\./i.test(href)) {
    try {
      await openUrl(`https://${href}`);
      return;
    } catch {}
  }

  // 4. Local file or folder (resolve relative path against current MD file directory)
  let decodedHref = href;
  try {
    decodedHref = decodeURIComponent(href);
  } catch {}

  const [pathPart] = decodedHref.split('#');
  const resolvedPath = resolveRelativeLinkPath(pathPart, baseDir);
  if (!resolvedPath) return;

  const ext = resolvedPath.includes('.') ? (resolvedPath.split('.').pop() || '').toLowerCase() : '';

  const fileName = resolvedPath.split(/[\\/]/).pop() || resolvedPath;

  try {
    if (ext === 'pdf') {
      await invoke('open_pdf_viewer_window', { pdfPath: resolvedPath, title: fileName });
      return;
    }
    if (MD_EXTS.has(ext)) {
      await openMarkdownInWindow({ path: resolvedPath, name: fileName });
      return;
    }
    if (IMG_EXTS.has(ext)) {
      await openImageInWindow({ path: resolvedPath, name: fileName });
      return;
    }
    if (VID_EXTS.has(ext)) {
      await openVideoInWindow({ path: resolvedPath, name: fileName });
      return;
    }
    await invoke('open_file', { path: resolvedPath });
  } catch (err) {
    console.error('[MarkdownLink] Failed to open local link:', resolvedPath, err);
    try {
      await openUrl(href);
    } catch {}
  }
};
