# Portfolio notes

## Resume bullets

- Built LedgerLab, a simulated INR double-entry ledger using TypeScript, Express, PostgreSQL and Next.js, with database-enforced posting invariants, atomic balance projections and immutable audit records.
- Added UUID-ordered account locks, transactional idempotency and fault-injection tests. Verified 10,000 postings per optimized local run with zero duplicate journals, ledger imbalance, unauthorized negative balances or projection mismatches.
- Reduced the successful posting trace from nine SQL statements to six. At 24 concurrent requests, local throughput rose from 425.3 to 572.5 postings per second and p95 response time fell from 92.62 ms to 48.08 ms. [Benchmark methodology and hardware](performance.md)
- Implemented account-scoped CSV and JSON reconciliation with exact paise totals, discrepancy export, and a disposable recruiter workspace with bounded writes and reset.

## Interview questions

1. **Where do the ACID guarantees come from?** PostgreSQL commits the journal, lines, projected balances, idempotency result and audit append in one transaction. Database checks enforce valid state. Locks coordinate concurrent postings, and the benchmark kept `fsync` and `synchronous_commit` enabled.
2. **How do you prevent a double-spend when two requests debit the same account?** Finalization takes affected account row locks in UUID order and checks the updated balance under the lock. A restricted account's nonnegative constraint rejects an overdraft and rolls back the posting.
3. **Why lock rows in a deterministic order?** A shared acquisition order removes a common cycle when two transfers touch the same accounts in opposite directions. The benchmark recorded zero deadlocks in its measured workload. New multi-resource operations still need a consistent ordering.
4. **What changes if a client retries after the commit response is lost?** The original transaction links its scoped key, request hash and journal atomically. A matching retry gets the existing journal. A different request under that key returns a conflict.
5. **How does reconciliation handle a reversal or duplicate reference?** A reversal contributes its inverse signed movement with its own effective reference. Repeated statement references are flagged and excluded from comparison. Ledger movements aggregate by effective reference within one account and UTC date range.
6. **Why store paused or expired demo data?** A reset changes the workspace scope while preserving immutable ledger and audit evidence. A durable lifetime cap bounds retained demo data. A new release database can be provisioned separately once its capacity is verified.
7. **What is the benchmark's scope?** HTTP traffic ran on the same machine as PostgreSQL with an intentionally contended account pair. The results describe that environment and workload. Hosted cold starts, network latency and free-plan quotas require separate smoke verification.
