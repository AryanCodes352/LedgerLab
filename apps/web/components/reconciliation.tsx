'use client';
import { Download, FileUp, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import {
  ledgerJson,
  ledgerResponse,
  useAccounts,
  useCommand,
  usePagination,
  useResource,
  useRetryKey,
} from '../lib/client';
import {
  auditActions,
  discrepancyKinds,
  displayTime,
  utcDay,
  withQuery,
  type AuditEvent,
  type Batch,
  type BatchReport,
  type Page,
} from '../lib/ledger';
import {
  AccountSelect,
  Amount,
  Busy,
  Feedback,
  Pagination,
  Panel,
  State,
} from './ui';

export function Reconciliation({
  demo,
  initialAccount,
  initialBatch,
}: {
  demo: boolean;
  initialAccount: string;
  initialBatch: string;
}) {
  const maxKiB = demo ? 64 : 512;
  const [revision, setRevision] = useState(0);
  const [account, setAccount] = useState(initialAccount);
  const [batchId, setBatchId] = useState(initialBatch);
  const [from, setFrom] = useState(() => utcDay());
  const [to, setTo] = useState(() => utcDay(1));
  const [kind, setKind] = useState('');
  const [reference, setReference] = useState('');
  const [appliedReference, setAppliedReference] = useState('');
  const accounts = useAccounts();
  const command = useCommand();
  const download = useCommand();
  const retry = useRetryKey();
  const batchesPage = usePagination();
  const reportPage = usePagination();
  const batches = useResource<Page<Batch>>(
    account
      ? withQuery('/reconciliation/batches', {
          accountId: account,
          limit: '5',
          cursor: batchesPage.cursor,
        })
      : null,
    revision,
  );
  const active = batchId || batches.data?.items[0]?.id;
  const filters = { accountId: account, kind, reference: appliedReference };
  const reportPath = active
    ? `/reconciliation/batches/${encodeURIComponent(active)}`
    : null;
  const report = useResource<BatchReport>(
    reportPath
      ? withQuery(reportPath, {
          ...filters,
          limit: '8',
          cursor: reportPage.cursor,
        })
      : null,
    revision,
  );

  function resetFilters() {
    setKind('');
    setReference('');
    setAppliedReference('');
    reportPage.reset();
  }

  function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const file = new FormData(form).get('statement');
    void command.run(async () => {
      if (!account) throw new Error('Choose a statement account.');
      if (from >= to)
        throw new Error('The exclusive end date must be after the start date.');
      if (!(file instanceof File) || !file.size)
        throw new Error('Select a CSV or JSON statement.');
      if (file.size > maxKiB * 1024)
        throw new Error(`Choose a statement no larger than ${maxKiB} KiB.`);
      const format = /\.csv$/i.test(file.name)
        ? 'text/csv'
        : /\.json$/i.test(file.name)
          ? 'application/json'
          : null;
      if (!format)
        throw new Error('Choose a file with a .csv or .json extension.');
      const sourceName = Array.from(file.name, (character) => {
        const code = character.codePointAt(0) ?? 0;
        return code >= 32 && code <= 126 ? character : '_';
      })
        .join('')
        .slice(0, 255);
      const bytes = await file.arrayBuffer();
      const fingerprint = new Uint8Array(
        await crypto.subtle.digest('SHA-256', bytes),
      ).join(',');
      const batch = await ledgerJson<Batch>(
        withQuery('/reconciliation/batches', { accountId: account, from, to }),
        {
          method: 'POST',
          headers: {
            'Content-Type': format,
            'X-Source-Name': sourceName,
            'Idempotency-Key': retry.forValue(
              JSON.stringify([account, from, to, sourceName, fingerprint]),
            ),
          },
          body: bytes,
        },
      );
      retry.clear();
      form.reset();
      setBatchId(batch.id);
      resetFilters();
      batchesPage.reset();
      setRevision((value) => value + 1);
      return `Statement reconciled. ${batch.summary.totalDiscrepancies} discrepancies found.`;
    });
  }

  function exportCsv() {
    if (!reportPath) return;
    void download.run(async () => {
      const response = await ledgerResponse(
        withQuery(`${reportPath}/discrepancies.csv`, filters),
      );
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = `ledgerlab-discrepancies-${active}.csv`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      return 'CSV export ready.';
    });
  }

  return (
    <div className="section-stack">
      <div className="work-grid reverse-grid">
        <Panel
          title="Upload statement"
          subtitle={`CSV or JSON · Up to ${maxKiB} KiB and ${demo ? '250' : '5,000'} rows`}
        >
          {(accounts.error || accounts.loading) && (
            <State error={accounts.error} loading={accounts.loading} />
          )}
          <form className="form-stack panel-body" onSubmit={upload}>
            <AccountSelect
              id="statement-account"
              label="Statement account"
              accounts={accounts.data ?? []}
              value={account}
              required
              onChange={(id) => {
                setAccount(id);
                setBatchId('');
                resetFilters();
                batchesPage.reset();
              }}
            />
            <div className="form-grid">
              <label className="field" htmlFor="statement-from">
                <span>From date (UTC)</span>
                <input
                  id="statement-from"
                  type="date"
                  value={from}
                  onChange={(event) => setFrom(event.target.value)}
                  required
                />
              </label>
              <label className="field" htmlFor="statement-to">
                <span>To date (exclusive)</span>
                <input
                  id="statement-to"
                  type="date"
                  value={to}
                  onChange={(event) => setTo(event.target.value)}
                  required
                />
              </label>
            </div>
            <label className="field" htmlFor="statement-file">
              <span>Statement file</span>
              <input
                id="statement-file"
                type="file"
                name="statement"
                accept=".csv,.json,text/csv,application/json"
                required
              />
            </label>
            <p className="quiet">
              Use <code>reference</code> and <code>amountPaise</code> fields
              with signed integer paise.
            </p>
            <Feedback error={command.error} notice={command.notice} />
            <button
              type="submit"
              className="button button-primary"
              disabled={command.pending || !account}
            >
              <Busy pending={command.pending}>
                <FileUp size={17} aria-hidden="true" /> Reconcile statement
              </Busy>
            </button>
          </form>
        </Panel>
        <Panel
          title="Statement batches"
          subtitle="Completed reconciliations for the selected account"
        >
          {batches.data?.items.length ? (
            <>
              <ul className="timeline">
                {batches.data.items.map((batch) => (
                  <li key={batch.id}>
                    <button
                      type="button"
                      className={`timeline-item ${active === batch.id ? 'timeline-active' : ''}`}
                      aria-pressed={active === batch.id}
                      onClick={() => {
                        setBatchId(batch.id);
                        resetFilters();
                      }}
                    >
                      <span className="icon-tile tone-accent">
                        <FileUp size={17} aria-hidden="true" />
                      </span>
                      <span className="activity-copy">
                        <strong>{batch.sourceName}</strong>
                        <small>
                          {displayTime(batch.completedAt)} UTC · {batch.format}
                        </small>
                      </span>
                      <span
                        className={`pill ${batch.summary.totalDiscrepancies ? 'pill-amber' : 'pill-mint'}`}
                      >
                        {batch.summary.totalDiscrepancies} discrepancies
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              <Pagination
                page={batchesPage.page}
                next={batches.data.nextCursor}
                onPrevious={() => {
                  setBatchId('');
                  resetFilters();
                  batchesPage.previous();
                }}
                onNext={(cursor) => {
                  setBatchId('');
                  resetFilters();
                  batchesPage.next(cursor);
                }}
              />
            </>
          ) : (
            <State
              loading={batches.loading}
              error={batches.error}
              empty={
                account
                  ? 'No statements reconciled for this account.'
                  : 'Choose a statement account to view its batches.'
              }
              retry={() => setRevision((value) => value + 1)}
            />
          )}
        </Panel>
      </div>

      <Panel
        title="Discrepancy report"
        subtitle={
          report.data
            ? `${report.data.sourceName} · ${report.data.from} to ${report.data.to} (UTC, end exclusive)`
            : undefined
        }
        action={
          report.data && (
            <button
              type="button"
              className="button button-secondary button-small"
              onClick={exportCsv}
              disabled={download.pending}
            >
              <Busy pending={download.pending}>
                <Download size={16} aria-hidden="true" /> Export CSV
              </Busy>
            </button>
          )
        }
      >
        {report.data && (
          <dl className="report-metrics">
            <div>
              <dt>Statement rows</dt>
              <dd>{report.data.summary.statementRows}</dd>
            </div>
            <div>
              <dt>Matched references</dt>
              <dd>{report.data.summary.matchedReferences}</dd>
            </div>
            <div>
              <dt>Total discrepancies</dt>
              <dd>{report.data.summary.totalDiscrepancies}</dd>
            </div>
          </dl>
        )}
        {active && (
          <form
            className="panel-filters filter-row"
            onSubmit={(event) => {
              event.preventDefault();
              setAppliedReference(reference.trim());
              reportPage.reset();
            }}
          >
            <label className="field" htmlFor="discrepancy-kind">
              <span>Discrepancy type</span>
              <select
                id="discrepancy-kind"
                value={kind}
                onChange={(event) => {
                  setKind(event.target.value);
                  reportPage.reset();
                }}
              >
                <option value="">All types</option>
                {Object.entries(discrepancyKinds).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field" htmlFor="discrepancy-reference">
              <span>Reference</span>
              <input
                id="discrepancy-reference"
                value={reference}
                onChange={(event) => setReference(event.target.value)}
                placeholder="Exact reference"
                maxLength={120}
              />
            </label>
            <button type="submit" className="button button-secondary">
              Apply reference
            </button>
          </form>
        )}
        {(download.error || download.notice) && (
          <div className="panel-body">
            <Feedback error={download.error} notice={download.notice} />
          </div>
        )}
        {report.data ? (
          <>
            {report.data.discrepancies.items.length ? (
              <div
                className="table-scroll"
                tabIndex={0}
                role="region"
                aria-label="Statement discrepancies"
              >
                <table>
                  <thead>
                    <tr>
                      <th>Reference</th>
                      <th>Type</th>
                      <th className="numeric">Statement</th>
                      <th className="numeric">Ledger</th>
                      <th>Row</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.data.discrepancies.items.map((entry) => (
                      <tr key={entry.id}>
                        <th scope="row">{entry.reference}</th>
                        <td>{discrepancyKinds[entry.kind]}</td>
                        <td className="numeric">
                          <Amount value={entry.statementAmountPaise} />
                        </td>
                        <td className="numeric">
                          <Amount value={entry.ledgerAmountPaise} />
                        </td>
                        <td>{entry.sourceRow ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <State empty="No discrepancies match this view." />
            )}
            <Pagination
              page={reportPage.page}
              next={report.data.discrepancies.nextCursor}
              onPrevious={reportPage.previous}
              onNext={reportPage.next}
            />
          </>
        ) : (
          <State
            loading={report.loading}
            error={report.error}
            empty="Reconcile a statement or select a completed batch."
            retry={() => setRevision((value) => value + 1)}
          />
        )}
      </Panel>
    </div>
  );
}

export function Audit({ initialAccount }: { initialAccount: string }) {
  const [revision, setRevision] = useState(0);
  const [account, setAccount] = useState(initialAccount);
  const [action, setAction] = useState('');
  const accounts = useAccounts(revision);
  const pager = usePagination();
  const events = useResource<Page<AuditEvent>>(
    account
      ? withQuery('/audit/events', {
          accountId: account,
          action,
          limit: '10',
          cursor: pager.cursor,
        })
      : null,
    revision,
  );

  return (
    <Panel
      title="Account audit history"
      subtitle="Immutable events recorded by PostgreSQL"
    >
      <div className="panel-filters filter-row">
        <AccountSelect
          id="audit-account"
          label="Audit account"
          accounts={accounts.data ?? []}
          value={account}
          onChange={(id) => {
            setAccount(id);
            pager.reset();
          }}
        />
        <label className="field" htmlFor="audit-action">
          <span>Event type</span>
          <select
            id="audit-action"
            value={action}
            onChange={(event) => {
              setAction(event.target.value);
              pager.reset();
            }}
          >
            <option value="">All events</option>
            {Object.entries(auditActions).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {events.data?.items.length ? (
        <>
          <div
            className="table-scroll"
            tabIndex={0}
            role="region"
            aria-label="Audit events"
          >
            <table>
              <thead>
                <tr>
                  <th>Event</th>
                  <th>Time (UTC)</th>
                  <th>Database actor</th>
                  <th>Record</th>
                </tr>
              </thead>
              <tbody>
                {events.data.items.map((event) => (
                  <tr key={event.id}>
                    <th scope="row">
                      <span className="event-label">
                        <ShieldCheck size={16} aria-hidden="true" />{' '}
                        {auditActions[event.action]}
                      </span>
                    </th>
                    <td>{displayTime(event.occurredAt)}</td>
                    <td>{event.actor ?? 'Historical record'}</td>
                    <td>
                      {event.journalEntryId ? (
                        <Link
                          className="text-link"
                          href={`/?view=journal&journal=${event.journalEntryId}`}
                        >
                          Journal
                        </Link>
                      ) : event.reconciliationBatchId ? (
                        <Link
                          className="text-link"
                          href={`/?view=reconciliation&account=${event.accountId}&batch=${event.reconciliationBatchId}`}
                        >
                          Batch
                        </Link>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination
            page={pager.page}
            next={events.data.nextCursor}
            onPrevious={pager.previous}
            onNext={pager.next}
          />
        </>
      ) : (
        <State
          loading={accounts.loading || events.loading}
          error={accounts.error || events.error}
          empty={
            account
              ? 'No audit events match this filter.'
              : 'Select an account to explore its audit history.'
          }
          retry={() => setRevision((value) => value + 1)}
        />
      )}
    </Panel>
  );
}
