import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import express, {
  type ErrorRequestHandler,
  type RequestHandler,
} from 'express';
import type { PrismaClient } from '../generated/prisma/client.ts';
import { admitDemo, demoProvisionRoute, workspaceOf } from './demo.ts';
import { ApiError, httpError } from './errors.ts';
import { reconciliationRoutes } from './reconciliation-routes.ts';
import {
  createAccount,
  getAccount,
  getHistory,
  getJournal,
  getOverview,
  listAccounts,
  postIdempotently,
} from './ledger.ts';
import {
  accountInput,
  historyInput,
  idempotencyKey,
  object,
  pageLimit,
  journalInput,
  reversalInput,
  transferInput,
  uuid,
} from './validation.ts';

const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;
const maxTrackedAddresses = 4_096;

function rateLimiter(max: number, windowMs: number): RequestHandler {
  const hits = new Map<string, number>();
  let resetsAt = Date.now() + windowMs;

  return (req, res, next) => {
    const now = Date.now();
    if (now >= resetsAt) {
      hits.clear();
      resetsAt = now + windowMs;
    }
    const address = req.ip ?? 'unknown';
    const hitCount = hits.get(address);
    if (
      (hitCount ?? 0) >= max ||
      (hitCount === undefined && hits.size >= maxTrackedAddresses)
    ) {
      res.set(
        'Retry-After',
        String(Math.max(1, Math.ceil((resetsAt - now) / 1_000))),
      );
      throw new ApiError(429, 'RATE_LIMITED', 'Request limit exceeded.');
    }
    hits.set(address, (hitCount ?? 0) + 1);
    next();
  };
}

function authenticate(apiToken: string): RequestHandler {
  if (!tokenPattern.test(apiToken)) {
    throw new Error(
      'LEDGERLAB_API_TOKEN must contain 32–128 URL-safe letters, digits, underscores or hyphens.',
    );
  }
  const expected = createHash('sha256').update(apiToken).digest();
  return (req, res, next) => {
    const provided = /^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(
      req.get('authorization') ?? '',
    )?.[1];
    if (
      !provided ||
      !timingSafeEqual(createHash('sha256').update(provided).digest(), expected)
    ) {
      res.set('WWW-Authenticate', 'Bearer realm="LedgerLab"');
      throw new ApiError(
        401,
        'UNAUTHORIZED',
        'A valid bearer token is required.',
      );
    }
    next();
  };
}

export function createApp({
  db,
  apiToken,
  maxRequests = 120,
  rateWindowMs = 60_000,
  demoMode = false,
  requireHttps = false,
}: {
  db: PrismaClient;
  apiToken: string;
  maxRequests?: number;
  rateWindowMs?: number;
  demoMode?: boolean;
  requireHttps?: boolean;
}) {
  const app = express();
  app.disable('x-powered-by');
  if (requireHttps) app.set('trust proxy', 1);
  app.set('json replacer', (_key: string, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  );

  app.use((_req, res, next) => {
    const requestId = randomUUID();
    res.set('X-Request-Id', requestId);
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    if (requireHttps) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));

  const router = express.Router();
  router.use((req, _res, next) => {
    if (requireHttps && !req.secure) {
      throw new ApiError(400, 'HTTPS_REQUIRED', 'Use the HTTPS API endpoint.');
    }
    if (demoMode && (req.get('origin') || req.method === 'OPTIONS')) {
      throw new ApiError(
        403,
        'GATEWAY_REQUIRED',
        'Use the LedgerLab dashboard gateway.',
      );
    }
    next();
  });
  router.use(rateLimiter(maxRequests, rateWindowMs), authenticate(apiToken));
  if (demoMode) {
    router.use(demoProvisionRoute(db));
    router.use(admitDemo(db));
  }
  router.use(reconciliationRoutes(db, demoMode));
  router.use((req, _res, next) => {
    if (
      req.method === 'POST' &&
      req.get('content-length') !== '0' &&
      req.is('application/json') === false
    ) {
      throw new ApiError(
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        'Use Content-Type: application/json.',
      );
    }
    next();
  });
  router.use(
    express.json({ limit: demoMode ? '8kb' : '32kb', inflate: false }),
  );

  router.post('/accounts', async (req, res) => {
    const account = await createAccount(
      db,
      accountInput(req.body),
      workspaceOf(res),
    );
    res.location(`/v1/accounts/${account.id}`).status(201).json(account);
  });

  router.get('/overview', async (_req, res) => {
    res.json(await getOverview(db, workspaceOf(res)));
  });

  router.get('/accounts', async (req, res) => {
    const query = object(req.query, ['limit', 'cursor']);
    const cursor =
      query.cursor === undefined ? undefined : uuid(query.cursor, 'cursor');
    res.json(
      await listAccounts(db, pageLimit(query.limit), cursor, workspaceOf(res)),
    );
  });

  router.get('/accounts/:id', async (req, res) => {
    res.json(
      await getAccount(db, uuid(req.params.id, 'Account ID'), workspaceOf(res)),
    );
  });

  function postingRoute(
    operation: 'journal' | 'transfer' | 'reversal',
  ): RequestHandler {
    return async (req, res) => {
      const key = idempotencyKey(req.get('Idempotency-Key'));
      const input =
        operation === 'reversal'
          ? {
              operation,
              originalId: uuid(req.params.id, 'Journal ID'),
              ...reversalInput(req.body),
            }
          : {
              operation,
              ...(operation === 'transfer'
                ? transferInput(req.body)
                : journalInput(req.body)),
            };
      const { journal, replayed } = await postIdempotently(
        db,
        key,
        input,
        workspaceOf(res),
      );
      res.set('Idempotency-Replayed', String(replayed));
      res.location(`/v1/journals/${journal.id}`).status(201).json(journal);
    };
  }

  if (!demoMode) router.post('/journals', postingRoute('journal'));
  router.post('/transfers', postingRoute('transfer'));
  router.post('/journals/:id/reversal', postingRoute('reversal'));

  router.get('/journals', async (req, res) => {
    res.json(await getHistory(db, historyInput(req.query), workspaceOf(res)));
  });

  router.get('/journals/:id', async (req, res) => {
    res.json(
      await getJournal(db, uuid(req.params.id, 'Journal ID'), workspaceOf(res)),
    );
  });

  app.use('/v1', router);
  app.use(() => {
    throw new ApiError(404, 'ROUTE_NOT_FOUND', 'Route not found.');
  });

  const handleError: ErrorRequestHandler = (
    error: unknown,
    _req,
    res,
    next,
  ) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const response = httpError(error);
    const requestId = res.get('X-Request-Id');
    if (response.status === 500) {
      console.error(
        JSON.stringify({
          event: 'request_failed',
          requestId,
          errorType: error instanceof Error ? error.name : 'UnknownError',
        }),
      );
    }
    res.status(response.status).json({
      error: { code: response.code, message: response.message, requestId },
    });
  };
  app.use(handleError);
  return app;
}
