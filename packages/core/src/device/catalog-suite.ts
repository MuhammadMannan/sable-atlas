import { SCHEMA_VERSION } from '../gateway/access';
import { createCampaign, PROFILE_KEY } from '../gateway/creation';
import type { ChangeSet } from '../storage/changes';
import type { StoragePort } from '../storage/port';
import { Catalog, type UncheckedCampaign } from './catalog';
import { deletions, Steps } from './deletions';
import type { CampaignFinder } from './inspection';
import type { DevicePort, LockedEntry } from './port';

/** A device database with an empty catalog, and the campaigns beside it. */
export type CatalogWorld = {
  device: DevicePort;
  campaigns: CampaignFinder;
  /** A campaign ID that nothing has used. */
  newId(): string;
  /** Opens a campaign's store, and creates its database if there is none. */
  openStore(campaignId: string): Promise<TestStore>;
  /** Creates a campaign's empty database, and never touches an existing one. */
  createNew(campaignId: string): Promise<CreatedNew>;
  /** Opens a campaign the way the app does: it creates nothing, and checks nothing yet. */
  openExisting(campaignId: string): Promise<OpenedExisting>;
};

export type OpenedExisting =
  | { status: 'unchecked'; campaign: UncheckedCampaign<StoragePort> }
  | {
      status:
        | 'missing'
        | 'empty'
        | 'newer-version'
        | 'blocked'
        | 'backup-failed'
        | 'migration-failed'
        | 'corrupt'
        | 'in-use';
    };

export type CreatedNew =
  | { status: 'created'; store: StoragePort & { close(): void | Promise<void> } }
  | {
      status:
        | 'exists'
        | 'newer-version'
        | 'blocked'
        | 'backup-failed'
        | 'migration-failed'
        | 'in-use';
    };

export type TestStore = { store: StoragePort; close: () => Promise<void> };

export type CatalogTest = { name: string; run(world: CatalogWorld): Promise<void> };

