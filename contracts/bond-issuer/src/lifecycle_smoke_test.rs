// Full bond lifecycle smoke test: issue -> subscribe/allocate -> transfer ->
// mature -> fund -> redeem (#784).
//
// One scenario walks a tranche end to end through the real contract entry
// points, checking the financial invariants after every step:
//
// * supply: the sum of tracked holder balances equals `total_subscribed`,
//   which never exceeds `total_supply`;
// * capital: escrowed subscription tokens end at the treasury or back with
//   the investor; the contract holds none once the auction settles;
// * redemption: `redemption_coverage` reports `principal_due - funded` as the
//   shortfall, and each redemption burns units and draws exactly
//   `units * face_value` from the pool.
//
// Failure, retry and authorization paths are exercised at the stage where
// they matter. See docs/bond-lifecycle-smoke-test.md.
use super::*;
extern crate std;
use soroban_sdk::token::{Client as TokenClient, StellarAssetClient};

const FACE: i128 = 1000;

struct Tranche<'a> {
    env: Env,
    client: BondIssuerClient<'a>,
    admin: Address,
    bond: u64,
    holders: std::vec::Vec<Address>,
}

impl Tranche<'_> {
    fn nonce(&self, who: &Address) -> u64 {
        self.client.get_nonce(who)
    }

    fn assert_supply_invariant(&self) {
        let held: i128 = self
            .holders
            .iter()
            .map(|h| self.client.get_holder_balance(&self.bond, h))
            .sum();
        let subscribed = self.client.total_subscribed(&self.bond);
        assert_eq!(
            held, subscribed,
            "holder balances must sum to total_subscribed"
        );
        assert!(subscribed <= self.client.total_supply(&self.bond));
        let coverage = self.client.redemption_coverage(&self.bond);
        assert_eq!(coverage.total_principal_due, subscribed * FACE);
        assert_eq!(
            coverage.shortfall,
            (coverage.total_principal_due - coverage.funded_amount).max(0)
        );
        assert!(coverage.coverage_fraction_bps <= 10_000);
    }
}

