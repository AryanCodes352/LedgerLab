import pg from 'pg';

const ownerUrl = process.env.DATABASE_URL;
const apiOrigin = new URL(
  process.env.LEDGERLAB_API_URL ?? 'http://127.0.0.1:3001',
);
const token = process.env.LEDGERLAB_API_TOKEN;
if (
  !ownerUrl ||
  !token ||
  new URL(ownerUrl).hostname !== '127.0.0.1' ||
  apiOrigin.hostname !== '127.0.0.1'
) {
  throw new Error(
    'Demo data requires the local PostgreSQL owner URL and the local ledger API token.',
  );
}

async function api(path, data, key) {
  const response = await fetch(new URL(`/v1${path}`, apiOrigin), {
    method: data ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(data ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(
      `Ledger API returned ${response.status}: ${result.error?.message ?? 'request failed'}`,
    );
  }
  return result;
}

const owner = new pg.Client({ connectionString: ownerUrl });
let funding;
try {
  await owner.connect();
  await owner.query(`
    INSERT INTO public.accounts (code, name, allow_overdraft)
    VALUES ('LAB_FUNDING', 'Simulation funding', true)
    ON CONFLICT (workspace_id, code) DO NOTHING
  `);
  const result = await owner.query(
    "SELECT id, name, allow_overdraft FROM public.accounts WHERE workspace_id IS NULL AND code = 'LAB_FUNDING'",
  );
  funding = result.rows[0];
  if (!funding?.allow_overdraft || funding.name !== 'Simulation funding') {
    throw new Error(
      'The LAB_FUNDING account code already belongs to a different account.',
    );
  }
} finally {
  await owner.end();
}

const existing = new Map();
let cursor;
do {
  const params = new URLSearchParams({ limit: '100' });
  if (cursor) params.set('cursor', cursor);
  const page = await api(`/accounts?${params}`);
  for (const account of page.items) existing.set(account.code, account);
  cursor = page.nextCursor;
} while (cursor);

const targets = [
  {
    code: 'LAB_RESERVE',
    name: 'Operating reserve',
    amountPaise: '24275000',
    reference: 'LAB-FUND-RESERVE',
  },
  {
    code: 'LAB_SETTLEMENT',
    name: 'Settlement account',
    amountPaise: '14480000',
    reference: 'LAB-FUND-SETTLEMENT',
  },
  {
    code: 'LAB_VENDOR',
    name: 'Vendor clearing',
    amountPaise: '7815000',
    reference: 'LAB-FUND-VENDOR',
  },
];
for (const target of targets) {
  const account =
    existing.get(target.code) ??
    (await api('/accounts', { code: target.code, name: target.name }));
  if (account.name !== target.name || account.allowOverdraft) {
    throw new Error(
      `The ${target.code} account code already belongs to a different account.`,
    );
  }
  target.id = account.id;
}
for (const target of targets) {
  await api(
    '/transfers',
    {
      fromAccountId: funding.id,
      toAccountId: target.id,
      amountPaise: target.amountPaise,
      reference: target.reference,
      memo: 'Local simulation funding',
    },
    `dashboard-demo:${target.code}`,
  );
}
await api(
  '/transfers',
  {
    fromAccountId: targets[0].id,
    toAccountId: targets[2].id,
    amountPaise: '1255000',
    reference: 'LAB-VENDOR-ALLOCATION',
    memo: 'Allocate simulated vendor funds',
  },
  'dashboard-demo:vendor-allocation',
);
console.log('Simulated demo balances and journals are ready.');
