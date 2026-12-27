import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import { demoStatementRows, demoUploadLimit, workspaceOf } from './demo.ts';
import {
  AuditAction,
  DiscrepancyKind,
  type PrismaClient,
} from '../generated/prisma/client.ts';
import {
  batchCsv,
  getBatchReport,
  listAuditEvents,
  listBatches,
  reconcileStatement,
} from './reconciliation.ts';
import {
  parseStatement,
  statementByteLimit,
  statementFormat,
  statementScope,
} from './statement.ts';
import {
  idempotencyKey,
  invalid,
  object,
  optionalText,
  pageLimit,
  timestampPage,
  uuid,
} from './validation.ts';

function enumFilter<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T | undefined {
  if (value === undefined) return undefined;
  const match = allowed.find((option) => option === value);
  if (!match) invalid(`Unsupported ${field} filter.`);
  return match;
}

function reportFilter(query: Record<string, unknown>) {
  return {
    kind: enumFilter(query.kind, Object.values(DiscrepancyKind), 'kind'),
    reference: optionalText(query.reference, 'reference', 120) ?? undefined,
  };
}

export function reconciliationRoutes(db: PrismaClient, demoMode = false) {
  const router = express.Router();

  router.post(
    '/reconciliation/batches',
    (req, _res, next) => {
      statementFormat(req.get('content-type'));
      next();
    },
    express.raw({
      type: () => true,
      limit: demoMode ? demoUploadLimit : statementByteLimit,
      inflate: false,
    }),
    async (req, res) => {
      const format = statementFormat(req.get('content-type'));
      const scope = statementScope(req.query, req.get('X-Source-Name'));
      const key = idempotencyKey(req.get('Idempotency-Key'));
      const rows = parseStatement(
        req.body,
        format,
        demoMode ? demoStatementRows : undefined,
      );
      const { batch, replayed } = await reconcileStatement(
        db,
        {
          ...scope,
          format,
          key,
          rows,
        },
        workspaceOf(res),
      );
      res
        .set('Idempotency-Replayed', String(replayed))
        .location(
          `/v1/reconciliation/batches/${batch.id}?accountId=${scope.accountId}`,
        )
        .status(201)
        .json(batch);
    },
  );

  router.get('/reconciliation/batches', async (req, res) => {
    const query = object(req.query, ['accountId', 'limit', 'cursor']);
    const accountId = uuid(query.accountId, 'accountId');
    const page = timestampPage(
      query.limit,
      query.cursor,
      `batches:${accountId}`,
    );
    res.json(await listBatches(db, accountId, page, workspaceOf(res)));
  });

  router.get('/reconciliation/batches/:id', async (req, res) => {
    const query = object(req.query, [
      'accountId',
      'limit',
      'cursor',
      'kind',
      'reference',
    ]);
    const accountId = uuid(query.accountId, 'accountId');
    const id = uuid(req.params.id, 'Batch ID');
    const limit = pageLimit(query.limit);
    const cursor =
      query.cursor === undefined ? undefined : uuid(query.cursor, 'cursor');
    res.json(
      await getBatchReport(
        db,
        accountId,
        id,
        {
          ...reportFilter(query),
          limit,
          cursor,
        },
        workspaceOf(res),
      ),
    );
  });

  router.get(
    '/reconciliation/batches/:id/discrepancies.csv',
    async (req, res) => {
      const query = object(req.query, ['accountId', 'kind', 'reference']);
      const accountId = uuid(query.accountId, 'accountId');
      const id = uuid(req.params.id, 'Batch ID');
      const records = await batchCsv(
        db,
        accountId,
        id,
        reportFilter(query),
        workspaceOf(res),
      );
      res.type('text/csv').attachment(`ledgerlab-discrepancies-${id}.csv`);
      await pipeline(Readable.from(records), res);
    },
  );

  router.get('/audit/events', async (req, res) => {
    const query = object(req.query, ['accountId', 'limit', 'cursor', 'action']);
    const accountId = uuid(query.accountId, 'accountId');
    const action = enumFilter(
      query.action,
      Object.values(AuditAction),
      'action',
    );
    const page = timestampPage(
      query.limit,
      query.cursor,
      `audit:${accountId}:${action ?? ''}`,
    );
    res.json(
      await listAuditEvents(db, accountId, action, page, workspaceOf(res)),
    );
  });

  return router;
}
