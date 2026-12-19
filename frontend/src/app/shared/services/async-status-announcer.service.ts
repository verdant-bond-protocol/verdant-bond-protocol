import { Injectable, OnDestroy } from '@angular/core';

/**
 * Async status announcement service (#685).
 *
 * Manages accessible live-region announcements for async operation lifecycle
 * events (loading, success, failure, retry). Creates and maintains a persistent
 * `aria-live` region in the DOM so screen readers reliably announce state
 * changes even when the message arrives after initial render (WCAG 4.1.3).
 *
 * Two live regions are maintained:
 * - `polite` for success/status messages (role="status")
 * - `assertive` for errors and urgent messages (role="alert")
 *
 * Time: O(1) per announcement. Space: O(1) — fixed two-element DOM footprint.
 */
@Injectable({ providedIn: 'root' })
export class AsyncStatusAnnouncer implements OnDestroy {
  private politeRegion: HTMLElement | null = null;
  private assertiveRegion: HTMLElement | null = null;
  private messageCounter = 0;

  /**
   * Announce a success/status message to assistive technology.
   * Uses the polite live region so it does not interrupt current speech.
   */
  announceStatus(message: string): void {
    this.announce('polite', message);
  }

  /**
   * Announce an error or urgent message to assistive technology.
   * Uses the assertive live region for immediate attention.
   */
  announceError(message: string): void {
    this.announce('assertive', message);
  }

  /**
   * Announce an async operation lifecycle event with a standard message format.
   */
  announceLifecycle(event: 'loading' | 'success' | 'error' | 'retry' | 'recovered', detail?: string): void {
    const messages: Record<string, string> = {
      loading: 'Request in progress.',
      success: detail ? `Request completed. ${detail}` : 'Request completed.',
      error: detail ? `Request failed. ${detail}` : 'Request failed.',
      retry: detail ? `Retry attempt ${detail} in progress.` : 'Retry in progress.',
      recovered: detail ? `Recovered on attempt ${detail}.` : 'Recovered successfully.',
    };
    const message = messages[event] ?? detail ?? '';
    if (event === 'error') {
      this.announceError(message);
    } else {
      this.announceStatus(message);
    }
  }

  /**
   * Clear both live regions (useful when a new operation starts).
   */
  clear(): void {
    if (this.politeRegion) this.politeRegion.textContent = '';
    if (this.assertiveRegion) this.assertiveRegion.textContent = '';
  }

  /**
   * Get the current polite live region element (creates it if needed).
   * Exposed for test assertions on DOM presence and attributes.
   */
  getPoliteRegion(): HTMLElement {
    return this.ensureRegion('polite');
  }

  /**
   * Get the current assertive live region element (creates it if needed).
   * Exposed for test assertions on DOM presence and attributes.
   */
  getAssertiveRegion(): HTMLElement {
    return this.ensureRegion('assertive');
  }

  /**
   * Number of announcements made since the last `reset()` call.
   */
  getAnnouncementCount(): number {
    return this.messageCounter;
  }

  /** Reset the internal counter (for tests). */
  resetCounter(): void {
    this.messageCounter = 0;
  }

  ngOnDestroy(): void {
    this.politeRegion?.remove();
    this.assertiveRegion?.remove();
    this.politeRegion = null;
    this.assertiveRegion = null;
  }

  private announce(priority: 'polite' | 'assertive', message: string): void {
    const region = this.ensureRegion(priority);
    this.messageCounter++;
    // Clear first so repeated identical messages are re-announced
    region.textContent = '';
    // Use a microtask to ensure the DOM mutation is observed by screen readers
    requestAnimationFrame(() => {
      region.textContent = message;
    });
  }

  private ensureRegion(priority: 'polite' | 'assertive'): HTMLElement {
    const id = `async-status-${priority}-region`;
    const existing = document.getElementById(id);
    if (existing) {
      if (priority === 'polite') this.politeRegion = existing;
      else this.assertiveRegion = existing;
      return existing;
    }

    const region = document.createElement('div');
    region.id = id;
    region.setAttribute('aria-live', priority === 'polite' ? 'polite' : 'assertive');
    region.setAttribute('aria-atomic', 'true');
    region.setAttribute('role', priority === 'polite' ? 'status' : 'alert');
    // Visually hidden but accessible to screen readers (clip pattern)
    region.style.position = 'absolute';
    region.style.width = '1px';
    region.style.height = '1px';
    region.style.overflow = 'hidden';
    region.style.clip = 'rect(0 0 0 0)';
    region.style.whiteSpace = 'nowrap';
    region.style.border = '0';
    document.body.appendChild(region);

    if (priority === 'polite') this.politeRegion = region;
    else this.assertiveRegion = region;
    return region;
  }
}
