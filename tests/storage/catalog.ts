import { Catalog } from '@sable/core';
import type { CampaignFinder, CatalogEntry } from '@sable/core';
import { rename, saveNew, type CatalogWorld, type TestStore } from '@sable/core/testing';
import { equal } from './helpers';

/*
 * Steps for catalog tests with several tabs or copies of the app, and for tests that kill the
 * browser or the app. Both run the same steps over their own databases.
 */

/** Finds the campaign again after a restart. Desktop folders must be UUIDs. */
export const campaign = (number: number) =>
  `00000000-0000-4000-9000-${String(number).padStart(12, '0')}`;
const CAMPAIGN = campaign(0);
const REBUILT = [campaign(0), campaign(1), campaign(2)];

type Expected = {
  /** The entry's state right after the crash, if there is an entry. */
  left?: CatalogEntry['state'];
  /** What the campaign itself is, and so what a repair must bring about. */
  name?: string;
};

export const catalogStages = {
  'creating, marked': { left: 'creating' },
  'creating, empty': { left: 'creating' },
  'creating, saved': { left: 'creating', name: 'New' },
  'renaming, marked': { left: 'check', name: 'Old' },
  'renaming, saved': { left: 'check', name: 'New' },
  'rebuilding, marked': { left: 'check', name: 'Old' },
  'rebuilding, one done': { left: 'ready', name: 'Old' },
} satisfies Record<string, Expected>;

export type CatalogStage = keyof typeof catalogStages;

const catalogOf = ({ device, campaigns }: CatalogWorld) => new Catalog(device, campaigns);

const entryOf = async ({ device }: CatalogWorld, id: string) =>
  (await device.entries()).find(({ campaignId }) => campaignId === id);

/** Starts something and stops for good at a stage, holding the campaign's lock. */
export async function changeCatalogAndStop(
  world: CatalogWorld,
  stage: CatalogStage,
  stopped: () => unknown,
): Promise<void> {
  const [action, at] = stage.split(', ');
  const stop = async (): Promise<never> => {
    await stopped();
    return new Promise(() => undefined);
  };
  const catalog = catalogOf(world);
  if (action === 'creating') {
    await catalog.create(CAMPAIGN, async () => {
      if (at === 'marked') await stop();
      const { store } = await world.openStore(CAMPAIGN);
      if (at === 'empty') await stop();
      await saveNew(store, CAMPAIGN, 'New');
      return { get: stop };
    });
  }
  if (action === 'renaming') {
    const { store } = await create(world, CAMPAIGN, 'Old');
    await catalog.change(CAMPAIGN, { get: stop }, async () => {
      if (at === 'marked') await stop();
      await rename(store, CAMPAIGN, 'New');
    });
  }
  if (action === 'rebuilding') {
    for (const id of REBUILT) {
      const { store, close } = await world.openStore(id);
      await saveNew(store, id, 'Old');
      await close();
    }
    let looks = 0;
    const campaigns: CampaignFinder = {
      find: () => world.campaigns.find(),
      inspect: (id) => {
        looks += 1;
        if (looks > (at === 'marked' ? 0 : 1)) return stop();
        return world.campaigns.inspect(id);
      },
    };
    await new Catalog(world.device, campaigns).rebuild();
  }
}

/** While someone else is stopped at a stage, their campaign must be left alone. */
export async function expectLocked(world: CatalogWorld, stage: CatalogStage) {
  const before = await world.device.entries();
  const busy = (await catalogOf(world).repair()).filter(
    ({ status }) => status === 'busy',
  );
  equal(busy.length, 1, `locked campaigns while ${stage}`);
  const after = await entryOf(world, busy[0]?.campaignId ?? '');
  equal(
    after,
    before.find(({ campaignId }) => campaignId === after?.campaignId),
    'its entry',
  );
}

/** After a restart, checks what the crash left, and that one repair corrects it. */
export async function expectRepaired(world: CatalogWorld, stage: CatalogStage) {
  const { left, name }: Expected = catalogStages[stage];
  equal((await entryOf(world, CAMPAIGN))?.state, left, 'the state after the crash');
  await catalogOf(world).repair();
  const ids = stage.startsWith('rebuilding') ? REBUILT : [CAMPAIGN];
  for (const id of ids) {
    const found = await world.campaigns.inspect(id);
    const entry = await entryOf(world, id);
    if (name === undefined) {
      equal(['missing', 'empty'].includes(found.status), true, 'it was never saved');
      equal(entry, undefined, 'the entry');
      continue;
    }
    if (found.status !== 'found') throw new Error(`the campaign is ${found.status}`);
    equal(found.details.name, name, 'the saved name');
    equal(entry, { campaignId: id, state: 'ready', details: found.details }, 'the entry');
  }
}

const SHARED = 10;

/**
 * Several tabs or copies do this at once. All try to create the same campaigns and to rename
 * them, and repair and rebuild in between. Returns the campaigns that this one created.
 */
export async function shareCatalog(world: CatalogWorld): Promise<number[]> {
  const catalog = catalogOf(world);
  const created: number[] = [];
  for (let number = 0; number < SHARED; number += 1) {
    const id = campaign(number);
    let opened: TestStore | undefined;
    const { status } = await catalog.create(id, async () => {
      opened = await world.openStore(id);
      await saveNew(opened.store, id, crypto.randomUUID());
      return opened.store;
    });
    await opened?.close();
    if (status === 'busy') throw new Error('creating waited too long');
    if (status === 'created') created.push(number);
    await catalog.repair();
    // On desktop another copy of the app may have it open. Then this one tries again.
    for (let renames = 0; renames < 2;) {
      const now = await catalog.open(id, async () => {
        const store = await world.openStore(id).catch(() => undefined);
        opened = store;
        return store?.store;
      });
      if (now.status === 'done' && now.store && opened) {
        const { store, close } = opened;
        const changed = await catalog.change(id, store, () =>
          rename(store, id, crypto.randomUUID()),
        );
        await close();
        equal(changed.status, 'done', 'renaming');
        renames += 1;
      } else await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (number % 3 === 0) await catalog.rebuild();
  }
  return created;
}

/** Once all are done, a repair must leave every entry the same as its campaign. */
export async function expectSharedCatalog(world: CatalogWorld): Promise<void> {
  await catalogOf(world).repair();
  const entries = await world.device.entries();
  equal(entries.length, SHARED, 'entries');
  for (const entry of entries) {
    const found = await world.campaigns.inspect(entry.campaignId);
    if (found.status !== 'found') throw new Error(`a campaign is ${found.status}`);
    const { campaignId } = entry;
    equal(entry, { campaignId, state: 'ready', details: found.details }, 'an entry');
  }
}

export async function create(
  world: CatalogWorld,
  id: string,
  name: string,
): Promise<TestStore> {
  let opened: TestStore | undefined;
  await catalogOf(world).create(id, async () => {
    opened = await world.openStore(id);
    await saveNew(opened.store, id, name);
    return opened.store;
  });
  if (!opened) throw new Error('not created');
  return opened;
}
