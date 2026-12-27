import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { createLedgerClient } from '../src/db.ts';

const ownerUrl = process.env.DATABASE_URL;
const runtimeUrl = process.env.APP_DATABASE_URL;
if (!ownerUrl || !runtimeUrl)
  throw new Error('Run npm test to provision a disposable PostgreSQL cluster');

const owner = new Pool({ connectionString: ownerUrl });
const db = createLedgerClient(runtimeUrl);
const token = 'local-integration-test-token-00000001';

interface Account {
  id: string;
  code: string;
  name: string;
  currency: 'INR';
  balancePaise: string;
  allowOverdraft: boolean;
}

interface Journal {
  id: string;
  status: 'POSTED';
  postedAt: string;
  reference: string | null;
  reversalOfId: string | null;
  lines: {
    accountId: string;
    direction: 'DEBIT' | 'CREDIT';
    amountPaise: string;
  }[];
}

interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}

async function listen(client = db, apiToken = token, maxRequests = 1_000) {
  const server = createServer(createApp({ db: client, apiToken, maxRequests }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Expected a TCP address');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

let api: Awaited<ReturnType<typeof listen>>;
beforeAll(async () => {
  api = await listen();
});
afterAll(async () => {
  await api?.close();
  await Promise.all([db.$disconnect(), owner.end()]);
});

async function request<T = ErrorBody>(
  path: string,
  { data, key, ...init }: RequestInit & { data?: unknown; key?: string } = {},
  baseUrl = api.baseUrl,
) {
  const headers = new Headers({ authorization: `Bearer ${token}` });
  if (data !== undefined) headers.set('content-type', 'application/json');
  if (key !== undefined) headers.set('idempotency-key', key);
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  const response = await fetch(baseUrl + path, {
    ...init,
    headers,
    body: data === undefined ? init.body : JSON.stringify(data),
  });
  return { response, body: (await response.json()) as T };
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
  const { response, body } = await request<Account>('/v1/accounts', {
    method: 'POST',
    data: { code, name: 'Simulation account' },
  });
  expect(response.status).toBe(201);
  return body.id;
}

function transfer<T = Journal>(
  fromAccountId: string,
  toAccountId: string,
  amountPaise: string,
  key = randomUUID() as string,
  reference?: string,
) {
  return request<T>('/v1/transfers', {
    method: 'POST',
    key,
    data: { fromAccountId, toAccountId, amountPaise, reference },
  });
}

async function balance(id: string) {
  const { body } = await request<Account>(`/v1/accounts/${id}`);
  return body.balancePaise;
}

it('creates a restricted account, reads its balance and enforces unique codes', async () => {
  const code = randomUUID();
  const { response, body } = await request<Account>('/v1/accounts', {
    method: 'POST',
    data: { code, name: '  Test account  ' },
  });
  expect(response.status).toBe(201);
  expect(response.headers.get('location')).toBe(`/v1/accounts/${body.id}`);
  expect(body).toMatchObject({
    code,
    name: 'Test account',
    currency: 'INR',
    balancePaise: '0',
    allowOverdraft: false,
  });
  expect((await request<Account>(`/v1/accounts/${body.id}`)).body).toEqual(
    body,
  );
  const duplicate = await request('/v1/accounts', {
    method: 'POST',
    data: { code, name: 'Another account' },
  });
  expect(duplicate.response.status).toBe(409);
  expect(duplicate.body.error.code).toBe('ACCOUNT_CODE_EXISTS');
  const missing = await request(`/v1/accounts/${randomUUID()}`);
  expect(missing.response.status).toBe(404);
  expect(missing.body.error.code).toBe('ACCOUNT_NOT_FOUND');
});

it('authenticates protected routes and limits requests by socket IP before auth', async () => {
  const limited = await listen(db, token, 2);
  try {
    for (const [index, authorization] of ['', 'Bearer invalid'].entries()) {
      const { response, body } = await request(
        '/v1/journals',
        {
          headers: { authorization, 'x-forwarded-for': `192.0.2.${index + 1}` },
        },
        limited.baseUrl,
      );
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('Bearer');
      expect(body.error.code).toBe('UNAUTHORIZED');
      expect(body.error.requestId).toBe(response.headers.get('x-request-id'));
    }
    const { response, body } = await request(
      '/v1/journals',
      {
        headers: { 'x-forwarded-for': '192.0.2.99' },
      },
      limited.baseUrl,
    );
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(body.error.code).toBe('RATE_LIMITED');
    expect((await fetch(limited.baseUrl + '/healthz')).status).toBe(200);
  } finally {
    await limited.close();
  }
});

it('rejects malformed bodies, invalid paise, undeclared fields, missing keys and oversized JSON', async () => {
  const invalidBody = await request('/v1/accounts', {
    method: 'POST',
    body: '{bad',
    headers: { 'content-type': 'application/json' },
  });
  expect(invalidBody.response.status).toBe(400);
  expect(invalidBody.body.error.code).toBe('INVALID_JSON');
  const wrongMedia = await request('/v1/accounts', {
    method: 'POST',
    body: 'text',
    headers: { 'content-type': 'text/plain' },
  });
  expect(wrongMedia.response.status).toBe(415);
  const oversized = await request('/v1/accounts', {
    method: 'POST',
    data: { code: 'oversized', name: 'x'.repeat(33_000) },
  });
  expect(oversized.response.status).toBe(413);
  const unauthorizedField = await request('/v1/accounts', {
    method: 'POST',
    data: { code: 'restricted', name: 'Restricted', allowOverdraft: true },
  });
  expect(unauthorizedField.response.status).toBe(400);
  const fromAccountId = randomUUID();
  const toAccountId = randomUUID();
  for (const amountPaise of [
    2,
    '0',
    '-1',
    '01',
    '1.01',
    '9223372036854775808',
  ]) {
    const { response, body } = await request('/v1/transfers', {
      method: 'POST',
      key: randomUUID(),
      data: { fromAccountId, toAccountId, amountPaise },
    });
    expect(response.status).toBe(400);
    expect(body.error.code).toBe('INVALID_INPUT');
  }
  const input = { fromAccountId, toAccountId, amountPaise: '1' };
  expect(
    (await request('/v1/transfers', { method: 'POST', data: input })).response
      .status,
  ).toBe(400);
  const missingAccount = await request('/v1/transfers', {
    method: 'POST',
    key: randomUUID(),
    data: input,
  });
  expect(missingAccount.response.status).toBe(404);
  expect(missingAccount.body.error.code).toBe('ACCOUNT_NOT_FOUND');
});

it('preserves exact large paise and replays the normalized result across servers and token rotation', async () => {
  const from = await account(true);
  const to = await account();
  const key = randomUUID();
  const amount = '9007199254740993';
  const first = await transfer(from, to, amount, key);
  expect(first.response.status).toBe(201);
  expect(first.response.headers.get('idempotency-replayed')).toBe('false');
  expect(first.body.lines.map((entry) => entry.amountPaise)).toEqual([
    amount,
    amount,
  ]);
  expect(
    (await request<Journal>(`/v1/journals/${first.body.id}`)).body,
  ).toEqual(first.body);

  const newToken = 'rotated-integration-test-token-000002';
  const client = createLedgerClient(runtimeUrl!);
  const secondServer = await listen(client, newToken);
  try {
    const second = await request<Journal>(
      '/v1/transfers',
      {
        method: 'POST',
        key,
        headers: { authorization: `Bearer ${newToken}` },
        data: {
          amountPaise: amount,
          memo: null,
          toAccountId: to.toUpperCase(),
          fromAccountId: from,
          reference: null,
        },
      },
      secondServer.baseUrl,
    );
    expect(second.response.status).toBe(201);
    expect(second.response.headers.get('idempotency-replayed')).toBe('true');
    expect(second.body).toEqual(first.body);
  } finally {
    await secondServer.close();
    await client.$disconnect();
  }
  expect(await balance(from)).toBe('-' + amount);
  expect(await balance(to)).toBe(amount);
  const conflict = await transfer<ErrorBody>(from, to, '12', key);
  expect(conflict.response.status).toBe(409);
  expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
});

it('posts a balanced multi-line journal and rolls back an unbalanced submission', async () => {
  const from = await account(true);
  const first = await account();
  const second = await account();
  const key = randomUUID();
  const lines = [
    { accountId: from, direction: 'DEBIT', amountPaise: '30' },
    { accountId: first, direction: 'CREDIT', amountPaise: '10' },
    { accountId: second, direction: 'CREDIT', amountPaise: '21' },
  ];
  const unbalanced = await request('/v1/journals', {
    method: 'POST',
    key,
    data: { lines },
  });
  expect(unbalanced.response.status).toBe(422);
  expect(unbalanced.body.error.code).toBe('UNBALANCED_JOURNAL');
  expect(await balance(first)).toBe('0');
  lines[2]!.amountPaise = '20';
  const valid = await request<Journal>('/v1/journals', {
    method: 'POST',
    key,
    data: { lines },
  });
  expect(valid.response.status).toBe(201);
  expect(valid.body.lines).toHaveLength(3);
  expect(await balance(first)).toBe('10');
  expect(await balance(second)).toBe('20');
});

it('posts exactly once during a concurrent retry storm', async () => {
  const from = await account(true);
  const to = await account();
  const key = randomUUID();
  const reference = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 24 }, () => transfer(from, to, '23', key, reference)),
  );
  expect(results.every(({ response }) => response.status === 201)).toBe(true);
  expect(new Set(results.map(({ body }) => body.id)).size).toBe(1);
  expect(
    results.filter(
      ({ response }) =>
        response.headers.get('idempotency-replayed') === 'false',
    ),
  ).toHaveLength(1);
  expect(await db.journalEntry.count({ where: { reference } })).toBe(1);
  expect(
    await db.idempotencyKey.count({
      where: {
        key,
        scope: 'operator:transfer',
        journalEntryId: results[0]!.body.id,
      },
    }),
  ).toBe(1);
  expect(await balance(from)).toBe('-23');
  expect(await balance(to)).toBe('23');
});

