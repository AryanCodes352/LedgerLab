import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { createLedgerClient, verifyDatabaseTransport } from '../src/db.ts';
import { runtimePolicy } from '../src/runtime-policy.ts';

const owner = new Pool({ connectionString: process.env.DATABASE_URL });
const runtime = new Pool({ connectionString: process.env.APP_DATABASE_URL });
const db = createLedgerClient(process.env.APP_DATABASE_URL!);
const apiToken = 'demo-isolation-test-token-0000000001';
let server: Server;
let origin: string;

beforeAll(async () => {
  server = createServer(
    createApp({ db, apiToken, demoMode: true, requireHttps: true }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Expected a TCP address.');
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (server)
    await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.all([owner.end(), runtime.end(), db.$disconnect()]);
});

interface Account {
  id: string;
  code: string;
}

function request(
  path: string,
  workspace?: string,
  data?: unknown,
  additional?: Record<string, string>,
) {
  return fetch(`${origin}/v1${path}`, {
    method: data === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'X-Forwarded-Proto': 'https',
      ...(workspace ? { 'X-LedgerLab-Workspace': workspace } : {}),
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...additional,
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
}

async function workspace() {
  const response = await request('/demo/workspaces', undefined, {});
  expect(response.status).toBe(201);
  const { id, expiresAt } = (await response.json()) as {
    id: string;
    expiresAt: string;
  };
  expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(3_500_000);
  expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(3_600_000);
  const accounts = await request('/accounts', id);
  expect(accounts.status).toBe(200);
  return { id, items: ((await accounts.json()) as { items: Account[] }).items };
}

it('requires HTTPS, a gateway bearer and an active workspace, and denies browser origins', async () => {
  await expect(runtimePolicy(db)).resolves.toEqual({
    restricted: true,
  });
  await expect(
    verifyDatabaseTransport(process.env.APP_DATABASE_URL!),
  ).rejects.toThrow('Hosted database requires a verified TLS connection.');
  expect(
    (
      await request('/accounts', undefined, undefined, {
        'X-Forwarded-Proto': 'http',
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await request('/accounts', undefined, undefined, {
        Origin: 'https://example.invalid',
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await request('/accounts', undefined, undefined, {
        Authorization: 'Bearer wrong',
      })
    ).status,
  ).toBe(401);
  expect((await request('/accounts')).status).toBe(403);
  // Render readiness can remain local HTTP without exposing the API routes.
  expect((await fetch(`${origin}/healthz`)).status).toBe(200);
});

it('isolates accounts, postings, reconciliations, exports and audit data between guests', async () => {
  const first = await workspace();
  const second = await workspace();
  expect(first.items).toHaveLength(3);
  expect(second.items.map(({ id }) => id)).not.toContain(first.items[0]!.id);
  const source = first.items.find(({ code }) => code === 'DEMO_FUND')!;
  const destination = second.items.find(({ code }) => code === 'DEMO_RESERVE')!;
  expect((await request(`/accounts/${source.id}`, second.id)).status).toBe(404);
  expect(
    (await request(`/audit/events?accountId=${source.id}`, second.id)).status,
  ).toBe(404);
  expect(
    (
      await request(
        '/transfers',
        first.id,
        {
          fromAccountId: source.id,
          toAccountId: destination.id,
          amountPaise: '1',
        },
        { 'Idempotency-Key': 'cross-workspace' },
      )
    ).status,
  ).toBe(404);

  const journalResponse = await request('/journals', first.id);
  const { items: journals } = (await journalResponse.json()) as {
    items: { id: string }[];
  };
  expect(journals).toHaveLength(1);
  const opening = journals[0]!.id;
  expect((await request(`/journals/${opening}`, second.id)).status).toBe(404);
  expect(
    (
      await request(
        `/journals/${opening}/reversal`,
        second.id,
        {},
        {
          'Idempotency-Key': 'foreign-reversal',
        },
      )
    ).status,
  ).toBe(404);

  const date = new Date();
  const from = date.toISOString().slice(0, 10);
  date.setUTCDate(date.getUTCDate() + 1);
  const to = date.toISOString().slice(0, 10);
  const path = `/reconciliation/batches?accountId=${source.id}&from=${from}&to=${to}`;
  const headers = {
    'X-Source-Name': 'demo.json',
    'Idempotency-Key': 'statement',
  };
  const created = await request(path, first.id, [], headers);
  expect(created.status).toBe(201);
  const { id: batch } = (await created.json()) as { id: string };
  expect((await request(path, second.id, [], headers)).status).toBe(404);
  expect(
    (
      await request(
        `/reconciliation/batches/${batch}?accountId=${source.id}`,
        second.id,
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await request(
        `/reconciliation/batches/${batch}/discrepancies.csv?accountId=${source.id}`,
        second.id,
      )
    ).status,
  ).toBe(404);

  const draft = await runtime.query<{ id: string }>(
    'INSERT INTO journal_entries (workspace_id) VALUES ($1) RETURNING id',
    [first.id],
  );
  await expect(
    runtime.query(
      "INSERT INTO ledger_lines (journal_entry_id, account_id, direction, amount_paise) VALUES ($1, $2, 'DEBIT', 1)",
      [draft.rows[0]!.id, destination.id],
    ),
  ).rejects.toMatchObject({ constraint: 'ledger_line_workspace_matches' });
  await owner.query('DELETE FROM journal_entries WHERE id = $1', [
    draft.rows[0]!.id,
  ]);
  await expect(
    runtime.query('UPDATE accounts SET allow_overdraft = true WHERE id = $1', [
      destination.id,
    ]),
  ).rejects.toMatchObject({ code: '42501' });
});

it('enforces write quota under concurrency and preserves old immutable rows on reset', async () => {
  const original = await workspace();
  await owner.query(
    'UPDATE demo_workspaces SET write_requests = 47 WHERE id = $1',
    [original.id],
  );
  const results = await Promise.all([
    request('/accounts', original.id, {
      name: 'Final allowed account 1',
      code: 'LAST_1',
    }),
    request('/accounts', original.id, {
      name: 'Final allowed account 2',
      code: 'LAST_2',
    }),
  ]);
  expect(results.map((response) => response.status).sort()).toEqual([201, 429]);
  const resets = await Promise.all([
    request('/demo/workspaces', undefined, { previousId: original.id }),
    request('/demo/workspaces', undefined, { previousId: original.id }),
  ]);
  expect(resets.map((response) => response.status).sort()).toEqual([201, 410]);
  const { id: fresh } = (await resets
    .find((response) => response.status === 201)!
    .json()) as { id: string };
  expect(fresh).not.toBe(original.id);
  expect((await request('/accounts', original.id)).status).toBe(410);
  expect(
    (await request(`/accounts/${original.items[0]!.id}`, fresh)).status,
  ).toBe(404);
  expect(await db.account.count({ where: { workspaceId: original.id } })).toBe(
    4,
  );
  expect(
    await db.journalEntry.count({
      where: { workspaceId: original.id, status: 'POSTED' },
    }),
  ).toBe(1);
  expect(await db.account.count({ where: { workspaceId: fresh } })).toBe(3);
});
