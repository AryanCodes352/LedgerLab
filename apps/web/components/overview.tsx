'use client';
import {
  Activity,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  WalletCards,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import snapshot from '../lib/benchmark.json';
import { useResource } from '../lib/client';
import {
  displayTime,
  type Account,
  type Journal,
  type Overview,
  type Page,
  whole,
} from '../lib/ledger';
import { Amount, Panel, State } from './ui';

function BenchmarkChart({ compact = false }: { compact?: boolean }) {
  const [metric, setMetric] = useState<'throughput' | 'p95'>('throughput');
  const throughput = metric === 'throughput';
  const max = Math.max(
    ...snapshot.levels.flatMap((level) =>
      throughput
        ? [level.baselineThroughput, level.throughput]
        : [level.baselineP95, level.p95],
    ),
  );
  return (
    <Panel
      title={compact ? 'Benchmark snapshot' : 'Throughput and latency'}
      className="benchmark-panel"
      subtitle={`Historical run · ${snapshot.recordedDate} · Local PostgreSQL ${snapshot.postgres}`}
      action={
        compact ? (
          <Link className="text-link" href="/?view=benchmarks">
            View results <ArrowRight size={15} aria-hidden="true" />
          </Link>
        ) : (
          <div className="segmented" role="group" aria-label="Benchmark metric">
            <button
              aria-pressed={throughput}
              onClick={() => setMetric('throughput')}
            >
              Throughput
            </button>
            <button aria-pressed={!throughput} onClick={() => setMetric('p95')}>
              p95 latency
            </button>
          </div>
        )
      }
    >
      <div className="benchmark-chart">
        <div className="chart-key">
          <span>
            <i />
            Baseline
          </span>
          <span>
            <i />
            Optimized
          </span>
          <span className="chart-unit">
            {throughput ? 'Postings / sec' : 'Milliseconds'}
          </span>
        </div>
        {snapshot.levels.map((level) => {
          const baseline = throughput
            ? level.baselineThroughput
            : level.baselineP95;
          const optimized = throughput ? level.throughput : level.p95;
          return (
            <div className="chart-row" key={level.workers}>
              <span className="chart-label">
                {level.workers} {level.workers === 1 ? 'worker' : 'workers'}
              </span>
              <div className="chart-pair">
                <div className="bar-track">
                  <span
                    className="bar bar-baseline"
                    style={{ width: `${(100 * baseline) / max}%` }}
                  />
                </div>
                <div className="bar-track">
                  <span
                    className="bar bar-optimized"
                    style={{ width: `${(100 * optimized) / max}%` }}
                  />
                </div>
              </div>
              <div className="chart-values">
                <span>
                  <span className="sr-only">Baseline </span>
                  {baseline}
                </span>
                <strong>
                  <span className="sr-only">Optimized </span>
                  {optimized}
                </strong>
              </div>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}

export function OverviewPage() {
  const [revision, setRevision] = useState(0);
  const summary = useResource<Overview>('/overview', revision);
  const journals = useResource<Page<Journal>>('/journals?limit=5', revision);
  const accounts = useResource<Page<Account>>('/accounts?limit=5', revision);
  const retry = () => setRevision((count) => count + 1);

  return (
    <div className="section-stack">
      {summary.error ? (
        <section className="panel">
          <State error={summary.error} retry={retry} />
        </section>
      ) : (
        <div className="kpi-grid" aria-busy={summary.loading}>
          <div className="kpi">
            <span className="icon-tile tone-accent">
              <WalletCards size={20} aria-hidden="true" />
            </span>
            <div>
              <span className="kpi-label">Restricted account balance</span>
              <strong>
                {summary.data ? (
                  <Amount value={summary.data.restrictedBalancePaise} />
                ) : (
                  <span aria-label="Loading">—</span>
                )}
              </strong>
              <small>Across accounts with overdrafts disabled</small>
            </div>
          </div>
          <div className="kpi">
            <span className="icon-tile tone-mint">
              <Activity size={20} aria-hidden="true" />
            </span>
            <div>
              <span className="kpi-label">Ledger accounts</span>
              <strong>
                {summary.data ? (
                  whole(summary.data.accountCount)
                ) : (
                  <span aria-label="Loading">—</span>
                )}
              </strong>
              <small>Accounts registered in this workspace</small>
            </div>
          </div>
          <div className="kpi">
            <span className="icon-tile tone-neutral">
              <BookOpen size={20} aria-hidden="true" />
            </span>
            <div>
              <span className="kpi-label">Posted journals</span>
              <strong>
                {summary.data ? (
                  whole(summary.data.postedJournalCount)
                ) : (
                  <span aria-label="Loading">—</span>
                )}
              </strong>
              <small>Committed entries in PostgreSQL</small>
            </div>
          </div>
        </div>
      )}
      <div className="overview-grid overview-ledgers">
        <Panel
          title="Account balances"
          subtitle="Current ledger projections in INR"
          action={
            <Link className="text-link" href="/?view=accounts">
              Manage accounts <ArrowRight size={15} aria-hidden="true" />
            </Link>
          }
        >
          {accounts.data?.items.length ? (
            <div
              className="table-scroll"
              tabIndex={0}
              role="region"
              aria-label="Account balances"
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">Account</th>
                    <th scope="col" className="numeric">
                      Balance (INR)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.data.items.map((account) => (
                    <tr key={account.id}>
                      <th scope="row">
                        <strong>{account.name}</strong>
                        <small>{account.code}</small>
                      </th>
                      <td className="numeric">
                        <Amount value={account.balancePaise} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <State
              loading={accounts.loading}
              error={accounts.error}
              empty="Create an account to start using the ledger."
              retry={retry}
            />
          )}
        </Panel>

        <Panel
          title="Recent postings"
          subtitle="Latest committed journals"
          action={
            <Link className="text-link" href="/?view=journal">
              View journal <ArrowRight size={15} aria-hidden="true" />
            </Link>
          }
        >
          {journals.data?.items.length ? (
            <div
              className="table-scroll"
              tabIndex={0}
              role="region"
              aria-label="Recent postings"
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">Reference</th>
                    <th scope="col">Posted (UTC)</th>
                    <th scope="col" className="numeric">
                      Amount (INR)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {journals.data.items.map((journal) => {
                    const total = journal.lines.reduce(
                      (sum, line) =>
                        line.direction === 'CREDIT'
                          ? sum + BigInt(line.amountPaise)
                          : sum,
                      0n,
                    );
                    return (
                      <tr key={journal.id}>
                        <th scope="row">
                          <Link
                            href={`/?view=journal&journal=${journal.id}`}
                            className="inline-link"
                          >
                            {journal.reference ??
                              (journal.reversalOfId
                                ? 'Journal reversal'
                                : journal.id.slice(0, 8))}
                          </Link>
                        </th>
                        <td className="posting-date">
                          {displayTime(journal.postedAt)}
                        </td>
                        <td className="numeric">
                          <Amount value={total} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <State
              loading={journals.loading}
              error={journals.error}
              empty="No journals have been posted yet."
              retry={retry}
            />
          )}
        </Panel>
      </div>
      <BenchmarkChart compact />
    </div>
  );
}

export function Benchmarks() {
  const checks = [
    ['Unbalanced journals', snapshot.invariants.unbalanced],
    ['Duplicate postings', snapshot.invariants.duplicates],
    ['Negative restricted balances', snapshot.invariants.negativeRestricted],
    ['Balance projection mismatches', snapshot.invariants.projectionMismatches],
    ['Deadlocks', snapshot.invariants.deadlocks],
    ['Unexpected errors', snapshot.invariants.unexpectedErrors],
  ] as const;
  return (
    <div className="section-stack">
      <div className="benchmark-note">
        <Activity size={20} aria-hidden="true" />
        <div>
          <strong>Historical test results</strong>
          <p>
            {snapshot.report} · {whole(snapshot.postings)} committed postings ·{' '}
            {whole(snapshot.requests)} HTTP attempts. These measurements
            describe the recorded local test run.
          </p>
        </div>
      </div>
      <BenchmarkChart />
      <div className="overview-grid">
        <Panel
          title="Measured latency"
          subtitle="Optimized run, end-to-end HTTP response time"
        >
          <div
            className="table-scroll"
            tabIndex={0}
            role="region"
            aria-label="Measured latency table"
          >
            <table>
              <thead>
                <tr>
                  <th>Workers</th>
                  <th>p50</th>
                  <th>p95</th>
                  <th>p99</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.levels.map((level) => (
                  <tr key={level.workers}>
                    <th scope="row">{level.workers}</th>
                    <td>{level.p50.toFixed(2)} ms</td>
                    <td>{level.p95.toFixed(2)} ms</td>
                    <td>{level.p99.toFixed(2)} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
        <Panel
          title="Verified invariants"
          subtitle="Observed counts in the optimized run"
        >
          <ul className="invariant-list">
            {checks.map(([label, count]) => (
              <li key={label}>
                <CheckCircle2 size={17} aria-hidden="true" />
                <span>{label}</span>
                <strong>{count}</strong>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </div>
  );
}
