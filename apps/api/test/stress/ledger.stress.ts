import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { Client, Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import { createLedgerClient } from '../../src/db.ts';
import {
  deadlocks,
  environment,
  postingProfile,
  sampleLocks,
} from './performance-probes.ts';

const ownerUrl = process.env.DATABASE_URL;
const runtimeUrl = process.env.APP_DATABASE_URL;
const reportPath = process.env.LEDGERLAB_STRESS_REPORT;
const postgresLog = process.env.LEDGERLAB_STRESS_PG_LOG;
if (!ownerUrl || !runtimeUrl || !reportPath || !postgresLog) {
  throw new Error(
    'Use npm run test:stress to create a disposable local PostgreSQL cluster.',
  );
}
for (const connection of [ownerUrl, runtimeUrl]) {
  if (new URL(connection).hostname !== '127.0.0.1') {
    throw new Error(
      'The stress test requires the loopback PostgreSQL cluster.',
    );
  }
}

const applicationName = 'ledgerlab-stress-api';
const taggedUrl = new URL(runtimeUrl);
taggedUrl.searchParams.set('application_name', applicationName);
const token = 'ledgerlab-local-perf-suite-00000000001';
const concurrencyLevels = [1, 4, 12, 24];
const coldAccounts = 10_000;
const normalTransfers = 2_470;
const casesPerTier = 10;
const expectedPerTier = normalTransfers + 3 * casesPerTier;

type Kind =
  'transfer' | 'storm' | 'reversal' | 'overdraft' | 'fault' | 'recovery';

interface Attempt {
  kind: Kind;
  group: string;
  key: string;
  path: string;
  body?: Record<string, string>;
}

interface Outcome {
  kind: Kind;
  group: string;
  status: number;
  code?: string;
  journalId?: string;
  replayed: boolean;
  latencyMs: number;
}

function transfer(
  kind: Kind,
  key: string,
  fromAccountId: string,
  toAccountId: string,
  amountPaise = '1',
): Attempt {
  return {
    kind,
    group: key,
    key,
    path: '/v1/transfers',
    body: { fromAccountId, toAccountId, amountPaise, reference: key },
  };
}

async function send(origin: string, attempt: Attempt): Promise<Outcome> {
  const started = performance.now();
  const base = { kind: attempt.kind, group: attempt.group };
  try {
    const response = await fetch(origin + attempt.path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': attempt.key,
        'content-type': 'application/json',
      },
      body: JSON.stringify(attempt.body ?? {}),
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await response.json()) as {
      id?: string;
      error?: { code: string };
    };
    return {
      ...base,
      status: response.status,
      journalId: json.id,
      code: json.error?.code,
      replayed: response.headers.get('idempotency-replayed') === 'true',
      latencyMs: performance.now() - started,
    };
  } catch (error) {
    return {
      ...base,
      status: 0,
      code: error instanceof Error ? error.name : 'TransportError',
      replayed: false,
      latencyMs: performance.now() - started,
    };
  }
}

async function runWorkers(
  origin: string,
  attempts: Attempt[],
  concurrency: number,
) {
  let next = 0;
  const outcomes: Outcome[] = [];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < attempts.length) {
        const attempt = attempts[next++]!;
        outcomes.push(await send(origin, attempt));
      }
    }),
  );
  return outcomes;
}

async function fixtureAccount(
  owner: Pool,
  code: string,
  allowOverdraft = false,
) {
  const { rows } = await owner.query<{ id: string }>(
    `
    INSERT INTO public.accounts (code, name, allow_overdraft)
    VALUES ($1, $1, $2) RETURNING id
  `,
    [code, allowOverdraft],
  );
  return rows[0]!.id;
}

