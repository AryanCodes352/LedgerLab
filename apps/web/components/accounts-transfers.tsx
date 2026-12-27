'use client';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Plus,
  WalletCards,
} from 'lucide-react';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import {
  ledgerJson,
  useAccounts,
  useCommand,
  useRetryKey,
} from '../lib/client';
import { money, toPaise, type Account, type Journal } from '../lib/ledger';
import { AccountSelect, Amount, Busy, Feedback, Panel, State } from './ui';

export function Accounts() {
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState('');
  const accounts = useAccounts(revision);
  const command = useCommand();
  const query = search.trim().toLowerCase();
  const filtered = accounts.data?.filter((account) =>
    `${account.name} ${account.code}`.toLowerCase().includes(query),
  );

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = event.currentTarget;
    const form = new FormData(target);
    void command.run(async () => {
      const account = await ledgerJson<Account>('/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: String(form.get('code') ?? '').trim(),
          name: String(form.get('name') ?? '').trim(),
        }),
      });
      target.reset();
      setSearch('');
      setRevision((value) => value + 1);
      return `${account.name} created.`;
    });
  }

  return (
    <div className="work-grid">
      <Panel
        title="Account directory"
        subtitle={
          accounts.data ? `${accounts.data.length} ledger accounts` : undefined
        }
      >
        <div className="panel-filters">
          <label className="field">
            <span>Search accounts</span>
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Name or code"
            />
          </label>
        </div>
        {filtered?.length ? (
          <div
            className="table-scroll"
            tabIndex={0}
            role="region"
            aria-label="Account balances"
          >
            <table>
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Policy</th>
                  <th className="numeric">Balance</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((account) => (
                  <tr key={account.id}>
                    <th scope="row">
                      <strong>{account.name}</strong>
                      <small>{account.code}</small>
                    </th>
                    <td>
                      <span
                        className={`pill ${account.allowOverdraft ? 'pill-amber' : 'pill-neutral'}`}
                      >
                        {account.allowOverdraft ? 'Funding' : 'Restricted'}
                      </span>
                    </td>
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
            empty={
              query ? 'No accounts match this search.' : 'No accounts yet.'
            }
            retry={() => setRevision((value) => value + 1)}
          />
        )}
      </Panel>
      <Panel
        title="Create account"
        subtitle="New restricted accounts open at ₹0.00."
      >
        <form className="form-stack panel-body" onSubmit={submit}>
          <label className="field" htmlFor="account-name">
            <span>Account name</span>
            <input
              id="account-name"
              name="name"
              placeholder="Operating reserve"
              maxLength={120}
              required
            />
          </label>
          <label className="field" htmlFor="account-code">
            <span>Account code</span>
            <input
              id="account-code"
              name="code"
              placeholder="OPS_RESERVE"
              pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,63}"
              maxLength={64}
              required
            />
          </label>
          <Feedback error={command.error} notice={command.notice} />
          <button
            type="submit"
            className="button button-primary"
            disabled={command.pending}
          >
            <Busy pending={command.pending}>
              <Plus size={17} aria-hidden="true" /> Create account
            </Busy>
          </button>
        </form>
      </Panel>
    </div>
  );
}

