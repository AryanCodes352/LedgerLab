# LedgerLab HTTP API

The local API listens on `http://127.0.0.1:3001` by default and uses simulated INR paise. Send `Authorization: Bearer <token>` on all `/v1` requests. The token identifies one local operator with access to every simulated account. `GET /healthz` is an unauthenticated liveness check.

In hosted recruiter mode the bearer belongs to the Next.js gateway. Each request also needs an active private workspace. The gateway derives that scope from its signed session cookie. See [deployment and demo boundaries](deployment.md).

Send UTF-8 `application/json` for journal and account request bodies up to 32 KiB. Statement uploads accept JSON or CSV up to 512 KiB. Every response includes an `X-Request-Id`. Versioned routes allow 120 requests per minute per direct IP, including authentication failures. The limit is in memory per process.

| Method and path                  | Request                                                                        | Successful response                                                   |
| -------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `POST /v1/accounts`              | `code` and `name`                                                              | `201` with the new account                                            |
| `GET /v1/accounts`               | Optional `limit` and `cursor` query parameters                                 | `200` with `items` and `nextCursor`                                   |
| `GET /v1/accounts/:id`           | Account UUID                                                                   | `200` with the account and current balance                            |
| `GET /v1/overview`               | Authenticated request                                                          | `200` with account count, restricted balance and posted journal count |
| `POST /v1/transfers`             | `fromAccountId`, `toAccountId`, `amountPaise`, optional `memo` and `reference` | `201` with a posted journal                                           |
| `POST /v1/journals`              | `lines`, optional `memo` and `reference`                                       | `201` with a posted journal                                           |
| `GET /v1/journals`               | Optional `accountId`, `limit`, and `cursor` query parameters                   | `200` with `items` and `nextCursor`                                   |
| `GET /v1/journals/:id`           | Journal UUID                                                                   | `200` with a posted journal                                           |
| `POST /v1/journals/:id/reversal` | Journal UUID, optional JSON body with `memo`                                   | `201` with the posted reversal                                        |

## Accounts and amounts

Account responses contain `id`, `code`, `name`, `currency`, `balancePaise` and `allowOverdraft`. Accounts created through the API open at zero and disallow overdrafts. `code` is unique and case-sensitive. It accepts up to 64 ASCII letters, digits, underscores or hyphens and starts with a letter or digit. `name` accepts up to 120 characters.

The account directory sorts by ascending UUID and returns an account UUID cursor. `limit` defaults to 25 and accepts 1–100. The overview response has `accountCount`, `restrictedBalancePaise` and `postedJournalCount`. Its balance is the exact sum across accounts with overdrafts disabled.

Amounts use base-10 JSON strings. A journal line has `id` in responses, `accountId`, `direction` (`DEBIT` or `CREDIT`) and positive `amountPaise` from `"1"` through `"9223372036854775807"`. Journal submissions accept 2–100 lines and require equal total debits and credits. Transfers post one debit to the source and one credit to a distinct destination. Account balances may be signed and equal posted credits minus posted debits.

A PostgreSQL owner can provision an overdraft-enabled source for initial simulated funding. For example, run this against the local development database as its owner and use the returned ID as `fromAccountId`.

```sql
INSERT INTO public.accounts (code, name, allow_overdraft)
VALUES ('SIM_FUNDING', 'Simulated funding source', true)
RETURNING id;
```

## Posting, retries and reversal

Transfers, journals and reversals require an `Idempotency-Key` header of 1–128 ASCII letters, digits, dots, underscores, colons or hyphens. The key is scoped to the operator and operation. A canonical validated request is hashed with SHA-256. UUIDs are lowercase, optional text is trimmed with absent and null fields normalized to null, and journal line order is preserved. The reversal target is part of its request hash.

The first successful request returns `201` with `Idempotency-Replayed: false`. A matching retry returns the same `201` journal with `Idempotency-Replayed: true`, including after a process restart or token rotation. The same scoped key with a different request returns `409 IDEMPOTENCY_CONFLICT`. A failed posting rolls back the key reservation and the ledger changes. Use the same key after a timeout or temporary failure.

The API accepts up to 500 characters for `memo` and 120 for `reference`. Journal responses contain `id`, `status`, `postedAt` (ISO 8601 UTC), `memo`, `reference`, `reversalOfId` and `lines`. Account and journal creation responses include a `Location` header. The server derives each reversal line by flipping the direction of its original. A fresh key submitted after a reversal exists returns `409 ALREADY_REVERSED`. The same balance restrictions apply to reversals.

## History

History includes posted journals newest first by `postedAt`, with descending journal UUID as a tie-breaker. `limit` defaults to 25 and accepts 1–100. An optional `accountId` limits results to journals touching that account. Use the opaque `nextCursor` on the next request with the same account filter. A null cursor marks the last page. Pages read committed data as requested.

## Errors

Errors use `{"error":{"code":"...","message":"...","requestId":"..."}}`.