it('serializes competing overdrafts and lets a failed request retry after funding', async () => {
  const funding = await account(true);
  const spender = await account();
  const recipient = await account();
  expect((await transfer(funding, spender, '100')).response.status).toBe(201);
  const keys = [randomUUID(), randomUUID()];
  const results = await Promise.all(
    keys.map((key) => transfer<ErrorBody>(spender, recipient, '80', key)),
  );
  expect(results.map(({ response }) => response.status).sort()).toEqual([
    201, 422,
  ]);
  const loser = results.findIndex(({ response }) => response.status === 422);
  expect(results[loser]!.body.error.code).toBe('INSUFFICIENT_FUNDS');
  expect(await balance(spender)).toBe('20');
  expect(await balance(recipient)).toBe('80');
  expect(await db.idempotencyKey.count({ where: { key: keys[loser] } })).toBe(
    0,
  );
  expect((await transfer(funding, spender, '60')).response.status).toBe(201);
  expect(
    (await transfer(spender, recipient, '80', keys[loser])).response.status,
  ).toBe(201);
  expect(await balance(spender)).toBe('0');
  expect(await balance(recipient)).toBe('160');
});

it('posts opposing concurrent transfers with exact balances', async () => {
  const funding = await account(true);
  const left = await account();
  const right = await account();
  expect((await transfer(funding, left, '100')).response.status).toBe(201);
  expect((await transfer(funding, right, '100')).response.status).toBe(201);
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      index % 2 === 0 ? transfer(left, right, '5') : transfer(right, left, '5'),
    ),
  );
  expect(results.map(({ response }) => response.status)).toEqual(
    Array(12).fill(201),
  );
  expect(new Set(results.map(({ body }) => body.id)).size).toBe(12);
  expect(await balance(left)).toBe('100');
  expect(await balance(right)).toBe('100');
});

