# LedgerLab

**Simulated Money Only**

LedgerLab is a simulated financial operations workspace with a Next.js dashboard, a double-entry PostgreSQL ledger, statement reconciliation, immutable audit history and a repeatable 10,000-posting local stress suite.

**[Open the live recruiter demo](https://ledgerlab-aryancodes352.vercel.app).** Start a private, one-hour workspace with seeded accounts and reset it from the dashboard. The free-tier API may take a moment to wake up.

![LedgerLab dashboard with balances, recent activity and a historical benchmark chart](docs/screenshots/dashboard.png)

[Recruiter workspace screenshot](docs/screenshots/recruiter-demo.png) · [Live journal screenshot](docs/screenshots/live-journal.png) · [Mobile benchmarks screenshot](docs/screenshots/benchmarks-mobile.png) · [Deployment and verification](docs/deployment.md)

## Run locally

Use Node.js 22.18+, 24.11+ or 26+ on a supported Node release line and npm workspaces. The local scripts use packaged PostgreSQL binaries for Windows x64, macOS x64/arm64 and Linux x64/arm64. On Linux, run them as a regular user.

```sh
npm ci
npm test
npm run lint
npm run typecheck
npm run format:check
npm run security
```

`npm run test:stress` runs the 10,000-posting benchmark against a separate disposable local cluster. It writes the benchmark report under `.local/benchmarks/`.

`npm test` creates a fresh loopback-only PostgreSQL cluster, applies the migrations, grants restricted runtime privileges, generates Prisma Client and runs the SQL and HTTP integration tests in Vitest. It removes the temporary cluster after the run. If running type checking independently after a fresh install, run `npm run db:generate` first.

For a persistent development database, run `npm run db:local` and keep that terminal open. The database listens on `127.0.0.1:55432`, and the connection settings are in the ignored `.local/dev/connection.env` file. Stop the server with Ctrl+C and rerun the command to reuse the database.

To start the API, copy the `APP_DATABASE_URL` line from that connection file into `apps/api/.env`. Set `LEDGERLAB_API_TOKEN` in the same file to a randomly generated token. Generate one with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Run `npm run db:generate` and `npm run api:start` from the root. The API listens on `http://127.0.0.1:3001` by default and accepts an optional `PORT`. Use the token as a bearer credential on versioned routes.

### Dashboard

Copy [the web environment example](apps/web/.env.example) to `apps/web/.env.local`. Use the API's token as `LEDGERLAB_API_TOKEN`, set a separate workspace password of at least 16 characters, and generate an independent session secret of at least 32 characters. The API and dashboard origins default to `http://127.0.0.1:3001` and `http://127.0.0.1:3000`. Use the configured dashboard origin when signing in.

With PostgreSQL and the API running, start the dashboard with `npm run web:dev`. Sign in with the workspace password. For a populated local workspace, `npm run db:demo` provisions a simulation funding account and posts a repeatable set of actual ledger transfers. This command uses the local database owner's credentials only to provision the funding source. The dashboard uses the same API for demo and operator-created data.

Run `npm run test:e2e` to build the dashboard and exercise it in an installed Microsoft Edge browser against a disposable PostgreSQL instance. Set `LEDGERLAB_BROWSER_CHANNEL=chrome` to use an installed Google Chrome browser instead. Playwright screenshots and failure traces are written under `.local/dashboard-e2e/`.

For an existing local PostgreSQL instance, create a dedicated database and a separate `ledgerlab_runtime` login with CONNECT access. Use the database owner URL as `DATABASE_URL` and run `npm run db:migrate` from the root. Then apply [the runtime grants](scripts/runtime-permissions.sql) as the owner. Give the application the runtime connection URL through `APP_DATABASE_URL`. Use a disposable database when running the integration suite with custom connection settings.

## Design

- [Architecture and posting sequence](docs/architecture.md)
- [Database ER diagram and constraints](docs/database.md)
- [HTTP API reference](docs/api.md)
- [Local benchmark methodology and results](docs/performance.md)
- [Release notes](docs/release-notes.md)
- [Resume bullets and interview questions](docs/portfolio.md)

Balances use signed INR paise. A posting commits its journal, lines, account projections and idempotency outcome together. Posted rows are immutable and corrections append exact inverses.

Licensed under the [MIT License](LICENSE).
