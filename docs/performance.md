# Milestone 4 performance and reliability

The optimized run committed **10,000 simulated postings** through the authenticated Express API on local PostgreSQL. The benchmark issued **10,520 HTTP requests** across four concurrency levels.

## Reproduce locally

```sh
npm run test:stress -- comparison
```

The command provisions a disposable loopback-only PostgreSQL cluster, runs the Vitest stress suite and saves a timestamped JSON report under `.local/benchmarks/`. The report contains the statement trace, PostgreSQL `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` plans, per-level results and invariant counts. The ordinary `npm test` command runs the 39 existing integration tests.

## Hardware and configuration

| Item                           | Observed configuration                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| CPU                            | Intel Core i5-13450HX, 10 physical cores and 16 logical processors                                                        |
| OS and memory                  | Windows x64, build 26300, 15.69 GiB visible to Node                                                                       |
| Runtime                        | Node.js 26.10.0, Prisma Client 7.10.1, Vitest 4.1.12                                                                      |
| Database                       | PostgreSQL 18.7 on loopback, 128 MiB shared buffers, 100 server connections allowed                                       |
| API PostgreSQL pool            | Default 10 connections, with 10 observed at 12 and 24 workers                                                             |
| Durability and instrumentation | `fsync`, `synchronous_commit`, full-page writes and data checksums enabled. Lock logging enabled with a 100 ms threshold. |

The API, client and database shared the machine. Each full run used a fresh database with 10,000 inactive simulated accounts. The stress suite raised the in-process HTTP rate cap to let the requested concurrency reach the ledger. The normal and stress suites used the same posting code and database invariants.

## Workload and measurements

Each level targeted **2,500 unique postings**. It included 2,470 regular transfers, ten transfers submitted eight times each, ten original journals with four competing reversal requests each, and ten transfers that were retried after an injected database failure during idempotency linkage. Twenty insufficient-funds requests were also sent at each level. Sixty percent of the regular transfers alternated directions on the same account pair. The remaining regular transfers used six other funded accounts. Fixtures and diagnostic postings were outside the timed phases.

Throughput counts committed postings divided by measured workload time. Time starts before the first request and ends after the recovered requests have completed. It includes the check for rolled-back rows and removal of the fault conditions between phases. HTTP latency starts at dispatch and ends after reading and decoding the JSON response. The table uses nearest-rank percentiles across all outcomes at each level.

| Concurrent requests | Baseline postings/s | Optimized postings/s | Baseline p50 / p95 / p99 (ms) | Optimized p50 / p95 / p99 (ms) |
| ------------------: | ------------------: | -------------------: | ----------------------------: | -----------------------------: |
|                   1 |               166.2 |                195.0 |           5.32 / 8.48 / 11.14 |             4.53 / 7.12 / 9.13 |
|                   4 |               411.6 |                486.5 |          8.68 / 14.00 / 17.77 |           7.32 / 11.02 / 13.74 |
|                  12 |               430.9 |                540.7 |        19.63 / 66.50 / 102.15 |          20.09 / 28.15 / 39.33 |
|                  24 |               425.3 |                572.5 |        47.31 / 92.62 / 131.25 |          39.09 / 48.08 / 56.93 |

The primary optimized run improved throughput by **17.3% to 34.6%** across the measured levels. Optimized median latency rose slightly at 12 workers, while p95 and p99 fell at every level. At 24 workers, total HTTP throughput was **602.2 requests/s**, including retries and expected rejections.

A second optimized run also committed 10,000 postings with zero invariant violations or unexpected errors. At 1, 4, 12 and 24 workers it measured **204.8, 508.2, 516.3 and 583.0 postings/s**, with p95 latencies of **6.56, 10.77, 29.26 and 47.20 ms**. The local JSON reports are labeled `baseline-profiled`, `optimized` and `optimized-repeat`.

### Lock contention and errors

A separate PostgreSQL connection sampled API backends through `pg_stat_activity` with a 10 ms target pause between polls. Counts represent observations of lock waits. A wait can span multiple polls, and short waits can occur between polls.

| Concurrent requests | Baseline polls with lock waiters | Optimized polls with lock waiters | Baseline / optimized peak waiters | Deadlocks, both runs |
| ------------------: | -------------------------------: | --------------------------------: | --------------------------------: | -------------------: |
|                   1 |                        0 / 1,397 |                         0 / 1,182 |                             0 / 0 |                    0 |
|                   4 |                        261 / 566 |                          44 / 468 |                             3 / 3 |                    0 |
|                  12 |                        506 / 520 |                         176 / 365 |                             9 / 7 |                    0 |
|                  24 |                        509 / 527 |                         174 / 338 |                             9 / 7 |                    0 |

The sampled lock wait event was `transactionid`. Both primary runs recorded zero logged lock waits beyond the 100 ms threshold. Deadlock counts are deltas from `pg_stat_database`.

Every level in both runs recorded 2,570 HTTP 201 responses, including 70 replays. The other responses were 30 expected reversal conflicts, 20 insufficient-funds rejections and ten injected HTTP 500 failures. The non-success rate was **60 / 2,630 (2.28%)** at each level and the unexpected error rate was **0%**.

### Independent database checks

After each level, the suite queries PostgreSQL directly to verify the event count and expected references, recompute journal totals, and recompute every account balance from posted lines. It also checks which idempotency reservations committed. The fault test verifies the failed attempt left no journal or reservation before issuing its recovery request.

| Invariant                                                 | Optimized run |
| --------------------------------------------------------- | ------------: |
| Unbalanced posted journals                                |             0 |
| Duplicate or missing expected postings                    |             0 |
| Negative balances on accounts that disallow overdrafts    |             0 |
| Balance projections differing from exact posted-line sums |             0 |
| Drafts left behind                                        |             0 |
| Failed attempts that left a journal or reservation        |             0 |

## What changed and why

The populated baseline traced nine Prisma statements from reservation to commit. After finalization acquired account locks, the service read the journal header, read its lines, and then issued a separate reservation update.

At the end of the baseline run, `EXPLAIN (ANALYZE, BUFFERS)` measured the posted-journal read at **0.027 ms** using `journal_entries_pkey` and the two-line read at **0.028 ms** using `ledger_lines_journal_entry_id_idx`. The ordered-lock probe sorted two account UUIDs before `LockRows` and took **0.047 ms**, using the line index and `accounts_pkey`. The probes showed indexed reads and duplicate work in the posting path.

The optimized path returns lines from their insert and uses one PostgreSQL statement to transition the journal, link its idempotency outcome, and return journal metadata. The populated trace fell to **six statements**. The single finalization probe with audit and reservation linkage took **1.470 ms**, compared with **1.261 ms** for the baseline journal-only finalization probe. The HTTP measurements capture the complete transaction and the effect of removing the extra round trips while locks are held.

At 24 workers the optimized run delivered more throughput than at 12, with p95 rising from **28.15 ms** to **48.08 ms**. Both levels reached the ten-connection pool limit. The results reflect one machine, local network traffic, the chosen hot-account mix and the configured durability. The HTTP measurements include API scheduling and any pool queueing, while lock samples cover PostgreSQL backends.
