# Architecture

```mermaid
flowchart LR
    Browser["LedgerLab browser"] -->|"Same-origin session cookie"| Web["Next.js dashboard and route handlers"]
    Web -->|"Server-side bearer token"| API["Express API"]
    API -->|"Interactive transaction"| Prisma["Prisma and PostgreSQL driver"]
    Tests -->|"Authenticated HTTP requests"| API
    Tests["Vitest integration tests"] --> Prisma
    Tests -->|"Direct SQL and concurrent connections"| PG
    Prisma -->|"Runtime login"| PG["Local PostgreSQL"]
    Migrations["Prisma migrations"] -->|"Owner login"| PG
    subgraph Storage["Database write path"]
      Draft["Draft journal and lines"] -->|"Finalize"| Guard["Check totals and reversal"]
      Guard --> Locks["Lock accounts in UUID order"]
      Locks --> Balances["Update balances and mark posted"]
      Batch["Reserve reconciliation batch"] --> Comparison["Compare statement with scoped postings"]
      Comparison --> Report["Persist report and complete batch"]
      Balances --> Audit["Append account audit events"]
      Report --> Audit
    end
    PG --> Draft
    PG --> Batch
```

The database represents a balance as credits minus debits. Restricted accounts open at zero and require funding before a debit can take the balance below zero. An owner can provision an overdraft-enabled account for a simulated funding source. The projection includes only posted lines and updates with the journal in the same transaction.

A line write updates the draft parent row to serialize with posting. The transition to `POSTED` validates the journal, locks all referenced accounts by UUID and updates each balance from its net change. PostgreSQL rolls back the projection and the journal on error. A single posting transaction should touch one journal. Posting uses the database-assigned timestamp.

The PostgreSQL owner applies migrations and provisions privileged accounts. The runtime login gets column-level writes and uses trigger-controlled posting. Dedicated trigger functions use a fixed search path and fully qualified relations. Apply the runtime grant script to a dedicated database. Protect the owner credential separately.

The API reserves each scoped idempotency key with a unique insert. A competing retry waits on that reservation and then checks the stored hash and journal under `READ COMMITTED`. A successful transaction commits the reservation, journal, projection and result linkage together. Bearer authentication and per-IP rate limits protect the versioned routes. [PostgreSQL row locks](https://www.postgresql.org/docs/17/explicit-locking.html)

Reconciliation reserves a unique key within the selected account. A SQL statement compares the upload with a consistent snapshot of posted movements for that account and UTC date range. The batch, discrepancies, summary and completion event commit together. Database triggers record account creation, journal posting and reversal, and reconciliation completion into append-only audit history.

The dashboard verifies the workspace password on the server and uses an expiring, signed, HttpOnly session cookie. Its Next.js route handlers verify the session, check the origin of writes, cap request sizes and forward only allowed ledger routes. The bearer credential stays in the Next.js server environment. The benchmark panels load a checked-in snapshot of the historical Milestone 4 run.
