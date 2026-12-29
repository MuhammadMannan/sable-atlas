import { Catalog, recoverDevice } from '@sable/core';
import type { ChangeSet, DevicePort, StoredChange } from '@sable/core';
import {
  catalogTests,
  create,
  deviceTests,
  gatewayTests,
  openCampaign as openListed,
  rename,
  saveNew,
  storageTests,
  type CatalogWorld,
  type TestDatabase,
} from '@sable/core/testing';
import { invoke } from '@tauri-apps/api/core';
import { openSqliteDevice } from '../../apps/client/src/platform/sqlite/device';
import { sqliteCampaigns } from '../../apps/client/src/platform/sqlite/finder';
import { sqliteRecovery } from '../../apps/client/src/platform/sqlite/recovery';
import {
  createSqliteStore,
  openSqliteStore,
} from '../../apps/client/src/platform/sqlite/store';
import {
  catalogStages,
  changeCatalogAndStop,
  expectLocked,
  expectRepaired,
  expectSharedCatalog,
  shareCatalog,
  type CatalogStage,
} from '../storage/catalog';
import { body, CAMPAIGN, edit, equal, rejects } from '../storage/helpers';
import {
  expectDamaged,
  expectRecovered,
  prepareDamaged,
  recover,
  recoverAndStop,
  type RecoveryWorld,
} from '../storage/recovery';

/*
 * Runs inside the real desktop app, built with the `storage-test` feature. The runner is
 * scripts/test-desktop-storage.mjs. It picks a mode, and kills the app in some of them.
 */

const SECRET = 'the mayor is a vampire';
const ADD_NOTES = 'CREATE TABLE notes (id TEXT) STRICT;';

// --- Opening ------------------------------------------------------------------------------

let folders = 0;

/** A folder name nothing has used in this run. The app accepts only UUIDs. */
function newFolder(): string {
  folders += 1;
  return folderNumber(folders);
}

const folderNumber = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The one that tests with a restart use. */
const RESTARTED = folderNumber(0);

/** Opens a campaign, and creates it if there is none. */
async function tryOpen(
  folder: string,
  extraLayouts: string[] = [],
  campaignId = CAMPAIGN,
) {
  const call = (create: boolean) => (campaign: string) =>
    invoke<never>('test_open', { campaign, extraLayouts, create });
  const created = await createSqliteStore(campaignId, { folder, create: call(true) });
  if (created.status === 'created') {
    return { status: 'open' as const, store: created.store };
  }
  const opened = await openSqliteStore(campaignId, { folder, open: call(false) });
  return 'campaign' in opened ? opened.campaign.check() : opened;
}

async function open(folder: string, extraLayouts: string[] = [], campaignId = CAMPAIGN) {
  const opened = await tryOpen(folder, extraLayouts, campaignId);
  if (opened.status !== 'open') throw new Error(`could not open: ${opened.status}`);
  return opened.store;
}

/** Every file of a campaign as text, read without the adapter. */
const files = (campaign: string) =>
  invoke<Record<string, string>>('test_raw', { campaign });

async function openTestDatabase(campaignId: string): Promise<TestDatabase> {
  const folder = newFolder();
  const store = await open(folder, [], campaignId);
  return {
    store,
    interruptBefore: (step) => {
      // The app handles this before the write, which waits for a load first.
      void invoke('test_interrupt', { beforeWrite: step });
    },
    raw: async () => JSON.stringify(await files(folder)),
  };
}

/** Opens the app's own device database, or a separate one with a name. */
async function openDevice(name?: string) {
  const opened = await openSqliteDevice(
    name === undefined
      ? {}
      : {
          openDevice: (proposedId) =>
            invoke('test_open_device', { device: name, proposedId }),
        },
  );
  if (opened.status !== 'open') throw new Error(`could not open: ${opened.status}`);
  return opened;
}

const pause = (point: string) => invoke('test_pause', { point });

let deviceSets = 0;

/** Device names start afresh for each shared test. */
function newDevices(): (name: string) => Promise<DevicePort> {
  deviceSets += 1;
  const prefix = `test-${String(deviceSets)}`;
  return async (name) => (await openDevice(`${prefix}-${name}`)).device;
}

