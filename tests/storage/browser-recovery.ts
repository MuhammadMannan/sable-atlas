import { recoverDevice } from '@sable/core';
import {
  deviceMigrations,
  openIndexedDbDevice,
} from '../../apps/client/src/platform/indexeddb/device';
import { indexedDbRecovery } from '../../apps/client/src/platform/indexeddb/recovery';
import { indexedDbCampaigns } from '../../apps/client/src/platform/indexeddb/finder';
import { change, databases } from './backup';
import {
  create,
  extra,
  holding,
  open,
  openCampaign,
  remove,
  stopBuilding,
  type CreationStage,
} from './device';
import {
  createIndexedDbStore,
  openIndexedDbStore,
} from '../../apps/client/src/platform/indexeddb/store';
import { equal, rejects } from './helpers';
import {
  expectDamaged,
  expectRecovered,
  prepareDamaged,
  recover,
  recoverAndStop,
  type RecoveryWorld,
} from './recovery';
import { dump, failOnPut, stopFailing } from './scenarios';

const FIRST = 'sable-device-1';
const SECOND = 'sable-device-2';

const world: RecoveryWorld = {
  campaigns: indexedDbCampaigns,
  newId: () => crypto.randomUUID(),
  openStore: openCampaign,
  createNew: createIndexedDbStore,
  openExisting: openIndexedDbStore,
  open: () => openIndexedDbDevice(),
  recovery: indexedDbRecovery(),
  damage: (notes, archived) =>
    change(FIRST, (transaction) => {
      for (const row of notes) transaction.objectStore('notes').put(row);
      for (const row of archived) transaction.objectStore('archived').put(row);
      transaction.objectStore('installation').clear();
    }),
};

type Dump = Record<string, { values: unknown[] }>;
const rowsOf = async (name: string) => {
  const { notes, archived } = JSON.parse(await dump(name)) as Dump;
  return [notes?.values, archived?.values];
};

const begin = async (options?: Parameters<typeof indexedDbRecovery>[0]) => {
  const begun = await indexedDbRecovery(options).begin();
  if (begun.status === 'ready') await begun.session.end();
  return begun.status;
};

