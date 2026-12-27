'use client';
import { CheckCircle2, CornerUpLeft, FileText } from 'lucide-react';
import { useState } from 'react';
import {
  ledgerJson,
  useAccounts,
  useCommand,
  usePagination,
  useResource,
  useRetryKey,
} from '../lib/client';
import {
  displayTime,
  type Account,
  type Journal,
  type Page,
  withQuery,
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

function JournalInspector({
  journal,
  accounts,
  onReversal,
}: {
  journal: Journal;
  accounts: Account[];
  onReversal: (id: string) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [memo, setMemo] = useState('');
  const command = useCommand();
  const retry = useRetryKey();
  const debit = journal.lines.reduce(
    (sum, line) =>
      line.direction === 'DEBIT' ? sum + BigInt(line.amountPaise) : sum,
    0n,
  );
  const credit = journal.lines.reduce(
    (sum, line) =>
      line.direction === 'CREDIT' ? sum + BigInt(line.amountPaise) : sum,
    0n,
  );
  const names = new Map(accounts.map((account) => [account.id, account.name]));
  const balanced = debit === credit && journal.lines.length >= 2;

  function reverse() {
    void command.run(async () => {
      const body = JSON.stringify({ memo: memo.trim() || null });
      const reversal = await ledgerJson<Journal>(
        `/journals/${journal.id}/reversal`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': retry.forValue(body),
          },
          body,
        },
      );
      retry.clear();
      onReversal(reversal.id);
      return '';
    });
  }

  return (
    <div>
      <div className="panel-body journal-meta">
        <div className="journal-id">
          <strong>
            {journal.reference ??
              (journal.reversalOfId
                ? 'Journal reversal'
                : journal.id.slice(0, 8))}
          </strong>
          <span className={`pill ${balanced ? 'pill-mint' : 'pill-rose'}`}>
            <CheckCircle2 size={14} aria-hidden="true" />
            {balanced ? 'Balanced' : 'Imbalance'}
          </span>
        </div>
        <p>{displayTime(journal.postedAt)} UTC · Posted</p>
        <code>{journal.id}</code>
        {journal.memo && <p className="journal-memo">{journal.memo}</p>}
        {journal.reversalOfId && (
          <p>
            Reversal of{' '}
            <a
              className="inline-link"
              href={`/?view=journal&journal=${journal.reversalOfId}`}
            >
              {journal.reversalOfId}
            </a>
          </p>
        )}
      </div>

      <div
        className="table-scroll journal-lines"
        tabIndex={0}
        role="region"
        aria-label="Debit and credit lines"
      >
        <table>
          <thead>
            <tr>
              <th>Account</th>
              <th className="numeric">Debit</th>
              <th className="numeric">Credit</th>
            </tr>
          </thead>
          <tbody>
            {journal.lines.map((line) => (
              <tr key={line.id}>
                <th scope="row">
                  {names.get(line.accountId) ?? line.accountId.slice(0, 8)}
                </th>
                <td className="numeric">
                  <Amount
                    value={line.direction === 'DEBIT' ? line.amountPaise : null}
                  />
                </td>
                <td className="numeric">
                  <Amount
                    value={
                      line.direction === 'CREDIT' ? line.amountPaise : null
                    }
                  />
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Total</th>
              <td className="numeric">
                <Amount value={debit} />
              </td>
              <td className="numeric">
                <Amount value={credit} />
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="panel-body">
        {confirming ? (
          <div className="form-stack confirm-box">
            <strong>Post an exact inverse?</strong>
            <p>The original journal remains in the ledger.</p>
            <label className="field" htmlFor="reversal-memo">
              <span>Reversal memo (optional)</span>
              <input
                id="reversal-memo"
                value={memo}
                onChange={(event) => setMemo(event.target.value)}
                maxLength={500}
              />
            </label>
            <Feedback error={command.error} notice={command.notice} />
            <div className="button-row">
              <button
                className="button button-danger"
                type="button"
                onClick={reverse}
                disabled={command.pending}
              >
                <Busy pending={command.pending}>Confirm reversal</Busy>
              </button>
              <button
                className="button button-secondary"
                type="button"
                onClick={() => setConfirming(false)}
                disabled={command.pending}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button
            className="button button-secondary"
            type="button"
            onClick={() => setConfirming(true)}
          >
            <CornerUpLeft size={17} aria-hidden="true" /> Reverse journal
          </button>
        )}
      </div>
    </div>
  );
}

export function JournalPage({ initialId }: { initialId: string }) {
  const [scope, setScope] = useState('');
  const [selected, setSelected] = useState(initialId);
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState('');
  const pager = usePagination();
  const accounts = useAccounts(revision);
  const path = withQuery('/journals', {
    accountId: scope,
    limit: '8',
    cursor: pager.cursor,
  });
  const history = useResource<Page<Journal>>(path, revision);
  const active = selected || history.data?.items[0]?.id;
  const journal = useResource<Journal>(
    active ? `/journals/${encodeURIComponent(active)}` : null,
    revision,
  );
  const refresh = () => setRevision((value) => value + 1);

  return (
    <div className="section-stack">
      <Feedback notice={notice} error={accounts.error} />
      <div className="journal-grid">
        <Panel title="Posted transactions" subtitle="Most recent first">
          <div className="panel-filters">
            <AccountSelect
              id="journal-account"
              label="Filter by account"
              value={scope}
              accounts={accounts.data ?? []}
              blank="All accounts"
              onChange={(id) => {
                setScope(id);
                setSelected('');
                pager.reset();
              }}
            />
          </div>
          {history.data?.items.length ? (
            <>
              <ul className="timeline">
                {history.data.items.map((entry) => {
                  const total = entry.lines.reduce(
                    (sum, line) =>
                      line.direction === 'CREDIT'
                        ? sum + BigInt(line.amountPaise)
                        : sum,
                    0n,
                  );
                  return (
                    <li key={entry.id}>
                      <button
                        type="button"
                        className={`timeline-item ${active === entry.id ? 'timeline-active' : ''}`}
                        aria-pressed={active === entry.id}
                        onClick={() => setSelected(entry.id)}
                      >
                        <span className="icon-tile tone-violet">
                          <FileText size={16} aria-hidden="true" />
                        </span>
                        <span className="activity-copy">
                          <strong>
                            {entry.reference ??
                              (entry.reversalOfId
                                ? 'Journal reversal'
                                : entry.id.slice(0, 8))}
                          </strong>
                          <small>{displayTime(entry.postedAt)} UTC</small>
                        </span>
                        <Amount value={total} />
                      </button>
                    </li>
                  );
                })}
              </ul>
              <Pagination
                page={pager.page}
                next={history.data.nextCursor}
                onPrevious={() => {
                  setSelected('');
                  pager.previous();
                }}
                onNext={(cursor) => {
                  setSelected('');
                  pager.next(cursor);
                }}
              />
            </>
          ) : (
            <State
              loading={history.loading}
              error={history.error}
              empty="No posted journals for this account."
              retry={refresh}
            />
          )}
        </Panel>

        <Panel title="Journal inspector" subtitle="Debit and credit detail">
          {journal.data ? (
            <JournalInspector
              key={journal.data.id}
              journal={journal.data}
              accounts={accounts.data ?? []}
              onReversal={(id) => {
                setNotice('Reversal posted. The inverse journal is open.');
                setSelected(id);
                pager.reset();
                refresh();
              }}
            />
          ) : (
            <State
              loading={journal.loading}
              error={journal.error}
              empty="Select a posted journal to inspect its lines."
              retry={refresh}
            />
          )}
        </Panel>
      </div>
    </div>
  );
}