/** The app's own device database, or a separate one, with the app's campaigns. */
async function openCatalogWorld(device?: string): Promise<CatalogWorld> {
  return {
    device: (await openDevice(device)).device,
    campaigns: sqliteCampaigns,
    newId: newFolder,
    openStore: openCampaign,
    createNew: createSqliteStore,
    openExisting: openSqliteStore,
  };
}

async function openCampaign(campaignId: string) {
  const store = await open(campaignId, [], campaignId);
  return { store, close: () => store.close() };
}

const recoveryWorld: RecoveryWorld = {
  campaigns: sqliteCampaigns,
  newId: newFolder,
  openStore: openCampaign,
  createNew: createSqliteStore,
  openExisting: openSqliteStore,
  open: () => openSqliteDevice(),
  recovery: sqliteRecovery,
  damage: (notes, archived) => {
    const text = (value: string | null) => (value === null ? 'NULL' : `'${value}'`);
    const insert = (table: string, rows: (string | null)[][]) =>
      rows.map((row) => `INSERT INTO ${table} VALUES (${row.map(text).join()});`);
    const sql = [
      ...insert(
        'notes',
        notes.map((row) => [row.campaignId, row.memberId, row.lastOpened]),
      ),
      ...insert(
        'archived',
        archived.map((row) => [row.campaignId, row.memberId, row.archivedAt]),
      ),
      'DELETE FROM installation;',
    ];
    return invoke('test_change_device', { sql: sql.join('') });
  },
};

async function takeNumbers(count: number) {
  const { device, created } = await openDevice();
  const numbers: number[] = [];
  for (let taken = 0; taken < count; taken += 1) numbers.push(await device.takeNumber());
  return { installationId: device.installationId, created, numbers };
}

/** Creates a campaign with a saved edit. */
async function prepare(folder = newFolder(), text = 'second') {
  const store = await open(folder);
  const created = edit('first');
  // The text isn't in the change ID, because permanent deletion keeps IDs.
  const changed = edit('second', [created.changeId]);
  for (const op of changed.ops) {
    if ('value' in op && 'data' in op.value) op.value.data = text;
  }
  await store.commit(created);
  equal(await store.commit(changed), { status: 'saved' }, 'the edit');
  return { folder, store, created, changed };
}

function erasureOf(changeId: string): ChangeSet {
  return {
    ...edit('unused', [changeId]),
    changeId: 'erasure',
    commandId: 'erase it',
    ops: [
      {
        target: { kind: 'part', recordId: 'town', key: 'body' },
        parents: [changeId],
        action: 'erase',
      },
    ],
  };
}

async function expectGone(folder: string) {
  for (const [name, text] of Object.entries(await files(folder))) {
    if (text.includes(SECRET)) throw new Error(`the content is still in ${name}`);
  }
}

// --- What only SQLite can get wrong -------------------------------------------------------