/** The tests that the catalog must pass on every platform. They run anywhere. */
export const catalogTests: CatalogTest[] = [
  {
    name: 'lists a created campaign with its name and cover',
    async run(world) {
      const id = world.newId();
      const catalog = new Catalog(world.device, world.campaigns);
      const opened = await create(world, id, 'Saltmarsh');
      await opened.close();
      const [entry] = (await catalog.list()).filter(
        ({ campaignId }) => campaignId === id,
      );
      equal(entry?.state, 'ready', 'the state');
      equal(entry?.presence, 'present', 'whether it exists');
      equal(entry?.details?.name, 'Saltmarsh', 'the name');
      equal(entry?.details?.cover, 'cover-1', 'the cover');
    },
  },
  {
    name: 'a campaign without a name can be listed',
    async run(world) {
      const id = world.newId();
      const opened = await world.openStore(id);
      await saveNew(opened.store, id, 'Gone');
      await new Steps(opened.store, id).remove({
        kind: 'part',
        recordId: id,
        key: PROFILE_KEY,
      });
      await opened.close();
      await new Catalog(world.device, world.campaigns).rebuild();
      const entry = await entryOf(world, id);
      equal(entry?.state, 'ready', 'the state');
      equal([entry?.details?.name, entry?.details?.cover], [null, null], 'the details');
    },
  },
  {
    name: 'never creates a campaign over an existing one',
    async run(world) {
      const catalog = new Catalog(world.device, world.campaigns);
      const never = () => Promise.reject(new Error('this must not run'));
      const neither = { make: never, save: never };
      const listed = world.newId();
      const { close } = await create(world, listed, 'Listed');
      await close();
      equal(await catalog.create(listed, neither), { status: 'exists' }, 'a listed one');
      const unlisted = world.newId();
      await save(world, unlisted, 'Unlisted');
      const over = { make: () => world.createNew(unlisted), save: never };
      equal(await catalog.create(unlisted, over), { status: 'exists' }, 'another one');
      equal(await entryOf(world, unlisted), undefined, 'its entry');
      // Its files are gone, but they may come back.
      const missing = world.newId();
      const details = { name: 'Lost', cover: null, revisions: '{}' };
      await edit(world, missing, (entry) => entry.save({ state: 'ready', details }));
      equal(
        await catalog.create(missing, neither),
        { status: 'exists' },
        'a missing one',
      );
    },
  },
  {
    name: 'stopping anywhere while creating is repaired',
    async run(world) {
      await stopEverywhere(async (stopper) => {
        const id = world.newId();
        const catalog = new Catalog(stopper.wrap(world.device), world.campaigns);
        const made = await catalog
          .create(id, {
            make: async () => {
              stopper.step();
              return world.createNew(id);
            },
            save: async (store) => {
              // The database exists now, but nothing is saved in it.
              stopper.step();
              await saveNew(store, id, 'Whole');
            },
          })
          .catch(ignoreStop);
        if (made && 'store' in made) await made.store.close();
        const found = await world.campaigns.inspect(id);
        await new Catalog(world.device, world.campaigns).repair();
        const entry = await entryOf(world, id);
        if (found.status === 'found') {
          equal(entry?.state, 'ready', `the state ${stopper.where()}`);
          equal(entry?.details, found.details, `the details ${stopper.where()}`);
        } else equal(entry, undefined, `the entry ${stopper.where()}`);
      });
    },
  },
  {
    name: 'stopping anywhere while renaming is repaired',
    async run(world) {
      await stopEverywhere(async (stopper) => {
        const id = world.newId();
        const { store, close } = await create(world, id, 'Old');
        const catalog = new Catalog(stopper.wrap(world.device), world.campaigns);
        await catalog
          .change(id, store, async () => {
            stopper.step();
            await rename(store, id, 'New');
          })
          .catch(ignoreStop);
        await close();
        const found = await world.campaigns.inspect(id);
        const interrupted = await entryOf(world, id);
        if (found.status !== 'found') throw new Error(`it is ${found.status}`);
        if (interrupted?.state === 'ready') {
          // Without a mark, the entry must already be right.
          equal(interrupted.details, found.details, `unmarked ${stopper.where()}`);
        }
        await new Catalog(world.device, world.campaigns).repair();
        const entry = await entryOf(world, id);
        equal(entry?.state, 'ready', `the state ${stopper.where()}`);
        equal(entry?.details, found.details, `the details ${stopper.where()}`);
      });
    },
  },
  {
    name: 'stopping anywhere while rebuilding is continued by a repair',
    async run(world) {
      await stopEverywhere(async (stopper) => {
        const ids = [world.newId(), world.newId(), world.newId()];
        const { close } = await create(world, ids[0] ?? '', 'Listed');
        await close();
        for (const id of ids.slice(1)) await save(world, id, 'Unlisted');
        // Only its own campaigns, or every round would have more steps than the last.
        const campaigns: CampaignFinder = {
          find: () => Promise.resolve({ campaignIds: ids, otherFolders: [] }),
          inspect: (id) => world.campaigns.inspect(id),
        };
        const catalog = new Catalog(stopper.wrap(world.device), campaigns);
        await catalog.rebuild().catch(ignoreStop);
        const marked = await entryOf(world, ids[1] ?? '');
        if (!marked) {
          // It stopped before marking, which is one step, so nothing else changed either.
          equal((await entryOf(world, ids[0] ?? ''))?.state, 'ready', 'the listed one');
          equal(await entryOf(world, ids[2] ?? ''), undefined, 'the other one');
        }
        const resumed = new Catalog(world.device, campaigns);
        await (marked ? resumed.repair() : resumed.rebuild());
        for (const id of ids) {
          const found = await world.campaigns.inspect(id);
          const entry = await entryOf(world, id);
          equal(entry?.state, 'ready', `the state ${stopper.where()}`);
          if (found.status !== 'found') throw new Error(`it is ${found.status}`);
          equal(entry?.details, found.details, `the details ${stopper.where()}`);
          await edit(world, id, (listed) => listed.remove());
        }
      });
    },
  },
  {
    name: 'a rebuilt catalog is the same as the original',
    async run(world) {
      const ids = [world.newId(), world.newId()];
      for (const id of ids) {
        const { store, close } = await create(world, id, 'First name');
        await new Catalog(world.device, world.campaigns).change(id, store, () =>
          rename(store, id, `Named ${id}`),
        );
        await close();
      }
      const original = await Promise.all(ids.map((id) => entryOf(world, id)));
      for (const id of ids) await edit(world, id, (entry) => entry.remove());
      equal(await entryOf(world, ids[0] ?? ''), undefined, 'after losing it');
      await new Catalog(world.device, world.campaigns).rebuild();
      equal(await Promise.all(ids.map((id) => entryOf(world, id))), original, 'rebuilt');
    },
  },
  {
    name: 'a missing campaign keeps its entry, and nothing is created',
    async run(world) {
      const id = world.newId();
      const details = { name: 'Lost', cover: null, revisions: '{}' };
      await edit(world, id, (entry) => entry.save({ state: 'ready', details }));
      const catalog = new Catalog(world.device, world.campaigns);
      const { campaigns } = await catalog.rebuild();
      equal(statusOf(campaigns, id), 'missing', 'the status');
      equal(await entryOf(world, id), { campaignId: id, state: 'check', details }, 'it');
      const listed = (await catalog.list()).find(({ campaignId }) => campaignId === id);
      equal(listed?.presence, 'missing', 'in the list');
      const { campaignIds } = await world.campaigns.find();
      equal(campaignIds.includes(id), false, 'a campaign was created');
    },
  },
  {
    name: 'looking at a campaign that does not exist creates nothing',
    async run(world) {
      const id = world.newId();
      for (let look = 0; look < 2; look += 1) {
        equal(await world.campaigns.inspect(id), { status: 'missing' }, 'the result');
      }
      equal((await world.campaigns.find()).campaignIds.includes(id), false, 'afterwards');
    },
  },
  {
    name: 'tells an empty database, a copy and a broken one apart',
    async run(world) {
      const [empty, copy, broken] = [world.newId(), world.newId(), world.newId()];
      await (await world.openStore(empty)).close();
      equal(await world.campaigns.inspect(empty), { status: 'empty' }, 'the empty one');

      const copied = await world.openStore(copy);
      await writeForeign(copied.store, copy, 'campaign');
      await copied.close();
      equal(await world.campaigns.inspect(copy), { status: 'copy' }, 'the copy');

      const lost = await world.openStore(broken);
      await writeForeign(lost.store, broken, 'entry');
      await lost.close();
      equal(await world.campaigns.inspect(broken), { status: 'damaged' }, 'the broken');

      const { campaigns } = await new Catalog(world.device, world.campaigns).rebuild();
      const found = [empty, copy, broken].map((id) => statusOf(campaigns, id));
      equal(found, ['empty', 'copy', 'damaged'], 'the report');
      equal(await entryOf(world, empty), undefined, 'the entry of the empty one');
      equal(await entryOf(world, copy), undefined, 'the entry of the copy');
      equal((await entryOf(world, broken))?.state, 'check', 'the broken one is kept');
    },
  },
  {
    name: 'a repair leaves a campaign alone while it is being created',
    async run(world) {
      const id = world.newId();
      const other = new Catalog(world.device, world.campaigns);
      const made = await new Catalog(world.device, world.campaigns).create(id, {
        make: async () => {
          const created = await world.createNew(id);
          // Nobody holds its update lock yet, so this looks at it and may list or drop it.
          const seen = statusOf((await other.rebuild()).campaigns, id);
          equal(
            ['in-use', 'empty'].includes(String(seen)),
            true,
            `it is ${String(seen)}`,
          );
          return created;
        },
        save: async (store) => {
          equal((await entryOf(world, id))?.state, 'creating', 'the entry');
          const { campaigns } = await other.rebuild();
          equal(statusOf(campaigns, id), 'busy', 'while it is empty');
          await saveNew(store, id, 'Made');
        },
      });
      equal(made.status, 'created', 'the result');
      if ('store' in made) await made.store.close();
      equal((await entryOf(world, id))?.details?.name, 'Made', 'afterwards');
    },
  },
  {
    name: 'a change is refused while someone else changes the same campaign',
    async run(world) {
      const id = world.newId();
      const { store, close } = await create(world, id, 'Old');
      const impatient = new Catalog(world.device, world.campaigns, 0);
      await edit(world, id, async () => {
        const never = () => Promise.reject(new Error('this must not run'));
        equal(await impatient.change(id, store, never), { status: 'busy' }, 'changing');
        equal(
          await impatient.open(id, () => world.openExisting(id)),
          { status: 'busy' },
          'opening',
        );
      });
      const other = world.newId();
      await edit(world, other, async () => {
        const save = () => Promise.reject(new Error('this must not run'));
        const make = () => world.createNew(other);
        const refused = await impatient.create(other, { make, save });
        equal(refused, { status: 'busy' }, 'creating');
        // It was closed again: on desktop this would otherwise be `in-use`.
        equal(await world.campaigns.inspect(other), { status: 'empty' }, 'what is left');
      });
      const after = await impatient.change(id, store, () => rename(store, id, 'New'));
      equal(after.status, 'done', 'afterwards');
      await close();
      equal((await entryOf(world, id))?.details?.name, 'New', 'the name');
    },
  },
  {
    name: 'after simultaneous renames the entry has the saved name',
    async run(world) {
      const id = world.newId();
      const { store, close } = await create(world, id, 'Start');
      const names = Array.from({ length: 8 }, (_, index) => `Name ${String(index)}`);
      const results = await Promise.all(
        names.map((name) =>
          new Catalog(world.device, world.campaigns).change(id, store, () =>
            rename(store, id, name),
          ),
        ),
      );
      equal([...new Set(results.map(({ status }) => status))], ['done'], 'the results');
      await close();
      const found = await world.campaigns.inspect(id);
      const entry = await entryOf(world, id);
      if (found.status !== 'found') throw new Error(`it is ${found.status}`);
      equal(entry?.details, found.details, 'the details');
      equal(entry?.state, 'ready', 'the state');
    },
  },
  {
    name: 'a failing catalog never makes a saved change look failed',
    async run(world) {
      const id = world.newId();
      const { store, close } = await create(world, id, 'Old');
      const failing = failingAfterMark(world.device);
      const catalog = new Catalog(failing, world.campaigns);
      const changed = await catalog.change(id, store, async () => {
        await rename(store, id, 'New');
        return 'saved';
      });
      equal(changed, { status: 'done', result: 'saved' }, 'the result');
      equal((await entryOf(world, id))?.state, 'check', 'the mark stays');
      await close();
      await new Catalog(world.device, world.campaigns).repair();
      equal((await entryOf(world, id))?.details?.name, 'New', 'after a repair');
    },
  },
  {
    name: 'a failed change is reported, and its entry stays right',
    async run(world) {
      const id = world.newId();
      const { store, close } = await create(world, id, 'Old');
      const before = await entryOf(world, id);
      const catalog = new Catalog(world.device, world.campaigns);
      const failure = await catalog
        .change(id, store, () => Promise.reject(new Error('disk full')))
        .catch((error: unknown) => String(error));
      equal(failure, 'Error: disk full', 'the error');
      equal(await entryOf(world, id), before, 'the entry');
      await close();
    },
  },
  {
    name: 'opening a campaign corrects its entry',
    async run(world) {
      const id = world.newId();
      const { store, close } = await create(world, id, 'Old');
      await rename(store, id, 'Renamed elsewhere');
      await close();
      equal((await entryOf(world, id))?.details?.name, 'Old', 'before');
      const catalog = new Catalog(world.device, world.campaigns);
      const opened = await openCampaign(world, id, catalog);
      equal([opened.status, opened.repaired], ['open', false], 'the result');
      await opened.close();
      equal((await entryOf(world, id))?.details?.name, 'Renamed elsewhere', 'after');
    },
  },
  {
    name: 'opening an unknown campaign creates nothing',
    async run(world) {
      const id = world.newId();
      const before = await world.device.entries();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        equal((await openCampaign(world, id)).status, 'missing', 'the result');
      }
      equal((await world.campaigns.inspect(id)).status, 'missing', 'the campaign');
      const { campaignIds } = await world.campaigns.find();
      equal(campaignIds.includes(id), false, 'whether it was created');
      equal(await world.device.entries(), before, 'the entries');
    },
  },
  {
    name: 'a listed campaign whose data is gone stays listed',
    async run(world) {
      const id = world.newId();
      const details = { name: 'Lost', cover: null, revisions: '{}' };
      await edit(world, id, (entry) => entry.save({ state: 'ready', details }));
      equal((await openCampaign(world, id)).status, 'missing', 'the result');
      equal(
        await entryOf(world, id),
        { campaignId: id, state: 'ready', details },
        'the entry',
      );
      equal((await world.campaigns.inspect(id)).status, 'missing', 'the campaign');
    },
  },
  {
    name: 'a database without a campaign is reported as empty and not changed',
    async run(world) {
      const id = world.newId();
      await (await world.openStore(id)).close();
      equal((await openCampaign(world, id)).status, 'empty', 'the result');
      equal((await world.campaigns.inspect(id)).status, 'empty', 'the campaign');
      equal(await entryOf(world, id), undefined, 'the entry');
    },
  },
  {
    name: 'a campaign that was opened while busy is closed again',
    async run(world) {
      const id = world.newId();
      await save(world, id, 'Busy');
      const impatient = new Catalog(world.device, world.campaigns, 0);
      await edit(world, id, async () => {
        let closed = 0;
        const result = await impatient.open(id, async () => {
          const opened = await world.openExisting(id);
          if (!('campaign' in opened)) return opened;
          const { campaign } = opened;
          const close = () => {
            closed += 1;
            return campaign.close();
          };
          return { ...opened, campaign: { check: () => campaign.check(), close } };
        });
        equal(
          [result.status, closed],
          ['busy', 1],
          'the result, and how often it closed',
        );
        // On desktop this would be `in-use` if it was still open.
        equal((await world.campaigns.inspect(id)).status, 'found', 'the campaign');
      });
      const opened = await openCampaign(world, id);
      equal(opened.status, 'open', 'afterwards');
      await opened.close();
    },
  },
  ...Object.entries(deletions).map(([name, deletion]) => ({
    name: `opens normally after a deletion: ${name}`,
    async run(world: CatalogWorld) {
      const id = world.newId();
      const { store, close } = await create(world, id, 'Whole');
      const steps = new Steps(store, id);
      await steps.prepare();
      await deletion.run(steps, id);
      const before = await contentOf(store);
      await close();

      const opened = await openCampaign(world, id);
      equal([opened.status, opened.repaired], ['open', false], 'the result');
      if (!opened.store) throw new Error('there is no store');
      equal(await contentOf(opened.store), before, 'the content');
      await new Steps(opened.store, id).goOn();
      await opened.close();

      await new Catalog(world.device, world.campaigns).rebuild();
      const entry = await entryOf(world, id);
      const expected = deletion.recordId === 'town' ? 'Whole' : null;
      equal([entry?.state, entry?.details?.name], ['ready', expected], 'the entry');
    },
  })),
  {
    name: 'when campaigns cannot be read, nothing is marked missing or dropped',
    async run(world) {
      const [listed, unfinished] = [world.newId(), world.newId()];
      const { close } = await create(world, listed, 'Here');
      await close();
      await edit(world, unfinished, (entry) => entry.save({ state: 'creating' }));
      const before = await world.device.entries();
      const fail = () => Promise.reject(new Error('no access'));
      const catalog = new Catalog(world.device, { find: fail, inspect: fail });
      equal(await catalog.rebuild().catch(String), 'Error: no access', 'rebuilding');
      equal(statusOf(await catalog.repair(), unfinished), 'unreadable', 'repairing');
      equal(await world.device.entries(), before, 'the entries');
      const presence = (await catalog.list()).map((entry) => entry.presence);
      equal([...new Set(presence)], ['unknown'], 'the list');
    },
  },
  {
    name: 'an entry can only be written while its lock is held',
    async run(world) {
      const id = world.newId();
      const entry = await world.device.lockEntry(id, 0);
      if (!entry) throw new Error('the lock is taken');
      equal(await world.device.lockEntry(id, 0), undefined, 'a second lock');
      const other = await world.device.lockEntry(world.newId(), 0);
      equal(other !== undefined, true, 'another campaign is free');
      await other?.release();
      await entry.save({ state: 'creating' });
      await entry.release();
      for (const action of [
        () => entry.save({ state: 'ready' }),
        () => entry.remove(),
        () => entry.read(),
      ]) {
        const failed = await action().then(
          () => false,
          () => true,
        );
        equal(failed, true, 'using it after its release');
      }
      equal((await entryOf(world, id))?.state, 'creating', 'the entry');
      await edit(world, id, (again) => again.remove());
    },
  },
];

