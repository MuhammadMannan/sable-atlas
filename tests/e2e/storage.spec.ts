import { execFileSync } from 'node:child_process';
import {
  catalogTests,
  deviceTests,
  gatewayTests,
  storageTests,
} from '@sable/core/testing';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { backupScenarios, type Stage } from '../storage/backup';
import { recoveryScenarios, type RecoveryStage } from '../storage/browser-recovery';
import { catalogStages, type CatalogStage } from '../storage/catalog';
import { deviceScenarios, type CreationStage } from '../storage/device';
import { halfSaveScenarios, kinds, type Kind } from '../storage/half-saves';
import { openingScenarios } from '../storage/opening';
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

const stopAt = (page: Page, stage: CatalogStage) =>
  stopWhen(page, () =>
    page.evaluate(
      (item) =>
        window.storagePage.changeCatalogAndStop(item, () => {
          console.log('here');
        }),
      stage,
    ),
  );

const stopRecoveryAt = (page: Page, stage: RecoveryStage) =>
  stopWhen(page, () =>
    page.evaluate(
      (item) =>
        window.storagePage.recoverDeviceAndStop(item, () => {
          console.log('here');
        }),
      stage,
    ),
  );

/** Starts something that never ends, and resolves once it says that it is at its stage. */
async function stopWhen(page: Page, start: () => Promise<void>): Promise<void> {
  const stopped = page.waitForEvent('console', (message) => message.text() === 'here');
  const changing = start().then(
    () => {
      throw new Error('it ended without stopping');
    },
    // The tab or browser was closed, or it failed before the stage.
    (error: unknown) => {
      if (!page.isClosed()) throw error;
    },
  );
  await Promise.race([stopped, changing]);
  changing.catch(() => undefined);
}

const sharedSuites = {
  'IndexedDB passes the shared storage suite': storageTests,
  'The permission gateway over IndexedDB': gatewayTests,
  'The device database over IndexedDB': deviceTests,
  'The campaign catalog over IndexedDB': catalogTests,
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

test.describe('The device database in the browser', () => {
  for (const name of Object.keys(deviceScenarios)) {
    test(name, async ({ page }) => {
      await openPage(page);
      await page.evaluate((item) => window.storagePage.runScenario(item), name);
    });
  }

  test('tabs that start together share one ID and no number', async ({ context }) => {
    const tabs = await Promise.all(
      [1, 2, 3, 4].map(async () => openPage(await context.newPage())),
    );
    const results = await Promise.all(
      tabs.map((tab) => tab.evaluate(() => window.storagePage.takeNumbers(20))),
    );
    expect(new Set(results.map(({ installationId }) => installationId)).size).toBe(1);
    expect(results.filter(({ created }) => created)).toHaveLength(1);
    const numbers = results.flatMap((result) => result.numbers).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: 80 }, (_, index) => index + 1));
  });

  test('closing a tab frees its locks', async ({ page, context }) => {
    await openPage(page);
    const other = await openPage(await context.newPage());
    await other.evaluate(() => window.storagePage.holdDevice());
    const canRecover = () =>
      page.evaluate(() =>
        navigator.locks.request(
          'sable-device lifetime',
          { ifAvailable: true },
          (lock) => lock !== null,
        ),
      );
    expect(await canRecover()).toBe(false);
    await other.close();
    await expect.poll(canRecover).toBe(true);
  });
});

test.describe('Recovering the device database in the browser', () => {
  for (const name of Object.keys(recoveryScenarios)) {
    test(name, async ({ page }) => {
      await openPage(page);
      await page.evaluate((item) => window.storagePage.runScenario(item), name);
    });
  }

  test('one tab recovers only while no other uses or recovers it', async ({
    page,
    context,
  }) => {
    await openPage(page);
    const recovering = () => page.evaluate(() => window.storagePage.tryRecovery(100));
    const using = await openPage(await context.newPage());
    await using.evaluate(() => window.storagePage.holdDevice());
    expect(await recovering()).toBe('in-use');
    await using.close();
    await expect.poll(recovering).toBe('not-damaged');

    const { previous, before } = await page.evaluate(() =>
      window.storagePage.prepareDamagedDevice(),
    );
    const other = await openPage(await context.newPage());
    await stopRecoveryAt(other, 'before building');
    expect(await recovering()).toBe('busy');
    await other.close();
    await expect.poll(recovering).toBe('ready');
    const after = await page.evaluate(
      (id) => window.storagePage.expectRecovery(id, false),
      previous,
    );
    expect(after).toBe(before);
  });
});