async function fixtures(owner: Pool, origin: string, prefix: string) {
  const funding = await fixtureAccount(
    owner,
    `fixture-${prefix}-funding`,
    true,
  );
  const empty = await fixtureAccount(owner, `fixture-${prefix}-empty`);
  const accounts: string[] = [];
  for (let index = 0; index < 8; index++) {
    const id = await fixtureAccount(
      owner,
      `fixture-${prefix}-account-${index}`,
    );
    const funded = await send(
      origin,
      transfer(
        'transfer',
        `fixture-${prefix}-fund-${index}`,
        funding,
        id,
        '100000',
      ),
    );
    expect(funded.status).toBe(201);
    accounts.push(id);
  }
  const originals: string[] = [];
  for (let index = 0; index < casesPerTier; index++) {
    const posted = await send(
      origin,
      transfer(
        'transfer',
        `fixture-${prefix}-original-${index}`,
        accounts[6]!,
        accounts[7]!,
        '7',
      ),
    );
    expect(posted.status).toBe(201);
    originals.push(posted.journalId!);
  }
  return { empty, accounts, originals };
}

function workload(
  prefix: string,
  { empty, accounts, originals }: Awaited<ReturnType<typeof fixtures>>,
) {
  const initial: Attempt[] = [];
  const recovery: Attempt[] = [];
  const refs: string[] = [];
  for (let index = 0; index < normalTransfers; index++) {
    if (index % (normalTransfers / casesPerTier) === 0) {
      const group = index / (normalTransfers / casesPerTier);
      const stormKey = `${prefix}-storm-${group}`;
      const storm = transfer('storm', stormKey, accounts[0]!, accounts[1]!);
      initial.push(...Array.from({ length: 8 }, () => storm));
      refs.push(stormKey);

      initial.push(
        ...Array.from({ length: 4 }, (_, contender): Attempt => ({
          kind: 'reversal',
          group: `${prefix}-reversal-${group}`,
          key: `${prefix}-reversal-${group}-${contender}`,
          path: `/v1/journals/${originals[group]!}/reversal`,
        })),
      );

      for (let attempt = 0; attempt < 2; attempt++) {
        initial.push(
          transfer(
            'overdraft',
            `${prefix}-overdraft-${group}-${attempt}`,
            empty,
            accounts[1]!,
          ),
        );
      }
      const faultKey = `${prefix}-fault-${group}`;
      const fault = transfer('fault', faultKey, accounts[0]!, accounts[1]!);
      initial.push(fault);
      recovery.push({ ...fault, kind: 'recovery' });
      refs.push(faultKey);
    }

    const hot = index % 10 < 6;
    const left = hot ? index % 2 : 2 + (index % 6);
    const right = hot ? 1 - left : 2 + ((index + 1) % 6);
    const key = `${prefix}-transfer-${index}`;
    initial.push(transfer('transfer', key, accounts[left]!, accounts[right]!));
    refs.push(key);
  }

  return { initial, recovery, refs, originals };
}