const scenarios: Record<string, () => Promise<void>> = {
  'keeps everything after closing and reopening': async () => {
    const { folder, store, created, changed } = await prepare();
    const history = await store.history('town');
    await store.close();
    await rejects(store.get(['town']), 'reading after closing');
    const reopened = await open(folder);
    equal(await reopened.history('town'), history, 'the history');
    equal(await body(reopened), 'second', 'the section');
    equal(await reopened.commit(changed), { status: 'already-saved' }, 'a retry');
    const stale = await reopened.commit(edit('stale', [created.changeId]));
    equal(stale.status, 'conflict', 'a stale edit');
  },

  'uses a separate folder for each campaign': async () => {
    const { created } = await prepare();
    const other = await open(newFolder(), [], 'other');
    equal((await other.commit(created)).status, 'invalid', 'in another campaign');
    equal(await other.query({ by: 'all' }), [], 'the other campaign');
  },

  'only a UUID can name a campaign folder': async () => {
    for (const name of ['', '..', '../escape', '/tmp', 'campaign']) {
      await rejects(createSqliteStore(CAMPAIGN, { folder: name }), `creating "${name}"`);
      const { status } = await openSqliteStore(CAMPAIGN, { folder: name });
      equal(status, 'missing', `opening "${name}"`);
    }
  },

  'a second opening of an open campaign never closes it': async () => {
    const { folder, store } = await prepare();
    const second = await openSqliteStore(CAMPAIGN, { folder });
    if (!('campaign' in second)) throw new Error(`it is ${second.status}`);
    await second.campaign.close();
    equal(await body(store), 'second', 'reading with the first one');
    await store.close();
  },

  'a short look by another copy only delays opening': async () => {
    const { folder, store } = await prepare();
    await store.close();
    await invoke('test_look_elsewhere', { campaign: folder, millis: 300 });
    const opened = await openSqliteStore(CAMPAIGN, { folder });
    if (!('campaign' in opened)) throw new Error(`it is ${opened.status}`);
    await opened.campaign.close();
    await invoke('test_look_elsewhere', { campaign: folder, millis: 3000 });
    equal((await openSqliteStore(CAMPAIGN, { folder })).status, 'in-use', 'a long look');
  },

  'of two simultaneous edits, one is saved and the other is a conflict': async () => {
    const { folder, store, changed } = await prepare();
    const second = await open(folder);
    const results = await Promise.all([
      store.commit(edit('by a', [changed.changeId])),
      second.commit(edit('by b', [changed.changeId])),
    ]);
    equal(results.map(({ status }) => status).sort(), ['conflict', 'saved'], 'results');
  },

  'simultaneous edits to different records are all saved': async () => {
    const { store } = await prepare();
    const edits = Array.from({ length: 10 }, (_, index) => {
      const next = edit('elsewhere');
      for (const op of next.ops) op.target.recordId = `record-${String(index)}`;
      return next;
    });
    const results = await Promise.all(edits.map((next) => store.commit(next)));
    equal(new Set(results.map(({ status }) => status)).size, 1, 'kinds of result');
    equal((await store.query({ by: 'all' })).length, 11, 'records');
  },

  'reports real full storage as a result and saves nothing': async () => {
    const { folder, store, changed } = await prepare();
    const before = await store.history('town');
    await invoke('test_limit_pages', { campaign: folder, extra: 2 });
    const next = edit('x'.repeat(100_000), [changed.changeId]);
    equal(await store.commit(next), { status: 'storage-full' }, 'a large edit');
    equal(await store.history('town'), before, 'the history');
    equal(await body(store), 'second', 'the section');
    await invoke('test_limit_pages', { campaign: folder, extra: 1000 });
    equal(await store.commit(next), { status: 'saved' }, 'once there is room');
  },

  'migrates an older layout, keeps its content and a backup': async () => {
    const { folder, store, changed } = await prepare();
    const history = await store.history('town');
    await store.close();
    const migrated = await open(folder, [ADD_NOTES]);
    equal(await migrated.history('town'), history, 'the history');
    const next = await migrated.commit(edit('third', [changed.changeId]));
    equal(next, { status: 'saved' }, 'the next edit');
    const names = Object.keys(await files(folder));
    equal(names.includes('backups/before-layout-2.db'), true, 'the backup exists');
    equal(names.includes('migration.db'), false, 'the copy is left');
  },

  'a failed migration changes nothing': async () => {
    const { folder, store } = await prepare();
    await store.close();
    const before = (await files(folder))['campaign.db'];
    const faults = {
      mistake: 'NOT SQL;',
      deleteHistory: 'DELETE FROM change_records; DELETE FROM changes;',
      loseRecord: 'DELETE FROM records;',
      changeRecord: `UPDATE records SET json = replace(json, 'second', 'other');`,
      breakJson: `UPDATE records SET json = '{';`,
    };
    for (const [name, fault] of Object.entries(faults)) {
      const { status } = await tryOpen(folder, [ADD_NOTES, fault]);
      equal(status, 'migration-failed', name);
      const after = await files(folder);
      equal(after['campaign.db'] === before, true, `unchanged after ${name}`);
      equal('migration.db' in after, false, `a copy is left after ${name}`);
    }
    equal(await body(await open(folder)), 'second', 'the section');
  },

  'refuses a database from a newer version without changing it': async () => {
    const { folder, store } = await prepare();
    await store.close();
    await (await open(folder, [ADD_NOTES])).close();
    const before = await files(folder);
    equal((await tryOpen(folder)).status, 'newer-version', 'the result');
    // Reading a database creates a log file beside it, which must stay empty.
    equal(await files(folder), { ...before, 'campaign.db-wal': '' }, 'the files');
  },

  'permanent deletion leaves no copy in any file': async () => {
    const { folder, store, changed } = await prepare(newFolder(), SECRET);
    const found = Object.values(await files(folder)).some((text) =>
      text.includes(SECRET),
    );
    equal(found, true, 'the content can be found before');
    await invoke('test_leave_copies', { campaign: folder, text: SECRET });
    const erasure = erasureOf(changed.changeId);
    equal(await store.commit(erasure), { status: 'saved' }, 'the erasure');
    equal(await store.finishErasing(), 'finished', 'the cleanup');
    await expectGone(folder);
    equal(await store.commit(erasure), { status: 'already-saved' }, 'a retry');
    equal(await store.commit(changed), { status: 'command-id-used' }, 'the old edit');
  },

  'deletion is incomplete while another program reads the database': async () => {
    const { folder, store, changed } = await prepare(newFolder(), SECRET);
    await invoke('test_read_elsewhere', { campaign: folder, active: true });
    const erased = await store.commit(erasureOf(changed.changeId));
    equal(erased, { status: 'saved' }, 'the erasure');
    equal(await body(store), undefined, 'the section');
    equal(await store.finishErasing(), 'database-in-use', 'while it reads');
    await invoke('test_read_elsewhere', { campaign: folder, active: false });
    equal(await store.finishErasing(), 'finished', 'afterwards');
    await expectGone(folder);
  },

  'deletion is incomplete while a file cannot be deleted': async () => {
    const { folder, store, changed } = await prepare(newFolder(), SECRET);
    await invoke('test_block_file', { campaign: folder, blocked: true });
    await store.commit(erasureOf(changed.changeId));
    equal(await store.finishErasing(), 'file-not-deleted', 'while it is blocked');
    await store.close();
    const reopened = await open(folder);
    equal(await reopened.finishErasing(), 'file-not-deleted', 'after reopening');
    await invoke('test_block_file', { campaign: folder, blocked: false });
    equal(await reopened.finishErasing(), 'finished', 'afterwards');
    await expectGone(folder);
  },
};

