import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createLedgerClient } from '../src/db';

const ownerUrl = process.env.DATABASE_URL;
const runtimeUrl = process.env.APP_DATABASE_URL;
if (!ownerUrl || !runtimeUrl)
  throw new Error('Run npm test to provision a disposable PostgreSQL cluster');

const owner = new Pool({ connectionString: ownerUrl });
const runtime = new Pool({ connectionString: runtimeUrl });
const prisma = createLedgerClient(runtimeUrl);
afterAll(async () => {
  await Promise.all([prisma.$disconnect(), runtime.end(), owner.end()]);
});

type Line = [account: string, direction: 'DEBIT' | 'CREDIT', amount: bigint];

async function account(allowOverdraft = false) {
  const code = randomUUID();
  if (!allowOverdraft) {
    const result = await prisma.account.create({ data: { code, name: code } });
    return result.id;
  }
  const { rows } = await owner.query<{ id: string }>(
    'INSERT INTO accounts (code, name, allow_overdraft) VALUES ($1, $1, true) RETURNING id',
    [code],
  );
  return rows[0]!.id;
}

async function draft(db: Pool | PoolClient, reversalOf: string | null = null) {
  const { rows } = await db.query<{ id: string }>(
    'INSERT INTO journal_entries (reversal_of_id) VALUES ($1) RETURNING id',
    [reversalOf],
  );
  return rows[0]!.id;
}

function line(
  db: Pool | PoolClient,
  journal: string,
  [accountId, direction, amount]: Line,
) {
  return db.query(
    'INSERT INTO ledger_lines (journal_entry_id, account_id, direction, amount_paise) VALUES ($1, $2, $3, $4)',
    [journal, accountId, direction, amount],
  );
}

function finalize(db: Pool | PoolClient, journal: string) {
  return db.query(
    "UPDATE journal_entries SET status = 'POSTED' WHERE id = $1",
    [journal],
  );
}