function latency(outcomes: Outcome[]) {
  const durations = outcomes
    .map(({ latencyMs }) => latencyMs)
    .sort((left, right) => left - right);
  const percentile = (fraction: number) =>
    durations[Math.ceil(durations.length * fraction) - 1] ?? 0;
  return { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
}

function isExpected(outcome: Outcome) {
  switch (outcome.kind) {
    case 'overdraft':
      return outcome.status === 422 && outcome.code === 'INSUFFICIENT_FUNDS';
    case 'fault':
      return outcome.status === 500 && outcome.code === 'INTERNAL_ERROR';
    case 'reversal':
      if (outcome.status === 409) return outcome.code === 'ALREADY_REVERSED';
      break;
  }
  return outcome.status === 201 && Boolean(outcome.journalId);
}

function anomalousGroups(outcomes: Outcome[]) {
  const groups = new Map<string, Outcome[]>();
  for (const item of outcomes) {
    const group = groups.get(item.group) ?? [];
    group.push(item);
    groups.set(item.group, group);
  }
  let violations = 0;
  for (const group of groups.values()) {
    const kind = group[0]!.kind;
    if (kind === 'overdraft') continue;
    const successes = group.filter(({ status }) => status === 201);
    const created = successes.filter(({ replayed }) => !replayed);
    const expectedResponses = kind === 'storm' ? 8 : 1;
    if (
      successes.length !== expectedResponses ||
      created.length !== 1 ||
      successes.some(({ journalId }) => journalId !== created[0]?.journalId)
    )
      violations++;
  }
  return violations;
}

async function invariantCounts(owner: Pool) {
  const { rows } = await owner.query<{
    posted: number;
    unbalanced: number;
    unauthorizedNegatives: number;
    projectionMismatches: number;
    drafts: number;
  }>(`
    WITH line_totals AS (
      SELECT journal_entry_id, count(*) AS line_count,
        sum(CASE direction WHEN 'CREDIT' THEN amount_paise ELSE -amount_paise END) AS net
      FROM public.ledger_lines GROUP BY journal_entry_id
    ),
    balances AS (
      SELECT line.account_id,
        sum(CASE line.direction WHEN 'CREDIT' THEN line.amount_paise ELSE -line.amount_paise END) AS paise
      FROM public.ledger_lines AS line JOIN public.journal_entries AS journal ON journal.id = line.journal_entry_id
      WHERE journal.status = 'POSTED'
      GROUP BY line.account_id
    )
    SELECT
      (SELECT count(*)::int FROM public.journal_entries WHERE status = 'POSTED') AS posted,
      (SELECT count(*)::int FROM public.journal_entries WHERE status = 'DRAFT') AS drafts,
      (SELECT count(*)::int FROM public.journal_entries AS journal
        LEFT JOIN line_totals ON journal.id = line_totals.journal_entry_id
        WHERE journal.status = 'POSTED' AND (line_count IS NULL OR line_count < 2 OR net <> 0)
      ) AS unbalanced,
      (SELECT count(*)::int FROM public.accounts WHERE balance_paise < 0 AND NOT allow_overdraft) AS "unauthorizedNegatives",
      (SELECT count(*)::int FROM public.accounts AS account LEFT JOIN balances ON account.id = balances.account_id
        WHERE account.balance_paise::numeric IS DISTINCT FROM coalesce(balances.paise, 0)
      ) AS "projectionMismatches"
  `);
  return rows[0]!;
}

async function duplicateCounts(
  owner: Pool,
  refs: string[],
  originals: string[],
  prefix: string,
) {
  const { rows } = await owner.query<{
    duplicatePostings: number;
    missingPostings: number;
    reservations: number;
    linkedReservations: number;
  }>(
    `
    WITH counts AS (
      SELECT count(journal.id) AS matches FROM unnest($1::text[]) AS expected(reference)
        LEFT JOIN public.journal_entries AS journal
          ON journal.reference = expected.reference AND journal.status = 'POSTED'
        GROUP BY expected.reference
      UNION ALL
      SELECT count(journal.id) AS matches FROM unnest($2::uuid[]) AS expected(id)
        LEFT JOIN public.journal_entries AS journal
          ON journal.reversal_of_id = expected.id AND journal.status = 'POSTED'
        GROUP BY expected.id
    )
    SELECT coalesce(sum(greatest(matches - 1, 0)), 0)::int AS "duplicatePostings",
      count(*) FILTER (WHERE matches = 0)::int AS "missingPostings",
      (SELECT count(*)::int FROM public.idempotency_keys WHERE key LIKE $3) AS reservations,
      (SELECT count(*)::int FROM public.idempotency_keys WHERE key LIKE $3 AND journal_entry_id IS NOT NULL) AS "linkedReservations"
    FROM counts
  `,
    [refs, originals, prefix + '-%'],
  );
  return rows[0]!;
}

async function runTier(
  owner: Pool,
  monitor: Client,
  origin: string,
  concurrency: number,
  log: string,
) {
  const prefix = `stress-${concurrency}`;
  const jobs = workload(prefix, await fixtures(owner, origin, prefix));
  const postedBefore = (await invariantCounts(owner)).posted;
  const deadlocksBefore = await deadlocks(owner);
  const logOffset = readFileSync(log, 'utf8').length;
  const stopSamples = sampleLocks(monitor, applicationName);
  const started = performance.now();
  let outcomes: Outcome[];
  let durationMs: number;
  let faultsWithoutRows: boolean;
  let lockSamples: Awaited<ReturnType<typeof stopSamples>>;

  try {
    outcomes = await runWorkers(origin, jobs.initial, concurrency);
    const faultPattern = prefix + '-fault-%';
    const rolledBack = await owner.query<{ clean: boolean }>(
      `
      SELECT NOT EXISTS (SELECT 1 FROM public.idempotency_keys WHERE key LIKE $1)
        AND NOT EXISTS (SELECT 1 FROM public.journal_entries WHERE reference LIKE $1) AS clean
    `,
      [faultPattern],
    );
    faultsWithoutRows = rolledBack.rows[0]!.clean;
    await owner.query(
      'DELETE FROM public.stress_active_faults WHERE key LIKE $1',
      [faultPattern],
    );
    outcomes.push(...(await runWorkers(origin, jobs.recovery, concurrency)));
    durationMs = performance.now() - started;
  } finally {
    lockSamples = await stopSamples();
  }

  // Wait until the server has had a stats flush interval after the final requests.
  await setTimeout(1_100);
  const databaseDeadlocks = (await deadlocks(owner)) - deadlocksBefore;
  const slowLockWaitLogs = (
    readFileSync(log, 'utf8')
      .slice(logOffset)
      .match(/still waiting for/g) ?? []
  ).length;
  const state = await invariantCounts(owner);
  const duplicates = await duplicateCounts(
    owner,
    jobs.refs,
    jobs.originals,
    prefix,
  );
  const committed = state.posted - postedBefore;
  const successful = outcomes.filter(({ status }) => status === 201);
  const unexpected = outcomes.filter((item) => !isExpected(item));
  const statusCounts: Record<number, number> = {};
  for (const { status } of outcomes) {
    statusCounts[status] = (statusCounts[status] ?? 0) + 1;
  }
  const result = {
    concurrency,
    attempts: outcomes.length,
    committed,
    durationMs,
    committedPerSecond: (committed * 1_000) / durationMs,
    attemptsPerSecond: (outcomes.length * 1_000) / durationMs,
    latencyMs: latency(outcomes),
    successLatencyMs: latency(successful),
    statusCounts,
    replayResponses: successful.filter(({ replayed }) => replayed).length,
    failedRequests: outcomes.length - successful.length,
    failedRequestRate: (outcomes.length - successful.length) / outcomes.length,
    unexpectedErrors: unexpected.length,
    unexpectedErrorRate: unexpected.length / outcomes.length,
    lockSamples,
    slowLockWaitLogs,
    databaseDeadlocks,
    faultsWithoutRows,
    groupViolations: anomalousGroups(outcomes),
    ...state,
    ...duplicates,
  };

  return { result, unexpected: unexpected.slice(0, 10) };
}

it('posts and independently verifies 10,000 simulated transactions through the HTTP API', async () => {
  const client = createLedgerClient(taggedUrl.href);
  const owner = new Pool({ connectionString: ownerUrl });
  const monitor = new Client({
    connectionString: ownerUrl,
    application_name: 'ledgerlab-stress-monitor',
  });
  const app = createApp({ db: client, apiToken: token, maxRequests: 50_000 });
  const server = createServer(app);
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string')
      throw new Error('Expected a TCP address.');
    const origin = `http://127.0.0.1:${address.port}`;
    await monitor.connect();

    await owner.query(`
      INSERT INTO public.accounts (code, name)
        SELECT 'stress-cold-' || index, 'Inactive simulation account'
        FROM generate_series(1, ${coldAccounts}) AS index;
      CREATE TABLE public.stress_active_faults (key text PRIMARY KEY);
      CREATE FUNCTION public.stress_fail_finalization()
        RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
        BEGIN
          IF EXISTS (SELECT 1 FROM public.stress_active_faults WHERE key = NEW.key) THEN
            RAISE EXCEPTION 'Injected stress fault after journal finalization';
          END IF;
          RETURN NEW;
        END;
        $$;
      REVOKE ALL ON FUNCTION public.stress_fail_finalization() FROM PUBLIC;
      CREATE TRIGGER stress_fail_finalization BEFORE UPDATE ON public.idempotency_keys
        FOR EACH ROW WHEN (NEW.key LIKE 'stress-%-fault-%')
        EXECUTE FUNCTION public.stress_fail_finalization();
    `);
    const faultKeys = concurrencyLevels.flatMap((level) =>
      Array.from(
        { length: casesPerTier },
        (_, index) => `stress-${level}-fault-${index}`,
      ),
    );
    await owner.query(
      'INSERT INTO public.stress_active_faults SELECT unnest($1::text[])',
      [faultKeys],
    );

    const profileSource = await fixtureAccount(owner, 'profile-funding', true);
    const profileTarget = await fixtureAccount(owner, 'profile-recipient');
    const profile = await postingProfile(
      owner,
      taggedUrl.href,
      profileSource,
      profileTarget,
    );
    const report = {
      label: process.env.LEDGERLAB_STRESS_LABEL,
      startedAt: new Date().toISOString(),
      environment: await environment(owner),
      workload: {
        concurrencyLevels,
        coldAccounts,
        expectedPostingsPerLevel: expectedPerTier,
      },
      profile,
      matureProfile: null as Awaited<ReturnType<typeof postingProfile>> | null,
      finalLedger: null as Awaited<ReturnType<typeof invariantCounts>> | null,
      tiers: [] as Awaited<ReturnType<typeof runTier>>[],
    };
    const save = () =>
      writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    save();

    for (const concurrency of concurrencyLevels) {
      const tier = await runTier(
        owner,
        monitor,
        origin,
        concurrency,
        postgresLog,
      );
      report.tiers.push(tier);
      save();
      const { result } = tier;
      console.log(
        `Concurrency ${concurrency}: ${result.committed} postings, ${result.attempts} requests, ${result.committedPerSecond.toFixed(1)} postings/s, p95 ${result.latencyMs.p95.toFixed(2)} ms`,
      );
      expect(tier.unexpected).toEqual([]);
      expect(result).toMatchObject({
        committed: expectedPerTier,
        attempts: expectedPerTier + 13 * casesPerTier,
        unbalanced: 0,
        duplicatePostings: 0,
        missingPostings: 0,
        unauthorizedNegatives: 0,
        projectionMismatches: 0,
        drafts: 0,
        groupViolations: 0,
        faultsWithoutRows: true,
        replayResponses: 7 * casesPerTier,
        reservations: expectedPerTier,
        linkedReservations: expectedPerTier,
        databaseDeadlocks: 0,
      });
      expect(result.statusCounts).toEqual({
        201: expectedPerTier + 7 * casesPerTier,
        409: 3 * casesPerTier,
        422: 2 * casesPerTier,
        500: casesPerTier,
      });
    }
    expect(
      report.tiers.reduce((sum, tier) => sum + tier.result.committed, 0),
    ).toBe(10_000);
    report.matureProfile = await postingProfile(
      owner,
      taggedUrl.href,
      profileSource,
      profileTarget,
      'explain-probe-mature',
    );
    report.finalLedger = await invariantCounts(owner);
    save();
    expect(report.finalLedger).toMatchObject({
      drafts: 0,
      unbalanced: 0,
      unauthorizedNegatives: 0,
      projectionMismatches: 0,
    });
    console.log(`Benchmark evidence: ${reportPath}`);
  } finally {
    errorLog.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all([client.$disconnect(), monitor.end(), owner.end()]);
  }
});
