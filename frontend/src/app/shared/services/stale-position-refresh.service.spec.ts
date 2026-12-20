import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { Subject, of, throwError } from 'rxjs';
import { signal } from '@angular/core';
import { StalePositionRefreshService } from './stale-position-refresh.service';
import { StalePositionBannerComponent } from '../components/stale-position-banner/stale-position-banner.component';
import { ApiService } from './api.service';
import { WalletService } from '../../auth/wallet.service';
import { AuthService } from '../../auth/auth.service';
import { PortfolioResponse } from '../interfaces/bond.interface';

function makePortfolio(
  overrides: Partial<PortfolioResponse> = {},
): PortfolioResponse {
  return {
    bondsHeld: [
      {
        id: 1,
        projectId: 'p1',
        faceValue: '1000',
        couponSchedule: ['2026-06-01'],
        creditType: 'Carbon',
        maturityDate: 1800000000,
        maturityStatus: 'Active',
        totalSupply: '10000',
        totalSubscribed: '5000',
        status: 'Active',
        createdAt: '2026-01-01T00:00:00.000Z',
        balance: '250',
      },
    ],
    openListings: [],
    claimableCredits: [{ bondId: 1, amount: '50' }],
    retiredCredits: [],
    pendingActions: [],
    loadedAt: '2026-06-01T10:00:00.000Z',
    ...overrides,
  };
}

