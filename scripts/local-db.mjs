import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = fileURLToPath(new URL('..', import.meta.url));
const localRoot = join(root, '.local');
const api = join(root, 'apps', 'api');
const require = createRequire(join(root, 'package.json'));
const apiRequire = createRequire(join(api, 'package.json'));
const mode = process.argv[2];
if (!['migrate', 'test', 'stress', 'e2e'].includes(mode))
  throw new Error('Expected migrate, test, stress or e2e');
const stress = mode === 'stress';
const e2e = mode === 'e2e';
const demoE2e = e2e && process.argv[3] === 'demo';
const stressLabel = process.argv[3] ?? 'run';
if (stress && !/^[a-z0-9-]{1,32}$/.test(stressLabel)) {
  throw new Error(
    'Use a lowercase benchmark label with letters, digits or hyphens.',
  );
}

const platform = process.platform === 'win32' ? 'windows' : process.platform;
const { initdb, pg_ctl: pgCtl } = await import(
  `@embedded-postgres/${platform}-${process.arch}`
);
const testing = mode !== 'migrate';
mkdirSync(localRoot, { recursive: true });
const cluster = testing
  ? mkdtempSync(join(localRoot, 'test-'))
  : join(localRoot, 'dev');
mkdirSync(cluster, { recursive: true });
const data = join(cluster, 'data');
const log = join(cluster, 'postgres.log');
const credentialsPath = join(cluster, 'credentials.json');
const port = testing ? await availablePort() : 55432;

function availablePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function command(program, args, options = {}) {
  execFileSync(program, args, { stdio: 'inherit', ...options });
}

function secret() {
  return randomBytes(24).toString('hex');
}

function databaseUrl(user, password, database = 'ledgerlab') {
  return `postgresql://${user}:${password}@127.0.0.1:${port}/${database}`;
}

async function withClient(connectionString, callback) {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 5000,
  });
  try {
    await client.connect();
    await callback(client);
  } finally {
    await client.end();
  }
}

function removeTestCluster() {
  const resolved = realpathSync(cluster);
  if (
    dirname(resolved) !== realpathSync(localRoot) ||
    !basename(resolved).startsWith('test-')
  ) {
    throw new Error(
      'Refusing to remove a directory outside the local test cluster',
    );
  }
  rmSync(resolved, { recursive: true, force: true });
}

