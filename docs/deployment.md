# Deployment and release gates

LedgerLab is a simulated portfolio preview. Use a dedicated project or service for LedgerLab in each provider. Pairpad and ReviewPilot keep their current services, projects, branches, settings and credentials.

## Deployment status

| Gate                   | Status                                                                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Render Free            | Verified 12.03 of 750 instance hours, 4 of 25 service slots, 139 MB of 5 GB bandwidth, and 4 of 500 pipeline minutes used. No card on file.                          |
| Neon Free              | Verified $0 plan and project capacity. New project allowance of 1 GB storage and 100 compute hours. Only PostgreSQL enabled.                                         |
| Vercel Hobby           | Verified project headroom, zero build minutes, 172 of 1 million function invocations, and 6.17 MB of 100 GB fast data transfer used.                                 |
| Public source          | [LedgerLab on GitHub](https://github.com/AryanCodes352/LedgerLab)                                                                                                    |
| Production smoke tests | Passed against the [public Vercel dashboard](https://ledgerlab-aryancodes352.vercel.app) and [Render health check](https://ledgerlab-api-fx5t.onrender.com/healthz). |

The usage figures are snapshots recorded before provisioning on December 27, 2026. Read the current account dashboards before provisioning additional resources or redeploying at scale.

The initial production deployment used commit `8731363711aef596bd750b17a72f7ac9a61f648c`. The editorial dashboard was redeployed to the same Vercel Hobby project from commit `962cc766a47ac6773ef05f28c0685a6249b9df86`. The API and database stayed on the original deployment, with all five Prisma migrations applied. The live browser smoke verified HTTPS, rejection of unauthenticated and direct cross-origin requests, secure session cookie flags, a private seeded workspace, and the balanced journal for a single ₹1.00 simulated transfer. [Live journal screenshot](screenshots/live-journal.png)

- **Render Free.** Confirm a free service slot, available workspace Free instance hours, outbound bandwidth, and build pipeline minutes. These limits can affect other services in the same workspace. Confirm there is no payment method that could trigger overage billing. Keep existing services and billing settings intact. [Render Free](https://render.com/docs/free) · [Render billing FAQ](https://render.com/docs/faq)
- **Neon Free.** Confirm project count, organization storage headroom, and the new project's compute, storage and transfer allowances. Use a separate project and its main branch. Keep the default suspend behavior and skip paid add-ons. [Neon plans](https://neon.com/docs/introduction/plans)
- **Vercel Hobby.** Confirm the team is on Hobby and has project, build, function and data-transfer headroom. Use a single noncommercial production project for the portfolio preview. Keep any optional metered add-ons and continuous preview deployments disabled. [Vercel Hobby](https://vercel.com/docs/plans/hobby) · [Vercel limits](https://vercel.com/docs/limits)

If any provider requires a payment method, a paid plan or a change to another project, stop at that gate.

## Provision the dedicated stack

1. **GitHub.** Publish the checked, secret-free LedgerLab source as a new public repository under the authorized account. Include the MIT license, screenshots, architecture, benchmark evidence and release notes. Keep GitHub authentication in a supported credential manager. Environment files, test traces and provider credentials belong outside the repository.
2. **Neon.** Create the dedicated Free project and database. Apply Prisma migrations with a TLS-verified owner URL supplied as `DATABASE_URL`. From the repository root, run `npm ci` and `npm run db:migrate`. Create a fresh `ledgerlab_runtime` login with an independently generated password. Keep it out of privileged memberships and grant it CONNECT to the dedicated database. Apply [runtime-permissions.sql](../scripts/runtime-permissions.sql) as the migration owner. Create the runtime login with SQL rather than a console role that automatically attaches administrative memberships, then verify it. Use the direct runtime URL with `sslmode=verify-full` for the API. Keep the owner URL separate. [Neon TLS verification](https://neon.com/docs/connect/connect-securely)
3. **Render.** Create a new Free service using [render.yaml](../render.yaml) or its equivalent settings. Confirm Free and the repository root. Set `APP_DATABASE_URL` to the Neon runtime URL and generate an independent bearer token for `LEDGERLAB_API_TOKEN`. Deploy the selected revision manually. Confirm the HTTPS `onrender.com` health endpoint. The API verifies TLS on the PostgreSQL client socket and separately checks runtime privileges at startup.
4. **Vercel.** Create a new Hobby project with `apps/web` as its root and monorepo files available to the build. Select Node.js 24. Set `LEDGERLAB_PUBLIC_DEMO=1`, `LEDGERLAB_REQUIRE_HTTPS=1`, `LEDGERLAB_API_URL` to the Render HTTPS origin and `LEDGERLAB_WEB_ORIGIN` to the exact production Vercel HTTPS origin. Set the same server-only API bearer and a different session signing secret. Leave the operator password and all database URLs out of the hosted web environment. Deploy a clean Git snapshot explicitly. [Vercel monorepos](https://vercel.com/docs/monorepos/monorepo-faq)
5. **Verify and release.** Run the local checks below, then one live smoke against the verified LedgerLab domains. Confirm the public browser loads, starts an isolated workspace and inspects a posted journal. Confirm the direct API denies guest-origin requests and private data requires authentication. Add the measured live URL to the README and publish the release notes. Keep destructive operations and stress runs on local disposable databases.

For the runtime login, a PostgreSQL owner can create a standalone role using a secret entered through the authenticated console or psql's `\password` command, then apply the grants.

```sql
CREATE ROLE ledgerlab_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOINHERIT NOREPLICATION NOBYPASSRLS;
```

Set its separate password outside source control. On a dedicated database named `ledgerlab`, run `REVOKE CONNECT, TEMPORARY ON DATABASE ledgerlab FROM PUBLIC` and then `GRANT CONNECT ON DATABASE ledgerlab TO ledgerlab_runtime`. Reapply the grants after future migrations only in the dedicated LedgerLab database.

## Checks

```sh
npm run lint
npm run typecheck
npm run format:check
npm run security
npm test
npm run test:e2e
npm run test:e2e:demo
```

Run `npm run scan:release` with Gitleaks on PATH or `GITLEAKS_PATH` set to its verified executable. It runs a redacted scan on Git-tracked and non-ignored release files. Review the resulting file list before publishing. The live test is opt-in and requires `LEDGERLAB_LIVE_WEB_URL` and `LEDGERLAB_LIVE_API_URL` pointing to the verified production origins.

```sh
npm run test:smoke:live
```

## Recruiter demo boundaries

Hosted mode disables the local operator sign-in and uses a one-hour signed, strictly same-site HttpOnly session cookie for a private seeded workspace. The Next.js gateway checks the exact request origin on writes, derives workspace scope from the validated cookie, forwards a server-side bearer and allowlists ledger routes. The hosted Express API requires HTTPS at Render's edge, rejects browser-origin traffic, and enforces an active workspace and request caps. PostgreSQL checks that ledger lines and their accounts belong to the same workspace. The runtime role cannot change balance projections, authorize overdrafts, alter schema or append audit records directly.

A demo allows 48 write attempts and CSV or JSON uploads of at most 64 KiB and 250 rows. The database limits provisioning to 12 workspaces per rolling hour and 256 over the life of the database. Reset retires the existing workspace and provisions a fresh one atomically. Retired and expired rows retain immutable journal and audit history. The API trusts its server-side gateway credentials and enforces workspace scopes in application queries and ledger-line checks. The runtime database role is reserved for the API service.

Expect occasional free-tier cold starts and shared provider limits. This setup targets a noncommercial portfolio preview. Operational recovery starts by reviewing the dedicated LedgerLab service logs and usage. If its finite workspace budget is exhausted, creating a fresh dedicated database requires a new quota check.
