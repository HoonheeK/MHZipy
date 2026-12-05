import React, { useEffect, useRef, useState, useMemo, memo } from 'react';
import { ImageFileInfo } from './types';
import { convertFileSrc } from '@tauri-apps/api/core';
import { ChevronUp, ChevronDown, Film } from 'lucide-react';
import { useTranslation } from 'react-i18next';

interface ThumbnailStripProps {
  images: ImageFileInfo[];
  currentIndex: number;
  onSelectImage: (index: number) => void;
  isOpen: boolean;
  onToggleOpen: () => void;
}

const ITEM_WIDTH = 74;
const ITEM_GAP = 8;
const ITEM_STRIDE = ITEM_WIDTH + ITEM_GAP;
const OVERSCAN = 6;

export const ThumbnailStrip: React.FC<ThumbnailStripProps> = memo(({
  images,
  currentIndex,
  onSelectImage,
  isOpen,
  onToggleOpen,
}) => {
  const { t } = useTranslation();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [scrollLeft, setScrollLeft] = useState<number>(0);
  const [viewportWidth, setViewportWidth] = useState<number>(1000);
  const scrollRafRef = useRef<number | null>(null);
  const dragRef = useRef<{
    isDown: boolean;
    startX: number;
    scrollLeft: number;
    hasMoved: boolean;
  }>({
    isDown: false,
    startX: 0,
    scrollLeft: 0,
    hasMoved: false,
  });

  // 뷰포트 너비 추적 (가상화 범위 계산용)
  useEffect(() => {
    if (!isOpen || !scrollContainerRef.current) return;
    const el = scrollContainerRef.current;
    setViewportWidth(el.clientWidth || 1000);
    setScrollLeft(el.scrollLeft);

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.round(entry.contentRect.width);
        if (w > 0) setViewportWidth((prev) => (prev === w ? prev : w));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [isOpen]);

  // 현재 인덱스 변경 시 해당 썸네일로 중앙 정렬 스크롤 (가상화 상태에서도 정확히 이동)
  useEffect(() => {
    if (!isOpen || !scrollContainerRef.current || dragRef.current.isDown) return;
    const el = scrollContainerRef.current;
    const itemCenter = currentIndex * ITEM_STRIDE + ITEM_WIDTH / 2;
    const targetLeft = Math.max(0, itemCenter - el.clientWidth / 2);
    el.scrollTo({
      left: targetLeft,
      behavior: 'smooth',
    });
  }, [currentIndex, isOpen]);

  const handleScroll = () => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (scrollContainerRef.current) {
        setScrollLeft(scrollContainerRef.current.scrollLeft);
      }
    });
  };

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || !scrollContainerRef.current) return;
    dragRef.current = {
      isDown: true,
      startX: e.clientX,
      scrollLeft: scrollContainerRef.current.scrollLeft,
      hasMoved: false,
    };
  };

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!dragRef.current.isDown || !scrollContainerRef.current) return;
      const dx = e.clientX - dragRef.current.startX;
      if (Math.abs(dx) > 5) {
        dragRef.current.hasMoved = true;
        setIsDragging(true);
        scrollContainerRef.current.scrollLeft = dragRef.current.scrollLeft - dx;
      }
    };

    const handleMouseUp = () => {
      if (!dragRef.current.isDown) return;
      dragRef.current.isDown = false;
      setTimeout(() => setIsDragging(false), 50);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, []);

  const { startIdx, endIdx, totalWidth } = useMemo(() => {
    const total = images.length;
    if (total === 0) return { startIdx: 0, endIdx: -1, totalWidth: 0 };
    const start = Math.max(0, Math.floor(scrollLeft / ITEM_STRIDE) - OVERSCAN);
    const end = Math.min(total - 1, Math.ceil((scrollLeft + viewportWidth) / ITEM_STRIDE) + OVERSCAN);
    return {
      startIdx: start,
      endIdx: end,
      totalWidth: total * ITEM_STRIDE - ITEM_GAP,
    };
  }, [images.length, scrollLeft, viewportWidth]);

  if (images.length <= 1) return null;

  const visibleItems: React.ReactNode[] = [];
  if (isOpen && endIdx >= startIdx) {
    for (let idx = startIdx; idx <= endIdx; idx++) {
      const item = images[idx];
      const isActive = idx === currentIndex;
      const thumbSrc = convertFileSrc(item.path);

      visibleItems.push(
        <div
          key={item.path}
          className={`mhz-iv-filmstrip-item ${isActive ? 'active' : ''}`}
          style={{
            position: 'absolute',
            left: `${idx * ITEM_STRIDE}px`,
            top: '50%',
            transform: 'translateY(-50%)',
            boxSizing: 'border-box',
          }}
          onClick={() => {
            if (!dragRef.current.hasMoved) {
              onSelectImage(idx);
            }
          }}
          title={item.file_name}
        >
          <div className="mhz-iv-filmstrip-thumb-wrap">
            <img
              src={thumbSrc}
              alt={item.file_name}
              className="mhz-iv-filmstrip-img"
              loading="lazy"
              decoding="async"
              draggable={false}
            />
          </div>
          <span className="mhz-iv-filmstrip-label">{item.file_name}</span>
        </div>
      );
    }
  }

  return (
    <aside className="mhz-iv-filmstrip-container">
      <div className="mhz-iv-filmstrip-header">
        <div className="mhz-iv-filmstrip-title">
          <Film size={14} />
          <span>
            Thumbnails ({images.length} files) - [ {currentIndex + 1} / {images.length} ]
          </span>
        </div>
        <button
          className="mhz-iv-filmstrip-toggle-btn"
          onClick={onToggleOpen}
          title={isOpen ? t('viewer.collapseThumbs', { defaultValue: 'Collapse Thumbnails' }) : t('viewer.expandThumbs', { defaultValue: 'Expand Thumbnails' })}
        >
          {isOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
      </div>

      {isOpen && (
        <div
          className={`mhz-iv-filmstrip-scroll ${isDragging ? 'is-dragging' : ''}`}
          ref={scrollContainerRef}
          onMouseDown={handleMouseDown}
          onScroll={handleScroll}
        >
          <div
            style={{
              position: 'relative',
              width: `${totalWidth}px`,
              height: '100%',
              flexShrink: 0,
            }}
          >
            {visibleItems}
          </div>
        </div>
      )}
    </aside>
  );
});