// --- Campaigns ----------------------------------------------------------------------------

let counter = 0;

function stamp() {
  counter += 1;
  const id = `catalog-${String(counter)}`;
  return {
    changeId: id,
    replicaId: 'here',
    seq: counter,
    at: '2026-12-26T00:00:00.000Z',
  };
}

/** Creates and lists a campaign. Its store stays open. */
export async function create(
  world: CatalogWorld,
  id: string,
  name: string,
): Promise<TestStore> {
  const made = await new Catalog(world.device, world.campaigns).create(id, {
    make: () => world.createNew(id),
    save: (store) => saveNew(store, id, name),
  });
  if (!('store' in made)) throw new Error(`the campaign was not created: ${made.status}`);
  const { store } = made;
  return { store, close: async () => store.close() };
}

/** Creates a campaign that the catalog doesn't know. */
async function save(world: CatalogWorld, id: string, name: string): Promise<void> {
  const { store, close } = await world.openStore(id);
  await saveNew(store, id, name);
  await close();
}

export async function saveNew(store: StoragePort, id: string, name: string) {
  const contents = { name, cover: 'cover-1', description: '', ruleset: null };
  const created = await createCampaign(store, id, 'dm', contents, stamp());
  if (created !== 'created') throw new Error('the test campaign already exists');
}

