import { defineConfig, devices } from "@playwright/test";

const testPort = Number(process.env.PLAYWRIGHT_PORT || 3010);
if (!Number.isInteger(testPort) || testPort < 1024 || testPort > 65535) throw new Error("Invalid Playwright port");
const production = process.env.PLAYWRIGHT_PRODUCTION === '1';
const workers = Number(process.env.PLAYWRIGHT_WORKERS || 2);
if (!Number.isInteger(workers) || workers < 1 || workers > 4) throw new Error('Invalid Playwright workers');

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: ["record-store.spec.ts", "offline-audio.spec.ts", "mining-sound.spec.ts", "immersive.spec.ts", "lyric-timing.spec.ts", "site-shell.spec.ts", "session-recovery.spec.ts", "familiar.spec.ts", "email-password.spec.ts", "android-nav.spec.ts", "system-back.spec.ts", "heartbeat.spec.ts"],
  workers,
  fullyParallel: true,
  grepInvert: process.env.PLAYWRIGHT_MINING_WEBKIT_POLICY ? undefined : /@webkit-cold/,
  retries: 0,
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || `http://127.0.0.1:${testPort}`,
    trace: "on-first-retry",
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : undefined
  },
  webServer: {
    command: `npm run ${production ? 'start' : 'dev'} -- --hostname 127.0.0.1 --port ${testPort}`,
    url: process.env.PLAYWRIGHT_BASE_URL || `http://127.0.0.1:${testPort}`,
    reuseExistingServer: !process.env.PLAYWRIGHT_ISOLATED
  },
  projects: process.env.PLAYWRIGHT_MOBILE_WEBKIT_PROBE ? [{
    name: 'webkit-mobile-probe',
    use: { ...devices['iPhone 13'], deviceScaleFactor: 1, serviceWorkers: 'block' },
    testMatch: ['mining-sound.spec.ts'],
    grep: /@mobile-lifecycle|@mobile-gate/,
  }] : process.env.PLAYWRIGHT_MINING_WEBKIT_POLICY ? [{
    name: 'webkit-iphone-cold',
    testMatch: ['mining-sound.spec.ts'],
    grep: /@webkit-cold/,
    use: {
      ...devices['iPhone 13'], deviceScaleFactor: 1, serviceWorkers: 'block',
      launchOptions: { args: ['--config-file=' + process.env.PLAYWRIGHT_MINING_WEBKIT_POLICY] },
    },
  }] : [
    {
      name: "chromium-desktop",
      use: { ...devices["Desktop Chrome"] }
    },
    {
      name: "chromium-mobile",
      use: { ...devices["Pixel 7"] }
    }
  ]
});
