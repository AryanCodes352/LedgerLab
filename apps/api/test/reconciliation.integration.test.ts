import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { createLedgerClient } from '../src/db.ts';

const ownerUrl = process.env.DATABASE_URL;
const runtimeUrl = process.env.APP_DATABASE_URL;
if (!ownerUrl || !runtimeUrl)
  throw new Error('Run npm test to provision a disposable PostgreSQL cluster');

const owner = new Pool({ connectionString: ownerUrl });
const runtime = new Pool({ connectionString: runtimeUrl });
const db = createLedgerClient(runtimeUrl);
const token = 'local-reconciliation-test-token-000001';
const batches = '/v1/reconciliation/batches';

interface Discrepancy {
  id: string;
  kind: string;
  reference: string;
  statementAmountPaise: string | null;
  ledgerAmountPaise: string | null;
  sourceRow: number | null;
}

interface Batch {
  id: string;
  accountId: string;
  format: string;
  status: string;
  summary: Record<string, number>;
  discrepancies: { items: Discrepancy[]; nextCursor: string | null };
}

interface ErrorResponse {
  error: { code: string };
}

interface Journal {
  id: string;
  postedAt: string;
}

interface AuditEvent {
  id: string;
  action: string;
  accountId: string;
  actor: string | null;
  journalEntryId: string | null;
  reconciliationBatchId: string | null;
  occurredAt: string;
}

type Statement = { reference: string; amountPaise: string }[];