/** Opens a campaign through the catalog. `close` also works if it wasn't opened. */
export async function openCampaign(
  world: Omit<CatalogWorld, 'newId'>,
  id: string,
  catalog = new Catalog(world.device, world.campaigns),
) {
  let campaign: UncheckedCampaign<StoragePort> | undefined;
  const result = await catalog.open(id, async () => {
    const opened = await world.openExisting(id);
    if ('campaign' in opened) campaign = opened.campaign;
    return opened;
  });
  return {
    status: result.status,
    store: 'store' in result ? result.store : undefined,
    repaired: 'repaired' in result && result.repaired,
    close: async () => campaign?.close(),
  };
}

/** Everything a campaign holds, read through its store. */
async function contentOf(store: StoragePort) {
  const records = await store.query({ by: 'all' });
  const histories = records.map(({ header }) => store.history(header.id));
  return { records, histories: await Promise.all(histories) };
}

/** Keeps trying, because someone else may rename it at the same time. */
export async function rename(store: StoragePort, id: string, name: string) {
  for (;;) {
    const [record] = await store.get([id]);
    const profile = record?.parts.find(({ key }) => key === PROFILE_KEY);
    if (!profile) throw new Error('there is no name to change');
    const saved = await store.commit(profileChange(id, name, [profile.revision]));
    if (saved.status === 'saved') return;
    if (saved.status !== 'conflict') throw new Error(`not renamed: ${saved.status}`);
  }
}

