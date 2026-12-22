import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of, throwError } from 'rxjs';
import { BondsListComponent } from './bonds-list.component';
import { ApiService } from '../../shared/services/api.service';

describe('BondsListComponent accessibility (#734)', () => {
  let fixture: ComponentFixture<BondsListComponent>;
  let component: BondsListComponent;
  let api: jasmine.SpyObj<ApiService>;

  beforeEach(async () => {
    api = jasmine.createSpyObj<ApiService>('ApiService', ['getBonds']);
    api.getBonds.and.returnValue(of({ data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1 } } as any));

    await TestBed.configureTestingModule({
      imports: [BondsListComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ApiService, useValue: api },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(BondsListComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('exposes keyboard-operable controls with accessible names', () => {
    const el: HTMLElement = fixture.nativeElement;
    const controls = Array.from(el.querySelectorAll('button, select, a, input'));
    expect(controls.length).toBeGreaterThan(0);
    for (const c of controls) {
      expect(c.getAttribute('aria-hidden')).not.toBe('true');
      const tabindex = c.getAttribute('tabindex');
      if (tabindex !== null) expect(Number(tabindex)).toBeGreaterThanOrEqual(0);
      const name = (c.textContent || '').trim() || c.getAttribute('aria-label') || c.getAttribute('aria-labelledby');
      expect(name).withContext(`control ${c.tagName} should have accessible name`).toBeTruthy();
    }
  });

  it('announces async load errors via assertive live region', () => {
    component.error.set('Failed to load bonds');
    fixture.detectChanges();
    const banner = fixture.nativeElement.querySelector('.error-banner') as HTMLElement;
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.getAttribute('aria-live')).toBe('assertive');
  });

  it('announces page status changes politely', () => {
    component.bonds.set([{ id: 1, projectId: 'p1', faceValue: '100', couponSchedule: [], creditType: 'Carbon', maturityDate: 1900000000, maturityStatus: 'Active', totalSupply: '100', totalSubscribed: '10', status: 'Active', createdAt: '' }]);
    component.totalPages.set(2);
    component.page.set(1);
    fixture.detectChanges();
    const status = fixture.nativeElement.querySelector('.page-info') as HTMLElement;
    expect(status.getAttribute('aria-live')).toBe('polite');
  });

  it('handles retry path after failure (normal/failure/retry)', () => {
    api.getBonds.and.returnValue(throwError(() => new Error('boom')));
    (component as any).loadBonds();
    fixture.detectChanges();
    expect(component.error()).toContain('Failed');

    api.getBonds.and.returnValue(of({ data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1 } } as any));
    (component as any).loadBonds();
    fixture.detectChanges();
    expect(component.error()).toBeFalsy();
    expect(component.loading()).toBe(false);
  });
});