let server: Server;
let origin: string;
beforeAll(async () => {
  server = createServer(createApp({ db, apiToken: token, maxRequests: 1_000 }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Expected a TCP address');
  origin = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  await Promise.all([db.$disconnect(), owner.end(), runtime.end()]);
});

function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${token}`);
  return fetch(origin + path, { ...init, headers });
}

async function body<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function account(allowOverdraft = false) {
  const code = randomUUID();
  if (allowOverdraft) {
    const { rows } = await owner.query<{ id: string }>(
      'INSERT INTO accounts (code, name, allow_overdraft) VALUES ($1, $1, true) RETURNING id',
      [code],
    );
    return rows[0]!.id;
  }
  const response = await request('/v1/accounts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name: 'Reconciliation test account' }),
  });
  expect(response.status).toBe(201);
  return (await body<{ id: string }>(response)).id;
}

async function transfer(
  fromAccountId: string,
  toAccountId: string,
  amountPaise: string,
  reference: string,
) {
  const response = await request('/v1/transfers', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify({
      fromAccountId,
      toAccountId,
      amountPaise,
      reference,
    }),
  });
  expect(response.status).toBe(201);
  return body<Journal>(response);
}

function utcDate(value: string, offset = 0) {
  const day = new Date(value);
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString().slice(0, 10);
}

function dateRange(
  value = new Date().toISOString(),
  fromOffset = 0,
  toOffset = 1,
) {
  return `from=${utcDate(value, fromOffset)}&to=${utcDate(value, toOffset)}`;
}

function upload(
  accountId: string,
  data: BodyInit,
  {
    media = 'application/json',
    key = randomUUID() as string,
    source = 'statement.json',
    range = dateRange(),
  } = {},
) {
  return request(`${batches}?accountId=${accountId}&${range}`, {
    method: 'POST',
    headers: {
      'content-type': media,
      'idempotency-key': key,
      'x-source-name': source,
    },
    body: data,
  });
}

function uploadJson(
  accountId: string,
  rows: Statement,
  options?: Parameters<typeof upload>[2],
) {
  return upload(accountId, JSON.stringify(rows), options);
}

function reportPath(accountId: string, batchId: string) {
  return `${batches}/${batchId}?accountId=${accountId}`;
}

it('rejects malformed statement content, invalid dates and uploads beyond both limits', async () => {
  const target = await account();
  const invalidCases: [
    BodyInit,
    Parameters<typeof upload>[2],
    number,
    string,
  ][] = [
    ['{"bad"', {}, 400, 'INVALID_JSON'],
    ['{"reference":"a","amountPaise":"1"}', {}, 400, 'INVALID_INPUT'],
    ['[{"reference":"a","amountPaise":1}]', {}, 400, 'INVALID_INPUT'],
    ['[{"reference":"a","amountPaise":"1.2"}]', {}, 400, 'INVALID_INPUT'],
    [
      '[{"reference":"a","amountPaise":"-9223372036854775809"}]',
      {},
      400,
      'INVALID_INPUT',
    ],
    ['[{"reference":"a","amountPaise":"-0"}]', {}, 400, 'INVALID_INPUT'],
    [
      '[{"reference":"a","amountPaise":"0","currency":"USD"}]',
      {},
      400,
      'INVALID_INPUT',
    ],
    [Uint8Array.from([0xc0, 0xaf]), {}, 400, 'INVALID_INPUT'],
    ['ref,amount\na,5', { media: 'text/csv' }, 400, 'INVALID_INPUT'],
    [
      'reference,amountPaise\n"unterminated,5',
      { media: 'text/csv' },
      400,
      'INVALID_INPUT',
    ],
    [
      'reference,amountPaise\na,5,extra',
      { media: 'text/csv' },
      400,
      'INVALID_INPUT',
    ],
    [
      'reference,amountPaise\na,5',
      { media: 'text/plain' },
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    ],
    [
      '[]',
      { media: 'application/json; charset=utf-16' },
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    ],
    ['[]', { range: 'from=2028-02-30&to=2028-03-02' }, 400, 'INVALID_INPUT'],
    ['[]', { range: 'from=2028-03-01&to=2028-03-01' }, 400, 'INVALID_INPUT'],
    ['x'.repeat(512 * 1024 + 1), {}, 413, 'PAYLOAD_TOO_LARGE'],
    [
      JSON.stringify(
        Array.from({ length: 5_001 }, () => ({
          reference: 'a',
          amountPaise: '1',
        })),
      ),
      {},
      413,
      'STATEMENT_ROW_LIMIT',
    ],
  ];
  for (const [data, options, status, code] of invalidCases) {
    const response = await upload(target, data, options);
    expect(response.status).toBe(status);
    expect((await body<ErrorResponse>(response)).error.code).toBe(code);
  }
  expect(
    await db.reconciliationBatch.count({ where: { accountId: target } }),
  ).toBe(0);
});

it('reads BOM, quoted CSV, signed values and large integer paise exactly', async () => {
  const source = await account(true);
  const target = await account();
  const incoming = await transfer(
    source,
    target,
    '9007199254740993',
    'bank,"credit"',
  );
  await transfer(target, source, '2', 'debit');
  const response = await upload(
    target,
    '\uFEFFreference,amountPaise\r\n"bank,""credit""",9007199254740993\r\ndebit,-2\r\n',
    {
      media: 'text/csv; charset=utf-8',
      source: 'bank.csv',
      range: dateRange(incoming.postedAt),
    },
  );
  expect(response.status).toBe(201);
  const batch = await body<Batch>(response);
  expect(batch).toMatchObject({
    accountId: target,
    format: 'CSV',
    status: 'COMPLETED',
    summary: {
      statementRows: 2,
      ledgerReferences: 2,
      matchedReferences: 2,
      totalDiscrepancies: 0,
    },
  });
  const empty = await upload(target, 'reference,amountPaise\n', {
    media: 'text/csv',
    source: 'empty.csv',
    range: dateRange(incoming.postedAt),
  });
  expect(empty.status).toBe(201);
  expect((await body<Batch>(empty)).summary).toMatchObject({
    statementRows: 0,
    missingInStatement: 2,
  });
});

it('persists all discrepancy types with summary, account isolation, pagination, filtering and CSV export', async () => {
  const source = await account(true);
  const target = await account();
  const other = await account();
  const first = await transfer(source, target, '7', 'matched');
  await transfer(source, target, '3', 'matched');
  await transfer(source, target, '30', 'mismatch');
  await transfer(source, target, '40', 'ledger-only');
  await transfer(source, target, '50', 'duplicate');
  await transfer(source, other, '22', 'statement-only');
  const rows = [
    { reference: 'matched', amountPaise: '10' },
    { reference: 'mismatch', amountPaise: '31' },
    { reference: 'statement-only', amountPaise: '22' },
    { reference: 'duplicate', amountPaise: '50' },
    { reference: 'duplicate', amountPaise: '51' },
    { reference: '=other,cell', amountPaise: '0' },
  ];
  const response = await uploadJson(target, rows, {
    range: dateRange(first.postedAt),
  });
  expect(response.status).toBe(201);
  const batch = await body<Batch>(response);
  const path = reportPath(target, batch.id);
  expect(batch.summary).toEqual({
    statementRows: 6,
    statementReferences: 5,
    ledgerReferences: 4,
    matchedReferences: 1,
    duplicateReferences: 1,
    duplicateRows: 2,
    missingInLedger: 2,
    missingInStatement: 1,
    amountMismatches: 1,
    totalDiscrepancies: 6,
  });

  const discrepancies: Discrepancy[] = [];
  let cursor: string | null = null;
  do {
    const page = await request(
      `${path}&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
    );
    expect(page.status).toBe(200);
    const current: Batch = await body<Batch>(page);
    discrepancies.push(...current.discrepancies.items);
    cursor = current.discrepancies.nextCursor;
  } while (cursor !== null && discrepancies.length < 7);
  expect(cursor).toBeNull();
  expect(new Set(discrepancies.map(({ id }) => id)).size).toBe(6);
  expect(discrepancies).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'MISSING_IN_LEDGER',
        reference: 'statement-only',
        statementAmountPaise: '22',
        ledgerAmountPaise: null,
      }),
      expect.objectContaining({
        kind: 'MISSING_IN_STATEMENT',
        reference: 'ledger-only',
        statementAmountPaise: null,
        ledgerAmountPaise: '40',
      }),
      expect.objectContaining({
        kind: 'AMOUNT_MISMATCH',
        reference: 'mismatch',
        statementAmountPaise: '31',
        ledgerAmountPaise: '30',
      }),
      expect.objectContaining({
        kind: 'DUPLICATE_REFERENCE',
        reference: 'duplicate',
        sourceRow: 4,
      }),
      expect.objectContaining({
        kind: 'DUPLICATE_REFERENCE',
        reference: 'duplicate',
        sourceRow: 5,
      }),
    ]),
  );

  const filtered = await body<Batch>(
    await request(`${path}&kind=DUPLICATE_REFERENCE&reference=duplicate`),
  );
  expect(filtered.discrepancies.items).toHaveLength(2);
  expect(filtered.summary).toEqual(batch.summary);
  const badCursor = await request(
    `${path}&cursor=${filtered.discrepancies.items[0]!.id}&kind=MISSING_IN_LEDGER`,
  );
  expect(badCursor.status).toBe(400);
  expect((await request(reportPath(other, batch.id))).status).toBe(404);
  const csvPath = `${batches}/${batch.id}/discrepancies.csv`;
  expect((await request(`${csvPath}?accountId=${other}`)).status).toBe(404);
  const csv = await request(
    `${csvPath}?accountId=${target}&kind=MISSING_IN_LEDGER`,
  );
  expect(csv.status).toBe(200);
  expect(csv.headers.get('content-type')).toContain('text/csv');
  expect(csv.headers.get('content-disposition')).toContain('attachment');
  const lines = (await csv.text()).trimEnd().split('\r\n');
  expect(lines).toHaveLength(3);
  expect(lines).toContain('"MISSING_IN_LEDGER","\'=other,cell","0","","6"');
});