describe('StalePositionRefreshService (#778)', () => {
  let service: StalePositionRefreshService;
  let apiService: { getPortfolio: jasmine.Spy };
  let walletAddressSignal: ReturnType<typeof signal<string | null>>;
  let authTokenSignal: ReturnType<typeof signal<string | null>>;
  let nowMs: number;

  beforeEach(() => {
    nowMs = 1_700_000_000_000;
    walletAddressSignal = signal<string | null>('GWALLET_A');
    authTokenSignal = signal<string | null>('jwt-token-a');

    apiService = {
      getPortfolio: jasmine.createSpy('getPortfolio').and.returnValue(of(makePortfolio())),
    };

    TestBed.configureTestingModule({
      providers: [
        StalePositionRefreshService,
        { provide: ApiService, useValue: apiService },
        { provide: WalletService, useValue: { address: walletAddressSignal } },
        { provide: AuthService, useValue: { token: authTokenSignal } },
      ],
    });

    service = TestBed.inject(StalePositionRefreshService);
    service.configure(
      {
        staleThresholdMs: 30_000,
        maxRetries: 2,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        requireAuthToken: false,
      },
      () => nowMs,
    );
  });

  describe('Normal detection and refresh paths', () => {
    it('loads fresh positions, detects TTL staleness, and refreshes cleanly', () => {
      service.refresh({ force: false });

      expect(service.status()).toBe('fresh');
      expect(service.isStale()).toBeFalse();
      expect(service.snapshot()?.walletAddress).toBe('GWALLET_A');
      expect(service.snapshot()?.revision).toBe(1);
      expect(apiService.getPortfolio).toHaveBeenCalledWith('GWALLET_A', false);

      // Advance clock past staleThresholdMs (30s)
      nowMs += 31_000;
      expect(service.evaluateStaleness()).toBe('stale');
      expect(service.isStale()).toBeTrue();
      expect(service.staleReason()).toBe('ttl_expired');

      // Manual refresh fetches updated positions with force=true
      apiService.getPortfolio.and.returnValue(
        of(
          makePortfolio({
            claimableCredits: [{ bondId: 1, amount: '75' }],
            loadedAt: '2026-06-01T10:05:00.000Z',
          }),
        ),
      );
      service.refresh({ force: true });

      expect(service.status()).toBe('fresh');
      expect(service.staleReason()).toBeNull();
      expect(service.snapshot()?.revision).toBe(2);
      expect(service.snapshot()?.portfolio.claimableCredits?.[0].amount).toBe('75');
    });

    it('supports explicit staleness marking with optional auto-refresh', () => {
      service.refresh({ force: false });
      expect(service.status()).toBe('fresh');

      service.markStale('mutation_completed', false);
      expect(service.status()).toBe('stale');
      expect(service.staleReason()).toBe('mutation_completed');

      apiService.getPortfolio.calls.reset();
      service.markStale('pending_tx_finalized', true);
      expect(apiService.getPortfolio).toHaveBeenCalledOnceWith('GWALLET_A', true);
      expect(service.status()).toBe('fresh');
    });
  });

  describe('Failure and financial invariant paths', () => {
    it('does not retry non-retryable 400 errors and preserves last-known-good snapshot', () => {
      service.refresh({ force: false });
      expect(service.snapshot()?.revision).toBe(1);

      apiService.getPortfolio.calls.reset();
      apiService.getPortfolio.and.returnValue(
        throwError(() => new HttpErrorResponse({ status: 400, statusText: 'Bad Request' })),
      );

      service.refresh({ force: true });

      expect(apiService.getPortfolio).toHaveBeenCalledTimes(1);
      expect(service.status()).toBe('error');
      // Last-known-good snapshot is preserved for user visibility
      expect(service.snapshot()?.revision).toBe(1);
      expect(service.canRefresh()).toBeTrue();
    });

    it('rejects negative/malformed balances to preserve financial invariants', () => {
      service.refresh({ force: false });
      expect(service.snapshot()?.portfolio.bondsHeld?.[0].balance).toBe('250');

      apiService.getPortfolio.and.returnValue(
        of(
          makePortfolio({
            bondsHeld: [
              {
                ...makePortfolio().bondsHeld[0],
                balance: '-100',
              },
            ],
            loadedAt: '2026-06-01T10:10:00.000Z',
          }),
        ),
      );

      service.refresh({ force: true });

      expect(service.status()).toBe('error');
      expect(service.errorMessage()).toContain('Invalid bond position balance');
      // Original valid balance remains intact
      expect(service.snapshot()?.portfolio.bondsHeld?.[0].balance).toBe('250');
    });

    it('ignores out-of-order responses with older serverLoadedAt timestamps', () => {
      apiService.getPortfolio.and.returnValue(
        of(
          makePortfolio({
            claimableCredits: [{ bondId: 1, amount: '999' }],
            loadedAt: '2026-06-01T12:00:00.000Z',
          }),
        ),
      );
      service.refresh({ force: true });
      expect(service.snapshot()?.portfolio.claimableCredits?.[0].amount).toBe('999');

      // Simulate older cached response arriving later
      apiService.getPortfolio.and.returnValue(
        of(
          makePortfolio({
            claimableCredits: [{ bondId: 1, amount: '10' }],
            loadedAt: '2026-06-01T11:00:00.000Z',
          }),
        ),
      );
      service.refresh({ force: true });

      expect(service.status()).toBe('fresh');
      // Newer balance (999) is NOT overwritten by older response (10)
      expect(service.snapshot()?.portfolio.claimableCredits?.[0].amount).toBe('999');
    });
  });

  describe('Retry and recovery paths', () => {
    it('retries transient 503 failures with exponential backoff and recovers', fakeAsync(() => {
      let attempt = 0;
      apiService.getPortfolio.and.callFake(() => {
        attempt += 1;
        if (attempt < 3) {
          return throwError(() => new HttpErrorResponse({ status: 503, statusText: 'Unavailable' }));
        }
        return of(makePortfolio({ claimableCredits: [{ bondId: 1, amount: '123' }] }));
      });

      service.refresh({ force: true });
      expect(service.status()).toBe('refreshing');
      expect(service.retryAttempt()).toBe(1);

      tick(100); // first retry delay (100ms)
      expect(service.retryAttempt()).toBe(2);

      tick(200); // second retry delay (200ms)
      expect(service.status()).toBe('fresh');
      expect(service.retryAttempt()).toBe(0);
      expect(service.snapshot()?.portfolio.claimableCredits?.[0].amount).toBe('123');
    }));

    it('transitions to error after exhausting retries and allows manual retry recovery', fakeAsync(() => {
      apiService.getPortfolio.and.returnValue(
        throwError(() => new HttpErrorResponse({ status: 503, statusText: 'Unavailable' })),
      );

      service.refresh({ force: true });
      tick(100);
      tick(200);

      expect(apiService.getPortfolio).toHaveBeenCalledTimes(3); // initial + 2 retries
      expect(service.status()).toBe('error');
      expect(service.canRefresh()).toBeTrue();

      // Manual recovery retry succeeds
      apiService.getPortfolio.and.returnValue(of(makePortfolio()));
      service.refresh({ force: true });
      expect(service.status()).toBe('fresh');
    }));
  });

  describe('Authorization and cross-wallet isolation paths', () => {
    it('rejects refresh when wallet is disconnected or auth token is missing when required', () => {
      walletAddressSignal.set(null);
      service.refresh({ force: true });

      expect(service.status()).toBe('unauthorized');
      expect(service.snapshot()).toBeNull();
      expect(apiService.getPortfolio).not.toHaveBeenCalled();

      // Wallet connected, but token missing with requireAuthToken=true
      walletAddressSignal.set('GWALLET_A');
      authTokenSignal.set(null);
      service.configure({ requireAuthToken: true });
      service.refresh({ force: true });

      expect(service.status()).toBe('unauthorized');
      expect(apiService.getPortfolio).not.toHaveBeenCalled();
    });

    it('fails closed and clears positions immediately on 401/403 without retrying', () => {
      service.refresh({ force: false });
      expect(service.snapshot()).not.toBeNull();

      apiService.getPortfolio.calls.reset();
      apiService.getPortfolio.and.returnValue(
        throwError(() => new HttpErrorResponse({ status: 401, statusText: 'Unauthorized' })),
      );

      service.refresh({ force: true });

      expect(apiService.getPortfolio).toHaveBeenCalledTimes(1);
      expect(service.status()).toBe('unauthorized');
      expect(service.snapshot()).toBeNull();
    });

    it('prevents cross-wallet position leakage when switching wallets mid-flight', () => {
      const pending$ = new Subject<PortfolioResponse>();
      apiService.getPortfolio.and.returnValue(pending$);

      service.refresh({ force: true });
      expect(service.status()).toBe('refreshing');

      // User switches wallet to GWALLET_B before GWALLET_A response arrives
      walletAddressSignal.set('GWALLET_B');
      service.onWalletChanged('GWALLET_B');

      // Late emission from GWALLET_A must be ignored
      pending$.next(makePortfolio({ walletAddress: 'GWALLET_A' }));
      expect(service.snapshot()).toBeNull();
      expect(service.status()).toBe('idle');
    });

    it('rejects refresh targeting a wallet other than the connected wallet', () => {
      service.refresh({ walletAddress: 'GWALLET_OTHER', force: true });
      expect(service.status()).toBe('unauthorized');
      expect(apiService.getPortfolio).not.toHaveBeenCalled();
    });
  });
});