export function Transfers() {
  const [revision, setRevision] = useState(0);
  const accounts = useAccounts(revision);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [rupees, setRupees] = useState('');
  const [posted, setPosted] = useState<Journal | null>(null);
  const command = useCommand();
  const retry = useRetryKey();
  const source = accounts.data?.find((account) => account.id === from);
  const destination = accounts.data?.find((account) => account.id === to);
  let preview: string | null = null;
  try {
    preview = money(toPaise(rupees));
  } catch {
    /* Incomplete amounts have no preview. */
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void command.run(async () => {
      if (!from || !to || from === to)
        throw new Error('Choose two different ledger accounts.');
      const amountPaise = toPaise(rupees);
      const body = JSON.stringify({
        fromAccountId: from,
        toAccountId: to,
        amountPaise,
        reference: String(form.get('reference') ?? '').trim() || null,
        memo: String(form.get('memo') ?? '').trim() || null,
      });
      const result = await ledgerJson<Journal>('/transfers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': retry.forValue(body),
        },
        body,
      });
      retry.clear();
      setPosted(result);
      setRupees('');
      setRevision((value) => value + 1);
      return `Transfer of ${money(amountPaise)} posted.`;
    });
  }

  return (
    <div className="work-grid">
      <Panel
        title="Post a transfer"
        subtitle="The source is debited and the destination is credited."
      >
        {(accounts.loading || accounts.error) && (
          <State
            loading={accounts.loading}
            error={accounts.error}
            retry={() => setRevision((value) => value + 1)}
          />
        )}
        {accounts.data && accounts.data.length < 2 && (
          <div className="panel-body">
            <p className="quiet">
              A transfer requires two accounts and available funds or an
              owner-provisioned funding account.
            </p>
            <Link className="text-link" href="/?view=accounts">
              Manage accounts <ArrowRight size={15} aria-hidden="true" />
            </Link>
          </div>
        )}
        <form className="form-stack panel-body" onSubmit={submit}>
          <div className="form-grid">
            <AccountSelect
              id="transfer-source"
              label="From account"
              accounts={accounts.data ?? []}
              value={from}
              onChange={setFrom}
              exclude={to}
              required
            />
            <AccountSelect
              id="transfer-destination"
              label="To account"
              accounts={accounts.data ?? []}
              value={to}
              onChange={setTo}
              exclude={from}
              required
            />
          </div>
          {source && (
            <p className="quiet field-hint">
              Source balance <Amount value={source.balancePaise} />
              {source.allowOverdraft ? ' · Funding account' : ''}
            </p>
          )}
          <div className="form-grid">
            <label className="field" htmlFor="transfer-amount">
              <span>Amount (INR)</span>
              <input
                id="transfer-amount"
                name="amount"
                inputMode="decimal"
                placeholder="0.00"
                maxLength={20}
                value={rupees}
                onChange={(event) => setRupees(event.target.value)}
                required
              />
            </label>
            <label className="field" htmlFor="transfer-reference">
              <span>Reference (optional)</span>
              <input
                id="transfer-reference"
                name="reference"
                maxLength={120}
                placeholder="SETTLEMENT-042"
              />
            </label>
          </div>
          <label className="field" htmlFor="transfer-memo">
            <span>Memo (optional)</span>
            <textarea
              id="transfer-memo"
              name="memo"
              maxLength={500}
              rows={3}
              placeholder="Purpose of this simulated transfer"
            />
          </label>
          <Feedback error={command.error} notice={command.notice} />
          <div className="button-row">
            <button
              type="submit"
              className="button button-primary"
              disabled={command.pending || (accounts.data?.length ?? 0) < 2}
            >
              <Busy pending={command.pending}>
                Post transfer <ArrowRight size={17} aria-hidden="true" />
              </Busy>
            </button>
            {posted && (
              <Link
                className="text-link"
                href={`/?view=journal&journal=${posted.id}`}
              >
                Inspect posted journal
              </Link>
            )}
          </div>
        </form>
      </Panel>

      <Panel title="Posting preview" subtitle="Both sides use the same amount.">
        <div className="panel-body preview-stack">
          <div className="preview-item">
            <span className="icon-tile tone-rose">
              <ArrowUp size={18} aria-hidden="true" />
            </span>
            <div>
              <small>Debit</small>
              <strong>{source?.name ?? 'Source account'}</strong>
            </div>
            <strong>{preview ?? '—'}</strong>
          </div>
          <div className="preview-item">
            <span className="icon-tile tone-mint">
              <ArrowDown size={18} aria-hidden="true" />
            </span>
            <div>
              <small>Credit</small>
              <strong>{destination?.name ?? 'Destination account'}</strong>
            </div>
            <strong>{preview ?? '—'}</strong>
          </div>
          <div className="preview-note">
            <WalletCards size={17} aria-hidden="true" /> Balances update only
            when the ledger accepts the posting.
          </div>
        </div>
      </Panel>
    </div>
  );
}
