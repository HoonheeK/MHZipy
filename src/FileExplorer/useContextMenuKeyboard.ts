import { useEffect } from 'react';

const ACTIVE_CLASS = 'keyboard-active';

function getVisibleMenus(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.context-menu')).filter(
    (el) => el.offsetParent !== null || getComputedStyle(el).display !== 'none'
  );
}

function getEnabledItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(
    menu.querySelectorAll<HTMLElement>(':scope > .context-menu-item:not(.disabled)')
  );
}

function setActiveItem(menu: HTMLElement, target: HTMLElement | null) {
  const all = menu.querySelectorAll<HTMLElement>(':scope > .context-menu-item');
  all.forEach((item) => item.classList.remove(ACTIVE_CLASS));
  if (target) {
    target.classList.add(ACTIVE_CLASS);
    target.scrollIntoView({ block: 'nearest' });
  }
}

function isSubmenuTrigger(item: HTMLElement): boolean {
  if (item.dataset.hasSubmenu === 'true') return true;
  const shortcut = item.querySelector('.shortcut');
  return Boolean(shortcut && shortcut.textContent?.includes('▸'));
}

/**
 * Alt+R 등으로 컨텍스트 메뉴를 연 직후 첫 번째 활성 메뉴 항목을 키보드 포커스로 강조합니다.
 */
export function highlightFirstContextMenuItem() {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const menus = getVisibleMenus();
      if (menus.length === 0) return;
      const topMenu = menus[menus.length - 1];
      const items = getEnabledItems(topMenu);
      if (items.length > 0) {
        setActiveItem(topMenu, items[0]);
      }
    });
  });
}

/**
 * Quick Access, Folder Tree, File List의 모든 .context-menu에 대해
 * 방향키(↑/↓/→/←), Home/End, Enter/Space, Escape 키보드 탐색을 제공합니다.
 */
export function useContextMenuKeyboard() {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const menus = getVisibleMenus();
      if (menus.length === 0) return;

      const activeMenu = menus[menus.length - 1];
      const items = getEnabledItems(activeMenu);

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (menus.length > 1) {
          // 서브메뉴만 닫기: 부모 메뉴에서 현재 활성화된 서브메뉴 트리거를 클릭하여 토글 종료
          const parentMenu = menus[menus.length - 2];
          const parentActive = parentMenu.querySelector<HTMLElement>(
            `:scope > .context-menu-item.${ACTIVE_CLASS}`
          );
          if (parentActive && isSubmenuTrigger(parentActive)) {
            parentActive.click();
          } else {
            window.dispatchEvent(new Event('mhz-close-context-menu'));
          }
        } else {
          window.dispatchEvent(new Event('mhz-close-context-menu'));
        }
        return;
      }

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        if (items.length === 0) return;

        const currentIdx = items.findIndex((item) => item.classList.contains(ACTIVE_CLASS));
        let nextIdx = 0;
        if (e.key === 'ArrowDown') {
          nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
        } else if (e.key === 'ArrowUp') {
          nextIdx = currentIdx <= 0 ? items.length - 1 : currentIdx - 1;
        } else if (e.key === 'Home') {
          nextIdx = 0;
        } else if (e.key === 'End') {
          nextIdx = items.length - 1;
        }
        setActiveItem(activeMenu, items[nextIdx]);
        return;
      }

      if (e.key === 'ArrowRight') {
        const current = items.find((item) => item.classList.contains(ACTIVE_CLASS));
        if (current && isSubmenuTrigger(current)) {
          e.preventDefault();
          e.stopPropagation();
          const prevCount = menus.length;
          current.click();
          requestAnimationFrame(() => {
            const updatedMenus = getVisibleMenus();
            if (updatedMenus.length > prevCount) {
              const subMenu = updatedMenus[updatedMenus.length - 1];
              const subItems = getEnabledItems(subMenu);
              if (subItems.length > 0) {
                setActiveItem(subMenu, subItems[0]);
              }
            }
          });
        }
        return;
      }

      if (e.key === 'ArrowLeft') {
        if (menus.length > 1) {
          e.preventDefault();
          e.stopPropagation();
          const parentMenu = menus[menus.length - 2];
          const parentActive = parentMenu.querySelector<HTMLElement>(
            `:scope > .context-menu-item.${ACTIVE_CLASS}`
          );
          if (parentActive && isSubmenuTrigger(parentActive)) {
            parentActive.click();
          }
        }
        return;
      }

      if (e.key === 'Enter' || e.key === ' ') {
        const current = items.find((item) => item.classList.contains(ACTIVE_CLASS));
        if (current) {
          e.preventDefault();
          e.stopPropagation();
          if (isSubmenuTrigger(current)) {
            const prevCount = menus.length;
            current.click();
            requestAnimationFrame(() => {
              const updatedMenus = getVisibleMenus();
              if (updatedMenus.length > prevCount) {
                const subMenu = updatedMenus[updatedMenus.length - 1];
                const subItems = getEnabledItems(subMenu);
                if (subItems.length > 0) {
                  setActiveItem(subMenu, subItems[0]);
                }
              }
            });
          } else {
            current.click();
          }
        }
      }
    };

    const handleMouseOver = (e: MouseEvent) => {
      const target = (e.target as HTMLElement | null)?.closest?.(
        '.context-menu-item:not(.disabled)'
      ) as HTMLElement | null;
      if (!target) return;
      const menu = target.closest('.context-menu') as HTMLElement | null;
      if (!menu) return;
      setActiveItem(menu, target);
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('mouseover', handleMouseOver, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('mouseover', handleMouseOver, true);
    };
  }, []);
}
