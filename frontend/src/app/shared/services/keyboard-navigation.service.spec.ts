import { KeyboardNavigationService } from './keyboard-navigation.service';

describe('KeyboardNavigationService', () => {
  let service: KeyboardNavigationService;
  let container: HTMLElement;

  beforeEach(() => {
    service = new KeyboardNavigationService({ run: (fn: () => void) => fn() } as any);
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  function makeButton(text: string, tabIndex = 0): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.textContent = text;
    btn.tabIndex = tabIndex;
    container.appendChild(btn);
    return btn;
  }

  describe('getFocusableElements', () => {
    it('returns all focusable elements in DOM order', () => {
      const a = makeButton('A');
      const b = makeButton('B');
      const c = makeButton('C');
      const result = service.getFocusableElements(container);
      expect(result).toEqual([a, b, c]);
    });

    it('excludes disabled elements', () => {
      makeButton('A');
      const disabled = document.createElement('button');
      disabled.disabled = true;
      container.appendChild(disabled);
      makeButton('B');
      const result = service.getFocusableElements(container);
      expect(result.length).toBe(2);
    });

    it('returns empty array for empty container', () => {
      expect(service.getFocusableElements(container)).toEqual([]);
    });
  });

  describe('trapFocus', () => {
    it('traps Tab at the end and wraps to the first element', () => {
      const a = makeButton('A');
      const b = makeButton('B');
      const cleanup = service.trapFocus(container);

      b.focus();
      const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true });
      container.dispatchEvent(event);
      expect(document.activeElement).toBe(a);

      cleanup();
    });

    it('traps Shift+Tab at the start and wraps to the last element', () => {
      const a = makeButton('A');
      const b = makeButton('B');
      const cleanup = service.trapFocus(container);

      a.focus();
      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true });
      container.dispatchEvent(event);
      expect(document.activeElement).toBe(b);

      cleanup();
    });

    it('calls onEscape when Escape is pressed', () => {
      makeButton('A');
      const onEscape = jasmine.createSpy('onEscape');
      const cleanup = service.trapFocus(container, onEscape);

      container.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(onEscape).toHaveBeenCalledTimes(1);

      cleanup();
    });

    it('restores previous focus on cleanup', () => {
      const outside = document.createElement('button');
      document.body.appendChild(outside);
      outside.focus();

      makeButton('A');
      const cleanup = service.trapFocus(container);
      expect(document.activeElement).not.toBe(outside);

      cleanup();
      expect(document.activeElement).toBe(outside);
      outside.remove();
    });
  });

  describe('enableArrowNavigation', () => {
    it('navigates downward with ArrowDown and wraps', () => {
      const items = ['a', 'b', 'c'].map((t) => {
        const el = document.createElement('div');
        el.setAttribute('role', 'tab');
        el.tabIndex = 0;
        el.textContent = t;
        container.appendChild(el);
        return el;
      });

      const cleanup = service.enableArrowNavigation(container, '[role="tab"]', 'vertical');

      items[0].focus();
      container.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(document.activeElement).toBe(items[1]);

      container.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(document.activeElement).toBe(items[2]);

      // wraps to first
      container.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(document.activeElement).toBe(items[0]);

      cleanup();
    });

    it('navigates upward with ArrowUp and wraps', () => {
      const items = ['a', 'b'].map((t) => {
        const el = document.createElement('div');
        el.setAttribute('role', 'tab');
        el.tabIndex = 0;
        container.appendChild(el);
        return el;
      });

      const cleanup = service.enableArrowNavigation(container, '[role="tab"]', 'vertical');

      items[0].focus();
      container.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      expect(document.activeElement).toBe(items[1]);

      cleanup();
    });

    it('supports horizontal orientation with Left/Right', () => {
      const items = ['a', 'b'].map(() => {
        const el = document.createElement('div');
        el.setAttribute('role', 'tab');
        el.tabIndex = 0;
        container.appendChild(el);
        return el;
      });

      const cleanup = service.enableArrowNavigation(container, '[role="tab"]', 'horizontal');

      items[0].focus();
      container.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      expect(document.activeElement).toBe(items[1]);

      cleanup();
    });

    it('calls onSelect on Enter', () => {
      const el = document.createElement('div');
      el.setAttribute('role', 'tab');
      el.tabIndex = 0;
      container.appendChild(el);

      const onSelect = jasmine.createSpy('onSelect');
      const cleanup = service.enableArrowNavigation(container, '[role="tab"]', 'vertical', onSelect);

      el.focus();
      container.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(onSelect).toHaveBeenCalledWith(el, 0);

      cleanup();
    });

    it('navigates to End and Home', () => {
      const items = ['a', 'b', 'c'].map(() => {
        const el = document.createElement('div');
        el.setAttribute('role', 'tab');
        el.tabIndex = 0;
        container.appendChild(el);
        return el;
      });

      const cleanup = service.enableArrowNavigation(container, '[role="tab"]', 'vertical');

      items[0].focus();
      container.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      expect(document.activeElement).toBe(items[2]);

      container.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      expect(document.activeElement).toBe(items[0]);

      cleanup();
    });
  });

  describe('findKeyboardInaccessible', () => {
    it('flags elements with negative tabindex', () => {
      makeButton('A');
      const hidden = makeButton('B', -1);
      const result = service.findKeyboardInaccessible(container);
      expect(result).toContain(hidden);
    });

    it('flags aria-hidden elements', () => {
      const btn = makeButton('A');
      btn.setAttribute('aria-hidden', 'true');
      const result = service.findKeyboardInaccessible(container);
      expect(result).toContain(btn);
    });

    it('returns empty when all interactive elements are accessible', () => {
      makeButton('A');
      makeButton('B');
      expect(service.findKeyboardInaccessible(container)).toEqual([]);
    });
  });
});
