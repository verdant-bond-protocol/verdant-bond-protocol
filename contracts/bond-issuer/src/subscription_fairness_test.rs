// Tranche allocation fairness under oversubscription (#612).
//
// `settle_subscription` apportions a tranche's remaining capacity with
// Hamilton (largest remainder) apportionment, first across KYC identities and
// then across each identity's wallets. These tests pin the fairness
// properties investors rely on when demand exceeds supply:
//
// * conservation: allocations sum to exactly `min(capacity, demand)` and all
//   escrowed capital ends at the treasury (allocated) or the investor
//   (refunded); the contract keeps nothing;
// * no over-allocation: nobody receives more than they requested;
// * proportionality: every allocation is within one unit of its exact
//   pro-rata quota, and a strictly smaller request never receives more;
// * determinism: the result depends on the order book, not on commit order;
// * identity fairness: splitting one identity across wallets gains nothing.
//
// Edge cases and recovery are documented in docs/primary-subscription-auction.md.
use super::*;
extern crate std;
use soroban_sdk::token::{Client as TokenClient, StellarAssetClient};

const FUNDING: i128 = 1_000_000;

fn open_auction(
    env: &Env,
    client: &BondIssuerClient,
    admin: &Address,
    supply: i128,
    identity_cap: i128,
) -> (u64, Address, Address) {
    let asset = env.register_stellar_asset_contract_v2(admin.clone());
    asset
        .issuer()
        .set_flag(soroban_sdk::testutils::IssuerFlags::RevocableFlag);
    let token = asset.address();
    let treasury = Address::generate(env);
    let mut config = make_config(env);
    config.total_supply = supply;
    let bond = client.issue_auction(
        admin,
        &config,
        &AuctionConfig {
            token: token.clone(),
            treasury: treasury.clone(),
            open_ledger: 10,
            cutoff_ledger: 20,
            identity_cap,
        },
        &client.get_nonce(admin),
    );
    (bond, token, treasury)
}

fn entitle(
    env: &Env,
    client: &BondIssuerClient,
    admin: &Address,
    bond: u64,
    token: &Address,
    identity: u8,
) -> Address {
    let wallet = Address::generate(env);
    client.grant_subscription(
        admin,
        &bond,
        &wallet,
        &BytesN::from_array(env, &[identity; 32]),
        &client.get_nonce(admin),
    );
    StellarAssetClient::new(env, token).mint(&wallet, &FUNDING);
    wallet
}

fn commit(client: &BondIssuerClient, wallet: &Address, bond: u64, amount: i128) {
    client.commit_subscription(wallet, &bond, &amount, &client.get_nonce(wallet));
}

/// Tiny deterministic generator so the sweep is reproducible without a seed file.
struct Lcg(u64);
impl Lcg {
    fn next(&mut self, bound: i128) -> i128 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((self.0 >> 33) % bound as u64) as i128
    }
}

/// `(identity, requested, allocated, refunded)` for one settled order.
type Outcome = (u8, i128, i128, i128);

/// Runs a full auction for `(identity, requested)` orders committed in the
/// given order and returns `(identity, requested, allocated, refunded)` per
/// order, sorted by identity, plus the treasury and escrow balances.
fn run_auction(supply: i128, orders: &[(u8, i128)]) -> (std::vec::Vec<Outcome>, i128, i128) {
    let (env, client, admin, _) = setup();
    env.budget().reset_unlimited();
    let (bond, token, treasury) = open_auction(&env, &client, &admin, supply, 1_000);
    let wallets: std::vec::Vec<Address> = orders
        .iter()
        .map(|(identity, _)| entitle(&env, &client, &admin, bond, &token, *identity))
        .collect();
    env.ledger().set_sequence_number(10);
    for (wallet, (_, amount)) in wallets.iter().zip(orders) {
        commit(&client, wallet, bond, *amount);
    }
    env.ledger().set_sequence_number(20);
    let settled = client.settle_subscription(&bond);
    assert!(settled.settled);

    let tokens = TokenClient::new(&env, &token);
    let face = make_config(&env).face_value;
    let mut result = std::vec::Vec::new();
    for (wallet, (identity, requested)) in wallets.iter().zip(orders) {
        let allocated = client.get_holder_balance(&bond, wallet);
        let paid = FUNDING - tokens.balance(wallet);
        // Every wallet paid exactly for what it was allocated.
        assert_eq!(paid, allocated * face);
        result.push((
            *identity,
            *requested,
            allocated,
            (requested - allocated) * face,
        ));
    }
    result.sort();
    let escrow = tokens.balance(&client.address);
    (result, tokens.balance(&treasury), escrow)
}

