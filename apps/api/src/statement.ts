import { MIMEType } from 'node:util';
import type { StatementFormat } from '../generated/prisma/client.ts';
import { ApiError } from './errors.ts';
import { invalid, object, optionalText, paise, uuid } from './validation.ts';

export const statementByteLimit = 512 * 1024;
const statementRowLimit = 5_000;

export interface StatementRow {
  reference: string;
  amountPaise: string;
}

export function statementFormat(header: string | undefined): StatementFormat {
  try {
    const media = new MIMEType(header ?? '');
    const charset = media.params.get('charset');
    if (!charset || charset.toLowerCase() === 'utf-8') {
      if (media.essence === 'text/csv') return 'CSV';
      if (media.essence === 'application/json') return 'JSON';
    }
  } catch {
    // Missing or malformed Content-Type uses the same response as unsupported types.
  }
  throw new ApiError(
    415,
    'UNSUPPORTED_MEDIA_TYPE',
    'Use UTF-8 text/csv or application/json.',
  );
}

function date(value: unknown, name: string): string {
  if (
    typeof value !== 'string' ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) ||
    value.startsWith('0000-')
  ) {
    invalid(`${name} must be a UTC calendar date (YYYY-MM-DD).`);
  }
  const day = new Date(`${value}T00:00:00.000Z`);
  if (
    !Number.isFinite(day.getTime()) ||
    day.toISOString().slice(0, 10) !== value
  ) {
    invalid(`${name} must be a real UTC calendar date.`);
  }
  return value;
}

export function statementScope(query: unknown, filename: string | undefined) {
  const value = object(query, ['accountId', 'from', 'to']);
  const accountId = uuid(value.accountId, 'accountId');
  const from = date(value.from, 'from');
  const to = date(value.to, 'to');
  if (from >= to) invalid('from must be earlier than the exclusive to date.');
  const sourceName = optionalText(filename, 'X-Source-Name', 255);
  if (sourceName === null) invalid('X-Source-Name is required.');
  return { accountId, from, to, sourceName };
}

function* csvRecords(text: string) {
  let record: string[] = [];
  let field = '';
  let state: 'start' | 'plain' | 'quoted' | 'closed' = 'start';

  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (state === 'quoted') {
      if (character !== '"') {
        field += character;
      } else if (text[index + 1] === '"') {
        field += '"';
        index++;
      } else {
        state = 'closed';
      }
      continue;
    }

    if (character === ',' || character === '\n' || character === '\r') {
      record.push(field);
      field = '';
      state = 'start';
      if (character !== ',') {
        if (character === '\r') {
          if (text[index + 1] !== '\n')
            invalid('CSV record endings must use LF or CRLF.');
          index++;
        }
        yield record;
        record = [];
      }
    } else if (character === '"' && state === 'start') {
      state = 'quoted';
    } else {
      if (state === 'closed' || character === '"')
        invalid('Invalid CSV field quoting.');
      field += character;
      state = 'plain';
    }
  }

  if (state === 'quoted') invalid('Unterminated quoted CSV field.');
  if (state !== 'start' || record.length > 0) yield [...record, field];
}

function row(
  reference: unknown,
  amount: unknown,
  rowNumber: number,
): StatementRow {
  const value = optionalText(reference, `reference on row ${rowNumber}`, 120);
  if (value === null) invalid(`reference is required on row ${rowNumber}.`);
  return { reference: value, amountPaise: paise(amount, true).toString() };
}

function tooManyRows(limit: number): never {
  throw new ApiError(
    413,
    'STATEMENT_ROW_LIMIT',
    `A statement may contain up to ${limit.toLocaleString('en-US')} rows.`,
  );
}

export function parseStatement(
  body: unknown,
  format: StatementFormat,
  limit = statementRowLimit,
) {
  if (!Buffer.isBuffer(body) || body.length === 0)
    invalid('A statement body is required.');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    invalid('Statement data must be valid UTF-8.');
  }

  if (format === 'JSON') {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ApiError(
        400,
        'INVALID_JSON',
        'The statement body is not valid JSON.',
      );
    }
    if (!Array.isArray(data))
      invalid('A JSON statement must be an array of rows.');
    if (data.length > limit) tooManyRows(limit);
    const entries: unknown[] = data;
    return entries.map((entry, index) => {
      const fields = object(entry, ['reference', 'amountPaise']);
      return row(fields.reference, fields.amountPaise, index + 1);
    });
  }

  const records = csvRecords(text);
  const header = records.next().value;
  if (
    header?.length !== 2 ||
    header[0] !== 'reference' ||
    header[1] !== 'amountPaise'
  ) {
    invalid('CSV header must be reference,amountPaise.');
  }
  const rows: StatementRow[] = [];
  for (const fields of records) {
    if (rows.length >= limit) tooManyRows(limit);
    const number = rows.length + 1;
    if (fields.length !== 2)
      invalid(`CSV row ${number} must contain exactly two fields.`);
    rows.push(row(fields[0], fields[1], number));
  }
  return rows;
}
