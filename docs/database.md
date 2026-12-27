# Database model

```mermaid
erDiagram
    ACCOUNT {
        uuid id PK
        string code UK
        string currency
        bigint balance_paise
        boolean allow_overdraft
    }
    JOURNAL_ENTRY {
        uuid id PK
        string status
        string reference
        uuid reversal_of_id FK, UK
        timestamp posted_at
    }
    LEDGER_LINE {
        uuid id PK
        uuid journal_entry_id FK
        uuid account_id FK
        string direction
        bigint amount_paise
    }
    IDEMPOTENCY_KEY {
        string scope PK
        string key PK
        string request_hash
        uuid journal_entry_id FK, UK
    }
    RECONCILIATION_BATCH {
        uuid id PK
        uuid account_id FK
        date from_date
        date to_date
        string idempotency_key
        string request_hash
        jsonb summary
        string format
        string status
        string source_name
    }
    DISCREPANCY {
        uuid id PK
        uuid batch_id FK
        string kind
        string reference
        bigint statement_amount_paise
        bigint ledger_amount_paise
        string ledger_overflow_paise
    }
    AUDIT_EVENT {
        uuid id PK
        uuid account_id
        string action
        string actor
        uuid journal_entry_id
        uuid reconciliation_batch_id
        timestamp occurred_at
    }
    ACCOUNT ||--o{ LEDGER_LINE : receives
    JOURNAL_ENTRY ||--o{ LEDGER_LINE : contains
    JOURNAL_ENTRY o|--o| JOURNAL_ENTRY : reverses
    IDEMPOTENCY_KEY o|--o| JOURNAL_ENTRY : records
    ACCOUNT o|--o{ RECONCILIATION_BATCH : scopes
    RECONCILIATION_BATCH ||--o{ DISCREPANCY : reports
```

Drafts may have zero or more lines. Posted journals require at least two positive lines whose total credits equal total debits. Each posted reversal flips the direction of every line from one posted original and preserves account, amount and multiplicity. A unique foreign key permits one reversal per original. Reversals follow the same balance restrictions as ordinary postings.

PostgreSQL signed `bigint` bounds apply to stored paise. Aggregates use exact `numeric` intermediates. Projections outside the stored range fail atomically.

New reconciliation batches have one account, a half-open UTC date range and a key unique within that account. Older unscoped batches stay in storage outside the account-scoped API. Completed scoped batches and their discrepancy rows are immutable. Ledger sums outside the bigint range use an exact integer string in the overflow column.

Audit subjects are stored as identifiers so audit history has an independent lifecycle. Triggers append events on ledger mutations and completed reconciliations. Existing accounts and posted journals are backfilled with recorded timestamps and a null actor. The runtime role can read audit history, and database triggers protect it against updates, deletion and truncation.

The SQL migrations define checks, triggers and the database-owned defaults marked `dbgenerated()` in Prisma. Use migrations to create environments and avoid replacing migration deployment with a schema push.