function profileChange(id: string, name: string, parents: string[]): ChangeSet {
  const stamped = stamp();
  // Tabs and copies of the app count separately, but change IDs must differ.
  const changeId = `${stamped.changeId}-${name}`;
  return {
    ...stamped,
    changeId,
    commandId: changeId,
    actorId: 'dm',
    checks: [],
    ops: [
      {
        target: { kind: 'part', recordId: id, key: PROFILE_KEY },
        parents,
        action: 'put',
        value: { audience: { kind: 'dm' }, data: { name, cover: 'cover-1' } },
      },
    ],
  };
}

function headerOp(campaignId: string, recordId: string, type: string) {
  return {
    target: { kind: 'header' as const, recordId },
    parents: [],
    action: 'put' as const,
    value: {
      campaignId,
      type,
      schemaVersion: SCHEMA_VERSION,
      status: 'published' as const,
      createdBy: 'dm',
    },
  };
}

/** Saves a record that isn't this campaign's own. */
async function writeForeign(store: StoragePort, campaignId: string, type: string) {
  const { changeId, ...rest } = stamp();
  await commit(store, {
    ...rest,
    changeId,
    commandId: changeId,
    actorId: 'dm',
    checks: [],
    ops: [headerOp(campaignId, 'something-else', type)],
  });
}

