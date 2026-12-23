# Issuance Snapshot Binding, Payout Reconciliation & Notifications

- **Methodology Snapshot Binding**: `bindMethodologySnapshotAtIssuance()` hashes sorted methodology parameters with SHA-256 and binds the immutable digest at issuance.
- **Payout Ledger Reconciliation**: `reconcilePayoutLedgerAgainstChain()` detects missing on-chain events and recipient/amount mismatches against internal ledger records.
- **Payout Failure Injection**: `runPayoutWithFailureInjection()` verifies bounded retry and terminal failure handling under injected transient faults.
- **Investor Notification Enforcement**: `filterDispatchableNotificationChannels()` enforces opt-in channels and muted event types before dispatching alerts.
