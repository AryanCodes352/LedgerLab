import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.ts';

export function createLedgerClient(connectionString: string) {
  const connection = new URL(connectionString);
  const options = connection.searchParams.get('options');
  // The pg adapter normalizes timestamptz output to UTC, so sessions must emit UTC.
  connection.searchParams.set(
    'options',
    options ? `${options} -c timezone=UTC` : '-c timezone=UTC',
  );
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: connection.href }),
  });
}
