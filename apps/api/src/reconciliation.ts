import { createHash } from 'node:crypto';
import {
  Prisma,
  type AuditAction,
  type DiscrepancyKind,
  type PrismaClient,
  type StatementFormat,
} from '../generated/prisma/client.ts';
import { ApiError } from './errors.ts';
import { getAccount } from './ledger.ts';
import type { StatementRow } from './statement.ts';
import { invalid, timestampCursor } from './validation.ts';

interface StatementUpload {
  accountId: string;
  from: string;
  to: string;
  sourceName: string;
  format: StatementFormat;
  key: string;
  rows: StatementRow[];
}

interface DatedPage {
  limit: number;
  after: { id: string; at: Date } | null;
}

interface ReportFilter {
  kind?: DiscrepancyKind;
  reference?: string;
}

const batchSelect = {
  id: true,
  accountId: true,
  fromDate: true,
  toDate: true,
  format: true,
  sourceName: true,
  status: true,
  createdAt: true,
  completedAt: true,
  summary: true,
} satisfies Prisma.ReconciliationBatchSelect;

const discrepancySelect = {
  id: true,
  kind: true,
  reference: true,
  statementAmountPaise: true,
  ledgerAmountPaise: true,
  ledgerOverflowPaise: true,
  sourceRow: true,
} satisfies Prisma.DiscrepancySelect;

function batchResponse({
  fromDate,
  toDate,
  ...batch
}: Prisma.ReconciliationBatchGetPayload<{ select: typeof batchSelect }>) {
  return {
    ...batch,
    from: fromDate?.toISOString().slice(0, 10) ?? null,
    to: toDate?.toISOString().slice(0, 10) ?? null,
  };
}

function discrepancyResponse({
  ledgerAmountPaise,
  ledgerOverflowPaise,
  ...row
}: Prisma.DiscrepancyGetPayload<{ select: typeof discrepancySelect }>) {
  return {
    ...row,
    ledgerAmountPaise: ledgerOverflowPaise ?? ledgerAmountPaise,
  };
}

