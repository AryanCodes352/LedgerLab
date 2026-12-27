import 'dotenv/config';
import { once } from 'node:events';
import { createApp } from './app.ts';
import { createLedgerClient, verifyDatabaseTransport } from './db.ts';
import { runtimePolicy } from './runtime-policy.ts';

const databaseUrl = process.env.APP_DATABASE_URL;
const apiToken = process.env.LEDGERLAB_API_TOKEN;
const rawPort = process.env.PORT ?? '3001';
const port = Number(rawPort);
const demoMode = process.env.LEDGERLAB_PUBLIC_DEMO === '1';
const render = process.env.RENDER === 'true';
const requireHttps = render || process.env.LEDGERLAB_REQUIRE_HTTPS === '1';
if (
  !databaseUrl ||
  !apiToken ||
  !/^\d{1,5}$/.test(rawPort) ||
  port < 1 ||
  port > 65_535
) {
  throw new Error(
    'Set APP_DATABASE_URL and LEDGERLAB_API_TOKEN, with PORT optionally set to 1–65535.',
  );
}

if (requireHttps) {
  const connection = new URL(databaseUrl);
  if (
    !demoMode ||
    connection.username !== 'ledgerlab_runtime' ||
    connection.searchParams.get('sslmode') !== 'verify-full'
  ) {
    throw new Error(
      'Hosted LedgerLab requires demo-only mode and a TLS-verified ledgerlab_runtime connection.',
    );
  }
}

const db = createLedgerClient(databaseUrl);
try {
  const app = createApp({ db, apiToken, demoMode, requireHttps });
  if (requireHttps) {
    await verifyDatabaseTransport(databaseUrl);
    const policy = await runtimePolicy(db);
    if (!policy?.restricted)
      throw new Error('Hosted database role failed the permission checks.');
  } else {
    await db.$queryRaw`SELECT 1`;
  }
  const host = render ? '0.0.0.0' : '127.0.0.1';
  const server = app.listen(port, host);
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  await once(server, 'listening');
  console.log(`LedgerLab API listening on ${host}:${port}`);

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close(async (error) => {
      try {
        await db.$disconnect();
        if (error) process.exitCode = 1;
      } catch {
        process.exitCode = 1;
      }
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch {
  console.error(
    'LedgerLab API could not start. Check the token, port and runtime database connection.',
  );
  await db.$disconnect();
  process.exitCode = 1;
}
