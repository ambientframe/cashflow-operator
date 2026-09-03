# Cashflow Operator proof

- Generated: 2026-09-03T05:15:07.880Z
- Commit: f86f1070007c498896ce971a91ceaad91f972d1b
- Maturity: fixture-backed + internally tested + browser-verified
- Provider mode: fixture/local
- Real-provider eval: NOT RUN

## Reply classification

12/12 labeled fixtures matched.

No labeled mismatches.

## Policy decisions

12/12 labeled fixtures matched.

No labeled mismatches.

## Fault injection

Invariant: no customer-visible send after payment in full
Broken run failed as intended: true
Restored run green: true

## Screenshots

- proof/screenshots/desktop-canonical.png
- proof/screenshots/mobile-canonical.png

## Limitations

- Default reply classifier is a bounded fixture, not a paid model.
- Customer email delivery is simulated.
- No live accounting system or mailbox is connected.
- The system does not create invoices, post payments to a ledger, or waive balances.
