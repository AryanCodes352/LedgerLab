import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '../generated/prisma/client.ts';
import { ApiError, finalizeError, hasPrismaCode } from './errors.ts';
import { historyCursor, type LineInput } from './validation.ts';

const accountSelect = {
  id: true,
  code: true,
  name: true,
  currency: true,
  balancePaise: true,
  allowOverdraft: true,
} satisfies Prisma.AccountSelect;

const lineSelect = {
  id: true,
  accountId: true,
  direction: true,
  amountPaise: true,
} satisfies Prisma.LedgerLineSelect;

const journalSelect = {
  id: true,
  status: true,
  postedAt: true,
  memo: true,
  reference: true,
  reversalOfId: true,
  ledgerLines: {
    orderBy: { id: 'asc' },
    select: lineSelect,
  },
} satisfies Prisma.JournalEntrySelect;

type JournalRow = Prisma.JournalEntryGetPayload<{
  select: typeof journalSelect;
}>;
type Posting =
  | {
      operation: 'journal' | 'transfer';
      memo: string | null;
      reference: string | null;
      lines: LineInput[];
    }
  | { operation: 'reversal'; originalId: string; memo: string | null };

function postedJournal({ ledgerLines, postedAt, ...entry }: JournalRow) {
  if (postedAt === null || entry.status !== 'POSTED') {
    throw new Error('Expected a posted journal.');
  }
  return { ...entry, postedAt, lines: ledgerLines };
}

export async function createAccount(
  db: PrismaClient,
  data: { code: string; name: string },
  workspaceId: string | null = null,
) {
  try {
    return await db.account.create({
      data: { ...data, workspaceId },
      select: accountSelect,
    });
  } catch (error) {
    if (hasPrismaCode(error, 'P2002')) {
      throw new ApiError(
        409,
        'ACCOUNT_CODE_EXISTS',
        'An account with this code already exists.',
      );
    }
    throw error;
  }
}

export async function getAccount(
  db: PrismaClient,
  id: string,
  workspaceId: string | null = null,
) {
  const account = await db.account.findUnique({
    where: { id, workspaceId },
    select: accountSelect,
  });
  if (!account)
    throw new ApiError(404, 'ACCOUNT_NOT_FOUND', 'Account not found.');
  return account;
}

export async function listAccounts(
  db: PrismaClient,
  limit: number,
  cursor?: string,
  workspaceId: string | null = null,
) {
  const rows = await db.account.findMany({
    where: { workspaceId, ...(cursor ? { id: { gt: cursor } } : {}) },
    orderBy: { id: 'asc' },
    take: limit + 1,
    select: accountSelect,
  });
  return {
    items: rows.slice(0, limit),
    nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
  };
}

export async function getOverview(
  db: PrismaClient,
  workspaceId: string | null = null,
) {
  const [summary] = await db.$queryRaw<
    {
      accountCount: number;
      restrictedBalancePaise: string;
      postedJournalCount: number;
    }[]
  >`
    SELECT count(*)::int AS "accountCount",
      coalesce(sum(balance_paise) FILTER (WHERE NOT allow_overdraft), 0)::text AS "restrictedBalancePaise",
      (SELECT count(*)::int FROM public.journal_entries
        WHERE status = 'POSTED' AND workspace_id IS NOT DISTINCT FROM ${workspaceId}::uuid) AS "postedJournalCount"
    FROM public.accounts WHERE workspace_id IS NOT DISTINCT FROM ${workspaceId}::uuid
  `;
  return summary;
}

export async function getJournal(
  db: PrismaClient | Prisma.TransactionClient,
  id: string,
  workspaceId: string | null = null,
) {
  const entry = await db.journalEntry.findUnique({
    where: { id, workspaceId, status: 'POSTED' },
    select: journalSelect,
  });
  if (!entry)
    throw new ApiError(404, 'JOURNAL_NOT_FOUND', 'Posted journal not found.');
  return postedJournal(entry);
}

