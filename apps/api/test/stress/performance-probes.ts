import { availableParallelism, cpus, release, totalmem } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Client, Pool, QueryResult } from 'pg';
import { PrismaClient } from '../../generated/prisma/client.ts';
import { postIdempotently } from '../../src/ledger.ts';

export async function environment(owner: Pool) {
  const settings = await owner.query<{
    name: string;
    setting: string;
    unit: string | null;
  }>(`
    SELECT name, setting, unit FROM pg_settings WHERE name IN (
      'server_version', 'max_connections', 'shared_buffers', 'synchronous_commit',
      'fsync', 'full_page_writes', 'data_checksums', 'deadlock_timeout', 'log_lock_waits'
    )
    ORDER BY name
  `);
  const cpuInfo = cpus();
  return {
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    osRelease: release(),
    processor: cpuInfo[0]?.model ?? 'unavailable',
    reportedLogicalProcessors: cpuInfo.length,
    availableParallelism: availableParallelism(),
    totalMemoryBytes: totalmem(),
    postgres: settings.rows,
  };
}

export async function deadlocks(owner: Pool) {
  const result = await owner.query<{ count: string }>(`
    SELECT deadlocks::text AS count FROM pg_stat_database WHERE datname = current_database()
  `);
  return Number(result.rows[0]!.count);
}

export function sampleLocks(monitor: Client, applicationName: string) {
  let stopped = false;
  const samples = {
    intervalTargetMs: 10,
    polls: 0,
    pollsWithWaiters: 0,
    peakWaiters: 0,
    peakConnections: 0,
    backendWaitObservations: {} as Record<string, number>,
  };

  const task = (async () => {
    while (!stopped) {
      const { rows } = await monitor.query<{
        lock: string | null;
        backends: number;
      }>(
        `
        SELECT CASE WHEN wait_event_type = 'Lock' THEN wait_event END AS lock,
          count(*)::int AS backends
        FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = $1
        GROUP BY 1
      `,
        [applicationName],
      );
      let waiters = 0;
      let connections = 0;
      for (const row of rows) {
        connections += row.backends;
        if (row.lock !== null) {
          waiters += row.backends;
          samples.backendWaitObservations[row.lock] =
            (samples.backendWaitObservations[row.lock] ?? 0) + row.backends;
        }
      }
      samples.polls++;
      if (waiters > 0) samples.pollsWithWaiters++;
      samples.peakWaiters = Math.max(samples.peakWaiters, waiters);
      samples.peakConnections = Math.max(samples.peakConnections, connections);
      if (!stopped) await setTimeout(samples.intervalTargetMs);
    }
  })();

  return async () => {
    stopped = true;
    await task;
    return samples;
  };
}

interface ExplainRow {
  'QUERY PLAN': unknown;
}

function plan(result: QueryResult<ExplainRow>) {
  return result.rows[0]!['QUERY PLAN'];
}

export async function postingProfile(
  owner: Pool,
  runtimeUrl: string,
  source: string,
  target: string,
  key = 'explain-probe',
) {
  const queries: { statement: string; durationMs: number }[] = [];
  const traced = new PrismaClient({
    adapter: new PrismaPg({ connectionString: runtimeUrl }),
    log: [{ emit: 'event', level: 'query' }],
  });
  traced.$on('query', (event) => {
    queries.push({
      statement: event.query.replace(/\s+/g, ' ').trim(),
      durationMs: event.duration,
    });
  });

  let postedId: string;
  try {
    const { journal } = await postIdempotently(traced, key, {
      operation: 'transfer',
      memo: null,
      reference: key,
      lines: [
        { accountId: source, direction: 'DEBIT', amountPaise: 1n },
        { accountId: target, direction: 'CREDIT', amountPaise: 1n },
      ],
    });
    postedId = journal.id;
  } finally {
    await traced.$disconnect();
  }

  await owner.query(
    'ANALYZE public.accounts; ANALYZE public.journal_entries; ANALYZE public.ledger_lines',
  );
  const journalLookup = await owner.query<ExplainRow>(
    `
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT id, status, posted_at, memo, reference, reversal_of_id
    FROM public.journal_entries WHERE id = $1::uuid AND status = 'POSTED'
  `,
    [postedId],
  );
  const lineLookup = await owner.query<ExplainRow>(
    `
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT id, account_id, direction, amount_paise
    FROM public.ledger_lines WHERE journal_entry_id = $1::uuid ORDER BY id
  `,
    [postedId],
  );

  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string }>(
      "INSERT INTO public.journal_entries (reference) VALUES ('explain-disposable') RETURNING id",
    );
    const id = rows[0]!.id;
    await client.query(
      `
      INSERT INTO public.ledger_lines (journal_entry_id, account_id, direction, amount_paise)
      VALUES ($1, $2, 'DEBIT', 1), ($1, $3, 'CREDIT', 1)
    `,
      [id, source, target],
    );
    const orderedLocks = await client.query<ExplainRow>(
      `
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT account.id FROM public.accounts AS account
      WHERE EXISTS (SELECT 1 FROM public.ledger_lines
        WHERE journal_entry_id = $1::uuid AND account_id = account.id)
      ORDER BY account.id FOR NO KEY UPDATE OF account
    `,
      [id],
    );
    const combined = queries.find(({ statement }) =>
      statement.startsWith('WITH posted AS ('),
    );
    let finalize: QueryResult<ExplainRow>;
    if (combined) {
      await client.query(
        "INSERT INTO public.idempotency_keys (scope, key, request_hash) VALUES ('diagnostic', 'probe', repeat('a', 64))",
      );
      finalize = await client.query<ExplainRow>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${combined.statement}`,
        [id, 'diagnostic', 'probe'],
      );
    } else {
      finalize = await client.query<ExplainRow>(
        `
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
        UPDATE public.journal_entries SET status = 'POSTED' WHERE id = $1::uuid
        `,
        [id],
      );
    }
    return {
      queries,
      explain: {
        postedJournal: plan(journalLookup),
        postedLines: plan(lineLookup),
        orderedAccountLocks: plan(orderedLocks),
        finalize: plan(finalize),
      },
    };
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}
