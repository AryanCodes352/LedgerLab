'use client';
import {
  Activity,
  ArrowDownUp,
  ArrowUpRight,
  BarChart3,
  BookOpen,
  ClipboardCheck,
  LayoutGrid,
  LogOut,
  RotateCcw,
  ShieldCheck,
  WalletCards,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { responseError, useCommand } from '../lib/client';
import { type View, views } from '../lib/ledger';
import { Accounts, Transfers } from './accounts-transfers';
import { Audit, Reconciliation } from './reconciliation';
import { Benchmarks, OverviewPage } from './overview';
import { JournalPage } from './journal';
import { Brand, Busy, Feedback, SimulationBanner } from './ui';

const navigation = {
  overview: {
    label: 'Overview',
    title: 'Ledger overview',
    icon: LayoutGrid,
    help: 'Account balances and recent journal activity.',
  },
  accounts: {
    label: 'Accounts',
    title: 'Accounts',
    icon: WalletCards,
    help: 'View exact balances and open restricted simulation accounts.',
  },
  transfers: {
    label: 'Transfers',
    title: 'Transfer simulator',
    icon: ArrowDownUp,
    help: 'Move simulated paise between accounts in a balanced posting.',
  },
  journal: {
    label: 'Journal',
    title: 'Transaction journal',
    icon: BookOpen,
    help: 'Review posted transactions and inspect each debit and credit.',
  },
  reconciliation: {
    label: 'Reconciliation',
    title: 'Reconciliation',
    icon: ClipboardCheck,
    help: 'Compare a statement with posted movements for one account and UTC date range.',
  },
  audit: {
    label: 'Audit trail',
    title: 'Audit explorer',
    icon: ShieldCheck,
    help: 'Review the append-only record of ledger activity by account.',
  },
  benchmarks: {
    label: 'Benchmarks',
    title: 'Performance benchmarks',
    icon: BarChart3,
    help: 'Verified results from the historical Milestone 4 stress run.',
  },
};

export function Dashboard({
  view,
  journalId,
  accountId,
  batchId,
  demo,
}: {
  view: View;
  journalId: string;
  accountId: string;
  batchId: string;
  demo: boolean;
}) {
  const router = useRouter();
  const signOut = useCommand();
  const reset = useCommand();
  const page = navigation[view];

  function leave() {
    void signOut.run(async () => {
      const response = await fetch('/api/session', { method: 'DELETE' });
      if (!response.ok) throw await responseError(response);
      router.replace('/sign-in');
      router.refresh();
      return '';
    });
  }

  function resetDemo() {
    if (
      !window.confirm(
        'Start a fresh seeded demo? Your current workspace will be closed.',
      )
    )
      return;
    void reset.run(async () => {
      const response = await fetch('/api/session/demo', { method: 'POST' });
      if (response.status === 410) {
        router.replace('/sign-in');
        router.refresh();
        return '';
      }
      if (!response.ok) throw await responseError(response);
      router.replace('/');
      router.refresh();
      return 'Private demo reset.';
    });
  }

  return (
    <div className="dashboard">
      <a className="skip-link" href="#workspace">
        Skip to workspace
      </a>
      <aside className="sidebar">
        <Link href="/" className="brand-link" aria-label="LedgerLab overview">
          <Brand reversed />
        </Link>
        <nav className="side-nav" aria-label="Workspace">
          {views.map((item) => {
            const Icon = navigation[item].icon;
            return (
              <Link
                key={item}
                href={item === 'overview' ? '/' : `/?view=${item}`}
                className={`nav-item ${view === item ? 'nav-current' : ''}`}
                aria-current={view === item ? 'page' : undefined}
              >
                <Icon size={19} aria-hidden="true" />
                <span>{navigation[item].label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="sidebar-foot">
          <Activity aria-hidden="true" size={17} />
          <div>
            <strong>{demo ? 'Private demo' : 'Local workspace'}</strong>
            <small>INR · UTC</small>
          </div>
        </div>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <div className="breadcrumbs">
            <span>Workspace</span>
            <span aria-hidden="true">/</span>
            <strong>{page.label}</strong>
          </div>
          <div className="operator">
            <span className="operator-avatar" aria-hidden="true">
              {demo ? 'DE' : 'OP'}
            </span>
            <span className="operator-name">
              {demo ? 'Demo visitor' : 'Local operator'}
            </span>
            {demo && (
              <button
                className="toolbar-signout"
                type="button"
                onClick={resetDemo}
                disabled={reset.pending || signOut.pending}
                aria-label="Reset demo"
                title="Reset demo"
              >
                <Busy pending={reset.pending}>
                  <RotateCcw size={17} aria-hidden="true" />
                </Busy>
              </button>
            )}
            <button
              className="toolbar-signout"
              type="button"
              onClick={leave}
              disabled={signOut.pending}
              aria-label="Sign out"
              title="Sign out"
            >
              <Busy pending={signOut.pending}>
                <LogOut size={17} aria-hidden="true" />
              </Busy>
            </button>
          </div>
        </header>

        <main id="workspace" tabIndex={-1} className="main-content">
          <SimulationBanner />
          <Feedback error={reset.error} notice={reset.notice} />
          <Feedback error={signOut.error} notice={signOut.notice} />
          <header className="page-heading">
            <div>
              <h1>{page.title}</h1>
              <p>{page.help}</p>
            </div>
            {view === 'overview' && (
              <Link className="button button-primary" href="/?view=transfers">
                New transfer <ArrowUpRight size={17} aria-hidden="true" />
              </Link>
            )}
          </header>
          {view === 'overview' && <OverviewPage />}
          {view === 'accounts' && <Accounts />}
          {view === 'transfers' && <Transfers />}
          {view === 'journal' && (
            <JournalPage key={journalId} initialId={journalId} />
          )}
          {view === 'reconciliation' && (
            <Reconciliation
              key={`${accountId}:${batchId}`}
              initialAccount={accountId}
              initialBatch={batchId}
              demo={demo}
            />
          )}
          {view === 'audit' && (
            <Audit key={accountId} initialAccount={accountId} />
          )}
          {view === 'benchmarks' && <Benchmarks />}
        </main>
      </div>
    </div>
  );
}
