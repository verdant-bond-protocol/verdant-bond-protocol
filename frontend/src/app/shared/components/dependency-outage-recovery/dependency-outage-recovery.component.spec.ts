import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { axeViolations } from '../../testing/axe';
import { DependencyOutageRecoveryComponent } from './dependency-outage-recovery.component';

describe('DependencyOutageRecoveryComponent (#654)', () => {
  let fixture: ComponentFixture<DependencyOutageRecoveryComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [DependencyOutageRecoveryComponent],
    }).compileComponents();
  });

  async function mount(options: {
    probe: () => Promise<boolean>;
    queuedCount?: number;
    drainQueue?: () => Promise<void>;
  }): Promise<ComponentFixture<DependencyOutageRecoveryComponent>> {
    const created = TestBed.createComponent(DependencyOutageRecoveryComponent);
    created.componentRef.setInput('dependencyName', 'Oracle Feed');
    created.componentRef.setInput('initialPhase', 'degraded');
    created.componentRef.setInput('fallbackMode', 'stale_cache');
    created.componentRef.setInput('staleTimestamp', '2026-01-01T00:00:00Z');
    created.componentRef.setInput('queuedCount', options.queuedCount ?? 0);
    created.componentRef.setInput('recoverProbe', options.probe);
    created.componentRef.setInput('drainQueue', options.drainQueue ?? null);
    created.detectChanges();
    await created.whenStable();
    created.detectChanges();
    return created;
  }

  it('announces degraded fallback state and recovers cleanly with queue sync', async () => {
    const drainSpy = jasmine.createSpy('drain').and.returnValue(Promise.resolve());
    fixture = await mount({
      probe: async () => true,
      queuedCount: 2,
      drainQueue: drainSpy,
    });

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.outage-banner')?.textContent).toContain('Oracle Feed');
    expect(el.querySelector('.outage-detail')?.textContent).toContain('2026-01-01T00:00:00Z');

    const btn = el.querySelector('.recover-button') as HTMLButtonElement;
    btn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(fixture.componentInstance.effectivePhase()).toBe('recovered');
    expect((el.querySelector('.live-region') as HTMLElement).textContent).toContain('Oracle Feed recovered.');

    const drainBtn = el.querySelector('.drain-button') as HTMLButtonElement;
    drainBtn.click();
    await fixture.whenStable();
    expect(drainSpy).toHaveBeenCalledTimes(1);

    document.body.appendChild(el);
    try {
      expect(await axeViolations(el)).toEqual([]);
    } finally {
      el.remove();
    }
  });

  it('offers sign-in guidance on 403 authorization error during recovery probe', async () => {
    fixture = await mount({
      probe: async () => {
        throw new HttpErrorResponse({
          status: 403,
          statusText: 'Forbidden',
          error: { title: 'Forbidden', detail: 'Operator role required' },
        });
      },
    });

    (fixture.nativeElement.querySelector('.recover-button') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(fixture.componentInstance.requiresAuthorization()).toBe(true);
    expect(fixture.nativeElement.querySelector('.auth-link')?.getAttribute('href')).toBe('/auth');
  });
});
