import { defineConfig } from '@playwright/test';

const web = process.env.LEDGERLAB_WEB_ORIGIN;
const api = process.env.LEDGERLAB_API_URL;
if (!web || !api)
  throw new Error(
    'Run npm run test:e2e to start the disposable local environment.',
  );

export default defineConfig({
  testDir: 'apps/web/e2e',
  workers: 1,
  timeout: 40_000,
  outputDir: '.local/dashboard-e2e/results',
  use: {
    baseURL: web,
    channel: process.env.LEDGERLAB_BROWSER_CHANNEL ?? 'msedge',
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'node src/server.ts',
      cwd: 'apps/api',
      url: `${api}/healthz`,
      env: { DATABASE_URL: '' },
      timeout: 30_000,
    },
    {
      command: `node ../../node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port ${Number(new URL(web).port)}`,
      cwd: 'apps/web',
      url: `${web}/sign-in`,
      env: {
        DATABASE_URL: '',
        APP_DATABASE_URL: '',
        NEXT_TELEMETRY_DISABLED: '1',
      },
      timeout: 30_000,
    },
  ],
});