async function post(lines: Line[], reversalOf: string | null = null) {
  const db = await runtime.connect();
  try {
    await db.query("BEGIN; SET LOCAL statement_timeout = '5s'");
    const journal = await draft(db, reversalOf);
    for (const entry of lines) await line(db, journal, entry);
    await finalize(db, journal);
    await db.query('COMMIT');
    return journal;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

async function balance(id: string) {
  const result = await prisma.account.findUniqueOrThrow({ where: { id } });
  return result.balancePaise;
}

describe('PostgreSQL ledger invariants', () => {
  it('round-trips paise beyond JS safe-integer range through a Prisma interactive transaction', async () => {
    const source = await account(true);
    const target = await account();
    const amount = 9_007_199_254_740_993n;
    const result = await prisma.$transaction(async (tx) => {
      const entry = await tx.journalEntry.create({ data: {} });
      await tx.ledgerLine.createMany({
        data: [
          {
            journalEntryId: entry.id,
            accountId: source,
            direction: 'DEBIT',
            amountPaise: amount,
          },
          {
            journalEntryId: entry.id,
            accountId: target,
            direction: 'CREDIT',
            amountPaise: amount,
          },
        ],
      });
      const draftTarget = await tx.account.findUniqueOrThrow({
        where: { id: target },
      });
      expect(draftTarget.balancePaise).toBe(0n);
      return tx.journalEntry.update({
        where: { id: entry.id },
        data: { status: 'POSTED' },
      });
    });
    expect(result.postedAt).toBeInstanceOf(Date);
    expect(await balance(source)).toBe(-amount);
    expect(await balance(target)).toBe(amount);
  });

  it.each([0n, -1n])('rejects %s paise on a line', async (amount) => {
    await expect(
      line(runtime, await draft(runtime), [await account(), 'CREDIT', amount]),
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'ledger_lines_positive_amount',
    });
  });

  it.each(['empty', 'single line', 'unequal totals'])(
    'rejects a %s journal',
    async (shape) => {
      const source = await account();
      const target = await account();
      const journal = await draft(runtime);
      if (shape !== 'empty')
        await line(runtime, journal, [source, 'DEBIT', 2n]);
      if (shape === 'unequal totals')
        await line(runtime, journal, [target, 'CREDIT', 1n]);
      await expect(finalize(runtime, journal)).rejects.toMatchObject({
        code: '23514',
        constraint: 'journal_balanced_posting',
      });
      expect(await balance(source)).toBe(0n);
      expect(await balance(target)).toBe(0n);
      expect(
        await prisma.journalEntry.findUniqueOrThrow({ where: { id: journal } }),
      ).toMatchObject({
        status: 'DRAFT',
        postedAt: null,
      });
    },
  );

  it('enforces the initial status and posted timestamp on direct journal inserts', async () => {
    await expect(
      runtime.query("INSERT INTO journal_entries (status) VALUES ('POSTED')"),
    ).rejects.toMatchObject({ constraint: 'journal_starts_draft' });
    await expect(
      owner.query(
        "INSERT INTO journal_entries (status, posted_at) VALUES ('POSTED', now())",
      ),
    ).rejects.toMatchObject({ constraint: 'journal_starts_draft' });
    await expect(
      owner.query('INSERT INTO journal_entries (posted_at) VALUES (now())'),
    ).rejects.toMatchObject({ constraint: 'journal_posted_timestamp' });
  });

  it('rejects overdraft and rolls back the entire posting', async () => {
    const source = await account();
    const target = await account();
    const ref = randomUUID();
    const db = await runtime.connect();
    try {
      await db.query('BEGIN');
      const { rows } = await db.query<{ id: string }>(
        'INSERT INTO journal_entries (reference) VALUES ($1) RETURNING id',
        [ref],
      );
      const journal = rows[0]!.id;
      await line(db, journal, [target, 'CREDIT', 100n]);
      await line(db, journal, [source, 'DEBIT', 100n]);
      await expect(finalize(db, journal)).rejects.toMatchObject({
        constraint: 'accounts_restricted_balance',
      });
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
    expect(await balance(source)).toBe(0n);
    expect(await balance(target)).toBe(0n);
    expect(await prisma.journalEntry.count({ where: { reference: ref } })).toBe(
      0,
    );
  });

  it('uses exact intermediate totals and rejects bigint projection overflow atomically', async () => {
    const source = await account(true);
    const target = await account();
    const max = 9_223_372_036_854_775_807n;
    await post([
      [source, 'DEBIT', max],
      [source, 'CREDIT', 1n],
      [target, 'CREDIT', max],
      [target, 'DEBIT', 1n],
      [source, 'DEBIT', 1n],
      [target, 'CREDIT', 1n],
    ]);
    await expect(
      post([
        [source, 'DEBIT', 1n],
        [target, 'CREDIT', 1n],
      ]),
    ).rejects.toMatchObject({
      code: '22003',
    });
    expect(await balance(source)).toBe(-max);
    expect(await balance(target)).toBe(max);
  });

  it('rolls back lines, status, projection and key reservation on a fault after finalization', async () => {
    const source = await account(true);
    const target = await account();
    const journal = randomUUID();
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.idempotencyKey.create({
          data: {
            scope: 'fault-test',
            key: journal,
            requestHash: 'a'.repeat(64),
          },
        });
        await tx.journalEntry.create({ data: { id: journal } });
        await tx.ledgerLine.createMany({
          data: [
            {
              journalEntryId: journal,
              accountId: source,
              direction: 'DEBIT',
              amountPaise: 5n,
            },
            {
              journalEntryId: journal,
              accountId: target,
              direction: 'CREDIT',
              amountPaise: 5n,
            },
          ],
        });
        await tx.journalEntry.update({
          where: { id: journal },
          data: { status: 'POSTED' },
        });
        await tx.idempotencyKey.update({
          where: { scope_key: { scope: 'fault-test', key: journal } },
          data: { journalEntryId: journal },
        });
        expect(
          (await tx.account.findUniqueOrThrow({ where: { id: target } }))
            .balancePaise,
        ).toBe(5n);
        throw new Error('injected after posting');
      }),
    ).rejects.toThrow('injected after posting');

    expect(
      await prisma.journalEntry.findUnique({ where: { id: journal } }),
    ).toBeNull();
    expect(
      await prisma.ledgerLine.count({ where: { journalEntryId: journal } }),
    ).toBe(0);
    expect(
      await prisma.idempotencyKey.count({
        where: { scope: 'fault-test', key: journal },
      }),
    ).toBe(0);
    expect(await balance(source)).toBe(0n);
    expect(await balance(target)).toBe(0n);
  });

  it('rejects every line mutation and journal update or delete after posting', async () => {
    const source = await account(true);
    const target = await account();
    const journal = await post([
      [source, 'DEBIT', 25n],
      [target, 'CREDIT', 25n],
    ]);
    await expect(
      owner.query('UPDATE journal_entries SET memo = $2 WHERE id = $1', [
        journal,
        'rewrite',
      ]),
    ).rejects.toMatchObject({ constraint: 'journal_immutable' });
    await expect(
      owner.query("UPDATE journal_entries SET status = 'DRAFT' WHERE id = $1", [
        journal,
      ]),
    ).rejects.toMatchObject({ constraint: 'journal_immutable' });
    await expect(
      owner.query('DELETE FROM journal_entries WHERE id = $1', [journal]),
    ).rejects.toMatchObject({ constraint: 'journal_immutable' });
    await expect(
      line(runtime, journal, [target, 'DEBIT', 25n]),
    ).rejects.toMatchObject({ constraint: 'ledger_line_draft_only' });
    await expect(
      owner.query(
        'UPDATE ledger_lines SET amount_paise = 50 WHERE journal_entry_id = $1',
        [journal],
      ),
    ).rejects.toMatchObject({ constraint: 'ledger_line_draft_only' });
    await expect(
      owner.query('DELETE FROM ledger_lines WHERE journal_entry_id = $1', [
        journal,
      ]),
    ).rejects.toMatchObject({ constraint: 'ledger_line_draft_only' });
    await expect(owner.query('TRUNCATE ledger_lines')).rejects.toMatchObject({
      constraint: 'ledger_no_truncate',
    });
    await expect(
      owner.query('TRUNCATE journal_entries, ledger_lines, idempotency_keys'),
    ).rejects.toMatchObject({ constraint: 'ledger_no_truncate' });
    expect(await balance(target)).toBe(25n);
  });

  it('rejects a balanced but non-exact reversal and allows one exact inverse', async () => {
    const source = await account(true);
    const target = await account();
    const original = await post([
      [source, 'DEBIT', 8n],
      [source, 'DEBIT', 8n],
      [target, 'CREDIT', 16n],
    ]);
    await expect(
      post(
        [
          [source, 'CREDIT', 16n],
          [target, 'DEBIT', 16n],
        ],
        original,
      ),
    ).rejects.toMatchObject({ constraint: 'journal_exact_reversal' });
    const inverse: Line[] = [
      [target, 'DEBIT', 16n],
      [source, 'CREDIT', 8n],
      [source, 'CREDIT', 8n],
    ];
    await post(inverse, original);
    await expect(post(inverse, original)).rejects.toMatchObject({
      code: '23505',
    });
    expect(await balance(source)).toBe(0n);
    expect(await balance(target)).toBe(0n);
  });

  it('rejects a reversal of a draft, a self-reversal and moving lines between drafts', async () => {
    const source = await account(true);
    const target = await account();
    const original = await draft(runtime);
    const other = await draft(runtime);
    await line(runtime, original, [source, 'DEBIT', 1n]);
    await line(runtime, original, [target, 'CREDIT', 1n]);
    await expect(
      post(
        [
          [source, 'CREDIT', 1n],
          [target, 'DEBIT', 1n],
        ],
        original,
      ),
    ).rejects.toMatchObject({ constraint: 'journal_exact_reversal' });
    await expect(
      owner.query(
        'UPDATE journal_entries SET reversal_of_id = id WHERE id = $1',
        [other],
      ),
    ).rejects.toMatchObject({ constraint: 'journal_no_self_reversal' });
    await expect(
      owner.query(
        'UPDATE ledger_lines SET journal_entry_id = $2 WHERE journal_entry_id = $1',
        [original, other],
      ),
    ).rejects.toMatchObject({ constraint: 'ledger_line_fixed_journal' });
  });

  it('rejects unauthorized balance writes, overdraft provisioning, trigger changes and truncation', async () => {
    const id = await account();
    const queries = [
      ['UPDATE accounts SET balance_paise = 1 WHERE id = $1', [id]],
      ['UPDATE accounts SET allow_overdraft = true WHERE id = $1', [id]],
      [
        'INSERT INTO accounts (code, name, allow_overdraft) VALUES ($1, $1, true)',
        [randomUUID()],
      ],
      ['ALTER TABLE ledger_lines DISABLE TRIGGER ledger_lines_draft_guard', []],
      ['TRUNCATE ledger_lines', []],
      ['CREATE TABLE public.runtime_ddl (id integer)', []],
    ] satisfies [string, string[]][];
    for (const [sql, params] of queries) {
      await expect(runtime.query(sql, params)).rejects.toMatchObject({
        code: '42501',
      });
    }
    await expect(
      owner.query('UPDATE accounts SET balance_paise = -1 WHERE id = $1', [id]),
    ).rejects.toMatchObject({ constraint: 'accounts_restricted_balance' });
    await expect(
      owner.query("UPDATE accounts SET currency = 'USD' WHERE id = $1", [id]),
    ).rejects.toMatchObject({ constraint: 'accounts_currency_inr' });
  });

  it('persists scoped keys and permits only one concurrent reservation per scope and key', async () => {
    const key = randomUUID();
    const reserve = (scope: string, hash: string) =>
      runtime.query(
        'INSERT INTO idempotency_keys (scope, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [scope, key, hash],
      );
    const results = await Promise.all([
      reserve('posting', 'a'.repeat(64)),
      reserve('posting', 'b'.repeat(64)),
    ]);
    expect(results.map(({ rowCount }) => rowCount).sort()).toEqual([0, 1]);
    expect((await reserve('reversal', 'c'.repeat(64))).rowCount).toBe(1);
    await expect(reserve('invalid-hash', 'bad')).rejects.toMatchObject({
      constraint: 'idempotency_sha256_hex',
    });
    expect(await prisma.idempotencyKey.count({ where: { key } })).toBe(2);
  });

  it('serializes competing debits and never overdraws a restricted account', async () => {
    const funding = await account(true);
    const spender = await account();
    const recipient = await account();
    await post([
      [funding, 'DEBIT', 100n],
      [spender, 'CREDIT', 100n],
    ]);
    const results = await Promise.allSettled(
      Array.from({ length: 2 }, () =>
        post([
          [spender, 'DEBIT', 80n],
          [recipient, 'CREDIT', 80n],
        ]),
      ),
    );
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
      reason: { constraint: 'accounts_restricted_balance' },
    });
    expect(await balance(spender)).toBe(20n);
    expect(await balance(recipient)).toBe(80n);
  });

  it('posts concurrent opposite-order transfers with matching projections and balanced journals', async () => {
    const funding = await account(true);
    const left = await account();
    const right = await account();
    await post([
      [funding, 'DEBIT', 200n],
      [left, 'CREDIT', 100n],
      [right, 'CREDIT', 100n],
    ]);
    const journalIds = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        index % 2 === 0
          ? post([
              [left, 'DEBIT', 5n],
              [right, 'CREDIT', 5n],
            ])
          : post([
              [right, 'DEBIT', 5n],
              [left, 'CREDIT', 5n],
            ]),
      ),
    );
    expect(await balance(left)).toBe(100n);
    expect(await balance(right)).toBe(100n);
    const { rows } = await runtime.query<{ net: string; status: string }>(
      `
      SELECT j.status, sum(CASE l.direction WHEN 'CREDIT' THEN l.amount_paise ELSE -l.amount_paise END)::text AS net
      FROM journal_entries j JOIN ledger_lines l ON l.journal_entry_id = j.id
      WHERE j.id = ANY($1::uuid[])
      GROUP BY j.id
    `,
      [journalIds],
    );
    expect(rows).toHaveLength(journalIds.length);
    expect(
      rows.every(({ net, status }) => net === '0' && status === 'POSTED'),
    ).toBe(true);
  });

  it('prevents posting against a stale draft snapshot at repeatable read', async () => {
    const source = await account(true);
    const target = await account();
    const journal = await draft(runtime);
    const db = await runtime.connect();
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await db.query('SELECT id FROM journal_entries WHERE id = $1', [journal]);
      await line(runtime, journal, [source, 'DEBIT', 5n]);
      await line(runtime, journal, [target, 'CREDIT', 5n]);
      await expect(finalize(db, journal)).rejects.toMatchObject({
        code: '40001',
      });
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
    await finalize(runtime, journal);
    expect(await balance(target)).toBe(5n);
  });

  it('applies the projection once when two sessions finalize the same journal', async () => {
    const source = await account(true);
    const target = await account();
    const journal = await draft(runtime);
    await line(runtime, journal, [source, 'DEBIT', 30n]);
    await line(runtime, journal, [target, 'CREDIT', 30n]);

    const outcomes = await Promise.allSettled([
      finalize(runtime, journal),
      finalize(runtime, journal),
    ]);
    expect(
      outcomes.filter(({ status }) => status === 'fulfilled'),
    ).toHaveLength(1);
    expect(outcomes.find(({ status }) => status === 'rejected')).toMatchObject({
      reason: { constraint: 'journal_immutable' },
    });
    expect(await balance(source)).toBe(-30n);
    expect(await balance(target)).toBe(30n);
  });

  it('stores reconciliation discrepancies as exact signed paise linked to their batch', async () => {
    const batchId = randomUUID();
    await owner.query(
      "INSERT INTO reconciliation_batches (id, format, source_name) VALUES ($1, 'CSV', 'statement.csv')",
      [batchId],
    );
    await owner.query(
      `INSERT INTO discrepancies (batch_id, kind, reference, statement_amount_paise, ledger_amount_paise, source_row)
        VALUES ($1, 'AMOUNT_MISMATCH', 'ref-1', -9007199254740993, -9007199254740992, 2)`,
      [batchId],
    );
    const batch = await prisma.reconciliationBatch.findUniqueOrThrow({
      where: { id: batchId },
      include: { discrepancies: true },
    });
    expect(batch).toMatchObject({
      status: 'PENDING',
      discrepancies: [
        {
          statementAmountPaise: -9_007_199_254_740_993n,
          ledgerAmountPaise: -9_007_199_254_740_992n,
        },
      ],
    });
  });
});
