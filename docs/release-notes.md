# LedgerLab 0.1.0

[Open the live recruiter demo](https://ledgerlab-aryancodes352.vercel.app).

- PostgreSQL-enforced double-entry posting, immutable journals, reversal transactions, exact paise projections and persistent idempotency.
- Account-scoped CSV and JSON reconciliation with duplicate detection, discrepancy reporting and immutable audit events.
- Next.js operations dashboard with a journal inspector, reconciliation exports and labeled historical benchmark charts.
- Private, one-hour recruiter workspaces with seeded accounts, bounded write attempts and reset. Hosted mode disables operator sign-in and routes credentials through the HTTPS dashboard gateway.
- UTC database sessions keep API timestamps and demo expiry aligned across hosts.
- Hosted on Render Free, Neon Free and Vercel Hobby. The live browser smoke passed with one private demo session and one ₹1.00 simulated transfer.

## Evidence and limitations

[Verified local benchmarks](performance.md) cover the measured hardware, concurrency levels and invariant checks. [Deployment verification](deployment.md) records the pre-deployment quota checks and the live browser result. Expect free-tier cold starts and shared provider limits. Workspaces expire after one hour, have 48 write attempts, and retain immutable history under a finite workspace cap.