async function commit(store: StoragePort, change: ChangeSet): Promise<void> {
  const { status } = await store.commit(change);
  if (status !== 'saved') throw new Error(`the test campaign was not saved: ${status}`);
}

// --- Entries ------------------------------------------------------------------------------

async function entryOf(world: CatalogWorld, id: string) {
  return (await world.device.entries()).find(({ campaignId }) => campaignId === id);
}

const statusOf = (checked: { campaignId: string; status: string }[], id: string) =>
  checked.find(({ campaignId }) => campaignId === id)?.status;

async function edit(
  world: CatalogWorld,
  id: string,
  action: (entry: LockedEntry) => Promise<void>,
): Promise<void> {
  const entry = await world.device.lockEntry(id, 0);
  if (!entry) throw new Error('the lock is taken');
  await action(entry);
  await entry.release();
}

// --- Stopping -----------------------------------------------------------------------------

const STOPPED = 'stopped by the test';

function ignoreStop(error: unknown): void {
  if (!(error instanceof Error) || error.message !== STOPPED) throw error;
}

/** Acts like an app that dies just before its nth step: nothing after that happens. */
class Stopper {
  private steps = 0;
  constructor(private readonly at: number) {}

  /** Whether it got as far as stopping. */
  get stopped(): boolean {
    return this.steps >= this.at;
  }

