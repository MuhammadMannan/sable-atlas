import { gatewayTests, storageTests } from '@sable/core/testing';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { StoragePage } from '../storage/page';
import { scenarios } from '../storage/scenarios';

declare global {
  interface Window {
    storagePage: StoragePage;
  }
}

async function openPage(page: Page): Promise<Page> {
  await page.goto('http://localhost:4174/');
  await page.waitForFunction(() => 'storagePage' in window);
  return page;
}

const sharedSuites = {
  'IndexedDB passes the shared storage suite': storageTests,
  'The permission gateway over IndexedDB': gatewayTests,
};

for (const [title, tests] of Object.entries(sharedSuites)) {
  test.describe(title, () => {
    for (const { name } of tests) {
      test(name, async ({ page }) => {
        await openPage(page);
        await page.evaluate((item) => window.storagePage.runShared(item), name);
      });
    }
  });
}

test.describe('IndexedDB', () => {
  for (const name of Object.keys(scenarios)) {
    test(name, async ({ page }) => {
      await openPage(page);
      await page.evaluate((item) => window.storagePage.runScenario(item), name);
    });
  }

  test('reports real full storage', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Only Chromium can set a storage limit.');
    await openPage(page);
    const devtools = await page.context().newCDPSession(page);
    await devtools.send('Storage.overrideQuotaForOrigin', {
      origin: 'http://localhost:4174',
      quotaSize: 20_000_000,
    });
    const { saved, intact } = await page.evaluate(() => window.storagePage.fillStorage());
    expect(saved).toBeGreaterThan(0);
    expect(intact).toBe(true);
  });
});

test.describe('IndexedDB after restarting the browser', () => {
  type Start = () => Promise<{ context: BrowserContext; page: Page }>;
  const restartTest = test.extend<{ start: Start }>({
    // A profile on disk, unlike the other tests, which keep theirs in memory.
    start: async ({ playwright, browserName, launchOptions }, provide, testInfo) => {
      const profile = testInfo.outputPath('profile');
      const contexts: BrowserContext[] = [];
      await provide(async () => {
        const browser = playwright[browserName];
        const context = await browser.launchPersistentContext(profile, launchOptions);
        contexts.push(context);
        return { context, page: await openPage(await context.newPage()) };
      });
      for (const context of contexts) await context.close();
    },
  });

  restartTest('keeps every saved edit', async ({ start }) => {
    const first = await start();
    const ids = await first.page.evaluate(async () => {
      const saved: string[] = [];
      await window.storagePage.saveEdits(5, (id) => saved.push(id));
      return saved;
    });
    await first.context.close();
    const second = await start();
    const result = await second.page.evaluate(() => window.storagePage.savedEdits());
    expect(result).toEqual({ ids, body: 'edit 4' });
  });

  restartTest('keeps every saved edit when closed while saving', async ({ start }) => {
    const { context, page } = await start();
    const reported: string[] = [];
    const enough = new Promise<void>((resolve) => {
      page.on('console', (message) => {
        reported.push(message.text());
        if (reported.length === 20) resolve();
      });
    });
    const writing = page
      .evaluate(() =>
        window.storagePage.saveEdits(100_000, (id) => {
          console.log(id);
        }),
      )
      .catch(() => 'stopped');
    await enough;
    await context.close();
    expect(await writing).toBe('stopped');

    const { page: reopened } = await start();
    const { ids } = await reopened.evaluate(() => window.storagePage.savedEdits());
    // The last edits may have been saved without being reported in time.
    expect(ids.slice(0, reported.length)).toEqual(reported);
  });
});