export const recoveryScenarios: Record<string, () => Promise<void>> = {
  'recovers every row beside the damaged database, which stays as it was': async () => {
    const previous = await prepareDamaged(world);
    const before = await dump(FIRST);
    const id = await recover(world);
    equal(await dump(FIRST), before, 'the damaged database');
    equal(await rowsOf(SECOND), await rowsOf(FIRST), 'notes and archived campaigns');
    await expectRecovered(world, { previous, id });
    equal(await dump(FIRST), before, 'the damaged database after using the new one');
    // The recovered one can be damaged too. Then the first one still isn't used.
    await remove(SECOND);
    await expectDamaged(world);
    const again = await recoverDevice(world.recovery, world.campaigns);
    equal(again.status, 'recovered', 'recovering a second time');
    equal(await dump(FIRST), before, 'the damaged database in the end');
  },

  'recovers what it can when stores or the whole database are gone': async () => {
    const { device } = await open();
    await device.close();
    const nothing = { kept: 0, unreadable: 0, complete: false };
    const damage: Record<string, () => Promise<void>> = {
      missing: () => remove(FIRST),
      'without stores': () => create(FIRST),
    };
    for (const [what, action] of Object.entries(damage)) {
      await action();
      equal(await begin(), 'ready', what);
    }
    const result = await recoverDevice(world.recovery, world.campaigns);
    if (result.status !== 'recovered') throw new Error(result.status);
    const { catalog, notes, archived, previousId } = result.report;
    equal([catalog, notes, archived], [nothing, nothing, nothing], 'the report');
    equal(previousId, null, 'the old ID');
    const opened = await open();
    equal(opened.created, false, 'the new one is used');
  },

  'reads around rows that the browser cannot return, and counts them': async () => {
    await prepareDamaged(world);
    const original = {
      getAll: Reflect.get(IDBObjectStore.prototype, 'getAll'),
      get: Reflect.get(IDBObjectStore.prototype, 'get'),
    };
    let failed = false;
    const failIn = (method: keyof typeof original, when: () => boolean) => {
      const real = original[method] as (...args: unknown[]) => unknown;
      Reflect.set(
        IDBObjectStore.prototype,
        method,
        function (this: IDBObjectStore, ...args: unknown[]) {
          if (this.name === 'notes' && this.transaction.db.name === FIRST && when()) {
            throw new DOMException('damaged', 'UnknownError');
          }
          return real.apply(this, args);
        },
      );
    };
    failIn('getAll', () => true);
    failIn('get', () => !failed && (failed = true));
    const result = await recoverDevice(world.recovery, world.campaigns);
    Object.assign(IDBObjectStore.prototype, original);
    if (result.status !== 'recovered') throw new Error(result.status);
    const { notes, archived } = result.report;
    equal(notes, { kept: 1, unreadable: 1, complete: true }, 'the notes');
    equal(archived, { kept: 1, unreadable: 0, complete: true }, 'the others');
    equal((await rowsOf(SECOND))[0]?.length, 1, 'the notes that were saved');
  },

  'a database that the browser cannot open is reported, and can be recovered':
    async () => {
      const { device } = await open();
      await device.close();
      const before = await dump(FIRST);
      const factory = IDBFactory.prototype as object;
      const original = Reflect.get(factory, 'open') as IDBFactory['open'];
      Reflect.set(factory, 'open', (...args: Parameters<IDBFactory['open']>) => {
        if (args[0] === FIRST) throw new DOMException('damaged', 'UnknownError');
        return Reflect.apply(original, indexedDB, args);
      });
      await expectDamaged(world);
      const result = await recoverDevice(world.recovery, world.campaigns);
      equal(result.status, 'recovered', 'recovering');
      equal((await open()).created, false, 'the new one is used');
      Reflect.set(factory, 'open', original);
      equal(await dump(FIRST), before, 'the damaged one');
    },

  'a failure at any step leaves the damaged database current': async () => {
    await prepareDamaged(world);
    const before = await dump(FIRST);
    // The installation row, three campaigns, two notes and one archived campaign.
    const writes = 7;
    for (let step = 1; step <= writes; step += 1) {
      const name = `sable-device-${String(step + 1)}`;
      failOnPut(name, step, new DOMException('full', 'QuotaExceededError'));
      await rejects(
        recoverDevice(world.recovery, world.campaigns),
        `failing at write ${String(step)}`,
      );
      stopFailing();
      equal((await databases()).includes(`${name}-complete`), false, 'a marker');
      await expectDamaged(world);
      equal(await dump(FIRST), before, `the database after step ${String(step)}`);
    }
    await expectRecovered(world, { id: await recover(world) });
  },

  'a new database with a lost row is never made current': async () => {
    await prepareDamaged(world);
    const original = Reflect.get(IDBObjectStore.prototype, 'put') as (
      ...args: unknown[]
    ) => IDBRequest;
    for (const store of ['catalog', 'notes', 'archived']) {
      // The browser confirms a write, but saves something else.
      Reflect.set(
        IDBObjectStore.prototype,
        'put',
        function (this: IDBObjectStore, ...args: unknown[]) {
          return this.name === store ? this.count() : original.apply(this, args);
        },
      );
      await rejects(recoverDevice(world.recovery, world.campaigns), `without ${store}`);
      stopFailing();
      await expectDamaged(world);
    }
    await expectRecovered(world, { id: await recover(world) });
  },

  'only a damaged current database is recovered': async () => {
    equal(await begin(), 'not-damaged', 'without any');
    equal(await databases(), [], 'databases');
    const { device } = await open();
    equal(await begin(), 'in-use', 'while it is open');
    await device.close();
    equal(await begin(), 'not-damaged', 'a good one');
    const steps = [...deviceMigrations, extra];
    equal(await begin({ steps }), 'needs-migration', 'an older layout');
    await create(FIRST, 2);
    equal(await begin(), 'newer-version', 'a newer layout');
    equal(await databases(), [FIRST, `${FIRST}-complete`], 'databases afterwards');
    // None of these kept a lock.
    await holding('sable-device setup', 'exclusive', async () => {
      equal(await begin({ waitMs: 100 }), 'busy', 'while another tab starts');
    });
  },

  'a recovery that ended can no longer be finished': async () => {
    await prepareDamaged(world);
    const begun = await world.recovery.begin();
    if (begun.status !== 'ready') throw new Error(begun.status);
    const starting = await openIndexedDbDevice({ waitMs: 100 });
    equal(starting.status, 'busy', 'starting meanwhile');
    await begun.session.end();
    const empty = { catalog: [], notes: [], archived: [] };
    await rejects(begun.session.finish(empty), 'finishing');
    await expectDamaged(world);
  },
};

export type RecoveryStage = 'before building' | CreationStage;

// --- Steps for tests with several tabs or a killed browser ----------------------------------

export async function prepareDamagedDevice() {
  const previous = await prepareDamaged(world);
  return { previous, before: await dump(FIRST) };
}

export async function recoverDeviceAndStop(
  stage: RecoveryStage,
  stopped: () => void,
): Promise<void> {
  if (stage === 'before building') return recoverAndStop(world, stopped);
  stopBuilding(SECOND, stage, stopped);
  // Unlike a start, a recovery doesn't open the finished database, so this does.
  await recoverDevice(world.recovery, world.campaigns);
  await world.open();
}

export async function expectRecovery(previous: string, finished: boolean) {
  const before = await dump(FIRST);
  if (finished) await expectRecovered(world, { previous });
  else {
    await expectDamaged(world);
    await expectRecovered(world, { previous, id: await recover(world) });
  }
  equal(await dump(FIRST), before, 'the damaged database');
  return before;
}

export const tryRecovery = (waitMs: number) => begin({ waitMs });