async function compareAndPersist(
  tx: Prisma.TransactionClient,
  batchId: string,
  upload: StatementUpload,
) {
  // One SQL statement reads a consistent ledger snapshot and performs exact numeric comparisons.
  const [result] = await tx.$queryRaw<{ summary: Prisma.InputJsonObject }[]>`
    WITH statement_rows AS (
      SELECT item->>'reference' AS reference,
        (item->>'amountPaise')::bigint AS amount_paise,
        position::int AS source_row,
        count(*) OVER (PARTITION BY item->>'reference') AS ref_count
      FROM jsonb_array_elements(${JSON.stringify(upload.rows)}::jsonb)
        WITH ORDINALITY AS statement(item, position)
    ),
    ledger AS (
      SELECT coalesce(journal.reference, journal.id::text) AS reference,
        sum(CASE line.direction WHEN 'CREDIT' THEN line.amount_paise ELSE -line.amount_paise END) AS amount_paise
      FROM public.ledger_lines AS line
      JOIN public.journal_entries AS journal ON journal.id = line.journal_entry_id
      WHERE line.account_id = ${upload.accountId}::uuid AND journal.status = 'POSTED'
        AND journal.posted_at >= (${upload.from}::date::timestamp AT TIME ZONE 'UTC')
        AND journal.posted_at < (${upload.to}::date::timestamp AT TIME ZONE 'UTC')
      GROUP BY coalesce(journal.reference, journal.id::text)
    ),
    compared AS (
      SELECT coalesce(statement.reference, ledger.reference) AS reference,
        statement.amount_paise AS statement_amount,
        ledger.amount_paise AS ledger_amount,
        statement.source_row,
        CASE
          WHEN statement.reference IS NULL THEN 'MISSING_IN_STATEMENT'
          WHEN ledger.reference IS NULL THEN 'MISSING_IN_LEDGER'
          WHEN statement.amount_paise <> ledger.amount_paise THEN 'AMOUNT_MISMATCH'
        END AS kind
      FROM (SELECT * FROM statement_rows WHERE ref_count = 1) AS statement
      FULL JOIN ledger USING (reference)
      WHERE NOT EXISTS (
        SELECT 1 FROM statement_rows AS duplicate
          WHERE duplicate.ref_count > 1 AND duplicate.reference = coalesce(statement.reference, ledger.reference)
      )
    ),
    discrepancies AS (
      SELECT reference, statement_amount, ledger_amount, source_row, kind
      FROM compared WHERE kind IS NOT NULL
      UNION ALL
      SELECT statement.reference, statement.amount_paise, ledger.amount_paise, statement.source_row, 'DUPLICATE_REFERENCE'
      FROM statement_rows AS statement LEFT JOIN ledger USING (reference)
      WHERE statement.ref_count > 1
    ),
    saved AS (
      INSERT INTO public.discrepancies
        (batch_id, kind, reference, statement_amount_paise, ledger_amount_paise, ledger_overflow_paise, source_row)
      SELECT ${batchId}::uuid, kind::public."DiscrepancyKind", reference, statement_amount,
        CASE WHEN ledger_amount BETWEEN -9223372036854775808 AND 9223372036854775807
          THEN ledger_amount::bigint END,
        CASE WHEN ledger_amount NOT BETWEEN -9223372036854775808 AND 9223372036854775807
          THEN ledger_amount::text END,
        source_row
      FROM discrepancies
      RETURNING kind
    )
    SELECT jsonb_build_object(
      'statementRows', (SELECT count(*) FROM statement_rows),
      'statementReferences', (SELECT count(DISTINCT reference) FROM statement_rows),
      'ledgerReferences', (SELECT count(*) FROM ledger),
      'matchedReferences', (SELECT count(*) FROM compared WHERE kind IS NULL),
      'duplicateReferences', (SELECT count(DISTINCT reference) FROM statement_rows WHERE ref_count > 1),
      'duplicateRows', count(*) FILTER (WHERE kind = 'DUPLICATE_REFERENCE'),
      'missingInLedger', count(*) FILTER (WHERE kind = 'MISSING_IN_LEDGER'),
      'missingInStatement', count(*) FILTER (WHERE kind = 'MISSING_IN_STATEMENT'),
      'amountMismatches', count(*) FILTER (WHERE kind = 'AMOUNT_MISMATCH'),
      'totalDiscrepancies', count(*)
    ) AS summary
    FROM saved
  `;
  if (!result) throw new Error('Reconciliation did not produce a summary.');
  await tx.$executeRaw`
    UPDATE public.reconciliation_batches
      SET status = 'COMPLETED', completed_at = statement_timestamp(), summary = ${JSON.stringify(result.summary)}::jsonb
      WHERE id = ${batchId}::uuid
  `;
}

