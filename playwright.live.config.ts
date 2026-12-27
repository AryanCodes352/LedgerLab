import { defineConfig } from '@playwright/test';

const web = new URL(process.env.LEDGERLAB_LIVE_WEB_URL ?? 'about:blank');
const api = new URL(process.env.LEDGERLAB_LIVE_API_URL ?? 'about:blank');
if (
  web.protocol !== 'https:' ||
  !/^ledgerlab(?:-[a-z0-9-]+)?\.vercel\.app$/.test(web.hostname) ||
  api.protocol !== 'https:' ||
  !/^ledgerlab(?:-[a-z0-9-]+)?\.onrender\.com$/.test(api.hostname) ||
  web.username ||
  web.password ||
  api.username ||
  api.password
) {
  throw new Error(
    'Set LEDGERLAB_LIVE_WEB_URL and LEDGERLAB_LIVE_API_URL to the verified HTTPS LedgerLab deployment origins.',
  );
}

export default defineConfig({
  testDir: 'apps/web/e2e',
  testMatch: 'live.smoke.ts',
  workers: 1,
  timeout: 150_000,
  outputDir: '.local/dashboard-live/results',
  use: {
    baseURL: web.origin,
    channel: process.env.LEDGERLAB_BROWSER_CHANNEL ?? 'msedge',
    trace: 'retain-on-failure',
  },
});