it('allows one simultaneous reversal, replays its key and rejects reusing it for another journal', async () => {
  const from = await account(true);
  const to = await account();
  const { body: original } = await transfer(from, to, '47');
  const path = `/v1/journals/${original.id}/reversal`;
  const keys = Array.from({ length: 8 }, () => randomUUID());
  const results = await Promise.all(
    keys.map((key) =>
      request<Journal | ErrorBody>(path, {
        method: 'POST',
        key,
        data: {},
      }),
    ),
  );
  const successes = results.flatMap(({ response, body }, index) =>
    response.status === 201 && 'id' in body
      ? [{ body, key: keys[index]! }]
      : [],
  );
  expect(successes).toHaveLength(1);
  expect(
    results.filter(
      ({ response, body }) =>
        response.status === 409 &&
        'error' in body &&
        body.error.code === 'ALREADY_REVERSED',
    ),
  ).toHaveLength(7);
  const winner = successes[0]!;
  expect(winner.body.reversalOfId).toBe(original.id);
  expect(winner.body.lines).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        accountId: from,
        direction: 'CREDIT',
        amountPaise: '47',
      }),
      expect.objectContaining({
        accountId: to,
        direction: 'DEBIT',
        amountPaise: '47',
      }),
    ]),
  );
  const replay = await request<Journal>(path, {
    method: 'POST',
    key: winner.key,
  });
  expect(replay.response.headers.get('idempotency-replayed')).toBe('true');
  expect(replay.body).toEqual(winner.body);
  const other = await request(`/v1/journals/${randomUUID()}/reversal`, {
    method: 'POST',
    key: winner.key,
  });
  expect(other.response.status).toBe(409);
  expect(other.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  expect(await balance(from)).toBe('0');
  expect(await balance(to)).toBe('0');
});