#[test]
fn apportion_sweep_preserves_quota_conservation_and_request_bounds() {
    let env = Env::default();
    env.budget().reset_unlimited();
    let mut rng = Lcg(612);
    for _ in 0..400 {
        let len = 1 + rng.next(8) as u32;
        let mut requests = Vec::new(&env);
        let mut total = 0;
        for _ in 0..len {
            let r = rng.next(60);
            total += r;
            requests.push_back(r);
        }
        if total == 0 {
            continue;
        }
        // Strictly oversubscribed: capacity in [0, total).
        let capacity = rng.next(total);
        let out = subscription_auction::apportion(&env, &requests, capacity).unwrap();
        assert_eq!(out.len(), len);
        assert_eq!(out.iter().sum::<i128>(), capacity, "conservation");
        for i in 0..len {
            let (r, a) = (requests.get(i).unwrap(), out.get(i).unwrap());
            assert!((0..=r).contains(&a), "allocation {a} outside [0, {r}]");
            // Hamilton quota rule: floor(q) <= a <= floor(q) + 1.
            let floor_quota = r * capacity / total;
            assert!(a == floor_quota || a == floor_quota + 1, "quota violated");
            if r == 0 {
                assert_eq!(a, 0);
            }
            for j in 0..len {
                let (rj, aj) = (requests.get(j).unwrap(), out.get(j).unwrap());
                if r < rj {
                    assert!(a <= aj, "smaller request {r} got {a} > {aj} for {rj}");
                }
            }
        }
        assert_eq!(
            out,
            subscription_auction::apportion(&env, &requests, capacity).unwrap(),
            "apportion must be a pure function"
        );
    }
}

#[test]
fn apportion_breaks_exact_ties_by_canonical_order() {
    let env = Env::default();
    // Three equal requests share 4 units: the leftover unit goes to the first
    // entry in canonical (identity, wallet) order, never randomly.
    let out = subscription_auction::apportion(&env, &vec![&env, 5, 5, 5], 4).unwrap();
    assert_eq!(out, vec![&env, 2, 1, 1]);
    // Undersubscription returns requests unchanged.
    let out = subscription_auction::apportion(&env, &vec![&env, 1, 2, 3], 10).unwrap();
    assert_eq!(out, vec![&env, 1, 2, 3]);
    // Zero capacity allocates nothing.
    let out = subscription_auction::apportion(&env, &vec![&env, 1, 2, 3], 0).unwrap();
    assert_eq!(out, vec![&env, 0, 0, 0]);
}

#[test]
fn apportion_rejects_invalid_books() {
    let env = Env::default();
    env.budget().reset_unlimited();
    let invalid = |requests: Vec<i128>, capacity: i128| {
        subscription_auction::apportion(&env, &requests, capacity)
    };
    assert_eq!(invalid(vec![&env, 1], -1), Err(BondError::InvalidAuction));
    assert_eq!(
        invalid(vec![&env, -1, 2], 1),
        Err(BondError::InvalidAuction)
    );
    assert_eq!(
        invalid(vec![&env, MAX_SUPPLY + 1], 1),
        Err(BondError::InvalidAuction)
    );
    let mut too_many = Vec::new(&env);
    for _ in 0..=subscription_auction::MAX_AUCTION_WALLETS {
        too_many.push_back(1);
    }
    assert_eq!(invalid(too_many, 1), Err(BondError::InvalidAuction));
}

#[test]
fn oversubscribed_settlement_is_pro_rata_and_conserves_capital() {
    // Demand 7 + 3 + 5 + 1 = 16 against 10 units of supply.
    let orders = [(1u8, 7i128), (2, 3), (3, 5), (4, 1)];
    let (result, treasury, escrow) = run_auction(10, &orders);
    let face = 1000;
    let total_demand: i128 = orders.iter().map(|(_, r)| r).sum();
    let allocated: i128 = result.iter().map(|(_, _, a, _)| a).sum();
    assert_eq!(allocated, 10);
    assert_eq!(treasury, allocated * face);
    assert_eq!(
        escrow, 0,
        "contract must not retain escrow after settlement"
    );
    for (_, requested, alloc, refunded) in &result {
        assert!(alloc <= requested);
        assert_eq!(*refunded, (requested - alloc) * face);
        let floor_quota = requested * 10 / total_demand;
        assert!(*alloc == floor_quota || *alloc == floor_quota + 1);
    }
    // Exact expected Hamilton result: quotas 4.375, 1.875, 3.125, 0.625.
    let by_identity: std::vec::Vec<i128> = result.iter().map(|(_, _, a, _)| *a).collect();
    assert_eq!(by_identity, [4, 2, 3, 1]);
}

#[test]
fn allocation_does_not_depend_on_commit_order() {
    let forward = [(1u8, 6i128), (2, 6), (3, 2), (4, 9)];
    let mut reversed = forward;
    reversed.reverse();
    let interleaved = [forward[2], forward[0], forward[3], forward[1]];
    let (a, ta, _) = run_auction(11, &forward);
    let (b, tb, _) = run_auction(11, &reversed);
    let (c, tc, _) = run_auction(11, &interleaved);
    assert_eq!(a, b);
    assert_eq!(a, c);
    assert_eq!((ta, tb), (tb, tc));
}