it('matches a reversal as a separate signed movement and excludes postings outside the UTC range', async () => {
  const source = await account(true);
  const target = await account();
  const original = await transfer(source, target, '25', 'original');
  const response = await request(`/v1/journals/${original.id}/reversal`, {
    method: 'POST',
    headers: { 'idempotency-key': randomUUID() },
  });
  expect(response.status).toBe(201);
  const reversal = await body<Journal>(response);
  const statement = [
    { reference: 'original', amountPaise: '25' },
    { reference: reversal.id, amountPaise: '-25' },
  ];
  const included = await uploadJson(target, statement, {
    range: dateRange(original.postedAt),
  });
  expect((await body<Batch>(included)).summary).toMatchObject({
    matchedReferences: 2,
    totalDiscrepancies: 0,
  });
  const excluded = await uploadJson(target, statement, {
    range: dateRange(original.postedAt, -1, 0),
  });
  expect((await body<Batch>(excluded)).summary).toMatchObject({
    ledgerReferences: 0,
    missingInLedger: 2,
  });

  const events = await request(
    `/v1/audit/events?accountId=${target}&action=JOURNAL_REVERSED`,
  );
  expect((await body<{ items: AuditEvent[] }>(events)).items).toEqual([
    expect.objectContaining({
      accountId: target,
      journalEntryId: reversal.id,
      actor: 'ledgerlab_runtime',
    }),
  ]);
});

