import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

const password = process.env.LEDGERLAB_DASHBOARD_PASSWORD!;
const token = process.env.LEDGERLAB_API_TOKEN!;
const api = process.env.LEDGERLAB_API_URL!;
const origin = process.env.LEDGERLAB_WEB_ORIGIN!;
let fundingId: string;
let reserveId: string;
let settlementId: string;

test.beforeAll(async ({ request }) => {
  execFileSync(process.execPath, ['scripts/seed-demo.mjs'], {
    stdio: 'inherit',
  });
  const accounts = await request.get(`${api}/v1/accounts?limit=100`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(accounts.ok()).toBeTruthy();
  const payload = (await accounts.json()) as {
    items: { id: string; code: string }[];
  };
  fundingId = payload.items.find(
    (account) => account.code === 'LAB_FUNDING',
  )!.id;
  reserveId = payload.items.find(
    (account) => account.code === 'LAB_RESERVE',
  )!.id;
  settlementId = payload.items.find(
    (account) => account.code === 'LAB_SETTLEMENT',
  )!.id;
  const vendorId = payload.items.find(
    (account) => account.code === 'LAB_VENDOR',
  )!.id;
  for (let index = 0; index < 5; index++) {
    const posted = await request.post(`${api}/v1/transfers`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': `browser-history-${index}`,
      },
      data: {
        fromAccountId: fundingId,
        toAccountId: vendorId,
        amountPaise: '100',
        reference: `BROWSER-HISTORY-${index}`,
      },
    });
    expect(posted.status()).toBe(201);
  }
});

async function signIn(page: Page) {
  await page.goto('/sign-in');
  await page.getByLabel('Workspace password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Ledger overview' }),
  ).toBeVisible();
}

