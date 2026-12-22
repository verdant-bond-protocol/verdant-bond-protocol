//! Scoped pause behaviour for claims and transfers (#771).
//!
//! Complements `coupon_pause` (distribution-only pause). Each scope is paused
//! and resumed independently, so pausing claims does not block transfers and
//! vice versa. Only admins may change scope flags; checks are read-only.

use soroban_sdk::{contracttype, Address, Env, String};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[contracttype]
pub enum PauseScope {
    Claims,
    Transfers,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[contracttype]
pub struct ScopedPauseState {
    pub claims_paused: bool,
    pub transfers_paused: bool,
    pub last_actor: Option<Address>,
    pub last_changed_at: Option<u64>,
}

impl ScopedPauseState {
    pub fn active() -> Self {
        ScopedPauseState {
            claims_paused: false,
            transfers_paused: false,
            last_actor: None,
            last_changed_at: None,
        }
    }

    pub fn is_paused(&self, scope: PauseScope) -> bool {
        match scope {
            PauseScope::Claims => self.claims_paused,
            PauseScope::Transfers => self.transfers_paused,
        }
    }
}

/// Pauses one scope. Idempotent: pausing an already paused scope returns the
/// same flags (timestamp and actor are still recorded for audit).
pub fn pause_scope(
    env: &Env,
    admin: &Address,
    state: &ScopedPauseState,
    scope: PauseScope,
) -> ScopedPauseState {
    admin.require_auth();
    let mut next = state.clone();
    match scope {
        PauseScope::Claims => next.claims_paused = true,
        PauseScope::Transfers => next.transfers_paused = true,
    }
    next.last_actor = Some(admin.clone());
    next.last_changed_at = Some(env.ledger().timestamp());
    next
}

/// Resumes one scope. Idempotent. The other scope is unaffected.
pub fn resume_scope(
    env: &Env,
    admin: &Address,
    state: &ScopedPauseState,
    scope: PauseScope,
) -> ScopedPauseState {
    admin.require_auth();
    let mut next = state.clone();
    match scope {
        PauseScope::Claims => next.claims_paused = false,
        PauseScope::Transfers => next.transfers_paused = false,
    }
    next.last_actor = Some(admin.clone());
    next.last_changed_at = Some(env.ledger().timestamp());
    next
}

/// Guard for claim paths. Returns the reason string callers should surface.
pub fn check_scope_open(
    env: &Env,
    state: &ScopedPauseState,
    scope: PauseScope,
) -> Result<(), String> {
    if state.is_paused(scope) {
        let reason = match scope {
            PauseScope::Claims => "claims are paused",
            PauseScope::Transfers => "transfers are paused",
        };
        return Err(String::from_str(env, reason));
    }
    Ok(())
}