it('preserves exact aggregate reconciliation totals above the stored bigint balance range', async () => {
  const firstSource = await account(true);
  const secondSource = await account(true);
  const target = await account();
  const sink = await account();
  const maximum = '9223372036854775807';
  const first = await transfer(firstSource, target, maximum, 'credits');
  await transfer(target, sink, maximum, 'withdrawal');
  await transfer(secondSource, target, maximum, 'credits');
  const result = await uploadJson(
    target,
    [
      { reference: 'credits', amountPaise: maximum },
      { reference: 'withdrawal', amountPaise: '-' + maximum },
    ],
    { range: dateRange(first.postedAt) },
  );
  expect(result.status).toBe(201);
  const batch = await body<Batch>(result);
  const report = await body<Batch>(await request(reportPath(target, batch.id)));
  expect(report.discrepancies.items).toEqual([
    expect.objectContaining({
      kind: 'AMOUNT_MISMATCH',
      reference: 'credits',
      ledgerAmountPaise: '18446744073709551614',
      statementAmountPaise: maximum,
    }),
  ]);
});

it('coalesces concurrent duplicate uploads, detects key conflicts and scopes keys to accounts', async () => {
  const target = await account();
  const other = await account();
  const source = await account(true);
  const key = randomUUID();
  const range = dateRange();
  const data = [{ reference: 'ref', amountPaise: '5' }];
  const responses = await Promise.all(
    Array.from({ length: 14 }, () => uploadJson(target, data, { key, range })),
  );
  expect(responses.every((response) => response.status === 201)).toBe(true);
  expect(
    responses.filter(
      (response) => response.headers.get('idempotency-replayed') === 'false',
    ),
  ).toHaveLength(1);
  const results = await Promise.all(
    responses.map((response) => body<Batch>(response)),
  );
  const batch = results[0]!;
  expect(results.every(({ id }) => id === batch.id)).toBe(true);
  expect(await db.discrepancy.count({ where: { batchId: batch.id } })).toBe(1);
  expect(
    await db.auditEvent.count({ where: { reconciliationBatchId: batch.id } }),
  ).toBe(1);

  await transfer(source, target, '5', 'ref');
  const replay = await upload(
    target,
    '[{ "amountPaise": "5", "reference": " ref " }]',
    { key, range },
  );
  expect(replay.headers.get('idempotency-replayed')).toBe('true');
  expect((await body<Batch>(replay)).summary).toEqual(batch.summary);
  const conflict = await uploadJson(target, [], { key, range });
  expect(conflict.status).toBe(409);
  expect((await body<ErrorResponse>(conflict)).error.code).toBe(
    'IDEMPOTENCY_CONFLICT',
  );
  const isolated = await uploadJson(other, data, { key, range });
  expect(isolated.status).toBe(201);
  expect((await body<Batch>(isolated)).id).not.toBe(batch.id);

  const fresh = await uploadJson(target, data, { range });
  expect((await body<Batch>(fresh)).summary.matchedReferences).toBe(1);
  const listPath = `${batches}?accountId=${target}&limit=1`;
  const list = await body<{ items: Batch[]; nextCursor: string }>(
    await request(listPath),
  );
  expect(list.items).toHaveLength(1);
  expect(list.nextCursor).toBeTruthy();
  const secondPage = await body<{ items: Batch[]; nextCursor: null }>(
    await request(`${listPath}&cursor=${list.nextCursor}`),
  );
  expect(secondPage.items.map(({ id }) => id)).toEqual([batch.id]);
  expect(secondPage.nextCursor).toBeNull();
});

