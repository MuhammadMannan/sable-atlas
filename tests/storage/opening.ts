import { Catalog, createCampaign, createGateway } from '@sable/core';
import type { ChangeSet, Operation, StoragePort } from '@sable/core';
import {
  deletions,
  openCampaign as openListed,
  saveNew,
  Steps,
  type CatalogWorld,
} from '@sable/core/testing';
import {
  CAMPAIGN_PREFIX,
  createIndexedDbStore,
  openIndexedDbStore,
} from '../../apps/client/src/platform/indexeddb/store';
import { change as changeRaw, databases } from './backup';
import { campaign, create } from './catalog';
import { openCampaign, openCatalogWorld, remove } from './device';
import { saveInPart } from './half-saves';
import { equal } from './helpers';
import { dump } from './scenarios';

/*
 * Opening a campaign in the browser through the catalog: that it creates nothing, which
 * damage it notices, and which half-saved new campaigns it finishes (ADR 0003 and 0014).
 */

const nameOf = (id: string) => `${CAMPAIGN_PREFIX}${id}`;
const CONTENTS = { name: 'Salt', cover: 'sea', description: 'Wet', ruleset: '5e' };
const STAMP = { changeId: 'creation', replicaId: 'here', seq: 1, at: '2026-12-28' };
/** History, command, and the records of the campaign and its DM. */
const CREATION_WRITES = 4;

const createIn = (store: StoragePort, id: string) =>
  createCampaign(store, id, 'dm', CONTENTS, STAMP);

async function creationOf(id: string): Promise<ChangeSet> {
  let saved: ChangeSet | undefined;
  const commit = (item: ChangeSet) => {
    saved = item;
    return Promise.resolve({ status: 'saved' });
  };
  await createIn({ commit } as unknown as StoragePort, id);
  if (!saved) throw new Error('nothing was saved');
  return saved;
}

async function entryOf({ device }: CatalogWorld, id: string) {
  return (await device.entries()).find(({ campaignId }) => campaignId === id);
}

/** Opens it twice, and checks that this changes neither the campaign nor its entry. */
async function expectRefused(world: CatalogWorld, id: string, what: string) {
  const before = [await dump(nameOf(id)), await entryOf(world, id)];
  for (const attempt of ['', ', again']) {
    const { status } = await openListed(world, id);
    equal(status, 'inconsistent', `opening: ${what}${attempt}`);
  }
  equal([await dump(nameOf(id)), await entryOf(world, id)], before, `after: ${what}`);
}

/** Changes that aren't a whole new campaign, though each could be saved as it is. */
function incomplete(whole: ChangeSet): Record<string, ChangeSet> {
  const without = (test: (op: Operation) => boolean) => ({
    ...whole,
    ops: whole.ops.filter((op) => !test(op)),
  });
  const section = (key: string) =>
    without(({ target }) => target.kind === 'part' && target.key === key);
  const as = (recordId: string) =>
    whole.ops
      .filter(({ target }) => target.recordId === 'dm')
      .map((op) => ({ ...op, target: { ...op.target, recordId } }) as Operation);
  return {
    'without its DM': without(({ target }) => target.recordId === 'dm'),
    'without a role': section('access'),
    'without a name': section('profile'),
    'without a description': section('description'),
    'without a ruleset': section('ruleset'),
    'with a second member': { ...whole, ops: [...whole.ops, ...as('ana')] },
    'with another author': { ...whole, actorId: 'ana' },
  };
}

const damages: Record<
  string,
  { change: (transaction: IDBTransaction) => void; saving: string }
> = {
  'a changed record': {
    change: (transaction) => {
      const records = transaction.objectStore('records');
      records.get('town').onsuccess = ({ target }) => {
        const record = (target as IDBRequest<{ parts: unknown }>).result;
        records.put({ ...record, parts: [] });
      };
    },
    saving: 'inconsistent',
  },
  'a missing record': {
    change: (transaction) => {
      transaction.objectStore('records').delete('town');
    },
    saving: 'inconsistent',
  },
  // Only opening reads all of the history, so saving doesn't look for this.
  'a change listed under too many records': {
    change: (transaction) => {
      editLast(transaction, (row) => ({ ...row, recordIds: ['town', 'dm'] }));
    },
    saving: 'not checked',
  },
  'a change listed under no record': {
    change: (transaction) => {
      editLast(transaction, (row) => ({ ...row, recordIds: [] }));
    },
    saving: 'not checked',
  },
  'a change listed under another record': {
    change: (transaction) => {
      editLast(transaction, (row) => ({ ...row, recordIds: ['dm'] }));
    },
    saving: 'not checked',
  },
};

function editLast(transaction: IDBTransaction, edit: (row: object) => object): void {
  const last = transaction.objectStore('changes').openCursor(null, 'prev');
  last.onsuccess = () => {
    const cursor = last.result;
    cursor?.update(edit(cursor.value as object));
  };
}

