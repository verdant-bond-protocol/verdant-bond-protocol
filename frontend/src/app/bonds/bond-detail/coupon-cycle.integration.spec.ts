import { ComponentFixture, TestBed, fakeAsync, tick, discardPeriodicTasks } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter, ActivatedRoute } from '@angular/router';
import { of } from 'rxjs';
import { Keypair } from '@stellar/stellar-sdk';
import { BondDetailComponent } from './bond-detail.component';
import { ApiService, BondDetailResponse } from '../../shared/services/api.service';
import { WalletService } from '../../auth/wallet.service';
import { AuthService } from '../../auth/auth.service';
import { Bond } from '../../shared/interfaces/bond.interface';

describe('BondDetailComponent End-to-End Coupon Cycle Integration', () => {
  let fixture: ComponentFixture<BondDetailComponent>;
  let component: BondDetailComponent;
  let apiService: jasmine.SpyObj<ApiService>;

  const investorKeypair = Keypair.random();
  const INVESTOR_ADDRESS = investorKeypair.publicKey();

  const mockBond: Bond = {
    id: 42,
    projectId: 'sundarbans-project-01',
    faceValue: '1000',
    couponSchedule: ['1700000000', '1800000000'],
    creditType: 'Carbon' as const,
    maturityDate: Math.floor(Date.now() / 1000) + 3600,
    maturityStatus: 'Active' as const,
    totalSupply: '10000',
    totalSubscribed: '8000',
    status: 'Active' as const,
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  const initialDetail: BondDetailResponse = {
    bond: mockBond,
    holders: [
      { address: INVESTOR_ADDRESS, balance: '4000' },
      { address: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', balance: '4000' },
    ],
    coupon: { undistributedTotal: '0' },
    maturity: { reached: false, date: mockBond.maturityDate, secondsUntil: 3600 },
    loadedAt: new Date().toISOString(),
  };

  beforeEach(async () => {
    apiService = jasmine.createSpyObj<ApiService>('ApiService', [
      'getBondDetail',
      'getBond',
      'getCouponEligibility',
      'getClaimableCredits',
      'claimCredits',
      'distributeCoupon',
      'getTransactionStatus',
      'generateIdempotencyKey',
    ]);

    apiService.getBondDetail.and.returnValue(of(initialDetail));
    apiService.getBond.and.returnValue(of(mockBond));
    apiService.getCouponEligibility.and.returnValue(
      of({ projectId: mockBond.projectId, eligible: true, reasons: [], blockedByReportIds: [] }),
    );
    apiService.getClaimableCredits.and.returnValue(
      of({
        bondId: 42,
        address: INVESTOR_ADDRESS,
        total: '50000000',
        details: [
          {
            periodIndex: 0,
            reportId: 1,
            startTime: 1000,
            endTime: 2000,
            creditType: 'Carbon',
            amount: '50000000',
          },
        ],
      }),
    );
    apiService.claimCredits.and.returnValue(
      of({
        bondId: 42,
        investorAddress: INVESTOR_ADDRESS,
        credits: '50000000',
        transactionHash: 'tx-claim-1',
      }),
    );
    apiService.distributeCoupon.and.returnValue(
      of({ bondId: 42, periodIndex: 0, totalCredits: '100000000', holderCount: 2 }),
    );
    apiService.getTransactionStatus.and.returnValue(of({ hash: 'tx-claim-1', status: 'confirmed' }));
    apiService.generateIdempotencyKey.and.returnValue('idem-claim-1');

    await TestBed.configureTestingModule({
      imports: [BondDetailComponent],
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => '42' } } } },
        { provide: ApiService, useValue: apiService },
        {
          provide: WalletService,
          useValue: {
            address: signal<string | null>(INVESTOR_ADDRESS),
            isConnected: signal(true),
          },
        },
        {
          provide: AuthService,
          useValue: {
            token: signal<string | null>('jwt-investor'),
            isAuthenticated: signal(true),
            sessionReady: signal(true),
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(BondDetailComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('renders bond metadata and verified coupon eligibility banner', fakeAsync(() => {
    tick();
    fixture.detectChanges();

    expect(component.bond()).toEqual(mockBond);
    expect(component.couponEligibility()?.eligible).toBeTrue();
    expect(apiService.getBondDetail).toHaveBeenCalledWith(42, { bustCache: true });
  }));

  it('displays claimable credit balance for connected investor', fakeAsync(() => {
    tick();
    fixture.detectChanges();

    const claimable = component.claimable();
    expect(claimable).toBeDefined();
    expect(claimable?.total).toBe('50000000');
  }));

  it('executes full coupon claim flow for investor and updates state', fakeAsync(() => {
    tick();
    fixture.detectChanges();

    component.onClaim();
    tick();
    fixture.detectChanges();

    expect(apiService.claimCredits).toHaveBeenCalled();
    expect(component.claimSuccess()).toBeTrue();
  }));

  it('displays blocked status warning when oracle report is disputed', fakeAsync(() => {
    apiService.getCouponEligibility.and.returnValue(
      of({
        projectId: mockBond.projectId,
        eligible: false,
        reasons: ['Active oracle challenge pending resolution on report #10'],
        blockedByReportIds: [10],
      }),
    );

    // Reload triggers couponEligibilityEffect
    apiService.getBondDetail.and.returnValue(
      of({ ...initialDetail, loadedAt: new Date(Date.now() + 1000).toISOString() }),
    );
    component.ngOnInit();
    tick();
    fixture.detectChanges();

    expect(component.couponEligibility()?.eligible).toBeFalse();
    expect(component.couponEligibility()?.reasons[0]).toContain('Active oracle challenge');
    discardPeriodicTasks();
  }));
});