test('protects the dashboard and the API without exposing the ledger credential', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByText('Simulated Money Only')).toBeVisible();
  expect((await page.request.get('/api/ledger/accounts')).status()).toBe(401);
  expect(
    (
      await page.request.post('/api/session', {
        headers: { Origin: 'https://outside.invalid' },
        data: { password },
      })
    ).status(),
  ).toBe(403);

  await page
    .getByLabel('Workspace password')
    .fill('incorrect-workspace-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'password is incorrect' }),
  ).toBeVisible();

  const overviewRequest = page.waitForRequest((request) =>
    request.url().endsWith('/api/ledger/overview'),
  );
  await page.getByLabel('Workspace password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const browserHeaders = (await overviewRequest).headers();
  expect(browserHeaders.authorization).toBeUndefined();
  await expect(
    page.getByRole('heading', { name: 'Ledger overview' }),
  ).toBeVisible();
  await expect(
    page.getByText('Operating reserve', { exact: true }),
  ).toBeVisible();
  expect(await page.content()).not.toContain(token);
  const session = (await page.context().cookies()).find(
    (cookie) => cookie.name === 'ledgerlab_session',
  );
  expect(session).toMatchObject({ httpOnly: true, sameSite: 'Strict' });
  expect(
    (
      await page.request.post('/api/ledger/accounts', {
        headers: { Origin: 'https://outside.invalid' },
        data: { code: 'OUTSIDE', name: 'Outside' },
      })
    ).status(),
  ).toBe(403);
  expect((await page.request.get('/api/ledger/not-allowlisted')).status()).toBe(
    404,
  );
  await page.screenshot({
    path: '.local/dashboard-e2e/overview.png',
    fullPage: true,
  });
  await page.getByRole('link', { name: 'Skip to workspace' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#workspace')).toBeFocused();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  expect((await page.request.get('/api/ledger/accounts')).status()).toBe(401);
});

test('creates an account, transfers exact paise, inspects both sides and reverses the posting', async ({
  page,
}) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Accounts', exact: true }).click();
  await page.getByLabel('Account name').fill('Browser reserve');
  await page.getByLabel('Account code').fill('BROWSER_RESERVE');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Browser reserve created.' }),
  ).toBeVisible();
  await expect(
    page.getByRole('row').filter({ hasText: 'Browser reserve' }),
  ).toContainText('₹0.00');

  await page.getByRole('link', { name: 'Transfers', exact: true }).click();
  await page.getByLabel('From account').selectOption(fundingId);
  await page
    .getByLabel('To account')
    .selectOption({ label: 'Browser reserve · BROWSER_RESERVE' });
  await page.getByLabel('Amount (INR)').fill('12.34');
  await page.getByLabel('Reference (optional)').fill('BROWSER-PAYOUT');
  await page.getByRole('button', { name: 'Post transfer' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Transfer of ₹12.34 posted.' }),
  ).toBeVisible();
  await page.getByRole('link', { name: 'Inspect posted journal' }).click();
  await expect(page.getByText('Balanced', { exact: true })).toBeVisible();
  const lines = page.getByRole('region', { name: 'Debit and credit lines' });
  await expect(
    lines.getByRole('row').filter({ hasText: 'Simulation funding' }),
  ).toContainText('₹12.34');
  await expect(
    lines.getByRole('row').filter({ hasText: 'Browser reserve' }),
  ).toContainText('₹12.34');

  await page.getByRole('button', { name: 'Reverse journal' }).click();
  await page
    .getByLabel('Reversal memo (optional)')
    .fill('Browser verification');
  await page.getByRole('button', { name: 'Confirm reversal' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Reversal posted.' }),
  ).toBeVisible();
  await expect(
    page.getByText('Browser verification', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText('Page 2', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Accounts', exact: true }).click();
  await expect(
    page.getByRole('row').filter({ hasText: 'Browser reserve' }),
  ).toContainText('₹0.00');
  await page.getByRole('link', { name: 'Transfers', exact: true }).click();
  await page
    .getByLabel('From account')
    .selectOption({ label: 'Browser reserve · BROWSER_RESERVE' });
  await page.getByLabel('To account').selectOption(fundingId);
  await page.getByLabel('Amount (INR)').fill('1.00');
  await page.getByRole('button', { name: 'Post transfer' }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'insufficient funds' }),
  ).toBeVisible();
});

test('uploads CSV and JSON, exports filtered discrepancies and explores audit and benchmark data on mobile', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await page.getByRole('link', { name: 'Reconciliation', exact: true }).click();
  await page.getByLabel('Statement account').selectOption(reserveId);
  await page.getByLabel('Statement file').setInputFiles({
    name: 'browser-reserve.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      'reference,amountPaise\nLAB-FUND-RESERVE,24275001\nEXTRA-BROWSER,1\n',
    ),
  });
  await page.getByRole('button', { name: 'Reconcile statement' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Statement reconciled.' }),
  ).toBeVisible();
  await page.getByLabel('Discrepancy type').selectOption('AMOUNT_MISMATCH');
  await expect(
    page.getByRole('row').filter({ hasText: 'LAB-FUND-RESERVE' }),
  ).toContainText('Amount mismatch');
  await expect(
    page.getByRole('row').filter({ hasText: 'EXTRA-BROWSER' }),
  ).toHaveCount(0);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const exported = await download;
  const contents = await readFile((await exported.path())!, 'utf8');
  expect(contents).toContain('AMOUNT_MISMATCH');
  expect(contents).not.toContain('EXTRA-BROWSER');

  await page.getByLabel('Statement account').selectOption(settlementId);
  await page.getByLabel('Statement file').setInputFiles({
    name: 'browser-settlement.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify([
        { reference: 'LAB-FUND-SETTLEMENT', amountPaise: '14480000' },
      ]),
    ),
  });
  await page.getByRole('button', { name: 'Reconcile statement' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: '0 discrepancies found.' }),
  ).toBeVisible();
  await expect(
    page.getByText('No discrepancies match this view.'),
  ).toBeVisible();

  await page.getByRole('link', { name: 'Audit trail', exact: true }).click();
  await page.getByLabel('Audit account').selectOption(settlementId);
  await page.getByLabel('Event type').selectOption('RECONCILIATION_COMPLETED');
  await expect(
    page.getByRole('row').filter({ hasText: 'Reconciliation completed' }),
  ).toContainText('ledgerlab_runtime');
  await page.getByRole('link', { name: 'Benchmarks', exact: true }).click();
  await expect(
    page.getByText('Historical test results', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'p95 latency' }).click();
  await expect(
    page.getByRole('button', { name: 'p95 latency' }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(
    page.getByText('Balance projection mismatches', { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  expect(new URL(page.url()).origin).toBe(origin);
  await page.screenshot({
    path: '.local/dashboard-e2e/mobile.png',
    fullPage: true,
  });
});