/** Does something right after the app has looked at which databases there are. */
async function afterLooking(
  then: () => Promise<unknown>,
  action: () => Promise<void>,
): Promise<void> {
  const look = Reflect.get(IDBFactory.prototype, 'databases');
  Reflect.set(IDBFactory.prototype, 'databases', async function (this: IDBFactory) {
    const found = await look.call(this);
    Reflect.set(IDBFactory.prototype, 'databases', look);
    await then();
    return found;
  });
  try {
    await action();
  } finally {
    Reflect.set(IDBFactory.prototype, 'databases', look);
  }
}

const TOGETHER = 6;
const both = Array.from({ length: TOGETHER }, (_, index) => campaign(index));

/** Leaves half-saved new campaigns for two tabs to open at the same time. */
export async function prepareTogether(): Promise<void> {
  for (const id of both) await leaveHalfCreation(await creationOf(id), id, 1);
}

/** Opens them all, and returns how often this tab finished one. */
export async function openTogether(): Promise<boolean[]> {
  const world = await openCatalogWorld();
  const repaired: boolean[] = [];
  for (const id of both) {
    const opened = await openListed(world, id);
    equal(opened.status, 'open', 'the result');
    equal((await opened.store?.query({ by: 'all' }))?.length, 2, 'the records');
    repaired.push(opened.repaired);
    await opened.close();
  }
  return repaired;
}

/** Looks for an unknown campaign, and stops for good once it has looked. */
export async function lookAndStop(stopped: () => void): Promise<void> {
  await afterLooking(
    () => {
      stopped();
      return new Promise(() => undefined);
    },
    async () => {
      await openIndexedDbStore(campaign(0));
    },
  );
}

export const campaignDatabases = async () =>
  (await databases()).filter((name) => name.startsWith(CAMPAIGN_PREFIX));

async function leaveHalfCreation(whole: ChangeSet, id: string, writes: number) {
  const { store, close } = await openCampaign(id);
  await saveInPart(() => store.commit(whole), writes);
  await close();
}

