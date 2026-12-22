#![no_std]
mod coupon_pause;
mod errors;
mod jurisdiction_versioning;
mod liability_reserve_alert;
mod methodology_snapshot;
mod scoped_pause;
mod settlement_reconciliation;
mod types;
pub use coupon_pause::*;
pub use errors::*;
pub use jurisdiction_versioning::*;
pub use liability_reserve_alert::*;
pub use methodology_snapshot::*;
pub use scoped_pause::*;
pub use settlement_reconciliation::*;
pub use types::*;

#[cfg(test)]
mod tests;

/// Issue #188 — versioned-interface convention for the contract suite.
///
/// Every contract exposes `schema_version() -> u32`. A deployment's version
/// means: "storage keys and callable interface are compatible with the
/// semantics documented for this version". Contracts may only interoperate
/// (cross-call) when their schema versions are known to each other; bump a
/// contract's `SCHEMA_VERSION` when its storage layout or callable interface
/// changes in a breaking way, and follow docs/upgrade-migrations.md.
pub const CURRENT_SCHEMA_VERSION: u32 = 1;