describe('StalePositionBannerComponent (#778)', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [StalePositionBannerComponent],
    }).compileComponents();
  });

  it('renders stale warning and emits refreshRequested on button click', () => {
    const fixture = TestBed.createComponent(StalePositionBannerComponent);
    const comp = fixture.componentInstance;
    comp.status = 'stale';
    comp.staleReason = 'ttl_expired';
    comp.canRefresh = true;

    const spy = jasmine.createSpy('refreshRequested');
    comp.refreshRequested.subscribe(spy);
    fixture.detectChanges();

    const banner: HTMLElement = fixture.nativeElement.querySelector('[data-testid="stale-position-banner"]');
    expect(banner).toBeTruthy();
    expect(banner.textContent).toContain('Positions may be stale');

    const btn: HTMLButtonElement = fixture.nativeElement.querySelector('[data-testid="stale-position-refresh-btn"]');
    btn.click();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('renders unauthorized alert without refresh button', () => {
    const fixture = TestBed.createComponent(StalePositionBannerComponent);
    const comp = fixture.componentInstance;
    comp.status = 'unauthorized';
    comp.errorMessage = 'Session expired';
    fixture.detectChanges();

    const banner: HTMLElement = fixture.nativeElement.querySelector('[data-testid="unauthorized-position-banner"]');
    expect(banner).toBeTruthy();
    expect(banner.textContent).toContain('Session expired');
    expect(fixture.nativeElement.querySelector('button')).toBeNull();
  });
});