it('recovers after a database failure between finalization and idempotency outcome persistence', async () => {
  const from = await account(true);
  const to = await account();
  const key = 'integration-fault-after-finalize';
  const reference = randomUUID();
  await owner.query(`
    CREATE FUNCTION public.test_fail_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'injected failure after posting';
    END;
    $$;
    CREATE TRIGGER test_fail_outcome BEFORE UPDATE ON public.idempotency_keys
    FOR EACH ROW WHEN (OLD.scope = 'operator:transfer' AND OLD.key = 'integration-fault-after-finalize')
    EXECUTE FUNCTION public.test_fail_outcome();
  `);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const failure = await transfer<ErrorBody>(from, to, '7', key, reference);
    expect(failure.response.status).toBe(500);
    expect(failure.body.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(failure.body)).not.toContain('injected failure');
    expect(log).toHaveBeenCalledOnce();
    expect(await balance(from)).toBe('0');
    expect(await balance(to)).toBe('0');
    expect(await db.journalEntry.count({ where: { reference } })).toBe(0);
    expect(await db.idempotencyKey.count({ where: { key } })).toBe(0);
  } finally {
    log.mockRestore();
    await owner.query(
      'DROP TRIGGER test_fail_outcome ON public.idempotency_keys; DROP FUNCTION public.test_fail_outcome()',
    );
  }
  const retry = await transfer(from, to, '7', key, reference);
  expect(retry.response.status).toBe(201);
  expect(await balance(to)).toBe('7');
  expect(await db.journalEntry.count({ where: { reference } })).toBe(1);
});

it('paginates account history by timestamp and UUID, including equal timestamps', async () => {
  const source = await account(true);
  const target = await account();
  const entries = Array.from({ length: 3 }, () => randomUUID());
  const draft = randomUUID();
  await owner.query(
    'INSERT INTO journal_entries (id) SELECT unnest($1::uuid[])',
    [[...entries, draft]],
  );
  await owner.query(
    `
    INSERT INTO ledger_lines (journal_entry_id, account_id, direction, amount_paise)
    SELECT id, $2::uuid, 'DEBIT'::public."LedgerDirection", 1 FROM unnest($1::uuid[]) AS id
    UNION ALL
    SELECT id, $3::uuid, 'CREDIT'::public."LedgerDirection", 1 FROM unnest($1::uuid[]) AS id
  `,
    [entries, source, target],
  );
  await owner.query(
    "UPDATE journal_entries SET status = 'POSTED' WHERE id = ANY($1::uuid[])",
    [entries],
  );

  const path = `/v1/journals?accountId=${target}&limit=2`;
  type History = { items: Journal[]; nextCursor: string | null };
  const first = await request<History>(path);
  expect(first.response.status).toBe(200);
  expect(first.body.items).toHaveLength(2);
  expect(first.body.nextCursor).toBeTruthy();
  const second = await request<History>(
    `${path}&cursor=${first.body.nextCursor}`,
  );
  expect(second.response.status).toBe(200);
  expect(second.body.nextCursor).toBeNull();
  const records = [...first.body.items, ...second.body.items];
  expect(records.map(({ id }) => id)).toEqual(entries.sort().reverse());
  expect(new Set(records.map(({ postedAt }) => postedAt)).size).toBe(1);
  expect((await request(`/v1/journals/${draft}`)).response.status).toBe(404);
  expect(
    (await request(`/v1/journals?cursor=${first.body.nextCursor}`)).response
      .status,
  ).toBe(400);
  expect((await request('/v1/journals?limit=1e2')).response.status).toBe(400);
});
