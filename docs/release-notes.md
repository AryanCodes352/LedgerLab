# LedgerLab 0.1.0 release candidate

- PostgreSQL-enforced double-entry posting, immutable journals, reversal transactions, exact paise projections and persistent idempotency.
- Account-scoped CSV and JSON reconciliation with duplicate detection, discrepancy reporting and immutable audit events.
- Next.js operations dashboard with a journal inspector, reconciliation exports and labeled historical benchmark charts.
- Private, one-hour recruiter workspaces with seeded accounts, bounded write attempts and reset. Hosted mode disables operator sign-in and routes credentials through the HTTPS dashboard gateway.
- UTC database sessions keep API timestamps and demo expiry aligned across hosts.
- Free-plan deployment manifests, local browser checks, a hosted smoke suite and the MIT license.

## Evidence and limitations

[Verified local benchmarks](performance.md) cover the measured hardware, concurrency levels and invariant checks. [Deployment gates and status](deployment.md) record which hosted checks remain. The free-tier target is a portfolio preview with simulated data. Workspaces expire after one hour, have 48 write attempts, and retain immutable history under a finite workspace cap. Cloud smoke checks cover one recruiter session.