  step(): void {
    this.steps += 1;
    if (this.stopped) throw new Error(STOPPED);
  }

  where(): string {
    return `after stopping before step ${String(this.at)}`;
  }

  wrap(device: DevicePort): DevicePort {
    const before = async <T>(action: () => Promise<T>): Promise<T> => {
      this.step();
      return action();
    };
    return {
      installationId: device.installationId,
      takeNumber: () => before(() => device.takeNumber()),
      entries: () => before(() => device.entries()),
      markForCheck: (ids) => before(() => device.markForCheck(ids)),
      close: () => device.close(),
      lockEntry: (id, waitMs) =>
        before(async () => {
          const entry = await device.lockEntry(id, waitMs);
          return (
            entry && {
              read: () => before(() => entry.read()),
              save: (next) => before(() => entry.save(next)),
              remove: () => before(() => entry.remove()),
              readNote: () => before(() => entry.readNote()),
              saveNote: (note) => before(() => entry.saveNote(note)),
              // The system frees the lock of an app that dies.
              release: () => entry.release(),
            }
          );
        }),
    };
  }
}

/** Runs an action again and again, stopping it one step later each time. */
async function stopEverywhere(run: (stopper: Stopper) => Promise<void>): Promise<void> {
  for (let at = 1; at < 100; at += 1) {
    const stopper = new Stopper(at);
    await run(stopper);
    if (!stopper.stopped) {
      if (at < 5) throw new Error('there were too few steps to stop at');
      return;
    }
  }
  throw new Error('it never got to the end');
}

/** A device that saves a mark, but then nothing more. */
function failingAfterMark(device: DevicePort): DevicePort {
  return {
    installationId: device.installationId,
    takeNumber: () => device.takeNumber(),
    entries: () => device.entries(),
    markForCheck: (ids) => device.markForCheck(ids),
    close: () => device.close(),
    async lockEntry(id, waitMs) {
      const entry = await device.lockEntry(id, waitMs);
      return (
        entry && {
          read: () => entry.read(),
          remove: () => entry.remove(),
          readNote: () => entry.readNote(),
          saveNote: (note) => entry.saveNote(note),
          release: async () => {
            await entry.release();
            throw new Error('the lock is gone');
          },
          save: (next) =>
            next.state === 'check' ? entry.save(next) : Promise.reject(new Error('full')),
        }
      );
    },
  };
}

function equal(actual: unknown, expected: unknown, what: string): void {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== b) throw new Error(`${what}: expected ${b} but got ${a}`);
}
