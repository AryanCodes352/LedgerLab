import { TLSSocket } from 'node:tls';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client } from 'pg';
import { PrismaClient } from '../generated/prisma/client.ts';

export async function verifyDatabaseTransport(connectionString: string) {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 10_000,
  });
  try {
    await client.connect();
    // Neon terminates TLS at its proxy. Inspect the authenticated client socket.
    const socket = client.connection.stream;
    if (!(
      socket instanceof TLSSocket &&
      socket.encrypted &&
      socket.authorized
    )) {
      throw new Error('Hosted database requires a verified TLS connection.');
    }
  } finally {
    await client.end();
  }
}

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
