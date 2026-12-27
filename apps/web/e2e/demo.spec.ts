import { expect, test } from '@playwright/test';

test('recruiters receive private workspaces and reset only their own demo', async ({
  browser,
  baseURL,
  request,
}) => {
  const first = await browser.newContext({ baseURL });
  const second = await browser.newContext({ baseURL });
  try {
    const one = await first.newPage();
    const two = await second.newPage();
    for (const page of [one, two]) {
      await page.goto('/');
      await expect(
        page.getByRole('heading', { name: 'Open a recruiter demo' }),
      ).toBeVisible();
      await expect(page.getByLabel('Workspace password')).toHaveCount(0);
      await page.getByRole('button', { name: 'Start private demo' }).click();
      await expect(
        page.getByRole('heading', { name: 'Ledger overview' }),
      ).toBeVisible();
    }
    await expect(one.getByText('DEMO-OPENING', { exact: true })).toBeVisible();
    await one.screenshot({
      path: '.local/dashboard-e2e/recruiter.png',
      fullPage: true,
    });
    await one.getByRole('link', { name: 'Accounts', exact: true }).click();
    await one.getByLabel('Account name').fill('Private recruiter account');
    await one.getByLabel('Account code').fill('PRIVATE_DEMO');
    await one.getByRole('button', { name: 'Create account' }).click();
    await expect(
      one.getByRole('row').filter({ hasText: 'Private recruiter account' }),
    ).toBeVisible();

    const a = (await (
      await one.request.get('/api/ledger/accounts')
    ).json()) as { items: { id: string; code: string }[] };
    const b = (await (
      await two.request.get('/api/ledger/accounts')
    ).json()) as { items: { id: string; code: string }[] };
    const privateId = a.items.find(({ code }) => code === 'PRIVATE_DEMO')!.id;
    expect(b.items).toHaveLength(3);
    expect(b.items.some(({ id }) => id === privateId)).toBe(false);
    expect(
      (await two.request.get(`/api/ledger/accounts/${privateId}`)).status(),
    ).toBe(404);
    const bBefore = b.items.map(({ id }) => id);

    const old = (await first.cookies()).find(
      ({ name }) => name === 'ledgerlab_session',
    )!;
    one.once('dialog', (dialog) => dialog.accept());
    await one.getByRole('button', { name: 'Reset demo' }).click();
    await expect(
      one.getByRole('heading', { name: 'Ledger overview' }),
    ).toBeVisible();
    await expect(one.getByText('DEMO-OPENING', { exact: true })).toBeVisible();
    expect(
      (await one.request.get(`/api/ledger/accounts/${privateId}`)).status(),
    ).toBe(404);
    const stale = await request.get('/api/ledger/accounts', {
      headers: { Cookie: `${old.name}=${old.value}` },
    });
    expect(stale.status()).toBe(410);
    const bAfter = (await (
      await two.request.get('/api/ledger/accounts')
    ).json()) as { items: { id: string }[] };
    expect(bAfter.items.map(({ id }) => id)).toEqual(bBefore);
  } finally {
    await first.close();
    await second.close();
  }
});
