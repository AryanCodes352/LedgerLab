import { Prisma } from '../generated/prisma/client.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function hasPrismaCode(error: unknown, code: string) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === code
  );
}

function postgresCause(error: Prisma.PrismaClientKnownRequestError) {
  // Prisma 7's driver-adapter metadata preserves the original PostgreSQL error fields.
  const adapter = error.meta?.driverAdapterError as
    { cause?: { originalCode?: string; originalMessage?: string } } | undefined;
  return adapter?.cause;
}

export function hasPostgresState(error: unknown, code: string) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    postgresCause(error)?.originalCode === code
  );
}

export function finalizeError(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2010'
  ) {
    const { originalCode: state, originalMessage: message } =
      postgresCause(error) ?? {};
    if (state === '23514' && typeof message === 'string') {
      if (message.includes('"accounts_restricted_balance"')) {
        throw new ApiError(
          422,
          'INSUFFICIENT_FUNDS',
          'A restricted account has insufficient funds.',
        );
      }
      throw new ApiError(
        422,
        'INVALID_POSTING',
        'The journal violates a posting constraint.',
      );
    }
    if (state === '22003') {
      throw new ApiError(
        422,
        'BALANCE_OUT_OF_RANGE',
        'The posting would exceed the supported balance range.',
      );
    }
  }
  throw error;
}

export function httpError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof URIError)
    return new ApiError(400, 'INVALID_INPUT', 'Invalid URL encoding.');
  if (error instanceof Error && 'type' in error) {
    switch (error.type) {
      case 'entity.parse.failed':
      case 'request.aborted':
      case 'request.size.invalid':
        return new ApiError(
          400,
          'INVALID_JSON',
          'The request body is not valid JSON.',
        );
      case 'entity.too.large':
        return new ApiError(
          413,
          'PAYLOAD_TOO_LARGE',
          'The request body exceeds the size limit for this endpoint.',
        );
      case 'encoding.unsupported':
      case 'charset.unsupported':
        return new ApiError(
          415,
          'UNSUPPORTED_MEDIA_TYPE',
          'Use uncompressed UTF-8 JSON.',
        );
    }
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const state = postgresCause(error)?.originalCode;
    if (
      ['P1001', 'P1002', 'P1017', 'P2024', 'P2028', 'P2034'].includes(
        error.code,
      ) ||
      (state !== undefined &&
        (state.startsWith('08') ||
          ['40001', '40P01', '55P03', '57014'].includes(state)))
    ) {
      return new ApiError(
        503,
        'DATABASE_BUSY',
        'The database is temporarily unavailable. Retry the request.',
      );
    }
  }
  return new ApiError(
    500,
    'INTERNAL_ERROR',
    'The request could not be completed.',
  );
}