#[test]
fn splitting_an_identity_across_wallets_gains_nothing() {
    // Identity 1 uses one wallet for 6; identity 2 splits 6 over two wallets.
    let (result, _, _) = run_auction(6, &[(1, 6), (2, 3), (2, 3)]);
    let single: i128 = result.iter().filter(|o| o.0 == 1).map(|o| o.2).sum();
    let split: i128 = result.iter().filter(|o| o.0 == 2).map(|o| o.2).sum();
    assert_eq!(single + split, 6);
    assert_eq!(single, 3);
    assert_eq!(split, 3);
}

#[test]
fn cancelled_orders_release_capacity_without_double_refund() {
    let (env, client, admin, _) = setup();
    env.budget().reset_unlimited();
    let (bond, token, treasury) = open_auction(&env, &client, &admin, 6, 1_000);
    let a = entitle(&env, &client, &admin, bond, &token, 1);
    let b = entitle(&env, &client, &admin, bond, &token, 2);
    let c = entitle(&env, &client, &admin, bond, &token, 3);
    env.ledger().set_sequence_number(10);
    commit(&client, &a, bond, 6);
    commit(&client, &b, bond, 3);
    commit(&client, &c, bond, 6);
    // c withdraws before cutoff; a and b now fit (9 > 6 still oversubscribed).
    client.cancel_subscription(&c, &bond, &client.get_nonce(&c));
    env.ledger().set_sequence_number(20);
    client.settle_subscription(&bond);

    let tokens = TokenClient::new(&env, &token);
    assert_eq!(client.get_holder_balance(&bond, &a), 4);
    assert_eq!(client.get_holder_balance(&bond, &b), 2);
    assert_eq!(client.get_holder_balance(&bond, &c), 0);
    assert_eq!(
        tokens.balance(&c),
        FUNDING,
        "cancelled investor refunded exactly once"
    );
    assert_eq!(tokens.balance(&treasury), 6 * 1000);
    assert_eq!(tokens.balance(&client.address), 0);
}

#[test]
fn failed_settlement_retry_reproduces_the_same_allocation() {
    let orders = [(1u8, 4i128), (2, 4), (3, 3)];
    let (control, _, _) = run_auction(5, &orders);

    let (env, client, admin, _) = setup();
    env.budget().reset_unlimited();
    let (bond, token, _) = open_auction(&env, &client, &admin, 5, 1_000);
    let wallets: std::vec::Vec<Address> = orders
        .iter()
        .map(|(i, _)| entitle(&env, &client, &admin, bond, &token, *i))
        .collect();
    env.ledger().set_sequence_number(10);
    for (w, (_, amount)) in wallets.iter().zip(&orders) {
        commit(&client, w, bond, *amount);
    }
    env.ledger().set_sequence_number(20);

    // A refund leg fails (frozen trustline): the whole settlement rolls back.
    StellarAssetClient::new(&env, &token).set_authorized(&wallets[1], &false);
    assert!(client.try_settle_subscription(&bond).is_err());
    assert!(!client.get_subscription(&bond).settled);
    assert_eq!(client.total_subscribed(&bond), 0);

    // Retry after recovery yields exactly the control allocation.
    StellarAssetClient::new(&env, &token).set_authorized(&wallets[1], &true);
    client.settle_subscription(&bond);
    let mut retried: std::vec::Vec<Outcome> = wallets
        .iter()
        .zip(&orders)
        .map(|(w, (i, r))| {
            let a = client.get_holder_balance(&bond, w);
            (*i, *r, a, (r - a) * 1000)
        })
        .collect();
    retried.sort();
    assert_eq!(retried, control);

    // A second settlement is rejected: allocation cannot be re-run.
    assert_eq!(
        client.try_settle_subscription(&bond),
        Err(Ok(BondError::AuctionClosed))
    );
}

#[test]
fn only_entitled_authorized_investors_can_take_allocation() {
    let (env, client, admin, stranger) = setup();
    env.budget().reset_unlimited();
    let (bond, token, _) = open_auction(&env, &client, &admin, 4, 3);
    let a = entitle(&env, &client, &admin, bond, &token, 1);

    // Non-admins cannot entitle wallets.
    assert_eq!(
        client.try_grant_subscription(
            &stranger,
            &bond,
            &stranger,
            &BytesN::from_array(&env, &[9; 32]),
            &0
        ),
        Err(Ok(BondError::Unauthorized))
    );
    env.ledger().set_sequence_number(10);
    // Unentitled wallets cannot commit.
    StellarAssetClient::new(&env, &token).mint(&stranger, &FUNDING);
    assert_eq!(
        client.try_commit_subscription(&stranger, &bond, &1, &0),
        Err(Ok(BondError::SubscriptionIneligible))
    );
    // Commit requires the investor's own signature.
    commit(&client, &a, bond, 3);
    let auths = env.auths();
    assert!(auths.iter().any(|(addr, _)| *addr == a));
    // Identity cap bounds any single identity's share of an oversubscribed tranche.
    assert_eq!(
        client.try_commit_subscription(&a, &bond, &1, &client.get_nonce(&a)),
        Err(Ok(BondError::IdentityCapExceeded))
    );
    // Replayed nonce is rejected.
    assert_eq!(
        client.try_commit_subscription(&a, &bond, &1, &0),
        Err(Ok(BondError::InvalidNonce))
    );
}
