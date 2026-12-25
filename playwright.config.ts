import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const ci = Boolean(process.env['CI']);

// macOS 27 protects Firefox's shared data folder, which stops the test browser from
// starting. An empty folder of its own avoids that. Remove once Playwright ships the fix:
// https://github.com/microsoft/playwright/issues/42768
function firefoxLaunchOptions() {
  if (process.platform !== 'darwin') return {};
  const home = join(tmpdir(), 'sable-atlas-firefox');
  mkdirSync(home, { recursive: true });
  return { env: { ...process.env, CFFIXED_USER_HOME: home } };
}

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: true,
  forbidOnly: ci,
  reporter: ci ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL: 'http://localhost:4173', trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: devices['Desktop Chrome'] },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'], launchOptions: firefoxLaunchOptions() },
    },
    { name: 'webkit', use: devices['Desktop Safari'] },
  ],
  webServer: [
    {
      command: 'npm run build && npm run preview -w @sable/client',
      url: 'http://localhost:4173',
      reuseExistingServer: false,
    },
    {
      // A page that only runs the storage tests. It isn't part of the app.
      command: 'npx vite tests/storage --port 4174 --strictPort',
      url: 'http://localhost:4174',
      reuseExistingServer: false,
    },
  ],
});
