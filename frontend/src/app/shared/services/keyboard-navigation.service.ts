import { Injectable, NgZone } from '@angular/core';

/**
 * Keyboard navigation service (#685).
 *
 * Provides accessible keyboard interaction patterns for custom widgets that
 * do not use native interactive elements. Covers arrow-key navigation within
 * composite widgets (tabs, menus, listboxes), Escape-to-dismiss, and
 * focus-trap management for modal dialogs.
 *
 * All methods are pure DOM helpers; no Angular rendering assumptions.
 * Time: O(n) where n is the number of focusable elements in the container.
 * Space: O(1) per call.
 */
@Injectable({ providedIn: 'root' })
export class KeyboardNavigationService {
  constructor(private readonly zone: NgZone) {}

  /** Selector for elements that can receive keyboard focus. */
  static readonly FOCUSABLE_SELECTOR = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(', ');

  /**
   * Collect all focusable descendants of a container element in DOM order.
   */
  getFocusableElements(container: HTMLElement): HTMLElement[] {
    return Array.from(
      container.querySelectorAll<HTMLElement>(KeyboardNavigationService.FOCUSABLE_SELECTOR),
    ).filter((el) => el.offsetParent !== null || el === document.activeElement);
  }

  /**
   * Trap keyboard focus within a container element (for modal dialogs).
   * Returns a cleanup function that restores the previous focus.
   *
   * On Tab: wraps focus from last element to first and vice versa.
   * On Escape: calls `onEscape` if provided.
   */
  trapFocus(
    container: HTMLElement,
    onEscape?: () => void,
  ): () => void {
    const previousFocus = document.activeElement as HTMLElement | null;

    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && onEscape) {
        event.preventDefault();
        this.zone.run(() => onEscape());
        return;
      }

      if (event.key !== 'Tab') return;

      const focusable = this.getFocusableElements(container);
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    container.addEventListener('keydown', handler);

    // Move focus into the trap
    const focusable = this.getFocusableElements(container);
    if (focusable.length > 0) focusable[0].focus();

    return () => {
      container.removeEventListener('keydown', handler);
      if (previousFocus && typeof previousFocus.focus === 'function') {
        previousFocus.focus();
      }
    };
  }

  /**
   * Navigate within a composite widget (tablist, menu, listbox) using
   * arrow keys. Returns a cleanup function.
   *
   * @param container - the widget root element
   * @param itemSelector - CSS selector for navigable items within the container
   * @param orientation - 'horizontal' maps Left/Right; 'vertical' maps Up/Down
   * @param onSelect - optional callback when Enter/Space is pressed on an item
   */
  enableArrowNavigation(
    container: HTMLElement,
    itemSelector: string,
    orientation: 'horizontal' | 'vertical' = 'vertical',
    onSelect?: (item: HTMLElement, index: number) => void,
  ): () => void {
    const getItems = (): HTMLElement[] =>
      Array.from(container.querySelectorAll<HTMLElement>(itemSelector));

    const handler = (event: KeyboardEvent) => {
      const items = getItems();
      if (items.length === 0) return;

      const currentIndex = items.indexOf(document.activeElement as HTMLElement);
      if (currentIndex === -1 && !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        return;
      }

      let nextIndex: number | null = null;

      const forwardKey = orientation === 'horizontal' ? 'ArrowRight' : 'ArrowDown';
      const backwardKey = orientation === 'horizontal' ? 'ArrowLeft' : 'ArrowUp';

      switch (event.key) {
        case forwardKey:
          nextIndex = currentIndex < items.length - 1 ? currentIndex + 1 : 0;
          break;
        case backwardKey:
          nextIndex = currentIndex > 0 ? currentIndex - 1 : items.length - 1;
          break;
        case 'Home':
          nextIndex = 0;
          break;
        case 'End':
          nextIndex = items.length - 1;
          break;
        case 'Enter':
        case ' ':
          if (currentIndex >= 0 && onSelect) {
            event.preventDefault();
            this.zone.run(() => onSelect(items[currentIndex], currentIndex));
            return;
          }
          return;
        default:
          return;
      }

      if (nextIndex !== null) {
        event.preventDefault();
        items[nextIndex].focus();
      }
    };

    container.addEventListener('keydown', handler);
    return () => container.removeEventListener('keydown', handler);
  }

  /**
   * Verify that every interactive element in a container is reachable by
   * keyboard (tabIndex >= 0 or natively focusable). Returns a list of
   * inaccessible elements for test assertions.
   */
  findKeyboardInaccessible(container: HTMLElement): HTMLElement[] {
    const interactive = container.querySelectorAll<HTMLElement>(
      'button, a, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"]',
    );
    return Array.from(interactive).filter((el) => {
      const tabIndex = el.getAttribute('tabindex');
      if (tabIndex !== null && parseInt(tabIndex, 10) < 0) return true;
      return el.hasAttribute('aria-hidden') && el.getAttribute('aria-hidden') === 'true';
    });
  }
}