#[test]
fn bond_lifecycle_smoke_from_issue_to_redeem() {
    let (env, client, admin, stranger) = setup();
    env.budget().reset_unlimited();

    // ---- 1. Issue an auctioned tranche of 10 units ------------------------
    let asset = env.register_stellar_asset_contract_v2(admin.clone());
    let token = asset.address();
    let treasury = Address::generate(&env);
    let mut config = make_config(&env);
    config.total_supply = 10;
    let auction = AuctionConfig {
        token: token.clone(),
        treasury: treasury.clone(),
        open_ledger: 10,
        cutoff_ledger: 20,
        identity_cap: 10,
    };
    // Authorization: only the admin may issue.
    assert_eq!(
        client.try_issue_auction(&stranger, &config, &auction, &0),
        Err(Ok(BondError::Unauthorized))
    );
    let bond = client.issue_auction(&admin, &config, &auction, &0);
    assert_eq!(client.get_bond_state(&bond).status, BondStatus::Active);
    // Retry: replaying the issuance nonce is rejected, not double-issued.
    assert_eq!(
        client.try_issue_auction(&admin, &config, &auction, &0),
        Err(Ok(BondError::InvalidNonce))
    );
    assert_eq!(client.bond_count(), 1);

    // ---- 2. Entitle investors and collect oversubscribed orders ----------
    let mut holders = std::vec::Vec::new();
    for identity in 1..=2u8 {
        let wallet = Address::generate(&env);
        client.grant_subscription(
            &admin,
            &bond,
            &wallet,
            &BytesN::from_array(&env, &[identity; 32]),
            &client.get_nonce(&admin),
        );
        StellarAssetClient::new(&env, &token).mint(&wallet, &100_000);
        holders.push(wallet);
    }
    let (alice, bob) = (holders[0].clone(), holders[1].clone());
    let carol = Address::generate(&env); // secondary buyer, added after transfer
    holders.push(carol.clone());
    let t = Tranche {
        env,
        client,
        admin,
        bond,
        holders,
    };
    let tokens = TokenClient::new(&t.env, &token);

    t.env.ledger().set_sequence_number(10);
    t.client
        .commit_subscription(&alice, &bond, &8, &t.nonce(&alice));
    t.client
        .commit_subscription(&bob, &bond, &4, &t.nonce(&bob));
    assert_eq!(
        tokens.balance(&t.client.address),
        12 * FACE,
        "orders escrowed"
    );

    // Failure: settlement before cutoff is rejected and changes nothing.
    assert_eq!(
        t.client.try_settle_subscription(&bond),
        Err(Ok(BondError::AuctionClosed))
    );
    t.assert_supply_invariant();
    assert_eq!(t.client.total_subscribed(&bond), 0);

    // ---- 3. Allocate: 12 units of demand into 10 units of supply ----------
    t.env.ledger().set_sequence_number(20);
    t.client.settle_subscription(&bond);
    assert_eq!(t.client.get_holder_balance(&bond, &alice), 7); // quota 6.67
    assert_eq!(t.client.get_holder_balance(&bond, &bob), 3); // quota 3.33
    assert_eq!(tokens.balance(&treasury), 10 * FACE);
    assert_eq!(tokens.balance(&alice), 100_000 - 7 * FACE);
    assert_eq!(tokens.balance(&bob), 100_000 - 3 * FACE);
    assert_eq!(tokens.balance(&t.client.address), 0);
    t.assert_supply_invariant();
    // Retry: settlement is one-shot.
    assert_eq!(
        t.client.try_settle_subscription(&bond),
        Err(Ok(BondError::AuctionClosed))
    );

    // ---- 4. Secondary transfer while the bond is active -------------------
    t.client
        .transfer(&alice, &carol, &bond, &2, &t.nonce(&alice));
    assert_eq!(t.client.get_holder_balance(&bond, &alice), 5);
    assert_eq!(t.client.get_holder_balance(&bond, &carol), 2);
    t.assert_supply_invariant();

    // Failure: redemption is not available before maturity.
    assert_eq!(
        t.client.try_redeem(&alice, &bond, &1, &t.nonce(&alice)),
        Err(Ok(BondError::BondAlreadyMatured))
    );

    // ---- 5. Mature ---------------------------------------------------------
    // Failure: cannot mature before the maturity date; state is unchanged.
    assert!(t
        .client
        .try_mature_bond(&t.admin, &bond, &t.nonce(&t.admin))
        .is_err());
    assert_eq!(t.client.get_bond_state(&bond).status, BondStatus::Active);
    t.env.ledger().set_timestamp(config.maturity_date);
    // Authorization: only the admin may mature.
    assert_eq!(
        t.client
            .try_mature_bond(&stranger, &bond, &t.nonce(&stranger)),
        Err(Ok(BondError::Unauthorized))
    );
    t.client.mature_bond(&t.admin, &bond, &t.nonce(&t.admin));
    assert_eq!(t.client.get_bond_state(&bond).status, BondStatus::Matured);
    // Retry: maturing twice is rejected.
    assert_eq!(
        t.client
            .try_mature_bond(&t.admin, &bond, &t.nonce(&t.admin)),
        Err(Ok(BondError::BondAlreadyMatured))
    );
    // Matured bonds no longer trade.
    assert!(t
        .client
        .try_transfer(&carol, &alice, &bond, &1, &t.nonce(&carol))
        .is_err());

    // ---- 6. Fund redemption (partially, then fully) ------------------------
    let coverage = t.client.redemption_coverage(&bond);
    assert_eq!(coverage.total_principal_due, 10 * FACE);
    assert_eq!(coverage.shortfall, 10 * FACE);
    assert_eq!(coverage.coverage_fraction_bps, 0);
    assert_eq!(
        t.client
            .try_fund_redemption(&stranger, &bond, &FACE, &t.nonce(&stranger)),
        Err(Ok(BondError::Unauthorized))
    );
    assert_eq!(
        t.client
            .try_fund_redemption(&t.admin, &bond, &0, &t.nonce(&t.admin)),
        Err(Ok(BondError::ZeroAmount))
    );
    t.client
        .fund_redemption(&t.admin, &bond, &(4 * FACE), &t.nonce(&t.admin));
    let coverage = t.client.redemption_coverage(&bond);
    assert_eq!(coverage.shortfall, 6 * FACE);
    assert_eq!(coverage.coverage_fraction_bps, 4_000);
    t.assert_supply_invariant();

    // ---- 7. Redeem ---------------------------------------------------------
    // Failure: an underfunded redemption is rejected atomically.
    assert_eq!(
        t.client.try_redeem(&alice, &bond, &5, &t.nonce(&alice)),
        Err(Ok(BondError::RedemptionUnderfunded))
    );
    assert_eq!(t.client.get_holder_balance(&bond, &alice), 5);
    assert_eq!(t.client.get_redemption_pool(&bond), 4 * FACE);
    // Failure: cannot redeem more than held.
    assert_eq!(
        t.client.try_redeem(&carol, &bond, &3, &t.nonce(&carol)),
        Err(Ok(BondError::InsufficientSupply))
    );
    // Retry: a stale nonce is rejected.
    let stale = t.nonce(&carol).wrapping_sub(1);
    assert_eq!(
        t.client.try_redeem(&carol, &bond, &1, &stale),
        Err(Ok(BondError::InvalidNonce))
    );

    // Synchronous redemption within the funded amount.
    t.client.redeem(&carol, &bond, &2, &t.nonce(&carol));
    assert!(
        t.env.auths().iter().any(|(addr, _)| *addr == carol),
        "redeem must be authorized by the holder"
    );
    assert_eq!(t.client.get_holder_balance(&bond, &carol), 0);
    assert_eq!(t.client.get_redemption_pool(&bond), 2 * FACE);
    t.assert_supply_invariant();

    // Recovery: top up the pool, then the previously failing redemption works.
    t.client
        .fund_redemption(&t.admin, &bond, &(6 * FACE), &t.nonce(&t.admin));
    assert_eq!(
        t.client.redemption_coverage(&bond).coverage_fraction_bps,
        10_000
    );
    t.client.redeem(&alice, &bond, &5, &t.nonce(&alice));
    t.assert_supply_invariant();

    // Queued redemption path: request (idempotent on replay), then process.
    let key = BytesN::from_array(&t.env, &[7; 32]);
    let id = t
        .client
        .request_redemption(&bob, &bond, &3, &key, &t.nonce(&bob));
    let replay = t
        .client
        .request_redemption(&bob, &bond, &3, &key, &t.nonce(&bob));
    assert_eq!(id, replay, "replayed request must not enqueue twice");
    assert_eq!(t.client.process_redemptions(&bond, &10), 1);
    assert_eq!(t.client.get_redemption_request(&bond, &id).remaining, 0);
    // Retry: processing an empty queue is a no-op.
    assert_eq!(t.client.process_redemptions(&bond, &10), 0);

    // ---- 8. Terminal state -------------------------------------------------
    for holder in &t.holders {
        assert_eq!(t.client.get_holder_balance(&bond, holder), 0);
    }
    assert_eq!(t.client.total_subscribed(&bond), 0);
    assert_eq!(
        t.client.get_redemption_pool(&bond),
        0,
        "pool paid out exactly"
    );
    let coverage = t.client.redemption_coverage(&bond);
    assert_eq!(coverage.total_principal_due, 0);
    assert_eq!(coverage.shortfall, 0);
    assert_eq!(coverage.coverage_fraction_bps, 10_000);
    // Nothing left to redeem.
    assert_eq!(
        t.client.try_redeem(&bob, &bond, &1, &t.nonce(&bob)),
        Err(Ok(BondError::InsufficientSupply))
    );
    t.assert_supply_invariant();
}
