'use client';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  LoaderCircle,
  ShieldCheck,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type { Account } from '../lib/ledger';
import { money } from '../lib/ledger';

export function Brand({ reversed = false }: { reversed?: boolean }) {
  return (
    <div className={`brand ${reversed ? 'brand-reversed' : ''}`}>
      <span className="brand-mark" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span>
        Ledger<span className="brand-accent">Lab</span>
        <small> OPERATIONS DESK</small>
      </span>
    </div>
  );
}

export function SimulationBanner() {
  return (
    <div className="simulation">
      <ShieldCheck size={17} aria-hidden="true" />
      <strong>Simulated Money Only</strong>
      <span>All balances and transfers are for testing.</span>
    </div>
  );
}

export function Panel({
  title,
  subtitle,
  action,
  children,
  className = '',
}: {
  title: string;
  subtitle?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel ${className}`}>
      <header className="panel-header">
        <div>
          <h2>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        {action}
      </header>
      {children}
    </section>
  );
}

export function State({
  loading,
  error,
  empty,
  retry,
}: {
  loading?: boolean;
  error?: string;
  empty?: string;
  retry?: () => void;
}) {
  if (loading)
    return (
      <div className="panel-state" role="status">
        <LoaderCircle className="spin" size={17} /> Loading ledger data…
      </div>
    );
  if (error)
    return (
      <div className="panel-state state-error" role="alert">
        <AlertCircle size={18} aria-hidden="true" />
        <span>{error}</span>
        {retry && (
          <button
            className="button button-secondary button-small"
            onClick={retry}
          >
            Retry
          </button>
        )}
      </div>
    );
  if (empty) return <div className="panel-state">{empty}</div>;
  return null;
}

export function Feedback({ error, notice }: { error: string; notice: string }) {
  if (error)
    return (
      <div className="feedback feedback-error" role="alert">
        <AlertCircle size={17} aria-hidden="true" />
        {error}
      </div>
    );
  if (notice)
    return (
      <div className="feedback feedback-success" role="status">
        <CheckCircle2 size={17} aria-hidden="true" />
        {notice}
      </div>
    );
  return null;
}

export function AccountSelect({
  id,
  label,
  value,
  accounts,
  onChange,
  exclude,
  blank = 'Select an account',
  required = false,
}: {
  id: string;
  label: string;
  value: string;
  accounts: Account[];
  onChange: (id: string) => void;
  exclude?: string;
  blank?: string;
  required?: boolean;
}) {
  return (
    <label className="field" htmlFor={id}>
      <span>{label}</span>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required={required}
      >
        <option value="">{blank}</option>
        {accounts
          .filter((account) => account.id !== exclude)
          .map((account) => (
            <option key={account.id} value={account.id}>
              {account.name} · {account.code}
            </option>
          ))}
      </select>
    </label>
  );
}

export function Pagination({
  page,
  next,
  onPrevious,
  onNext,
}: {
  page: number;
  next: string | null;
  onPrevious: () => void;
  onNext: (cursor: string) => void;
}) {
  if (page === 1 && !next) return null;
  return (
    <nav className="pagination" aria-label="Results pages">
      <button
        type="button"
        className="button button-secondary button-small"
        disabled={page === 1}
        onClick={onPrevious}
      >
        <ArrowLeft size={15} aria-hidden="true" /> Previous
      </button>
      <span aria-live="polite">Page {page}</span>
      <button
        type="button"
        className="button button-secondary button-small"
        disabled={!next}
        onClick={() => next && onNext(next)}
      >
        Next <ArrowRight size={15} aria-hidden="true" />
      </button>
    </nav>
  );
}

export function Amount({
  value,
  className = '',
}: {
  value: string | bigint | null;
  className?: string;
}) {
  return (
    <span
      className={`amount ${value !== null && BigInt(value) < 0n ? 'amount-negative' : ''} ${className}`}
    >
      {value === null ? '—' : money(value)}
    </span>
  );
}

export function Busy({
  pending,
  children,
}: {
  pending: boolean;
  children: ReactNode;
}) {
  return (
    <>
      {pending && (
        <LoaderCircle className="spin" size={16} aria-hidden="true" />
      )}
      {children}
    </>
  );
}
