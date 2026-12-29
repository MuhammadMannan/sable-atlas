import type { DevicePort } from '@sable/core';
import { saveNew, type CatalogWorld, type TestStore } from '@sable/core/testing';
import {
  backupName,
  restoreBackup,
} from '../../apps/client/src/platform/indexeddb/backup';
import type { Migration } from '../../apps/client/src/platform/indexeddb/database';
import {
  deviceMigrations,
  openIndexedDbDevice,
} from '../../apps/client/src/platform/indexeddb/device';
import { indexedDbCampaigns } from '../../apps/client/src/platform/indexeddb/finder';
import {
  CAMPAIGN_PREFIX,
  createIndexedDbStore,
  openIndexedDbStore,
} from '../../apps/client/src/platform/indexeddb/store';
import { beforeOpening, change, databases } from './backup';
import { equal, rejects } from './helpers';
import { dump, failOnPut, open as openStore, stopFailing } from './scenarios';

const FIRST = 'sable-device-1';
const MARKER = 'sable-device-1-complete';
/** Exists only in these tests. */
export const extra: Migration = (database) => {
  database.createObjectStore('extra');
};

type Options = Parameters<typeof openIndexedDbDevice>[0];

export async function open(options?: Options) {
  const opened = await openIndexedDbDevice(options);
  if (opened.status !== 'open') throw new Error(`could not open: ${opened.status}`);
  return opened;
}

const status = async (options?: Options) => (await openIndexedDbDevice(options)).status;

export const openTestDevice = async (name: string): Promise<DevicePort> =>
  (await open({ prefix: `device-${name}` })).device;

/** The app's own device database, with the campaigns of this browser. */
export async function openCatalogWorld(): Promise<CatalogWorld> {
  return {
    device: (await open()).device,
    campaigns: indexedDbCampaigns,
    newId: () => crypto.randomUUID(),
    openStore: openCampaign,
    createNew: createIndexedDbStore,
    openExisting: openIndexedDbStore,
  };
}

export async function openCampaign(campaignId: string): Promise<TestStore> {
  const name = `${CAMPAIGN_PREFIX}${campaignId}`;
  const store = await openStore({ campaignId, name });
  return {
    store,
    close: () => {
      store.close();
      return Promise.resolve();
    },
  };
}

/** A closed device that has given out two numbers. */
async function prepare() {
  const { device } = await open();
  await device.takeNumber();
  await device.takeNumber();
  await device.close();
  return { id: device.installationId, before: await dump(FIRST) };
}

export function remove(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => {
      resolve();
    };
    request.onerror = () => {
      reject(request.error ?? new Error('not deleted'));
    };
  });
}

export function create(name: string, version = 1): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => {
      reject(request.error ?? new Error('not created'));
    };
  });
}

/** Holds a lock while an action runs. */
export const holding = (name: string, mode: LockMode, action: () => Promise<void>) =>
  navigator.locks.request(name, { mode }, action);