// --- Modes --------------------------------------------------------------------------------

const log = (line: string) => invoke('test_log', { line });

const modes: Record<string, () => Promise<unknown>> = {
  async suite() {
    const results: { name: string; error?: string }[] = [];
    const run = async (name: string, action: () => Promise<void>) => {
      try {
        await action();
        results.push({ name });
      } catch (error) {
        results.push({ name, error: String(error) });
      }
    };
    for (const test of storageTests) {
      await run(`shared: ${test.name}`, () => test.run(openTestDatabase));
    }
    for (const test of gatewayTests) {
      await run(`gateway: ${test.name}`, () => test.run(openTestDatabase));
    }
    for (const test of deviceTests) {
      await run(`device: ${test.name}`, () => test.run(newDevices()));
    }
    for (const [index, test] of catalogTests.entries()) {
      await run(`catalog: ${test.name}`, async () => {
        const world = await openCatalogWorld(`catalog-${String(index)}`);
        await test.run(world);
        await world.device.close();
      });
    }
    for (const [name, action] of Object.entries(scenarios)) {
      await run(`SQLite: ${name}`, action);
    }
    return { results };
  },

  /** Several copies of the app do this at once. */
  async 'device-together'() {
    await invoke('test_wait_for_others', { copies: 3 });
    const result = await takeNumbers(20);
    // Every copy still has it open here, so they really share it.
    await invoke('test_wait_for_others', { copies: 6 });
    return result;
  },

  /** Leaves a listed campaign, closed. */
  async 'prepare-campaign'() {
    const world = await openCatalogWorld();
    await (await create(world, RESTARTED, 'Here')).close();
    return {};
  },

  /** After a race: the campaign opens, and its entry is right. */
  async 'expect-listed'() {
    const world = await openCatalogWorld();
    await new Catalog(world.device, world.campaigns).repair();
    const found = await world.campaigns.inspect(RESTARTED);
    const { status, close } = await openListed(world, RESTARTED);
    await close();
    const entries = await world.device.entries();
    if (found.status !== 'found') throw new Error(`the campaign is ${found.status}`);
    const { details } = found;
    equal(entries, [{ campaignId: RESTARTED, state: 'ready', details }], 'the entry');
    return { status, name: details.name };
  },

  /** The runner can stop the app partway, change the files and let it go on. */
  async 'open-campaign'() {
    const { status } = await openListed(await openCatalogWorld(), RESTARTED);
    return { status };
  },

  async 'hold-campaign'() {
    const { status } = await openListed(await openCatalogWorld(), RESTARTED);
    equal(status, 'open', 'the result');
    await log('open');
    await new Promise(() => undefined);
  },

  async 'list-campaigns'() {
    return { entries: await (await openCatalogWorld()).device.entries() };
  },

  // Two copies of the app run these at once. The runner stops either while it holds a lock.
  async 'race-open'() {
    const { device, campaigns } = await openCatalogWorld();
    const result = await new Catalog(device, campaigns).open(RESTARTED, async () => {
      const opened = await openSqliteStore(RESTARTED);
      if (!('campaign' in opened)) return opened;
      const { campaign } = opened;
      await pause('campaign-held');
      const check = async () => {
        await pause('both-held');
        return campaign.check();
      };
      return { ...opened, campaign: { check, close: () => campaign.close() } };
    });
    return { status: result.status };
  },

  async 'race-create'() {
    const { device, campaigns } = await openCatalogWorld();
    const result = await new Catalog(device, campaigns).create(RESTARTED, {
      make: async () => {
        const made = await createSqliteStore(RESTARTED);
        if (made.status === 'created') await pause('campaign-held');
        return made;
      },
      save: async (store) => {
        await pause('both-held');
        await saveNew(store, RESTARTED, 'Created');
      },
    });
    return { status: result.status };
  },

  async 'race-rename'() {
    const world = await openCatalogWorld();
    const { status, store } = await openListed(world, RESTARTED);
    if (!store) return { status };
    await pause('campaign-held');
    const catalog = new Catalog(world.device, world.campaigns);
    const changed = await catalog.change(RESTARTED, store, async () => {
      await pause('both-held');
      await rename(store, RESTARTED, 'Renamed');
    });
    return { status: changed.status };
  },

  async 'race-repair'() {
    const { device, campaigns } = await openCatalogWorld();
    const finder = {
      find: () => campaigns.find(),
      inspect: async (id: string) => {
        await pause('update-held');
        return campaigns.inspect(id);
      },
    };
    const looked = (await new Catalog(device, finder).rebuild()).campaigns;
    return { status: looked.find(({ campaignId }) => campaignId === RESTARTED)?.status };
  },

  /** Several copies of the app do this at once. */
  async 'catalog-together'() {
    const world = await openCatalogWorld();
    await invoke('test_wait_for_others', { copies: 3 });
    return { created: await shareCatalog(world) };
  },

  async 'after-catalog-together'() {
    await expectSharedCatalog(await openCatalogWorld());
    return {};
  },

  /** Takes one number, and creates the database if there is none. */
  device: () => takeNumbers(1),

  /** Leaves a damaged device database for the next modes. */
  damage: async () => ({ id: await prepareDamaged(recoveryWorld) }),

  async 'expect-damaged'() {
    await expectDamaged(recoveryWorld);
    return {};
  },

  recover: async () => ({ id: await recover(recoveryWorld) }),

  'after-recovery': async () => ({ id: await expectRecovered(recoveryWorld) }),

  'recover-any': () => recoverDevice(sqliteRecovery, sqliteCampaigns),

  /** Several copies of the app do this at once. */
  async 'recover-together'() {
    await invoke('test_wait_for_others', { copies: 3 });
    return recoverDevice(sqliteRecovery, sqliteCampaigns);
  },

  'recover-until-campaigns': () => recoverAndStop(recoveryWorld, () => log('stopped')),

  /** What another copy of the app can do meanwhile. */
  async 'use-and-recover'() {
    const { status } = await openSqliteDevice();
    if (status === 'open') await invoke('close_device');
    const recovery = await recoverDevice(sqliteRecovery, sqliteCampaigns);
    return { using: status, recovering: recovery.status };
  },

  async 'hold-device'() {
    await openDevice();
    await log('open');
    await new Promise(() => undefined);
  },

  /** A page that is reloaded during a recovery must not keep the app out. */
  async 'recover-abandoned'() {
    const first = await sqliteRecovery.begin();
    equal(first.status, 'ready', 'the first one');
    await expectDamaged(recoveryWorld);
    if (first.status !== 'ready') return {};
    const empty = { catalog: [], notes: [], archived: [] };
    await rejects(first.session.finish(empty), 'finishing the first one');
    return { id: await recover(recoveryWorld) };
  },

  /** Takes numbers until the runner kills the app, and logs each one. */
  async 'device-numbers'() {
    const { device } = await openDevice();
    for (;;) await log(String(await device.takeNumber()));
  },

  /** Saves until the runner kills the app, and logs each edit once it is saved. */
  async write() {
    const store = await open(RESTARTED);
    let parents: string[] = [];
    for (let index = 0; ; index += 1) {
      const next = edit(`edit ${String(index)}`, parents);
      equal(await store.commit(next), { status: 'saved' }, 'an edit');
      parents = [next.changeId];
      await log(next.changeId);
    }
  },

  async 'after-write'() {
    // Migrating also compares every record with its history.
    const store = await open(RESTARTED, [ADD_NOTES]);
    const history: StoredChange[] = await store.history('town');
    return { ids: history.map(({ changeId }) => changeId), body: await body(store) };
  },

  /** The runner makes the app stop partway through the erasure. */
  async erase() {
    const { store, changed } = await prepare(RESTARTED, SECRET);
    await invoke('test_leave_copies', { campaign: RESTARTED, text: SECRET });
    await store.commit(erasureOf(changed.changeId));
    return {};
  },

  async 'after-erase'() {
    const store = await open(RESTARTED);
    // Opening must continue the cleanup by itself.
    const left = JSON.stringify(await files(RESTARTED)).includes(SECRET);
    const text = await body(store);
    const history = await store.history('town');
    const cleanup = await store.finishErasing();
    return { body: text ?? null, changes: history.length, left, cleanup };
  },

  async migrate() {
    const { store } = await prepare(RESTARTED);
    await store.close();
    await open(RESTARTED, [ADD_NOTES]);
    return {};
  },

  async 'after-migrate'() {
    const store = await open(RESTARTED, [ADD_NOTES]);
    const text = await body(store);
    const parent = (await store.history('town')).at(-1)?.changeId ?? '';
    const next = await store.commit(edit('after the restart', [parent]));
    return { body: text, next: next.status };
  },
};

for (const stage of Object.keys(catalogStages) as CatalogStage[]) {
  modes[`catalog ${stage}`] = async () => {
    await changeCatalogAndStop(await openCatalogWorld(), stage, () => log('stopped'));
  };
  modes[`catalog-locked ${stage}`] = async () => {
    await expectLocked(await openCatalogWorld(), stage);
    return {};
  };
  modes[`after-catalog ${stage}`] = async () => {
    await expectRepaired(await openCatalogWorld(), stage);
    return {};
  };
}

async function main() {
  const mode = await invoke<string>('test_mode');
  let report: unknown;
  try {
    const run = modes[mode];
    if (!run) throw new Error(`there is no mode called ${mode}`);
    report = await run();
  } catch (error) {
    report = { error: String(error) };
  }
  await invoke('test_report', { report: JSON.stringify(report) });
}

void main();
