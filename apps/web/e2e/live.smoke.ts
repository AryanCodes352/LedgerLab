import { expect, test } from '@playwright/test';

test('checks the public deployment with one isolated recruiter session', async ({
  page,
  request,
}) => {
  const api = new URL(process.env.LEDGERLAB_LIVE_API_URL!);
  const health = await request.get(new URL('/healthz', api).href, {
    timeout: 100_000,
  });
  expect(health.status()).toBe(200);
  expect(await health.json()).toEqual({ status: 'ok' });

  expect((await request.get(new URL('/v1/accounts', api).href)).status()).toBe(
    401,
  );
  const crossOrigin = await request.get(new URL('/v1/accounts', api).href, {
    headers: { Origin: 'https://outside.invalid' },
  });
  expect(crossOrigin.status()).toBe(403);
  expect(crossOrigin.headers()['access-control-allow-origin']).toBeUndefined();

  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: 'Open a recruiter demo' }),
  ).toBeVisible();
  expect((await page.request.get('/api/ledger/accounts')).status()).toBe(401);
  await page.getByRole('button', { name: 'Start private demo' }).click();
  await expect(page.getByText('DEMO-OPENING', { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  const cookie = (await page.context().cookies()).find(
    ({ name }) => name === '__Host-ledgerlab_session',
  );
  expect(cookie).toMatchObject({
    secure: true,
    httpOnly: true,
    sameSite: 'Strict',
  });

  await page.getByRole('link', { name: 'Transfers', exact: true }).click();
  await page
    .getByLabel('From account')
    .selectOption({ label: 'Operating reserve · DEMO_RESERVE' });
  await page
    .getByLabel('To account')
    .selectOption({ label: 'Vendor clearing · DEMO_CLEARING' });
  await page.getByLabel('Amount (INR)').fill('1.00');
  await page.getByRole('button', { name: 'Post transfer' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Transfer of ₹1.00 posted.' }),
  ).toBeVisible();
  await page.getByRole('link', { name: 'Inspect posted journal' }).click();
  await expect(page.getByText('Balanced', { exact: true })).toBeVisible();
  await page.screenshot({
    path: '.local/dashboard-live/journal.png',
    fullPage: true,
  });
});