let started = false;
try {
  if (!existsSync(credentialsPath)) {
    writeFileSync(
      credentialsPath,
      JSON.stringify({ admin: secret(), owner: secret(), runtime: secret() }),
      { mode: 0o600, flag: 'wx' },
    );
  }
  const passwords = JSON.parse(readFileSync(credentialsPath, 'utf8'));
  if (!existsSync(join(data, 'PG_VERSION'))) {
    const passwordFile = join(cluster, 'initdb-password');
    writeFileSync(passwordFile, passwords.admin + '\n', { mode: 0o600 });
    try {
      command(initdb, [
        '-D',
        data,
        '-U',
        'postgres',
        '--auth=scram-sha-256',
        '--locale=C',
        '--encoding=UTF8',
        '--no-instructions',
        '--pwfile=' + passwordFile,
      ]);
    } finally {
      unlinkSync(passwordFile);
    }
    appendFileSync(
      join(data, 'postgresql.conf'),
      "\nlisten_addresses = '127.0.0.1'\nunix_socket_directories = ''\n",
    );
    if (stress) {
      appendFileSync(
        join(data, 'postgresql.conf'),
        "\nlog_lock_waits = on\ndeadlock_timeout = '100ms'\n",
      );
    }
  }

  try {
    command(pgCtl, [
      'start',
      '-D',
      data,
      '-l',
      log,
      '-o',
      `-p ${port}`,
      '-w',
      '-t',
      '15',
    ]);
    started = true;
  } catch (error) {
    if (existsSync(log))
      console.error(
        readFileSync(log, 'utf8').split('\n').slice(-15).join('\n'),
      );
    throw error;
  }

  const ownerUrl = databaseUrl('ledgerlab_owner', passwords.owner);
  const runtimeUrl = databaseUrl('ledgerlab_runtime', passwords.runtime);
  await withClient(
    databaseUrl('postgres', passwords.admin, 'postgres'),
    async (admin) => {
      for (const [name, password] of [
        ['ledgerlab_owner', passwords.owner],
        ['ledgerlab_runtime', passwords.runtime],
      ]) {
        const role = await admin.query(
          'SELECT 1 FROM pg_roles WHERE rolname = $1',
          [name],
        );
        if (role.rowCount === 0) {
          await admin.query(
            `CREATE ROLE ${admin.escapeIdentifier(name)} LOGIN PASSWORD ${admin.escapeLiteral(password)}`,
          );
        }
      }
      const database = await admin.query(
        "SELECT 1 FROM pg_database WHERE datname = 'ledgerlab'",
      );
      if (database.rowCount === 0) {
        await admin.query('CREATE DATABASE ledgerlab OWNER ledgerlab_owner');
      }
      await admin.query('REVOKE ALL ON DATABASE ledgerlab FROM PUBLIC');
      await admin.query(
        'GRANT CONNECT ON DATABASE ledgerlab TO ledgerlab_runtime',
      );
      if (stress) {
        await admin.query('GRANT pg_read_all_stats TO ledgerlab_owner');
      }
    },
  );

  const prisma = join(
    dirname(apiRequire.resolve('prisma/package.json')),
    'build',
    'index.js',
  );
  const env = {
    ...process.env,
    DATABASE_URL: ownerUrl,
    APP_DATABASE_URL: runtimeUrl,
  };
  command(process.execPath, [prisma, 'migrate', 'deploy'], { cwd: api, env });
  await withClient(ownerUrl, (owner) =>
    owner.query(
      readFileSync(join(root, 'scripts', 'runtime-permissions.sql'), 'utf8'),
    ),
  );

  if (testing) {
    command(process.execPath, [prisma, 'generate'], { cwd: api, env });
  }
  if (e2e) {
    const apiPort = await availablePort();
    let webPort = await availablePort();
    while (webPort === apiPort) webPort = await availablePort();
    const browserEnv = {
      ...env,
      PORT: String(apiPort),
      LEDGERLAB_API_URL: `http://127.0.0.1:${apiPort}`,
      LEDGERLAB_WEB_ORIGIN: `http://127.0.0.1:${webPort}`,
      LEDGERLAB_API_TOKEN: secret(),
      LEDGERLAB_DASHBOARD_PASSWORD: secret(),
      LEDGERLAB_SESSION_SECRET: secret(),
      LEDGERLAB_PUBLIC_DEMO: demoE2e ? '1' : '0',
      LEDGERLAB_REQUIRE_HTTPS: '0',
      RENDER: 'false',
      VERCEL: '0',
      NEXT_TELEMETRY_DISABLED: '1',
    };
    command(
      process.execPath,
      [require.resolve('next/dist/bin/next'), 'build', '--webpack'],
      {
        cwd: join(root, 'apps', 'web'),
        env: { ...browserEnv, DATABASE_URL: '', APP_DATABASE_URL: '' },
      },
    );
    const playwright = join(
      dirname(require.resolve('@playwright/test/package.json')),
      'cli.js',
    );
    command(
      process.execPath,
      [playwright, 'test', demoE2e ? 'demo.spec.ts' : 'dashboard.spec.ts'],
      {
        cwd: root,
        env: browserEnv,
      },
    );
  } else if (testing) {
    const vitest = join(
      dirname(require.resolve('vitest/package.json')),
      'vitest.mjs',
    );
    const args = [vitest, 'run'];
    if (stress) {
      const reports = join(localRoot, 'benchmarks');
      mkdirSync(reports, { recursive: true });
      const timestamp = new Date().toISOString().replaceAll(':', '-');
      env.LEDGERLAB_STRESS_REPORT = join(
        reports,
        `${stressLabel}-${timestamp}.json`,
      );
      env.LEDGERLAB_STRESS_PG_LOG = log;
      env.LEDGERLAB_STRESS_LABEL = stressLabel;
      args.push('--config', 'vitest.stress.config.ts');
    }
    command(process.execPath, args, { cwd: root, env });
  } else {
    const connectionFile = join(cluster, 'connection.env');
    writeFileSync(
      connectionFile,
      `DATABASE_URL=${ownerUrl}\nAPP_DATABASE_URL=${runtimeUrl}\n`,
      { mode: 0o600 },
    );
    console.log(
      `LedgerLab PostgreSQL is listening on 127.0.0.1:${port}. Connection settings are in .local/dev/connection.env. Press Ctrl+C to stop.`,
    );
    await new Promise((resolve) => {
      const hold = setInterval(() => {}, 60_000);
      const stop = () => {
        clearInterval(hold);
        resolve();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  }
} finally {
  if (started)
    command(pgCtl, ['stop', '-D', data, '-m', 'fast', '-w', '-t', '15']);
  if (testing) removeTestCluster();
}
