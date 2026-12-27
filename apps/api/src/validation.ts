import { ApiError } from './errors.ts';
import type { LedgerDirection } from '../generated/prisma/client.ts';

export interface LineInput {
  accountId: string;
  direction: LedgerDirection;
  amountPaise: bigint;
}

const maxPaise = 9_223_372_036_854_775_807n;
const minPaise = -9_223_372_036_854_775_808n;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const keyPattern = /^[A-Za-z0-9._:-]{1,128}$/;

export function invalid(message: string): never {
  throw new ApiError(400, 'INVALID_INPUT', message);
}

export function object(
  value: unknown,
  fields: readonly string[],
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalid('Expected an object.');
  }
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some((key) => !fields.includes(key))) {
    invalid('Request contains an unknown field.');
  }
  return data;
}

export function optionalText(
  value: unknown,
  field: string,
  max: number,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') invalid(`${field} must be a string.`);
  const text = value.trim();
  // PostgreSQL varchar limits count Unicode characters.
  if (
    !text ||
    [...text].length > max ||
    text.includes('\0') ||
    /[\uD800-\uDFFF]/u.test(text)
  ) {
    invalid(`${field} must contain 1–${max} valid characters.`);
  }
  return text;
}

export function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !uuidPattern.test(value)) {
    invalid(`${field} must be a UUID.`);
  }
  return value.toLowerCase();
}

export function paise(value: unknown, signed = false): bigint {
  const format = signed ? /^(?:0|-?[1-9][0-9]{0,18})$/ : /^[1-9][0-9]{0,18}$/;
  if (typeof value !== 'string' || !format.test(value)) {
    invalid(
      `amountPaise must be a ${signed ? 'signed' : 'positive'} base-10 integer string.`,
    );
  }
  const integer = BigInt(value);
  if (integer < minPaise || integer > maxPaise) {
    invalid('amountPaise exceeds the supported range.');
  }
  return integer;
}

export function idempotencyKey(value: string | undefined): string {
  if (!value || !keyPattern.test(value)) {
    invalid(
      'Idempotency-Key must contain 1–128 letters, digits, dots, underscores, colons or hyphens.',
    );
  }
  return value;
}

export function accountInput(body: unknown) {
  const value = object(body, ['code', 'name']);
  if (
    typeof value.code !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value.code)
  ) {
    invalid(
      'code must use 1–64 letters, digits, underscores or hyphens and begin with a letter or digit.',
    );
  }
  const name = optionalText(value.name, 'name', 120);
  if (name === null) invalid('name is required.');
  return { code: value.code, name };
}

export function journalInput(body: unknown) {
  const value = object(body, ['memo', 'reference', 'lines']);
  if (
    !Array.isArray(value.lines) ||
    value.lines.length < 2 ||
    value.lines.length > 100
  ) {
    invalid('lines must contain 2–100 ledger lines.');
  }
  const entries: unknown[] = value.lines;
  const lines = entries.map((entry): LineInput => {
    const line = object(entry, ['accountId', 'direction', 'amountPaise']);
    if (line.direction !== 'DEBIT' && line.direction !== 'CREDIT') {
      invalid('direction must be DEBIT or CREDIT.');
    }
    return {
      accountId: uuid(line.accountId, 'accountId'),
      direction: line.direction,
      amountPaise: paise(line.amountPaise),
    };
  });
  return {
    memo: optionalText(value.memo, 'memo', 500),
    reference: optionalText(value.reference, 'reference', 120),
    lines,
  };
}

export function transferInput(body: unknown) {
  const value = object(body, [
    'fromAccountId',
    'toAccountId',
    'amountPaise',
    'memo',
    'reference',
  ]);
  const from = uuid(value.fromAccountId, 'fromAccountId');
  const to = uuid(value.toAccountId, 'toAccountId');
  if (from === to) invalid('Transfer accounts must be different.');
  const amountPaise = paise(value.amountPaise);
  const lines: LineInput[] = [
    { accountId: from, direction: 'DEBIT', amountPaise },
    { accountId: to, direction: 'CREDIT', amountPaise },
  ];
  return {
    memo: optionalText(value.memo, 'memo', 500),
    reference: optionalText(value.reference, 'reference', 120),
    lines,
  };
}

export function reversalInput(body: unknown) {
  const value = object(body === undefined ? {} : body, ['memo']);
  return { memo: optionalText(value.memo, 'memo', 500) };
}

export function historyInput(query: unknown) {
  const value = object(query, ['limit', 'cursor', 'accountId']);
  const accountId =
    value.accountId === undefined ? null : uuid(value.accountId, 'accountId');
  const { limit, after } = timestampPage(
    value.limit,
    value.cursor,
    accountId ?? '',
  );
  return {
    accountId,
    limit,
    after: after && { id: after.id, postedAt: after.at },
  };
}

export function pageLimit(value: unknown) {
  const rawLimit = value ?? '25';
  if (typeof rawLimit !== 'string' || !/^(?:[1-9][0-9]?|100)$/.test(rawLimit)) {
    invalid('limit must be an integer from 1 to 100.');
  }
  return Number(rawLimit);
}

export function timestampPage(
  rawLimit: unknown,
  cursor: unknown,
  scope: string,
) {
  const limit = pageLimit(rawLimit);
  if (cursor === undefined) return { limit, after: null };
  if (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{1,220}$/.test(cursor)) {
    invalid('Invalid history cursor.');
  }
  const decoded = Buffer.from(cursor, 'base64url');
  if (decoded.toString('base64url') !== cursor)
    invalid('Invalid history cursor.');
  const [timestamp, id, filter, extra] = decoded.toString('utf8').split('|');
  if (!timestamp || filter !== scope || extra !== undefined) {
    invalid('Invalid cursor for this filter.');
  }
  const at = new Date(timestamp);
  if (!Number.isFinite(at.getTime()) || at.toISOString() !== timestamp) {
    invalid('Invalid history cursor timestamp.');
  }
  return {
    limit,
    after: { id: uuid(id, 'cursor item ID'), at },
  };
}

export function historyCursor(
  id: string,
  postedAt: Date,
  accountId: string | null,
) {
  return timestampCursor(id, postedAt, accountId ?? '');
}

export function timestampCursor(id: string, at: Date, scope: string) {
  return Buffer.from(`${at.toISOString()}|${id}|${scope}`).toString(
    'base64url',
  );
}