export const openingScenarios: Record<string, () => Promise<void>> = {
  'finishes a half-saved new campaign, and says so once': async () => {
    const world = await openCatalogWorld();
    for (let writes = 1; writes < CREATION_WRITES; writes += 1) {
      const what = `after ${String(writes)} writes`;
      const id = campaign(writes);
      const catalog = new Catalog(world.device, world.campaigns);
      let close: (() => Promise<void>) | undefined;
      const failure = await catalog
        .create(id, async () => {
          const opened = await openCampaign(id);
          close = opened.close;
          await saveInPart(() => createIn(opened.store, id), writes, CREATION_WRITES);
          throw new Error('the page closed');
        })
        .catch(String);
      equal(failure, 'Error: the page closed', 'creating');
      await close?.();

      // Neither forgets it, whatever they can already read of it.
      await catalog.repair();
      equal((await entryOf(world, id)) !== undefined, true, `listed, ${what}`);
      await catalog.rebuild();
      equal((await entryOf(world, id)) !== undefined, true, `still listed, ${what}`);

      const opened = await openListed(world, id);
      equal([opened.status, opened.repaired], ['open', true], `the result ${what}`);
      await opened.close();
      const entry = await entryOf(world, id);
      equal([entry?.state, entry?.details?.name], ['ready', 'Salt'], `entry ${what}`);
      const again = await openListed(world, id);
      equal([again.status, again.repaired], ['open', false], `the next time ${what}`);
      await again.close();

      const finished = await dump(nameOf(id));
      await remove(nameOf(id));
      const undisturbed = await openCampaign(id);
      equal(await createIn(undisturbed.store, id), 'created', 'creating it whole');
      await undisturbed.close();
      equal(await dump(nameOf(id)), finished, `the same data ${what}`);
    }
  },

  'a half-saved new campaign is never dropped from the list': async () => {
    const world = await openCatalogWorld();
    const id = campaign(1);
    await leaveHalfCreation(await creationOf(id), id, 1);
    equal(await world.campaigns.inspect(id), { status: 'inconsistent' }, 'looking');
    const before = await dump(nameOf(id));
    const catalog = new Catalog(world.device, world.campaigns);
    const never = () => Promise.reject(new Error('this must not run'));
    equal(await catalog.create(id, never), { status: 'exists' }, 'creating it again');
    await catalog.rebuild();
    equal(await entryOf(world, id), { campaignId: id, state: 'check' }, 'the entry');
    equal(await dump(nameOf(id)), before, 'the campaign');
  },

  'never finishes a new campaign that isn’t certain': async () => {
    const world = await openCatalogWorld();
    let number = 0;
    const id = () => campaign((number += 1));
    for (const what of Object.keys(incomplete(await creationOf(id())))) {
      const next = id();
      const part = incomplete(await creationOf(next))[what];
      if (!part) throw new Error(what);
      await leaveHalfCreation(part, next, 1);
      await expectRefused(world, next, what);
    }

    const extraCommand = id();
    await leaveHalfCreation(await creationOf(extraCommand), extraCommand, 1);
    await changeRaw(nameOf(extraCommand), (transaction) => {
      transaction.objectStore('commands').put({ changeId: 'other' }, 'other');
    });
    await expectRefused(world, extraCommand, 'another command');

    const extraRecord = id();
    const whole = await creationOf(extraRecord);
    await leaveHalfCreation(whole, extraRecord, 1);
    await changeRaw(nameOf(extraRecord), (transaction) => {
      const header = { id: 'town', type: 'entry' };
      transaction.objectStore('records').put({ header, parts: [], conflicts: [] });
    });
    await expectRefused(world, extraRecord, 'another record');

    const extraChange = id();
    await leaveHalfCreation(await creationOf(extraChange), extraChange, 1);
    await changeRaw(nameOf(extraChange), (transaction) => {
      const ops = whole.ops
        .slice(4)
        .map((op) => ({ ...op, target: { ...op.target, recordId: 'ana' } }));
      const change = { ...whole, changeId: 'second', commandId: 'second', ops };
      const row = { recordIds: ['ana'], checkedIds: [], change };
      transaction.objectStore('changes').put(row);
    });
    await expectRefused(world, extraChange, 'another change');
  },

  'notices every kind of damage when opening': async () => {
    const world = await openCatalogWorld();
    for (const [index, [what, damage]] of Object.entries(damages).entries()) {
      const id = campaign(index);
      const { store, close } = await create(world, id, 'Whole');
      await new Steps(store, id).prepare();
      await close();
      await changeRaw(nameOf(id), damage.change);
      await expectRefused(world, id, what);
    }
  },

  'saves nothing to a damaged record, and tells only who may write': async () => {
    const world = await openCatalogWorld();
    for (const [index, [what, damage]] of Object.entries(damages).entries()) {
      if (damage.saving !== 'inconsistent') continue;
      const id = campaign(index);
      const { store, close } = await create(world, id, 'Whole');
      await new Steps(store, id).prepare();
      const [town] = await store.get(['town']);
      const revisions = town?.parts.map(({ revision }) => revision) ?? [];
      // Another tab could leave this while the campaign stays open here.
      await changeRaw(nameOf(id), damage.change);
      const before = await dump(nameOf(id));
      let seq = 0;
      const gateway = createGateway({
        store,
        campaignId: id,
        stamp: () => ({ ...STAMP, changeId: `late-${String((seq += 1))}`, seq }),
        report: (error) => {
          throw error;
        },
      });
      const payload = { recordId: 'town', type: 'entry', status: 'draft', sections: [] };
      const save = (userId: string) =>
        gateway
          .openSession(userId)
          .handle({ type: 'command', commandId: 'save', name: 'create-record', payload });
      if (what === 'a changed record') {
        const direct = await store.commit({
          ...STAMP,
          changeId: 'direct',
          commandId: 'direct',
          actorId: 'dm',
          checks: [],
          ops: [
            {
              target: { kind: 'part', recordId: 'town', key: 'body' },
              parents: revisions,
              action: 'put',
              value: { audience: { kind: 'dm' }, data: 'late' },
            },
          ],
        });
        equal(direct, { status: 'inconsistent' }, `saving directly: ${what}`);
      }
      equal(await save('dm'), { status: 'inconsistent' }, `the DM: ${what}`);
      equal(await save('stranger'), { status: 'refused' }, `others: ${what}`);
      equal(await dump(nameOf(id)), before, `the data: ${what}`);
      await close();
    }
  },

  'a deletion is never mistaken for a missing record, or the reverse': async () => {
    const world = await openCatalogWorld();
    for (const [index, [what, deletion]] of Object.entries(deletions).entries()) {
      const id = campaign(index);
      const { store, close } = await create(world, id, 'Whole');
      const steps = new Steps(store, id);
      await steps.prepare();
      await deletion.run(steps, id);
      await close();
      const whole = await openListed(world, id);
      equal([whole.status, whole.repaired], ['open', false], what);
      await whole.close();
      await changeRaw(nameOf(id), (transaction) => {
        const { recordId } = deletion;
        const key = recordId === 'town' ? recordId : id;
        transaction.objectStore('records').delete(key);
      });
      await expectRefused(world, id, `${what}, then its row lost`);
    }
  },

  'an unknown or impossible campaign ID leaves no database': async () => {
    const before = await databases();
    for (const id of [campaign(0), '', '..', 'campaign', campaign(0).toUpperCase()]) {
      equal(await openIndexedDbStore(id), { status: 'missing' }, `opening "${id}"`);
    }
    equal(await databases(), before, 'the databases');
  },

  'a campaign that disappears during opening isn’t made again': async () => {
    const world = await openCatalogWorld();
    const id = campaign(0);
    await (await create(world, id, 'Here')).close();
    const entry = await entryOf(world, id);
    await afterLooking(
      () => remove(nameOf(id)),
      async () => {
        equal((await openListed(world, id)).status, 'missing', 'the result');
      },
    );
    equal(await campaignDatabases(), [], 'the databases');
    equal(await entryOf(world, id), entry, 'its entry');
  },

  'creating never touches an existing campaign': async () => {
    const id = campaign(0);
    const { store, close } = await openCampaign(id);
    await saveNew(store, id, 'First');
    await close();
    const before = await dump(nameOf(id));
    equal(await createIndexedDbStore(id), { status: 'exists' }, 'the result');
    equal(await dump(nameOf(id)), before, 'the campaign');
  },
};