| Status | Meaning                                                                         |
| ------ | ------------------------------------------------------------------------------- |
| `400`  | Invalid fields, JSON, UUID, key, limit or cursor                                |
| `401`  | Missing or invalid token                                                        |
| `404`  | Missing account, posted journal or route                                        |
| `409`  | Account code, key or reversal conflict                                          |
| `413`  | Request exceeds the endpoint's byte or statement row limit                      |
| `415`  | Unsupported media type, character set or body encoding                          |
| `422`  | Unbalanced journal, insufficient funds or a balance outside the supported range |
| `429`  | Rate limited. Wait for the `Retry-After` interval                               |
| `500`  | Unexpected server error                                                         |
| `503`  | Temporary database or idempotency outcome failure                               |

## Reconciliation

| Method and path                                        | Required parameters                                                                                              | Success                                                              |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `POST /v1/reconciliation/batches`                      | Query `accountId`, `from`, `to`. Headers `X-Source-Name`, `Idempotency-Key`, `Content-Type`. Raw statement body. | `201` with completed batch and summary                               |
| `GET /v1/reconciliation/batches`                       | Query `accountId`. Optional `limit` and `cursor`.                                                                | `200` with `items` and `nextCursor`                                  |
| `GET /v1/reconciliation/batches/:id`                   | Query `accountId`. Optional `kind`, `reference`, `limit` and `cursor`.                                           | `200` with batch, summary and `discrepancies: { items, nextCursor }` |
| `GET /v1/reconciliation/batches/:id/discrepancies.csv` | Query `accountId`. Optional `kind` and `reference`.                                                              | `200` with filtered CSV attachment                                   |

Supply calendar dates as `YYYY-MM-DD`. Reconciliation looks at posted movements of the chosen account from midnight UTC on `from` up to, but excluding, midnight UTC on `to`. The account must match the batch for report reads and export. The local operator can access each account through its own scope.

Upload uncompressed UTF-8 with `Content-Type: text/csv` or `application/json`. CSV requires the header `reference,amountPaise` and accepts quoted fields, escaped quotes, LF or CRLF. JSON accepts an array of objects with exactly those two fields. The limits are 512 KiB and 5,000 data rows. An empty JSON array or header-only CSV compares the account's posted movements against an empty statement.

References are trimmed, case-sensitive strings of up to 120 characters. Amounts are signed base-10 integer strings (plain integer cells in CSV), with no fractions, exponents or leading zeroes. Zero is valid. Each uploaded amount must fit a signed PostgreSQL bigint.

The engine sums posted credits minus debits per effective reference within the chosen account and range. A journal uses its explicit reference or its UUID when no reference was supplied. A reversal contributes its exact inverse as a separate movement and can be matched by its own UUID. Multiple ledger journals with the same effective reference are summed exactly, even when the total exceeds the balance of a single account or the bigint range.

Each statement row with a repeated reference is flagged `DUPLICATE_REFERENCE`. Those references are excluded from ordinary comparison. A unique statement reference with no ledger match is `MISSING_IN_LEDGER`. A ledger reference with no statement match is `MISSING_IN_STATEMENT`. Unequal signed totals produce `AMOUNT_MISMATCH`. Discrepancies include `kind`, `reference`, `statementAmountPaise`, `ledgerAmountPaise` and nullable `sourceRow`, numbered from 1 among data rows. Absent amounts are null. CSV export covers the complete filtered report, streams rows, and prefixes formula-like reference cells with an apostrophe.

A summary includes counts for `statementRows`, `statementReferences`, `ledgerReferences`, `matchedReferences`, `duplicateReferences`, `duplicateRows`, `missingInLedger`, `missingInStatement`, `amountMismatches` and `totalDiscrepancies`. Report filters affect rows while the summary describes the whole batch. Page limits are 1–100 and default to 25. Keep the same filters when using a returned cursor.

The upload completes synchronously. Its successful response includes `Location` and `Idempotency-Replayed`. Keys are scoped to the account. Replaying the same normalized rows, order, format, source name and dates returns the stored batch and summary. Changing the request under the same key returns `409 IDEMPOTENCY_CONFLICT`. A fresh key runs a new comparison against the then-current ledger. Failed runs roll back their reservation and report. The engine stores the normalized request hash and results.

## Audit history

`GET /v1/audit/events?accountId=<uuid>` returns `items` newest first and a `nextCursor`. Optional `action`, `limit` and `cursor` filter and paginate the result. Actions are `ACCOUNT_CREATED`, `JOURNAL_POSTED`, `JOURNAL_REVERSED` and `RECONCILIATION_COMPLETED`. Each event records its account, database login, occurrence time and relevant journal or batch ID. Events backfilled from earlier milestones have a null actor. An event for a journal appears once per account the journal touched. PostgreSQL appends events in the same transaction as the audited change and rejects edits, deletions and truncation.
