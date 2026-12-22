import { AsyncStatusAnnouncer } from './async-status-announcer.service';

describe('AsyncStatusAnnouncer', () => {
  let service: AsyncStatusAnnouncer;

  beforeEach(() => {
    service = new AsyncStatusAnnouncer();
  });

  afterEach(() => {
    service.ngOnDestroy();
  });

  describe('live regions', () => {
    it('creates a polite region with correct ARIA attributes', () => {
      const region = service.getPoliteRegion();
      expect(region.id).toBe('async-status-polite-region');
      expect(region.getAttribute('aria-live')).toBe('polite');
      expect(region.getAttribute('aria-atomic')).toBe('true');
      expect(region.getAttribute('role')).toBe('status');
    });

    it('creates an assertive region with correct ARIA attributes', () => {
      const region = service.getAssertiveRegion();
      expect(region.id).toBe('async-status-assertive-region');
      expect(region.getAttribute('aria-live')).toBe('assertive');
      expect(region.getAttribute('role')).toBe('alert');
    });

    it('appends regions to the document body', () => {
      service.getPoliteRegion();
      service.getAssertiveRegion();
      expect(document.getElementById('async-status-polite-region')).toBeTruthy();
      expect(document.getElementById('async-status-assertive-region')).toBeTruthy();
    });

    it('removes regions on destroy', () => {
      service.getPoliteRegion();
      service.getAssertiveRegion();
      service.ngOnDestroy();
      expect(document.getElementById('async-status-polite-region')).toBeNull();
      expect(document.getElementById('async-status-assertive-region')).toBeNull();
    });

    it('reuses existing region on repeated calls', () => {
      const first = service.getPoliteRegion();
      const second = service.getPoliteRegion();
      expect(first).toBe(second);
    });
  });

  describe('announceStatus', () => {
    it('increments the announcement counter', () => {
      service.resetCounter();
      service.announceStatus('hello');
      expect(service.getAnnouncementCount()).toBe(1);
    });

    it('sets message text on the polite region', (done) => {
      service.announceStatus('Operation completed.');
      // Text is set in requestAnimationFrame
      requestAnimationFrame(() => {
        expect(service.getPoliteRegion().textContent).toBe('Operation completed.');
        done();
      });
    });
  });

  describe('announceError', () => {
    it('sets message text on the assertive region', (done) => {
      service.announceError('Something failed.');
      requestAnimationFrame(() => {
        expect(service.getAssertiveRegion().textContent).toBe('Something failed.');
        done();
      });
    });
  });

  describe('announceLifecycle', () => {
    it('announces loading state', (done) => {
      service.announceLifecycle('loading');
      requestAnimationFrame(() => {
        expect(service.getPoliteRegion().textContent).toBe('Request in progress.');
        done();
      });
    });

    it('announces success with detail', (done) => {
      service.announceLifecycle('success', 'Bond issued.');
      requestAnimationFrame(() => {
        expect(service.getPoliteRegion().textContent).toBe('Request completed. Bond issued.');
        done();
      });
    });

    it('announces error assertively', (done) => {
      service.announceLifecycle('error', 'Network timeout.');
      requestAnimationFrame(() => {
        expect(service.getAssertiveRegion().textContent).toBe('Request failed. Network timeout.');
        done();
      });
    });

    it('announces retry attempt', (done) => {
      service.announceLifecycle('retry', '2');
      requestAnimationFrame(() => {
        expect(service.getPoliteRegion().textContent).toBe('Retry attempt 2 in progress.');
        done();
      });
    });

    it('announces recovery', (done) => {
      service.announceLifecycle('recovered', '1');
      requestAnimationFrame(() => {
        expect(service.getPoliteRegion().textContent).toBe('Recovered on attempt 1.');
        done();
      });
    });
  });

  describe('clear', () => {
    it('clears both live regions', (done) => {
      service.announceStatus('temp');
      service.announceError('err');
      requestAnimationFrame(() => {
        service.clear();
        expect(service.getPoliteRegion().textContent).toBe('');
        expect(service.getAssertiveRegion().textContent).toBe('');
        done();
      });
    });
  });

  describe('screen reader contract', () => {
    it('regions are visually hidden but not display:none', () => {
      const region = service.getPoliteRegion();
      expect(region.style.display).not.toBe('none');
      expect(region.style.clip).toMatch(/^rect\(0(px)?,?\s*0(px)?,?\s*0(px)?,?\s*0(px)?\)$/);
    });

    it('repeated identical messages re-announce via clear-then-set', (done) => {
      service.announceStatus('same message');
      requestAnimationFrame(() => {
        service.announceStatus('same message');
        requestAnimationFrame(() => {
          expect(service.getPoliteRegion().textContent).toBe('same message');
          done();
        });
      });
    });
  });
});