test.describe('The campaign catalog in several tabs', () => {
  test('each campaign is created once, and every entry ends up right', async ({
    context,
  }) => {
    const tabs = await Promise.all(
      [1, 2, 3].map(async () => openPage(await context.newPage())),
    );
    const created = await Promise.all(
      tabs.map((tab) => tab.evaluate(() => window.storagePage.shareCatalog())),
    );
    const numbers = created.flat().sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: 10 }, (_, index) => index));
    await tabs[0]?.evaluate(() => window.storagePage.expectSharedCatalog());
  });

  for (const stage of Object.keys(catalogStages) as CatalogStage[]) {
    test(`closing a tab while ${stage} lets another repair it`, async ({
      page,
      context,
    }) => {
      const other = await openPage(await context.newPage());
      await stopAt(other, stage);
      await openPage(page);
      await page.evaluate((item) => window.storagePage.expectLocked(item), stage);
      await other.close();
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const { held = [] } = await navigator.locks.query();
            return held.filter(({ name }) => name?.includes(' campaign ')).length;
          }),
        )
        .toBe(0);
      await page.evaluate((item) => window.storagePage.expectRepaired(item), stage);
    });
  }
});

test.describe('IndexedDB', () => {
  for (const name of Object.keys(scenarios)) {
    test(name, async ({ page }) => {
      await openPage(page);
      await page.evaluate((item) => window.storagePage.runScenario(item), name);
    });
  }

  for (const name of Object.keys(backupScenarios)) {
    test(name, async ({ page }) => {
      await openPage(page);
      await page.evaluate((item) => window.storagePage.runScenario(item), name);
    });
  }

  test('keeps every edit another tab saves while this one migrates', async ({
    page,
    context,
  }) => {
    await openPage(page);
    const other = await openPage(await context.newPage());
    const reported: string[] = [];
    const enough = new Promise<void>((resolve) => {
      other.on('console', (message) => {
        reported.push(message.text());
        if (reported.length === 20) resolve();
      });
    });
    const writing = other
      .evaluate(() =>
        window.storagePage.saveEdits(100_000, (id) => {
          console.log(id);
        }),
      )
      .catch(() => 'stopped');
    await enough;
    const { ids } = await page.evaluate(() => window.storagePage.savedEdits());
    // The migration closes the other tab's database, so its next edit fails.
    expect(await writing).toBe('stopped');
    expect(ids).toEqual(reported);
  });

  test('refuses to migrate when the backup really has no room', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Only Chromium can set a storage limit.');
    await openPage(page);
    const devtools = await page.context().newCDPSession(page);
    await devtools.send('Storage.overrideQuotaForOrigin', {
      origin: 'http://localhost:4174',
      quotaSize: 40_000_000,
    });
    // The campaign fits, but not a second copy of it.
    await page.evaluate(() => window.storagePage.fill(3));
    const result = await page.evaluate(() => window.storagePage.migrateWithoutRoom());
    expect(result.cause).toContain('QuotaExceededError');
    expect(result).toMatchObject({
      status: 'backup-failed',
      intact: true,
      databases: ['main'],
    });
  });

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

test.describe('A page that closes during a write', () => {
  /** Closes a page that reports being stuck, and opens another one. */
  async function closeWhenStuck(
    context: BrowserContext,
    start: (page: Page) => Promise<void>,
  ): Promise<Page> {
    const page = await openPage(await context.newPage());
    await stopWhen(page, () => start(page));
    await page.close();
    return openPage(await context.newPage());
  }

  // The reason for `queueWrites`. If this fails because Firefox no longer keeps half of it,
  // the browser was fixed, and ADR 0003 can be updated.
  test('only Firefox keeps half of what was written after an await', async ({
    context,
    browserName,
  }) => {
    const page = await closeWhenStuck(context, (first) =>
      first.evaluate(() =>
        window.storagePage.plainWrites('after an await', () => {
          console.log('here');
        }),
      ),
    );
    const rows = await page.evaluate(() => window.storagePage.plainRows());
    if (browserName === 'firefox') expect(rows).toBe(1);
    else expect([0, 2]).toContain(rows);
  });

  test('writes queued together are kept or lost together', async ({ context }) => {
    const page = await closeWhenStuck(context, (first) =>
      first.evaluate(() =>
        window.storagePage.plainWrites('together', () => {
          console.log('here');
        }),
      ),
    );
    const rows = await page.evaluate(() => window.storagePage.plainRows());
    expect([0, 2]).toContain(rows);
  });

  for (const [kind, writes] of Object.entries(kinds) as [Kind, number][]) {
    for (let step = 1; step <= writes; step += 1) {
      test(`${kind}: after write ${String(step)} of ${String(writes)}`, async ({
        context,
      }) => {
        const page = await closeWhenStuck(context, (first) =>
          first.evaluate(
            ([item, at]) =>
              window.storagePage.saveAndGetStuck(item, at, () => {
                console.log('here');
              }),
            [kind, step] as const,
          ),
        );
        await page.evaluate((item) => window.storagePage.expectWholeSave(item), kind);
      });
    }
  }

  for (const step of [1, 2, 3]) {
    test(`marking the catalog: after write ${String(step)} of 3`, async ({ context }) => {
      const page = await closeWhenStuck(context, (first) =>
        first.evaluate(
          (at) =>
            window.storagePage.markAndGetStuck(at, () => {
              console.log('here');
            }),
          step,
        ),
      );
      const entries = await page.evaluate(() => window.storagePage.markedEntries());
      expect([['a ready'], ['a check', 'b check', 'c check']]).toContainEqual(entries);
    });
  }

  for (const step of [1, 4, 8]) {
    test(`replacing a backup: after write ${String(step)} of 8`, async ({ context }) => {
      const page = await closeWhenStuck(context, (first) =>
        first.evaluate(
          (at) =>
            window.storagePage.backUpAndGetStuck(at, () => {
              console.log('here');
            }),
          step,
        ),
      );
      await page.evaluate(() => window.storagePage.expectWholeBackup());
    });
  }
});

test.describe('Opening a campaign that was only partly saved', () => {
  for (const name of Object.keys(halfSaveScenarios)) {
    test(name, async ({ page }) => {
      await openPage(page);
      await page.evaluate((item) => window.storagePage.runScenario(item), name);
    });
  }
});

test.describe('Opening a campaign in the browser', () => {
  for (const name of Object.keys(openingScenarios)) {
    test(name, async ({ page }) => {
      await openPage(page);
      await page.evaluate((item) => window.storagePage.runScenario(item), name);
    });
  }

  test('closing the page while it looks for a campaign leaves nothing', async ({
    context,
  }) => {
    const page = await openPage(await context.newPage());
    await stopWhen(page, () =>
      page.evaluate(() =>
        window.storagePage.lookAndStop(() => {
          console.log('here');
        }),
      ),
    );
    await page.close();
    const next = await openPage(await context.newPage());
    expect(await next.evaluate(() => window.storagePage.campaignDatabases())).toEqual([]);
  });

  test('of two tabs opening a half-saved campaign together, one finishes it', async ({
    context,
  }) => {
    const tabs = await Promise.all(
      [1, 2].map(async () => openPage(await context.newPage())),
    );
    await tabs[0]?.evaluate(() => window.storagePage.prepareTogether());
    const [a = [], b = []] = await Promise.all(
      tabs.map((tab) => tab.evaluate(() => window.storagePage.openTogether())),
    );
    expect(a.length).toBeGreaterThan(0);
    expect(a.map((repaired, index) => repaired !== b[index])).toEqual(a.map(() => true));
  });
});

test.describe('IndexedDB after restarting the browser', () => {
  type Start = () => Promise<{
    context: BrowserContext;
    page: Page;
    /** Ends the browser's processes at once, as a crash would. */
    kill: () => void;
  }>;
  const restartTest = test.extend<{ start: Start }>({
    // A profile on disk, unlike the other tests, which keep theirs in memory.
    start: async ({ playwright, browserName, launchOptions }, provide, testInfo) => {
      const profile = testInfo.outputPath('profile');
      const contexts: BrowserContext[] = [];
      await provide(async () => {
        const browser = playwright[browserName];
        const context = await browser.launchPersistentContext(profile, launchOptions);
        contexts.push(context);
        const kill = () => {
          execFileSync('pkill', ['-9', '-f', profile]);
        };
        return { context, page: await openPage(await context.newPage()), kill };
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

  const creation: Record<CreationStage, boolean> = {
    'before saving the ID': true,
    'before the marker': true,
    'after the marker': false,
  };
  for (const [stage, createdAgain] of Object.entries(creation)) {
    restartTest(`a killed browser: creating a device ${stage}`, async ({ start }) => {
      const { page, kill } = await start();
      const stopped = page.waitForEvent('console', (message) =>
        message.text().startsWith('here'),
      );
      const creating = page
        .evaluate(
          (item) =>
            window.storagePage.createDeviceAndStop(item, (id) => {
              console.log(`here ${id}`);
            }),
          stage as CreationStage,
        )
        .catch(() => 'killed');
      const [, id] = (await stopped).text().split(' ');
      kill();
      expect(await creating).toBe('killed');

      const { page: reopened } = await start();
      const result = await reopened.evaluate(() => window.storagePage.takeNumbers(1));
      expect(result).toMatchObject({ created: createdAgain, numbers: [1] });
      if (createdAgain) expect(result.installationId).not.toBe(id);
      else expect(result.installationId).toBe(id);
      const again = await reopened.evaluate(() => window.storagePage.takeNumbers(1));
      expect(again).toEqual({ ...result, created: false, numbers: [2] });
    });
  }

  const recovery: Record<RecoveryStage, boolean> = {
    'before building': false,
    'before saving the ID': false,
    'before the marker': false,
    'after the marker': true,
  };
  for (const [stage, finished] of Object.entries(recovery)) {
    restartTest(`a killed browser: recovering, ${stage}`, async ({ start }) => {
      const { page, kill } = await start();
      const { previous, before } = await page.evaluate(() =>
        window.storagePage.prepareDamagedDevice(),
      );
      await stopRecoveryAt(page, stage as RecoveryStage);
      kill();
      const { page: reopened } = await start();
      const after = await reopened.evaluate(
        ([id, isFinished]) => window.storagePage.expectRecovery(id, isFinished),
        [previous, finished] as const,
      );
      expect(after).toBe(before);
    });
  }

  for (const stage of Object.keys(catalogStages) as CatalogStage[]) {
    restartTest(`a killed browser: ${stage} is repaired`, async ({ start }) => {
      const { page, kill } = await start();
      await stopAt(page, stage);
      kill();
      const { page: reopened } = await start();
      await reopened.evaluate((item) => window.storagePage.expectRepaired(item), stage);
    });
  }

  const stages: Record<Stage, 'no-backup' | 'restored'> = {
    'writing the backup': 'no-backup',
    'before verification': 'restored',
    migrating: 'restored',
  };
  for (const [stage, left] of Object.entries(stages)) {
    restartTest(`survives a killed browser: ${stage}`, async ({ start }) => {
      const { page, kill } = await start();
      const { before } = await page.evaluate(() => window.storagePage.prepare());
      const stopped = page.waitForEvent(
        'console',
        (message) => message.text() === 'here',
      );
      const migrating = page
        .evaluate(
          (item) =>
            window.storagePage.migrateAndStop(item, () => {
              console.log('here');
            }),
          stage as Stage,
        )
        .catch(() => 'killed');
      await stopped;
      kill();
      expect(await migrating).toBe('killed');

      const { page: reopened } = await start();
      const state = await reopened.evaluate(() => window.storagePage.stateAfterStop());
      expect(state).toEqual({
        main: before,
        interrupted: left,
        interruptedContent: left === 'restored' ? before : undefined,
        retried: 'open',
        restored: 'restored',
        copy: before,
      });
    });
  }
});
