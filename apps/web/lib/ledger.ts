export const views = [
  'overview',
  'accounts',
  'transfers',
  'journal',
  'reconciliation',
  'audit',
  'benchmarks',
] as const;
export type View = (typeof views)[number];

export interface Account {
  id: string;
  code: string;
  name: string;
  currency: 'INR';
  balancePaise: string;
  allowOverdraft: boolean;
}

export interface Overview {
  accountCount: number;
  postedJournalCount: number;
  restrictedBalancePaise: string;
}

export interface Journal {
  id: string;
  status: 'POSTED';
  memo: string | null;
  reference: string | null;
  reversalOfId: string | null;
  postedAt: string;
  lines: {
    id: string;
    accountId: string;
    direction: 'DEBIT' | 'CREDIT';
    amountPaise: string;
  }[];
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export const discrepancyKinds = {
  AMOUNT_MISMATCH: 'Amount mismatch',
  MISSING_IN_LEDGER: 'Missing in ledger',
  MISSING_IN_STATEMENT: 'Missing in statement',
  DUPLICATE_REFERENCE: 'Duplicate reference',
};

export interface Discrepancy {
  id: string;
  reference: string;
  kind: keyof typeof discrepancyKinds;
  sourceRow: number | null;
  statementAmountPaise: string | null;
  ledgerAmountPaise: string | null;
}

export interface Batch {
  id: string;
  accountId: string;
  from: string;
  to: string;
  format: 'CSV' | 'JSON';
  sourceName: string;
  status: 'COMPLETED';
  createdAt: string;
  completedAt: string;
  summary: {
    matchedReferences: number;
    statementRows: number;
    ledgerReferences: number;
    duplicateRows: number;
    amountMismatches: number;
    missingInLedger: number;
    missingInStatement: number;
    totalDiscrepancies: number;
  };
}

export type BatchReport = Batch & { discrepancies: Page<Discrepancy> };

export const auditActions = {
  ACCOUNT_CREATED: 'Account created',
  JOURNAL_POSTED: 'Journal posted',
  JOURNAL_REVERSED: 'Journal reversed',
  RECONCILIATION_COMPLETED: 'Reconciliation completed',
};

export interface AuditEvent {
  id: string;
  accountId: string;
  action: keyof typeof auditActions;
  actor: string | null;
  journalEntryId: string | null;
  reconciliationBatchId: string | null;
  occurredAt: string;
}

const integers = new Intl.NumberFormat('en-IN');

export function money(paise: string | bigint) {
  const amount = BigInt(paise);
  const abs = amount < 0n ? -amount : amount;
  return `${amount < 0n ? '−' : ''}₹${integers.format(abs / 100n)}.${String(abs % 100n).padStart(2, '0')}`;
}

export function whole(value: number) {
  return integers.format(value);
}

export function toPaise(rupees: string) {
  const value = rupees.trim();
  if (!/^(?:0|[1-9]\d{0,16})(?:\.\d{1,2})?$/.test(value)) {
    throw new Error('Enter an INR amount with up to two decimal places.');
  }
  const [whole = '0', fractional = ''] = value.split('.');
  const result = BigInt(whole) * 100n + BigInt(fractional.padEnd(2, '0'));
  if (result <= 0n || result > 9_223_372_036_854_775_807n) {
    throw new Error('Enter a positive amount within the ledger limit.');
  }
  return result.toString();
}

const dateTime = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});

export function displayTime(value: string) {
  return dateTime.format(new Date(value));
}

export function utcDay(offset = 0) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export function withQuery(
  path: string,
  params: Record<string, string | null | undefined>,
) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) query.set(key, value);
  }
  return query.size ? `${path}?${query}` : path;
}
