import { defineConfig } from '@playwright/test';
import { executablePath } from './tests/helpers/panel-chrome.js';
import { sharedConfig } from './tests/helpers/playwright-config.js';

export default defineConfig({
  ...sharedConfig,
  globalSetup: ['./tests/helpers/panel-chrome.ts', sharedConfig.globalSetup],
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  workers: 3,
  timeout: 40000,
  expect: { timeout: 10000 },
  use: {
    browserName: 'chromium',
    channel: executablePath ? undefined : 'chrome',
    launchOptions: { executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] },
    viewport: { width: 1600, height: 1000 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