export const deviceScenarios: Record<string, () => Promise<void>> = {
  'only one device layout is released, and it holds no campaign': async () => {
    equal(deviceMigrations.length, 1, 'released layouts');
    await prepare();
    equal(await databases(), [FIRST, MARKER], 'databases');
    const { version, ...stores } = JSON.parse(await dump(FIRST)) as object & {
      version: number;
    };
    equal(version, 1, 'the layout');
    equal(
      Object.keys(stores),
      ['archived', 'catalog', 'installation', 'notes'],
      'the stores',
    );
    const marker = JSON.parse(await dump(MARKER)) as { empty: { keys: unknown[] } };
    equal(marker.empty.keys, [], 'the marker holds nothing');
  },

  'an interrupted creation is never used': async () => {
    // The installation row, and the marker's flush.
    failOnPut(FIRST, 1, new Error('interrupted'));
    await rejects(openIndexedDbDevice(), 'creating');
    stopFailing();
    equal(await databases(), [FIRST], 'only the unfinished one');
    const { device, created } = await open();
    equal(created, true, 'a new one is made');
    equal(await databases(), [FIRST, 'sable-device-2', 'sable-device-2-complete'], 'all');
    await device.close();
    const again = await open();
    equal(again.device.installationId, device.installationId, 'the ID afterwards');
    equal(again.created, false, 'nothing more is created');
  },

  'damage is reported, and changes nothing': async () => {
    const { before } = await prepare();
    const put = (value: unknown, key = 'only') => {
      return (transaction: IDBTransaction) =>
        transaction.objectStore('installation').put(value, key);
    };
    const id = crypto.randomUUID();
    const damage: Record<string, (transaction: IDBTransaction) => unknown> = {
      'no row': (transaction) => transaction.objectStore('installation').clear(),
      'no ID': put({ lastNumber: 2 }),
      'a wrong ID': put({ id: 'me', lastNumber: 2 }),
      'no number': put({ id }),
      'a negative number': put({ id, lastNumber: -1 }),
      'a broken number': put({ id, lastNumber: 1.5 }),
      'a second row': put({ id, lastNumber: 1 }, 'other'),
    };
    const good = (JSON.parse(before) as { installation: { values: unknown[] } })
      .installation.values[0];
    for (const [what, action] of Object.entries(damage)) {
      await change(FIRST, action);
      const damaged = await dump(FIRST);
      for (const attempt of ['first', 'second']) {
        equal(await status(), 'damaged', `${what}, ${attempt} attempt`);
      }
      equal(await dump(FIRST), damaged, `the content with ${what}`);
      equal(await databases(), [FIRST, MARKER], `databases with ${what}`);
      await change(FIRST, (transaction) => {
        transaction.objectStore('installation').clear();
        put(good)(transaction);
      });
    }
    equal(await dump(FIRST), before, 'it is whole again');
    equal(await status(), 'open', 'and opens');
  },

  'a missing database is damage, and is never made again': async () => {
    await prepare();
    await remove(FIRST);
    equal(await status(), 'damaged', 'the status');
    equal(await databases(), [MARKER], 'databases');
    await create(FIRST);
    equal(await status(), 'damaged', 'without any stores');
  },

  'never falls back to an older copy': async () => {
    const { before } = await prepare();
    // Numbers are compared as numbers. If 9 were chosen, the status would be another one.
    await create('sable-device-9', 2);
    await create('sable-device-9-complete');
    await create('sable-device-10-complete');
    await create('sable-device-010-complete');
    equal(await status(), 'damaged', 'while the newest is missing');
    equal(await dump(FIRST), before, 'the older copy');
    await remove('sable-device-10-complete');
    await remove('sable-device-9-complete');
    // Newer, but never finished.
    await create('sable-device-12');
    const { device } = await open();
    equal(await device.takeNumber(), 3, 'the finished copy is used');
  },

  'a newer version is refused unchanged': async () => {
    await prepare();
    await create(FIRST, 2);
    const newer = await dump(FIRST);
    equal(await status(), 'newer-version', 'the status');
    equal(await dump(FIRST), newer, 'the database');
  },

  'locks are respected, waited for and released': async () => {
    const { device } = await open();
    const { device: other } = await open();
    await other.close();
    const isFree = () =>
      navigator.locks.request(
        'sable-device lifetime',
        { ifAvailable: true },
        (lock) => lock !== null,
      );
    equal(await isFree(), false, 'while one tab has it open');
    await device.close();
    equal(await isFree(), true, 'once it is closed');

    await holding('sable-device setup', 'exclusive', async () => {
      equal(await status({ waitMs: 100 }), 'busy', 'while another tab starts');
    });
    let waiting: ReturnType<typeof open> | undefined;
    await holding('sable-device setup', 'exclusive', async () => {
      waiting = open();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    const late = await waiting;
    equal(late?.created, false, 'it opens when the other tab is done');
    await late?.device.close();
    await holding('sable-device lifetime', 'exclusive', async () => {
      equal(await status(), 'being-recovered', 'during recovery');
    });
    equal(await status(), 'open', 'afterwards');
  },

  'a made-up second layout is backed up first, and a failed migration changes nothing':
    async () => {
      const { id, before } = await prepare();
      const steps = [...deviceMigrations, extra];
      const { device } = await open();
      equal(await status({ steps }), 'busy', 'while another tab has it open');
      await device.close();
      equal(await dump(FIRST), before, 'the refused one');

      const backup = backupName(FIRST, 1);
      const faults: Record<string, Migration> = {
        'a mistake': () => Promise.reject(new Error('a mistake')),
        'a lost ID': (_database, transaction) => {
          transaction.objectStore('installation').clear();
        },
      };
      for (const [what, fault] of Object.entries(faults)) {
        const failed = await openIndexedDbDevice({ steps: [...steps, fault] });
        equal(failed.status, 'needs-migration', what);
        equal(await dump(FIRST), before, `the database after ${what}`);
      }
      failOnPut(backup, 1, new Error('interrupted'));
      equal(await status({ steps }), 'needs-migration', 'without a backup');
      stopFailing();
      equal(await dump(FIRST), before, 'the database without a backup');

      const migrated = await open({ steps });
      equal(migrated.device.installationId, id, 'the ID');
      equal(await migrated.device.takeNumber(), 3, 'the next number');
      const restored = await restoreBackup(
        { name: FIRST, layout: 1 },
        'copy',
        deviceMigrations,
        () => Promise.resolve(),
      );
      equal(restored, { status: 'restored' }, 'restoring');
      equal(await dump('copy'), before, 'the backup');
      equal(await status(), 'newer-version', 'an older app afterwards');
    },

  'a failed save gives out no number': async () => {
    const { device } = await open();
    failOnPut(FIRST, 1, new DOMException('full', 'QuotaExceededError'));
    await rejects(device.takeNumber(), 'taking a number');
    stopFailing();
    // Writing works here, but the transaction fails before it completes.
    const put = Reflect.get(IDBObjectStore.prototype, 'put') as (
      ...args: unknown[]
    ) => IDBRequest;
    Reflect.set(
      IDBObjectStore.prototype,
      'put',
      function (this: IDBObjectStore, ...args: unknown[]) {
        const pending = put.apply(this, args);
        pending.addEventListener('success', () => {
          this.transaction.abort();
        });
        return pending;
      },
    );
    await rejects(device.takeNumber(), 'taking a number that is never saved');
    stopFailing();
    equal(await device.takeNumber(), 1, 'the next number');
  },

  'looking at campaigns changes no database': async () => {
    const [saved, newer, broken] = [1, 2, 3].map(() => crypto.randomUUID()) as [
      string,
      string,
      string,
    ];
    const world = await openCatalogWorld();
    const { store, close } = await world.openStore(saved);
    await saveNew(store, saved, 'Saved');
    // Layout 0 doesn't exist in IndexedDB, so an older one can't be tested before layout 2.
    await create(`sable-campaign-${newer}`, 99);
    await create(`sable-campaign-${broken}`);
    // Neither is a campaign, although their names contain one.
    await create(`copy of sable-campaign-${saved}`);
    await create('main');
    const names = await databases();
    const all = () => Promise.all([`sable-campaign-${saved}`, FIRST].map(dump));
    const before = await all();
    for (const look of ['while it is open', 'after it is closed']) {
      const looked = await Promise.all(
        [saved, newer, broken, crypto.randomUUID()].map((id) =>
          indexedDbCampaigns.inspect(id),
        ),
      );
      equal(
        looked.map(({ status }) => status),
        ['found', 'newer-version', 'damaged', 'missing'],
        look,
      );
      const { campaignIds } = await indexedDbCampaigns.find();
      equal(campaignIds.sort(), [saved, newer, broken].sort(), `found ${look}`);
      await close();
    }
    equal(await databases(), names, 'databases');
    equal(await all(), before, 'their content');
  },

  'marking the catalog is all or nothing': async () => {
    const { device } = await open();
    const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
    const entry = await device.lockEntry(first, 0);
    await entry?.save({ state: 'ready' });
    await entry?.release();
    const before = await device.entries();
    // The second write is the first unlisted campaign.
    failOnPut(FIRST, 2, new Error('interrupted'));
    await rejects(device.markForCheck([second]), 'marking');
    stopFailing();
    equal(await device.entries(), before, 'the entries');
    await device.markForCheck([second]);
    equal(
      (await device.entries()).map(({ state }) => state),
      ['check', 'check'],
      'afterwards',
    );
  },

  'closing the device frees its update locks': async () => {
    const id = crypto.randomUUID();
    const { device } = await open();
    const { device: other } = await open();
    await device.lockEntry(id, 0);
    equal(await other.lockEntry(id, 50), undefined, 'while it is open');
    await device.close();
    const entry = await other.lockEntry(id, 0);
    equal(entry !== undefined, true, 'once it is closed');
    await entry?.release();
    await rejects(device.lockEntry(id, 0), 'locking after closing');
    equal((await other.lockEntry(id, 0)) !== undefined, true, 'the refused one kept it');
  },

  'does not touch campaign databases': async () => {
    await create('main');
    await create('backup-before-layout-2-of-main');
    await prepare();
    const names = ['backup-before-layout-2-of-main', 'main', FIRST, MARKER];
    equal(await databases(), names, 'databases');
  },
};

// --- Steps for tests with several tabs or a killed browser --------------------------------

export async function takeNumbers(count: number) {
  const { device, created } = await open();
  const numbers: number[] = [];
  for (let taken = 0; taken < count; taken += 1) numbers.push(await device.takeNumber());
  await device.close();
  return { installationId: device.installationId, created, numbers };
}

/** Keeps the device open until the tab ends. */
export async function holdDevice(): Promise<void> {
  await open();
}

export type CreationStage =
  'before saving the ID' | 'before the marker' | 'after the marker';

/** Creates a device but stops at a stage, and says so with the ID as far as it is saved. */
export async function createDeviceAndStop(
  stage: CreationStage,
  stopped: (id: string) => void,
): Promise<void> {
  stopBuilding(FIRST, stage, stopped);
  await open();
}

/** Makes building a database stop for good, wherever that happens. */
export function stopBuilding(
  name: string,
  stage: CreationStage,
  stopped: (id: string) => void,
): void {
  const marker = `${name}-complete`;
  const savedId = async () => {
    const { installation } = JSON.parse(await dump(name)) as {
      installation: { values: { id: string }[] };
    };
    return installation.values[0]?.id ?? 'none';
  };
  const stop = async () => {
    stopped(await savedId());
    await new Promise(() => undefined);
  };
  if (stage === 'before the marker') beforeOpening(marker, 1, stop);
  // The next thing to open the database after the marker exists is the final check.
  if (stage === 'after the marker') {
    const undo = beforeOpening(name, undefined, async () => {
      if (!(await databases()).includes(marker)) return;
      undo();
      await stop();
    });
  }
  if (stage === 'before saving the ID') {
    const put = Reflect.get(IDBObjectStore.prototype, 'put') as (
      ...args: unknown[]
    ) => IDBRequest;
    Reflect.set(
      IDBObjectStore.prototype,
      'put',
      function (this: IDBObjectStore, ...args: unknown[]) {
        const pending = put.apply(this, args);
        // Requests without end keep the transaction open.
        const again = () => {
          this.count().onsuccess = again;
        };
        again();
        stopped('none');
        return pending;
      },
    );
  }
}