it('rolls back batch, discrepancy and audit writes if database completion fails, then retries', async () => {
  const target = await account();
  const key = 'integration-audit-completion-fault';
  const range = dateRange();
  await owner.query(`
    CREATE FUNCTION public.test_fail_reconciliation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'injected completion failure';
    END;
    $$;
    CREATE TRIGGER zz_test_fail_reconciliation AFTER UPDATE ON public.reconciliation_batches
    FOR EACH ROW WHEN (NEW.idempotency_key = 'integration-audit-completion-fault')
    EXECUTE FUNCTION public.test_fail_reconciliation();
  `);
  const logging = vi.spyOn(console, 'error').mockImplementation(() => {});
  const statement = [{ reference: 'rollback-test', amountPaise: '1' }];
  try {
    const failed = await uploadJson(target, statement, { key, range });
    expect(failed.status).toBe(500);
    expect(
      await db.reconciliationBatch.count({ where: { accountId: target } }),
    ).toBe(0);
    expect(
      await db.discrepancy.count({ where: { reference: 'rollback-test' } }),
    ).toBe(0);
    expect(
      await db.auditEvent.count({
        where: { accountId: target, action: 'RECONCILIATION_COMPLETED' },
      }),
    ).toBe(0);
  } finally {
    logging.mockRestore();
    await owner.query(
      'DROP TRIGGER zz_test_fail_reconciliation ON public.reconciliation_batches; DROP FUNCTION public.test_fail_reconciliation()',
    );
  }
  const retry = await uploadJson(target, statement, { key, range });
  expect(retry.status).toBe(201);
  expect(retry.headers.get('idempotency-replayed')).toBe('false');
  expect(
    await db.auditEvent.count({
      where: { accountId: target, action: 'RECONCILIATION_COMPLETED' },
    }),
  ).toBe(1);
});

it('exposes account-scoped audit pagination and enforces immutability and least privilege in SQL', async () => {
  const target = await account();
  const another = await account();
  const uploadResponse = await uploadJson(target, [
    { reference: 'unmatched', amountPaise: '1' },
  ]);
  expect(uploadResponse.status).toBe(201);
  const batch = await body<Batch>(uploadResponse);
  const path = `/v1/audit/events?accountId=${target}&limit=1`;
  type Page = { items: AuditEvent[]; nextCursor: string | null };
  const first = await body<Page>(await request(path));
  expect(first.items).toEqual([
    expect.objectContaining({
      action: 'RECONCILIATION_COMPLETED',
      accountId: target,
      reconciliationBatchId: batch.id,
    }),
  ]);
  expect(first.nextCursor).toBeTruthy();
  const second = await body<Page>(
    await request(`${path}&cursor=${first.nextCursor}`),
  );
  expect(second.items).toEqual([
    expect.objectContaining({ action: 'ACCOUNT_CREATED', accountId: target }),
  ]);
  expect(second.nextCursor).toBeNull();
  expect(
    (
      await request(
        `/v1/audit/events?accountId=${another}&cursor=${first.nextCursor}`,
      )
    ).status,
  ).toBe(400);

  const event = first.items[0]!;
  const queries = [
    'UPDATE audit_events SET actor = NULL WHERE id = $1',
    'DELETE FROM audit_events WHERE id = $1',
  ];
  for (const query of queries) {
    await expect(owner.query(query, [event.id])).rejects.toMatchObject({
      constraint: 'audit_events_immutable',
    });
  }
  await expect(owner.query('TRUNCATE audit_events')).rejects.toMatchObject({
    constraint: 'audit_events_immutable',
  });
  await expect(
    runtime.query(
      "INSERT INTO audit_events (account_id, action, occurred_at) VALUES ($1, 'ACCOUNT_CREATED', now())",
      [target],
    ),
  ).rejects.toMatchObject({ code: '42501' });
  await expect(
    owner.query(
      "UPDATE reconciliation_batches SET summary = '{}' WHERE id = $1",
      [batch.id],
    ),
  ).rejects.toMatchObject({ constraint: 'reconciliation_batch_immutable' });
  await expect(
    owner.query(
      "INSERT INTO discrepancies (batch_id, kind, reference) VALUES ($1, 'MISSING_IN_LEDGER', 'later')",
      [batch.id],
    ),
  ).rejects.toMatchObject({ constraint: 'reconciliation_report_immutable' });
  await expect(
    owner.query('TRUNCATE reconciliation_batches, discrepancies'),
  ).rejects.toMatchObject({ constraint: 'reconciliation_batch_immutable' });
});
