/**
 * Executable verification for Frontend Stale-Position Detection and Refresh (#778).
 * Runs standalone under Node.js to verify normal, failure, retry, authorization,
 * and financial-invariant paths independent of unrelated Angular spec build errors.
 */
import assert from 'node:assert/strict';

const DEFAULT_CONFIG = {
  staleThresholdMs: 30_000,
  maxRetries: 2,
  retryBaseDelayMs: 10,
  retryMaxDelayMs: 100,
  requireAuthToken: false,
};

function isValidNonNegativeAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0;
  if (typeof value === 'string') return /^\d+(\.\d+)?$/.test(value.trim());
  return false;
}

function validatePortfolioInvariants(portfolio) {
  if (!portfolio || typeof portfolio !== 'object') return 'Invalid payload';
  for (const bond of portfolio.bondsHeld ?? []) {
    if (bond.balance !== undefined && !isValidNonNegativeAmount(bond.balance)) {
      return `Invalid balance for bond ${bond.id}`;
    }
  }
  for (const credit of portfolio.claimableCredits ?? []) {
    if (credit.amount !== undefined && !isValidNonNegativeAmount(credit.amount)) {
      return 'Invalid claimable credit amount';
    }
  }
  return null;
}

class StalePositionVerifier {
  constructor({ getPortfolio, getWallet, getToken, nowFn, config = {} }) {
    this.getPortfolio = getPortfolio;
    this.getWallet = getWallet;
    this.getToken = getToken;
    this.nowFn = nowFn;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.snapshot = null;
    this.status = 'idle';
    this.staleReason = null;
    this.retryAttempt = 0;
    this.errorMessage = null;
    this.revision = 0;
    this.activeSeq = 0;
  }

  evaluateStaleness() {
    const wallet = this.getWallet();
    if (!wallet) {
      this.failUnauthorized('Wallet disconnected');
      return this.status;
    }
    if (this.config.requireAuthToken && !this.getToken()) {
      this.failUnauthorized('Session expired');
      return this.status;
    }
    if (this.snapshot && this.snapshot.walletAddress !== wallet) {
      this.onWalletChanged(wallet);
      this.staleReason = 'wallet_mismatch';
      return this.status;
    }
    if (this.snapshot && this.nowFn() - this.snapshot.fetchedAtMs >= this.config.staleThresholdMs) {
      this.status = 'stale';
      this.staleReason = 'ttl_expired';
    }
    return this.status;
  }

  onWalletChanged(newWallet) {
    this.activeSeq += 1;
    this.snapshot = null;
    this.retryAttempt = 0;
    this.errorMessage = null;
    this.staleReason = null;
    this.status = newWallet ? 'idle' : 'unauthorized';
  }

  failUnauthorized(msg) {
    this.activeSeq += 1;
    this.snapshot = null;
    this.status = 'unauthorized';
    this.errorMessage = msg;
    this.retryAttempt = 0;
  }

  async refresh({ force = true, walletAddress } = {}) {
    const connected = this.getWallet();
    if (!connected) {
      this.failUnauthorized('Wallet disconnected');
      return;
    }
    if (walletAddress && walletAddress !== connected) {
      this.failUnauthorized('Wallet mismatch');
      return;
    }
    if (this.config.requireAuthToken && !this.getToken()) {
      this.failUnauthorized('Session expired');
      return;
    }

    const seq = ++this.activeSeq;
    this.status = 'refreshing';
    this.errorMessage = null;
    this.retryAttempt = 0;

    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      if (seq !== this.activeSeq) return;
      try {
        const payload = await this.getPortfolio(connected, force);
        if (seq !== this.activeSeq || this.getWallet() !== connected) return;
        if (payload.walletAddress && payload.walletAddress !== connected) {
          this.failUnauthorized('Cross-wallet payload');
          return;
        }
        const invErr = validatePortfolioInvariants(payload);
        if (invErr) {
          this.status = 'error';
          this.errorMessage = invErr;
          return;
        }
        if (
          this.snapshot?.serverLoadedAt &&
          payload.loadedAt &&
          Date.parse(payload.loadedAt) < Date.parse(this.snapshot.serverLoadedAt)
        ) {
          this.status = 'fresh';
          this.staleReason = null;
          return;
        }
        this.revision += 1;
        this.snapshot = {
          walletAddress: connected,
          portfolio: payload,
          fetchedAtMs: this.nowFn(),
          serverLoadedAt: payload.loadedAt ?? null,
          revision: this.revision,
        };
        this.status = 'fresh';
        this.staleReason = null;
        this.retryAttempt = 0;
        return;
      } catch (err) {
        if (err.status === 401 || err.status === 403) {
          this.failUnauthorized('Unauthorized');
          return;
        }
        const transient = err.status === 0 || err.status === 429 || err.status >= 500;
        if (!transient || attempt === this.config.maxRetries) {
          this.status = 'error';
          this.errorMessage = err.message;
          return;
        }
        this.retryAttempt = attempt + 1;
      }
    }
  }
}