export async function getHistory(
  db: PrismaClient,
  {
    accountId,
    limit,
    after,
  }: {
    accountId: string | null;
    limit: number;
    after: { postedAt: Date; id: string } | null;
  },
  workspaceId: string | null = null,
) {
  if (accountId) await getAccount(db, accountId, workspaceId);
  const entries = await db.journalEntry.findMany({
    where: {
      workspaceId,
      status: 'POSTED',
      ...(accountId ? { ledgerLines: { some: { accountId } } } : {}),
      ...(after
        ? {
            OR: [
              { postedAt: { lt: after.postedAt } },
              { postedAt: after.postedAt, id: { lt: after.id } },
            ],
          }
        : {}),
    },
    orderBy: [{ postedAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    select: journalSelect,
  });
  const items = entries.slice(0, limit).map(postedJournal);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      entries.length > limit && last
        ? historyCursor(last.id, last.postedAt, accountId)
        : null,
  };
}

function requestHash(input: Posting): string {
  // Fixed tuples give the same digest for reordered JSON object keys.
  const data =
    input.operation === 'reversal'
      ? [input.operation, input.originalId, input.memo]
      : [
          input.operation,
          input.memo,
          input.reference,
          input.lines.map(({ accountId, direction, amountPaise }) => [
            accountId,
            direction,
            amountPaise.toString(),
          ]),
        ];
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

async function writeJournal(
  tx: Prisma.TransactionClient,
  input: Posting,
  reservation: { scope: string; key: string },
  workspaceId: string | null,
) {
  let lines: LineInput[];
  let reversalOfId: string | null = null;
  let reference: string | null = null;
  if (input.operation === 'reversal') {
    const original = await getJournal(tx, input.originalId, workspaceId);
    reversalOfId = original.id;
    lines = original.lines.map(({ accountId, direction, amountPaise }) => ({
      accountId,
      amountPaise,
      direction: direction === 'CREDIT' ? 'DEBIT' : 'CREDIT',
    }));
  } else {
    lines = input.lines;
    reference = input.reference;
  }

  if (workspaceId) {
    const ids = [...new Set(lines.map(({ accountId }) => accountId))];
    const count = await tx.account.count({
      where: { id: { in: ids }, workspaceId },
    });
    if (count !== ids.length)
      throw new ApiError(
        404,
        'ACCOUNT_NOT_FOUND',
        'A journal account does not exist.',
      );
  }

  const net = lines.reduce(
    (total, line) =>
      total +
      (line.direction === 'CREDIT' ? line.amountPaise : -line.amountPaise),
    0n,
  );
  if (net !== 0n) {
    throw new ApiError(
      422,
      'UNBALANCED_JOURNAL',
      'Journal debits and credits must match.',
    );
  }

  let id: string;
  try {
    ({ id } = await tx.journalEntry.create({
      data: {
        workspaceId,
        memo: input.memo,
        reference,
        reversalOfId,
      },
      select: { id: true },
    }));
  } catch (error) {
    if (reversalOfId && hasPrismaCode(error, 'P2002')) {
      throw new ApiError(
        409,
        'ALREADY_REVERSED',
        'This journal already has a reversal.',
      );
    }
    throw error;
  }

  let ledgerLines: Prisma.LedgerLineGetPayload<{ select: typeof lineSelect }>[];
  try {
    ledgerLines = await tx.ledgerLine.createManyAndReturn({
      data: lines.map((line) => ({ ...line, journalEntryId: id })),
      select: lineSelect,
    });
  } catch (error) {
    if (hasPrismaCode(error, 'P2003')) {
      throw new ApiError(
        404,
        'ACCOUNT_NOT_FOUND',
        'A journal account does not exist.',
      );
    }
    throw error;
  }

  let posted: Omit<JournalRow, 'ledgerLines'> | undefined;
  try {
    // The reservation link consumes the row returned by the trigger-controlled posting.
    [posted] = await tx.$queryRaw<Omit<JournalRow, 'ledgerLines'>[]>`
      WITH posted AS (
        UPDATE public.journal_entries SET status = 'POSTED' WHERE id = ${id}::uuid
        RETURNING id, status, posted_at, memo, reference, reversal_of_id
      ),
      linked AS (
        UPDATE public.idempotency_keys AS reservation
        SET journal_entry_id = posted.id
        FROM posted
        WHERE reservation.scope = ${reservation.scope} AND reservation.key = ${reservation.key}
          AND reservation.journal_entry_id IS NULL
        RETURNING reservation.journal_entry_id
      )
      SELECT posted.id, posted.status::text AS status, posted.posted_at AS "postedAt",
        posted.memo, posted.reference, posted.reversal_of_id AS "reversalOfId"
      FROM posted JOIN linked ON linked.journal_entry_id = posted.id
    `;
  } catch (error) {
    finalizeError(error);
  }
  if (!posted)
    throw new Error('Posting did not complete its idempotency reservation.');

  // Match the UUID ordering used by journal reads, including later retries.
  ledgerLines.sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
  return postedJournal({ ...posted, ledgerLines });
}

export function postIdempotently(
  db: PrismaClient,
  key: string,
  input: Posting,
  workspaceId: string | null = null,
) {
  // The API has one operator identity. Its namespace survives token rotation and process restarts.
  const scope = `${workspaceId ?? 'operator'}:${input.operation}`;
  const hash = requestHash(input);

  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      const inserted = await tx.$executeRaw`
      INSERT INTO idempotency_keys (scope, key, request_hash)
      VALUES (${scope}, ${key}, ${hash})
      ON CONFLICT (scope, key) DO NOTHING
    `;
      const where = { scope_key: { scope, key } };
      if (inserted === 0) {
        // READ COMMITTED gives this statement a fresh snapshot after the unique-index wait.
        const previous = await tx.idempotencyKey.findUniqueOrThrow({ where });
        if (previous.requestHash !== hash) {
          throw new ApiError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'This idempotency key already belongs to a different request.',
          );
        }
        if (previous.journalEntryId === null) {
          throw new ApiError(
            503,
            'IDEMPOTENCY_INCOMPLETE',
            'The stored idempotency outcome is unavailable.',
          );
        }
        return {
          journal: await getJournal(tx, previous.journalEntryId, workspaceId),
          replayed: true,
        };
      }

      const journal = await writeJournal(
        tx,
        input,
        { scope, key },
        workspaceId,
      );
      return { journal, replayed: false };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 5_000,
      timeout: 10_000,
    },
  );
}