export async function reconcileStatement(
  db: PrismaClient,
  upload: StatementUpload,
  workspaceId: string | null = null,
) {
  await getAccount(db, upload.accountId, workspaceId);
  const { accountId, from, to, sourceName, format, key, rows } = upload;
  const hash = createHash('sha256')
    .update(JSON.stringify([accountId, from, to, format, sourceName, rows]))
    .digest('hex');

  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      const [created] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO public.reconciliation_batches
        (account_id, from_date, to_date, format, source_name, idempotency_key, request_hash)
      VALUES (${accountId}::uuid, ${from}::date, ${to}::date, ${format}::public."StatementFormat", ${sourceName}, ${key}, ${hash})
      ON CONFLICT (account_id, idempotency_key) DO NOTHING
      RETURNING id
    `;

      if (!created) {
        const existing = await tx.reconciliationBatch.findUniqueOrThrow({
          where: {
            accountId_idempotencyKey: { accountId, idempotencyKey: key },
          },
          select: { ...batchSelect, requestHash: true },
        });
        const { requestHash, ...batch } = existing;
        if (requestHash !== hash) {
          throw new ApiError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'This idempotency key already belongs to a different statement.',
          );
        }
        if (existing.status !== 'COMPLETED') {
          throw new ApiError(
            503,
            'IDEMPOTENCY_INCOMPLETE',
            'The stored reconciliation outcome is unavailable.',
          );
        }
        return { batch: batchResponse(batch), replayed: true };
      }

      await compareAndPersist(tx, created.id, upload);
      const batch = await tx.reconciliationBatch.findUniqueOrThrow({
        where: { id: created.id, accountId },
        select: batchSelect,
      });
      return { batch: batchResponse(batch), replayed: false };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 5_000,
      timeout: 25_000,
    },
  );
}

async function scopedBatch(
  db: PrismaClient,
  accountId: string,
  id: string,
  workspaceId: string | null,
) {
  await getAccount(db, accountId, workspaceId);
  const batch = await db.reconciliationBatch.findUnique({
    where: { id, accountId, status: 'COMPLETED' },
    select: batchSelect,
  });
  if (!batch)
    throw new ApiError(
      404,
      'BATCH_NOT_FOUND',
      'Reconciliation batch not found for this account.',
    );
  return batch;
}

export async function listBatches(
  db: PrismaClient,
  accountId: string,
  { limit, after }: DatedPage,
  workspaceId: string | null = null,
) {
  await getAccount(db, accountId, workspaceId);
  const rows = await db.reconciliationBatch.findMany({
    where: {
      accountId,
      status: 'COMPLETED',
      OR: after
        ? [
            { createdAt: { lt: after.at } },
            { createdAt: after.at, id: { lt: after.id } },
          ]
        : undefined,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: batchSelect,
    take: limit + 1,
  });
  const last = rows[limit - 1];
  return {
    items: rows.slice(0, limit).map(batchResponse),
    nextCursor:
      rows.length > limit && last
        ? timestampCursor(last.id, last.createdAt, `batches:${accountId}`)
        : null,
  };
}

export async function getBatchReport(
  db: PrismaClient,
  accountId: string,
  id: string,
  {
    limit,
    cursor,
    ...filter
  }: ReportFilter & { limit: number; cursor?: string },
  workspaceId: string | null = null,
) {
  const batch = await scopedBatch(db, accountId, id, workspaceId);
  const where = { batchId: batch.id, ...filter };
  if (
    cursor &&
    !(await db.discrepancy.findUnique({
      where: { id: cursor, ...where },
      select: { id: true },
    }))
  ) {
    invalid('The discrepancy cursor does not belong to this filtered report.');
  }
  const rows = await db.discrepancy.findMany({
    where: { ...where, id: cursor ? { gt: cursor } : undefined },
    select: discrepancySelect,
    orderBy: { id: 'asc' },
    take: limit + 1,
  });
  return {
    ...batchResponse(batch),
    discrepancies: {
      items: rows.slice(0, limit).map(discrepancyResponse),
      nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
    },
  };
}

function csvCell(value: string | bigint | number | null): string {
  return `"${String(value ?? '').replaceAll('"', '""')}"`;
}

export async function batchCsv(
  db: PrismaClient,
  accountId: string,
  id: string,
  filter: ReportFilter,
  workspaceId: string | null = null,
) {
  const batch = await scopedBatch(db, accountId, id, workspaceId);

  async function* records() {
    yield 'kind,reference,statementAmountPaise,ledgerAmountPaise,sourceRow\r\n';
    let lastId: string | undefined;
    while (true) {
      const rows = await db.discrepancy.findMany({
        where: {
          batchId: batch.id,
          ...filter,
          id: lastId ? { gt: lastId } : undefined,
        },
        select: discrepancySelect,
        orderBy: { id: 'asc' },
        take: 250,
      });
      for (const row of rows.map(discrepancyResponse)) {
        // Spreadsheet applications interpret formula-like text cells even when CSV-quoted.
        const reference = /^\s*[=+@-]/.test(row.reference)
          ? "'" + row.reference
          : row.reference;
        yield (
          [
            row.kind,
            reference,
            row.statementAmountPaise,
            row.ledgerAmountPaise,
            row.sourceRow,
          ]
            .map(csvCell)
            .join(',') + '\r\n'
        );
        lastId = row.id;
      }
      if (rows.length < 250) return;
    }
  }

  return records();
}

export async function listAuditEvents(
  db: PrismaClient,
  accountId: string,
  action: AuditAction | undefined,
  { limit, after }: DatedPage,
  workspaceId: string | null = null,
) {
  await getAccount(db, accountId, workspaceId);
  const events = await db.auditEvent.findMany({
    where: {
      accountId,
      action,
      OR: after
        ? [
            { occurredAt: { lt: after.at } },
            { occurredAt: after.at, id: { lt: after.id } },
          ]
        : undefined,
    },
    orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
  });
  const last = events[limit - 1];
  return {
    items: events.slice(0, limit),
    nextCursor:
      events.length > limit && last
        ? timestampCursor(
            last.id,
            last.occurredAt,
            `audit:${accountId}:${action ?? ''}`,
          )
        : null,
  };
}