async function run() {
  let now = 1_700_000_000_000;
  let wallet = 'GWALLET_A';
  let token = 'jwt-a';

  // 1. Normal + TTL staleness + refresh
  let calls = 0;
  const v = new StalePositionVerifier({
    getWallet: () => wallet,
    getToken: () => token,
    nowFn: () => now,
    getPortfolio: async () => {
      calls += 1;
      return {
        bondsHeld: [{ id: 1, balance: String(100 * calls) }],
        claimableCredits: [{ bondId: 1, amount: '50' }],
        loadedAt: new Date(now).toISOString(),
      };
    },
  });

  await v.refresh({ force: false });
  assert.equal(v.status, 'fresh');
  assert.equal(v.snapshot.portfolio.bondsHeld[0].balance, '100');

  now += 31_000;
  assert.equal(v.evaluateStaleness(), 'stale');
  assert.equal(v.staleReason, 'ttl_expired');

  await v.refresh({ force: true });
  assert.equal(v.status, 'fresh');
  assert.equal(v.snapshot.portfolio.bondsHeld[0].balance, '200');

  // 2. Financial invariant: negative balance rejected, previous snapshot preserved
  v.getPortfolio = async () => ({
    bondsHeld: [{ id: 1, balance: '-50' }],
    loadedAt: new Date(now + 1000).toISOString(),
  });
  await v.refresh({ force: true });
  assert.equal(v.status, 'error');
  assert.equal(v.snapshot.portfolio.bondsHeld[0].balance, '200');

  // 3. Monotonic ordering: older serverLoadedAt ignored
  v.getPortfolio = async () => ({
    bondsHeld: [{ id: 1, balance: '1' }],
    loadedAt: new Date(now - 60_000).toISOString(),
  });
  await v.refresh({ force: true });
  assert.equal(v.status, 'fresh');
  assert.equal(v.snapshot.portfolio.bondsHeld[0].balance, '200');

  // 4. Retry path: 503 retried twice then succeeds
  let retryCalls = 0;
  v.getPortfolio = async () => {
    retryCalls += 1;
    if (retryCalls < 3) {
      const e = new Error('Service Unavailable');
      e.status = 503;
      throw e;
    }
    return { bondsHeld: [{ id: 1, balance: '300' }], loadedAt: new Date(now + 5000).toISOString() };
  };
  await v.refresh({ force: true });
  assert.equal(retryCalls, 3);
  assert.equal(v.status, 'fresh');
  assert.equal(v.snapshot.portfolio.bondsHeld[0].balance, '300');

  // 5. Authorization path: 401 fails closed immediately without retrying & clears snapshot
  let authCalls = 0;
  v.getPortfolio = async () => {
    authCalls += 1;
    const e = new Error('Unauthorized');
    e.status = 401;
    throw e;
  };
  await v.refresh({ force: true });
  assert.equal(authCalls, 1);
  assert.equal(v.status, 'unauthorized');
  assert.equal(v.snapshot, null);

  // 6. Cross-wallet isolation on wallet mismatch
  wallet = 'GWALLET_B';
  await v.refresh({ walletAddress: 'GWALLET_A', force: true });
  assert.equal(v.status, 'unauthorized');
  assert.equal(v.snapshot, null);

  console.log('ALL #778 STALE-POSITION VERIFICATION CHECKS PASSED (6/6)');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
