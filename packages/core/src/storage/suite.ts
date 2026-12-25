import type { ChangeSet, Check, Operation, PartRevision, StoredChange } from './changes';
import { canonicalJson } from './json';
import type { StoragePort } from './port';
import type { Audience, HeaderRef, PartRef, StoredRecord, TargetRef } from './records';

/** One empty database, and a way to stop its next write partway. */
export type TestDatabase = {
  store: StoragePort;
  /** Makes the next write fail before its nth step, counting from 1. */
  interruptBefore(step: number): void;
  /** Everything stored, including what the storage contract doesn't show, as text. */
  raw(): Promise<string>;
};

export type StorageTest = {
  name: string;
  run(open: (campaignId: string) => Promise<TestDatabase>): Promise<void>;
};

/**
 * The tests every storage adapter must pass (ADR 0011). They use no test framework, so the
 * same ones can run in Node, in each browser and in the desktop app.
 */
export const storageTests: StorageTest[] = [];

const CAMPAIGN = 'campaign';
const RECORD = 'town';
const SECRET = 'the mayor is a vampire';
const DM: Audience = { kind: 'dm' };

type Device = TestDatabase & { name: string };
type Open = (name?: string) => Promise<Device>;

function test(name: string, body: (open: Open) => Promise<void>): void {
  storageTests.push({
    name,
    async run(openDatabase) {
      const devices: Device[] = [];
      await body(async (deviceName = 'A') => {
        const device = { ...(await openDatabase(CAMPAIGN)), name: deviceName };
        devices.push(device);
        return device;
      });
      for (const { store } of devices) await checkVersions(store);
    },
  });
}

// --- Building changes ---------------------------------------------------------------------

let counter = 0;

function change(ops: Operation[], fields: Partial<ChangeSet> = {}): ChangeSet {
  counter += 1;
  return {
    changeId: `change-${String(counter)}`,
    commandId: `command-${String(counter)}`,
    actorId: 'dm',
    replicaId: 'replica',
    seq: counter,
    at: '2026-12-24T00:00:00.000Z',
    checks: [],
    ops,
    ...fields,
  };
}

const header = (recordId = RECORD): HeaderRef => ({ kind: 'header', recordId });
const part = (key: string, recordId = RECORD): PartRef => ({
  kind: 'part',
  recordId,
  key,
});

function putHeader(parents: string[], recordId = RECORD, type = 'entry'): Operation {
  const value = {
    campaignId: CAMPAIGN,
    type,
    schemaVersion: 1,
    status: 'published' as const,
    createdBy: 'dm',
  };
  return { target: header(recordId), parents, action: 'put', value };
}

function putPart(
  key: string,
  parents: string[],
  data: unknown,
  { recordId = RECORD, audience = DM } = {},
): Operation {
  return {
    target: part(key, recordId),
    parents,
    action: 'put',
    value: { audience, data },
  };
}

const removeRecord = (
  action: 'tombstone' | 'erase',
  parents: string[],
  covers: PartRevision[],
): Operation => ({ target: header(), parents, action, covers });

const removePart = (
  action: 'tombstone' | 'erase',
  key: string,
  parents: string[],
): Operation => ({ target: part(key), parents, action });

/** A record with the sections `name` and `body`, saved as one change. */
const newRecord = (body: unknown = 'original') =>
  change([putHeader([]), putPart('name', [], 'Vex'), putPart('body', [], body)]);

// --- Checking results ---------------------------------------------------------------------

function equal(actual: unknown, expected: unknown, what: string): void {
  const [a, b] = [canonicalJson(actual), canonicalJson(expected)];
  if (a !== b) throw new Error(`${what}: expected ${b} but got ${a}`);
}

async function save(device: Device, ...changes: ChangeSet[]): Promise<void> {
  for (const item of changes) {
    equal(
      await device.store.commit(item),
      { status: 'saved' },
      `commit ${item.changeId}`,
    );
  }
}

async function deliver(device: Device, ...changes: ChangeSet[]): Promise<void> {
  for (const item of changes) {
    const result = await device.store.receive(item);
    equal(result, { status: 'saved' }, `${device.name} receives ${item.changeId}`);
  }
}

async function read({ store }: Device, id = RECORD): Promise<StoredRecord> {
  const [record] = await store.get([id]);
  if (!record) throw new Error(`${id} is missing`);
  return record;
}

/** The current versions a record reports, sorted. */
function current(record: StoredRecord, target: TargetRef): string[] {
  const main =
    target.kind === 'header'
      ? record.header
      : record.parts.find(({ key }) => key === target.key);
  const others = record.conflicts.filter(
    (entry) => canonicalJson(entry.target) === canonicalJson(target),
  );
  return [
    ...(main ? [main.revision] : []),
    ...others.map((entry) => entry.changeId),
  ].sort();
}

async function expectCurrent(device: Device, target: TargetRef, changes: ChangeSet[]) {
  const ids = changes.map(({ changeId }) => changeId).sort();
  equal(current(await read(device, target.recordId), target), ids, 'current versions');
}

async function content(device: Device, key: string): Promise<unknown> {
  const found = (await read(device)).parts.find((item) => item.key === key);
  return found && 'data' in found ? found.data : undefined;
}

/** The versions a deleted section can be restored from. */
async function restorable(device: Device, key: string): Promise<string[] | undefined> {
  const found = (await read(device)).parts.find((item) => item.key === key);
  return found && 'restorable' in found ? found.restorable : undefined;
}

/** What the history still holds for one version of a section. */
async function recovered({ store }: Device, key: string, version: ChangeSet) {
  const saved = (await store.history(RECORD)).find(
    ({ changeId }) => changeId === version.changeId,
  );
  const op = saved?.ops.find(
    ({ target }) => canonicalJson(target) === canonicalJson(part(key)),
  );
  return op && 'value' in op && 'data' in op.value ? op.value.data : undefined;
}

/** Everything the store returns, to show that a refused write changed nothing. */
async function snapshot({ store }: Device): Promise<string> {
  const records = await store.query({ by: 'all' });
  const histories = [];
  for (const record of records) histories.push(await store.history(record.header.id));
  return canonicalJson({ records, histories });
}

async function changesNothing(device: Device, action: () => Promise<void>) {
  const before = await snapshot(device);
  await action();
  equal(await snapshot(device), before, 'the stored data');
}

/** Refused, with these versions reported for the target, and nothing saved. */
async function refused(
  device: Device,
  attempt: ChangeSet,
  target: TargetRef,
  versions: ChangeSet[],
) {
  await changesNothing(device, async () => {
    const result = await device.store.commit(attempt);
    if (result.status !== 'conflict')
      throw new Error(`expected a conflict, got ${result.status}`);
    const entry = result.stale.find(
      (item) => canonicalJson(item.target) === canonicalJson(target),
    );
    equal(
      entry && [...entry.current].sort(),
      versions.map(({ changeId }) => changeId).sort(),
      'reported versions',
    );
  });
}

/**
 * Works out the current versions by replaying the history, and compares them with `revision`
 * and the conflict index. Written separately from the adapters on purpose.
 */
async function checkVersions(store: StoragePort): Promise<void> {
  for (const record of await store.query({ by: 'all' })) {
    const recordId = record.header.id;
    const history = await store.history(recordId);
    const known = new Set(history.map(({ changeId }) => changeId));
    const headers = new Map<string, StoredChange['ops'][number]>();
    const parts = new Map<string, Set<string>>();
    const replace = (key: string, parents: string[], changeId: string) => {
      const versions = parts.get(key) ?? new Set();
      parents.forEach((id) => versions.delete(id));
      parts.set(key, versions.add(changeId));
    };
    for (const { changeId, ops } of history) {
      for (const op of ops) {
        if (op.target.recordId !== recordId) continue;
        const covers = 'covers' in op ? (op.covers ?? []) : [];
        for (const id of [...op.parents, ...covers.map(({ revision }) => revision)]) {
          if (!known.has(id)) throw new Error(`the history lost ${id}`);
        }
        if (op.target.kind === 'part') {
          replace(op.target.key, op.parents, changeId);
          continue;
        }
        op.parents.forEach((id) => headers.delete(id));
        headers.set(changeId, op);
        if (op.action !== 'erase') continue;
        for (const { key, revision } of covers) replace(key, [revision], changeId);
      }
    }
    const deletions = [...headers.values()].filter(({ action }) => action !== 'put');
    const covered = deletions.flatMap((op) =>
      'covers' in op ? (op.covers ?? []).map(({ revision }) => revision) : [],
    );
    const unresolved = [...parts.values()]
      .flatMap((versions) => [...versions])
      .filter((id) => deletions.length > 0 && !covered.includes(id));
    equal(
      current(record, header(recordId)),
      [...new Set([...headers.keys(), ...unresolved])].sort(),
      'header versions from history',
    );
    equal(
      record.parts.map(({ key }) => key).sort(),
      [...parts.keys()].sort(),
      'sections from history',
    );
    for (const [key, versions] of parts) {
      equal(
        current(record, part(key, recordId)),
        [...versions].sort(),
        `versions of ${key} from history`,
      );
    }
  }
}

// --- Creating, editing and deleting -------------------------------------------------------

test('creates, edits, deletes and restores a record', async (open) => {
  const device = await open();
  const created = newRecord();
  await save(device, created);
  const edit = change([putPart('body', [created.changeId], 'edited')]);
  await save(device, edit);
  equal(await content(device, 'body'), 'edited', 'the edited section');
  equal(await recovered(device, 'body', created), 'original', 'the replaced version');

  const covers = [
    { key: 'name', revision: created.changeId },
    { key: 'body', revision: edit.changeId },
  ];
  const deletion = change([removeRecord('tombstone', [created.changeId], covers)]);
  await save(device, deletion);
  const deleted = await read(device);
  equal('deletedAt' in deleted.header, true, 'marked as deleted');
  equal(await content(device, 'body'), 'edited', 'content kept for restoring');

  await save(device, change([putHeader([deletion.changeId])]));
  equal('deletedAt' in (await read(device)).header, false, 'still deleted');
  equal(await content(device, 'body'), 'edited', 'the restored section');
});

test('deletes and restores one section', async (open) => {
  const device = await open();
  const created = newRecord();
  const deletion = change([removePart('tombstone', 'body', [created.changeId])]);
  await save(device, created, deletion);
  const body = (await read(device)).parts.find(({ key }) => key === 'body');
  equal(body && 'deletedAt' in body, true, 'marked as deleted');
  equal(await content(device, 'body'), 'original', 'content kept for restoring');
  await save(device, change([putPart('body', [deletion.changeId], 'restored')]));
  equal(await content(device, 'body'), 'restored', 'the restored section');
});

test('finds records by ID and type', async (open) => {
  const { store, ...device } = await open();
  await save({ store, ...device }, newRecord(), change([putHeader([], 'vex', 'npc')]));
  const ids = (records: StoredRecord[]) => records.map((record) => record.header.id);
  equal(ids(await store.get(['vex', 'nobody', RECORD])), ['vex', RECORD], 'by ID');
  equal(ids(await store.query({ by: 'type', type: 'npc' })), ['vex'], 'by type');
  equal(ids(await store.query({ by: 'all' })).sort(), [RECORD, 'vex'], 'all');
});

test('keeps its own copy of what it is given and what it returns', async (open) => {
  const device = await open();
  const data = { text: 'original' };
  await save(device, newRecord(data));
  data.text = 'changed by the caller';
  const returned = (await read(device)).parts.find(({ key }) => key === 'body');
  if (returned && 'data' in returned) (returned.data as typeof data).text = 'changed';
  equal(await content(device, 'body'), { text: 'original' }, 'the stored section');
});

test('refuses malformed changes', async (open) => {
  const device = await open();
  const created = newRecord();
  await save(device, created);
  const parent = [created.changeId];
  const broken: unknown[] = [
    null,
    change([]),
    change([putPart('body', parent, 'x')], { actorId: '' }),
    { ...change([putPart('body', parent, 'x')]), role: 'dm' },
    change([putPart('body', parent, 'x'), putPart('body', parent, 'y')]),
    change([putPart('body', parent, undefined)]),
    change([putPart('body', parent, new Date(0))]),
    change([putPart('body', parent, 'x', { audience: { kind: 'users', userIds: [] } })]),
    change([putPart('body', parent, 'x', { audience: { kind: 'all' } as never })]),
    change([{ ...removePart('erase', 'body', parent), value: SECRET } as never]),
    change([{ ...putHeader(parent), covers: [] } as never]),
    change([removeRecord('erase', parent, []), putPart('body', parent, 'x')]),
    change([removePart('tombstone', 'body', [])]),
    change([putPart('body', ['self'], 'x')], { changeId: 'self' }),
    change([putPart('body', parent, 'x')], { changeId: created.changeId }),
    change([{ ...putHeader([], 'other'), value: { campaignId: 'another' } } as never]),
  ];
  await changesNothing(device, async () => {
    for (const [index, item] of broken.entries()) {
      const { status } = await device.store.commit(item as ChangeSet);
      equal(status, 'invalid', `malformed change ${String(index)}`);
    }
    const orphan = change([putPart('body', [], 'x', { recordId: 'nowhere' })]);
    equal(
      (await device.store.commit(orphan)).status,
      'invalid',
      'a section of no record',
    );
  });
});

test('tells subscribers about saved changes only', async (open) => {
  const device = await open();
  const all: string[] = [];
  const town: string[] = [];
  device.store.subscribe({ by: 'all' }, ({ changeId }) => all.push(changeId));
  const stop = device.store.subscribe({ by: 'record', recordId: RECORD }, (item) =>
    town.push(item.changeId),
  );
  const created = newRecord();
  const other = change([putHeader([], 'vex')]);
  await save(device, created, other);
  await device.store.commit(change([putPart('body', ['old'], 'stale')]));
  await device.store.commit(created);
  await settled();
  stop();
  const edit = change([putPart('body', [created.changeId], 'edited')]);
  await save(device, edit);
  await settled();
  equal(all, [created.changeId, other.changeId, edit.changeId], 'every saved change');
  equal(town, [created.changeId], 'changes to the town before stopping');
});

/** Lets subscribers run. Adapters may call them shortly after the write returns. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

// --- Local commits are all or nothing -----------------------------------------------------

test('edits to different sections do not conflict', async (open) => {
  const device = await open();
  const created = newRecord();
  await save(
    device,
    created,
    change([putPart('name', [created.changeId], 'Vexa')]),
    change([putPart('body', [created.changeId], 'edited')]),
  );
  equal(await content(device, 'name'), 'Vexa', 'the name');
  equal(await content(device, 'body'), 'edited', 'the body');
});

test('refuses a stale edit', async (open) => {
  const device = await open();
  const created = newRecord();
  const edit = change([putPart('body', [created.changeId], 'edited')]);
  await save(device, created, edit);
  const late = change([putPart('body', [created.changeId], 'late')]);
  await refused(device, late, part('body'), [edit]);
  await refused(device, change([putPart('body', [], 'new')]), part('body'), [edit]);
  await refused(device, change([putHeader([])]), header(), [created]);
  await refused(device, change([putPart('extra', ['unknown'], 'x')]), part('extra'), []);
});

test('saves only one of two simultaneous edits', async (open) => {
  const device = await open();
  const created = newRecord();
  await save(device, created);
  const results = await Promise.all(
    ['one', 'two'].map((text) =>
      device.store.commit(change([putPart('body', [created.changeId], text)])),
    ),
  );
  equal(results.map(({ status }) => status).sort(), ['conflict', 'saved'], 'results');
});

test('one stale target stops the whole commit', async (open) => {
  const device = await open();
  const created = newRecord();
  const edit = change([putPart('body', [created.changeId], 'edited')]);
  await save(device, created, edit);
  const attempt = change([
    putHeader([], 'new'),
    putPart('name', [created.changeId], 'Vexa'),
    putPart('body', [created.changeId], 'stale'),
  ]);
  await refused(device, attempt, part('body'), [edit]);
  equal(await device.store.get(['new']), [], 'the other record');
});

test('a check that is no longer true stops the whole commit', async (open) => {
  const device = await open();
  const created = newRecord();
  const shared = change([
    putPart('body', [created.changeId], 'shared', { audience: { kind: 'party' } }),
  ]);
  await save(device, created, shared);
  const now = [shared.changeId];
  const checks: [Check, ChangeSet[]][] = [
    [{ target: part('body'), revisions: [created.changeId] }, [shared]],
    [{ target: part('body'), revisions: now, audience: DM }, [shared]],
    [{ target: header(), revisions: [created.changeId], status: 'draft' }, [created]],
    [{ target: header('gone'), revisions: ['x'] }, []],
    [{ target: header(), revisions: [] }, [created]],
  ];
  for (const [check, versions] of checks) {
    const ops = [putPart('name', [created.changeId], 'Vexa'), putHeader([], 'new')];
    await refused(device, change(ops, { checks: [check] }), check.target, versions);
  }
  const valid: Check[] = [
    { target: part('body'), revisions: now, audience: { kind: 'party' } },
    { target: header(), revisions: [created.changeId], status: 'published' },
    { target: header('gone'), revisions: [] },
  ];
  const ops = [putPart('name', [created.changeId], 'Vexa')];
  await save(device, change(ops, { checks: valid }));
});

test('an interrupted write saves nothing and can be repeated', async (open) => {
  const created = newRecord(SECRET);
  const p = [created.changeId];
  const ops = [putPart('name', p, 'Vexa'), putPart('body', p, 'edited')];
  const covers = ['name', 'body'].map((key) => ({ key, revision: created.changeId }));
  const writes: ['commit' | 'receive', ChangeSet][] = [
    ['commit', change(ops)],
    ['receive', change(ops)],
    ['commit', change([removeRecord('erase', p, covers)])],
  ];
  for (const [method, item] of writes) {
    const device = await open();
    await save(device, created);
    let interruptions = 0;
    for (let failed = true; failed;) {
      device.interruptBefore(interruptions + 1);
      const before = await snapshot(device);
      try {
        equal((await device.store[method](item)).status, 'saved', method);
        failed = false;
      } catch {
        interruptions += 1;
        equal(await snapshot(device), before, 'data after an interruption');
      }
      if (interruptions > 50) throw new Error('the write never succeeds');
    }
    if (interruptions === 0) throw new Error('the write was never interrupted');
  }
});

// --- Changes from other devices -----------------------------------------------------------

/** Devices that each made their own edit to the same version of a section. */
async function diverged(open: Open, names: string[]) {
  const base = newRecord();
  const devices = [];
  for (const name of names) {
    const device = await open(name);
    const edit = change([putPart('body', [base.changeId], `by ${name}`)]);
    await save(device, base, edit);
    devices.push({ device, edit });
  }
  return { base, devices };
}

test('two devices: both versions are kept, then resolved', async (open) => {
  const { base, devices } = await diverged(open, ['A', 'B']);
  const [first, second] = devices;
  if (!first || !second) throw new Error('two devices are needed');
  const { device: a, edit: editA } = first;
  const { device: b, edit: editB } = second;

  await deliver(a, editB);
  await expectCurrent(a, part('body'), [editA, editB]);
  equal(await content(a, 'body'), 'by A', 'the main version on A');
  equal(await recovered(a, 'body', editA), 'by A', 'version A');
  equal(await recovered(a, 'body', editB), 'by B', 'version B');
  await save(a, change([putPart('name', [base.changeId], 'Vexa')]));

  for (const parent of [editA, editB]) {
    const pickOne = change([putPart('body', [parent.changeId], 'one side')]);
    await refused(a, pickOne, part('body'), [editA, editB]);
  }
  const both = [editA.changeId, editB.changeId];
  const resolution = change([putPart('body', both, 'combined')]);
  await save(a, resolution);
  await expectCurrent(a, part('body'), [resolution]);
  equal((await read(a)).conflicts, [], 'the conflict index');
  equal(await recovered(a, 'body', editA), 'by A', 'version A after resolving');
  equal(await recovered(a, 'body', editB), 'by B', 'version B after resolving');

  await changesNothing(b, async () => {
    const early = await b.store.receive(resolution);
    const missing = { status: 'missing', changeIds: [editA.changeId], recordIds: [] };
    equal(early, missing, 'a resolution that arrives first');
  });
  await deliver(b, editA, resolution);
  await expectCurrent(b, part('body'), [resolution]);
  equal(await content(b, 'body'), 'combined', 'the main version on B');

  for (const parent of [editA, editB]) {
    const old = change([putPart('body', [parent.changeId], 'old side')]);
    await refused(a, old, part('body'), [resolution]);
  }
  await save(a, change([putPart('body', [resolution.changeId], 'next')]));
});

test('receiving a change twice changes nothing', async (open) => {
  const { base, devices } = await diverged(open, ['A', 'B']);
  const [first, second] = devices;
  if (!first || !second) throw new Error('two devices are needed');
  await deliver(first.device, second.edit);
  await changesNothing(first.device, async () => {
    for (const item of [base, first.edit, second.edit]) {
      equal(
        await first.device.store.receive(item),
        { status: 'already-stored' },
        'again',
      );
    }
  });
});

test('three versions: a resolution must name every current one', async (open) => {
  const { base, devices } = await diverged(open, ['A', 'B', 'C']);
  const [first, second, third] = devices;
  if (!first || !second || !third) throw new Error('three devices are needed');
  const [a, b, c] = [first.edit, second.edit, third.edit];
  const { device } = first;
  const resolve = (parents: ChangeSet[], text = 'combined') =>
    change([
      putPart(
        'body',
        parents.map(({ changeId }) => changeId),
        text,
      ),
    ]);

  await deliver(device, b);
  const prepared = resolve([a, b]);
  await deliver(device, c);
  await refused(device, prepared, part('body'), [a, b, c]);
  for (const pair of [
    [a, b],
    [a, c],
    [b, c],
  ]) {
    await refused(device, resolve(pair), part('body'), [a, b, c]);
  }
  await refused(device, resolve([a, b, c, base]), part('body'), [a, b, c]);
  const resolution = resolve([a, b, c]);
  await save(device, resolution);
  await expectCurrent(device, part('body'), [resolution]);
  equal((await read(device)).conflicts, [], 'the conflict index');
  for (const [version, text] of [
    [a, 'by A'],
    [b, 'by B'],
    [c, 'by C'],
  ] as const) {
    equal(await recovered(device, 'body', version), text, 'a resolved version');
  }

  // Made on a device that never saw C.
  const partial = resolve([a, b], 'A and B');
  await deliver(third.device, a, b, partial);
  await expectCurrent(third.device, part('body'), [partial, c]);
  const final = resolve([partial, c]);
  await save(third.device, final);
  await expectCurrent(third.device, part('body'), [final]);

  // Two resolutions of the same conflict conflict with each other.
  await deliver(device, partial);
  await expectCurrent(device, part('body'), [resolution, partial]);
});

test('resolving one section leaves the conflict in another', async (open) => {
  const [a, b] = [await open('A'), await open('B')];
  const base = newRecord();
  const edit = (text: string) =>
    change([
      putPart('name', [base.changeId], text),
      putPart('body', [base.changeId], text),
    ]);
  const [editA, editB] = [edit('A'), edit('B')];
  await save(a, base, editA);
  await save(b, base, editB);
  await deliver(a, editB);
  const both = [editA.changeId, editB.changeId];
  await save(a, change([putPart('body', both, 'combined')]));
  await expectCurrent(a, part('name'), [editA, editB]);
});

test('a received change can conflict on one target and update another', async (open) => {
  const [a, b] = [await open('A'), await open('B')];
  const base = newRecord();
  const local = change([putPart('body', [base.changeId], 'local')]);
  const remote = change(
    [
      putPart('name', [base.changeId], 'Vexa'),
      putPart('body', [base.changeId], 'remote'),
    ],
    { checks: [{ target: part('body'), revisions: [base.changeId], audience: DM }] },
  );
  await save(a, base, local);
  await save(b, base, remote);
  await deliver(a, remote);
  await expectCurrent(a, part('name'), [remote]);
  await expectCurrent(a, part('body'), [local, remote]);
  equal(await content(a, 'name'), 'Vexa', 'the updated section');
  equal(await recovered(a, 'body', remote), 'remote', 'the diverged section');
});

test('a received change with something missing or misplaced saves nothing', async (open) => {
  const device = await open();
  const created = newRecord();
  await save(device, created);
  await changesNothing(device, async () => {
    const gap = change([
      putPart('name', [created.changeId], 'Vexa'),
      putPart('body', ['unknown'], 'x'),
    ]);
    const missing = { status: 'missing', changeIds: ['unknown'], recordIds: [] };
    equal(await device.store.receive(gap), missing, 'an unknown parent');
    const orphan = change([putPart('body', [], 'x', { recordId: 'vex' })]);
    const noRecord = { status: 'missing', changeIds: [], recordIds: ['vex'] };
    equal(await device.store.receive(orphan), noRecord, 'an unknown record');
  });
  const other = change([putHeader([], 'vex')]);
  await save(device, other);
  const wrong = change([putPart('body', [other.changeId], 'x')]);
  equal(
    (await device.store.receive(wrong)).status,
    'invalid',
    "another target's version",
  );
});

// --- Deletion against an edit -------------------------------------------------------------

const coverAll = (...revisions: [string, ChangeSet][]): PartRevision[] =>
  revisions.map(([key, { changeId }]) => ({ key, revision: changeId }));

test('refuses a deletion that misses an edit, and edits to a deleted record', async (open) => {
  const device = await open();
  const base = newRecord();
  const edit = change([putPart('body', [base.changeId], 'edited')]);
  await save(device, base, edit);
  const old = coverAll(['name', base], ['body', base]);
  const partial = coverAll(['name', base]);
  for (const covers of [old, partial]) {
    for (const action of ['tombstone', 'erase'] as const) {
      const attempt = change([removeRecord(action, [base.changeId], covers)]);
      await refused(device, attempt, part('body'), [edit]);
    }
  }
  const covers = coverAll(['name', base], ['body', edit]);
  const deletion = change([removeRecord('tombstone', [base.changeId], covers)]);
  await save(device, deletion);
  const late = change([putPart('body', [edit.changeId], 'late')]);
  await refused(device, late, header(), [deletion]);
  await refused(device, change([putPart('new', [], 'x')]), header(), [deletion]);
});

test('a deletion and an offline edit are both kept, in either order', async (open) => {
  const base = newRecord();
  const edit = change([putPart('body', [base.changeId], 'offline')]);
  const added = change([putPart('extra', [], 'also offline')]);
  const covers = coverAll(['name', base], ['body', base]);
  const deletion = change([removeRecord('tombstone', [base.changeId], covers)]);
  const [a, b] = [await open('A'), await open('B')];
  await save(a, base, deletion);
  await deliver(a, edit, added);
  await save(b, base, edit, added);
  await deliver(b, deletion);
  for (const device of [a, b]) {
    await expectCurrent(device, header(), [deletion, edit, added]);
    const record = await read(device);
    equal(record.header.revision, deletion.changeId, 'the main version');
    equal('deletedAt' in record.header, true, 'shown as deleted');
    equal(await content(device, 'body'), 'offline', 'the unresolved edit');
  }
  const partial = change([putHeader([deletion.changeId, edit.changeId])]);
  await refused(a, partial, header(), [deletion, edit, added]);

  const all = [deletion.changeId, edit.changeId, added.changeId];
  const restored = change([putHeader(all)]);
  await save(a, restored);
  await expectCurrent(a, header(), [restored]);
  equal(await content(a, 'body'), 'offline', 'the restored edit');

  const everything = coverAll(['name', base], ['body', edit], ['extra', added]);
  const again = change([removeRecord('tombstone', all, everything)]);
  await save(b, again);
  await expectCurrent(b, header(), [again]);
  await deliver(b, restored);
  await expectCurrent(b, header(), [again, restored]);
  equal((await read(b)).header.revision, again.changeId, 'a deletion stays first');
});

test('a section deletion and an offline edit are both kept', async (open) => {
  const { base, devices } = await diverged(open, ['A']);
  const [first] = devices;
  if (!first) throw new Error('a device is needed');
  const deletion = change([removePart('tombstone', 'body', [base.changeId])]);
  await deliver(first.device, deletion);
  await expectCurrent(first.device, part('body'), [first.edit, deletion]);
  const body = (await read(first.device)).parts.find(({ key }) => key === 'body');
  equal(body && 'deletedAt' in body, true, 'shown as deleted');
});

test('deleting a conflicted section keeps every version restorable', async (open) => {
  const { base, devices } = await diverged(open, ['A', 'B']);
  const [first, second] = devices;
  if (!first || !second) throw new Error('two devices are needed');
  const { device, edit: editA } = first;
  const { edit: editB } = second;
  await deliver(device, editB);
  const oneSide = change([removePart('tombstone', 'body', [editA.changeId])]);
  await refused(device, oneSide, part('body'), [editA, editB]);

  const both = [editA.changeId, editB.changeId];
  const deletion = change([removePart('tombstone', 'body', both)]);
  await save(device, deletion);
  await expectCurrent(device, part('body'), [deletion]);
  equal((await read(device)).conflicts, [], 'the conflict index');
  equal(await restorable(device, 'body'), both, 'the versions to choose from');
  equal(await recovered(device, 'body', editA), 'by A', 'version A');
  equal(await recovered(device, 'body', editB), 'by B', 'version B');

  // Restoring writes what the person chose, here the version that isn't shown first.
  const choice = await recovered(device, 'body', editB);
  const restored = change([putPart('body', [deletion.changeId], choice)]);
  await save(device, restored);
  await expectCurrent(device, part('body'), [restored]);
  equal(await content(device, 'body'), 'by B', 'the restored section');
  equal(await restorable(device, 'body'), undefined, 'choices after restoring');
  equal(await recovered(device, 'body', editA), 'by A', 'version A after restoring');

  // The other device ends up the same.
  await deliver(second.device, editA, deletion);
  equal(await restorable(second.device, 'body'), both, 'the choices on B');
  await deliver(second.device, restored);
  await expectCurrent(second.device, part('body'), [restored]);
  equal(await recovered(second.device, 'body', base), 'original', 'the first version');
});

test('deleting an offline edit again restores the edit, not what it replaced', async (open) => {
  const { base, devices } = await diverged(open, ['A']);
  const [first] = devices;
  if (!first) throw new Error('a device is needed');
  const deletion = change([removePart('tombstone', 'body', [base.changeId])]);
  await deliver(first.device, deletion);
  const both = [deletion.changeId, first.edit.changeId];
  await save(first.device, change([removePart('tombstone', 'body', both)]));
  equal(await content(first.device, 'body'), 'by A', 'the version shown');
  equal(await restorable(first.device, 'body'), [first.edit.changeId], 'the choices');
});

test('restoring a deleted record brings back a conflict in its section', async (open) => {
  const { base, devices } = await diverged(open, ['A', 'B']);
  const [first, second] = devices;
  if (!first || !second) throw new Error('two devices are needed');
  const { device } = first;
  await deliver(device, second.edit);
  const covers = coverAll(['name', base], ['body', first.edit], ['body', second.edit]);
  const deletion = change([removeRecord('tombstone', [base.changeId], covers)]);
  await save(device, deletion, change([putHeader([deletion.changeId])]));
  await expectCurrent(device, part('body'), [first.edit, second.edit]);
});

// --- Safe retries -------------------------------------------------------------------------

test('a retry is recognized, even after a newer edit', async (open) => {
  const device = await open();
  const created = newRecord();
  const edit = change([putPart('body', [created.changeId], 'edited')]);
  await save(device, created, edit);
  await save(device, change([putPart('body', [edit.changeId], 'newer')]));
  await changesNothing(device, async () => {
    // Trusted code builds the change again, so everything but the command differs.
    const retry = change(edit.ops, { commandId: edit.commandId, checks: [] });
    equal(await device.store.commit(retry), { status: 'already-saved' }, 'the retry');
    equal(
      await device.store.commit(edit),
      { status: 'already-saved' },
      'the same change',
    );
  });
});

test('a command ID cannot be reused for something else', async (open) => {
  const device = await open();
  const created = newRecord();
  await save(device, created);
  const { commandId } = created;
  const ops = [putPart('body', [created.changeId], 'different')];
  await changesNothing(device, async () => {
    const reused = await device.store.commit(change(ops, { commandId }));
    equal(reused, { status: 'command-id-used' }, 'reused with other content');
  });
  await save(device, change(ops, { commandId, actorId: 'another person' }));
});

test('a refused command can be sent again', async (open) => {
  const device = await open();
  const created = newRecord();
  await save(device, created);
  const commandId = 'refused once';
  const wrong = change([putPart('body', ['old'], 'x')], { commandId });
  await refused(device, wrong, part('body'), [created]);
  await save(device, change([putPart('body', [created.changeId], 'x')], { commandId }));
});

test('a received command is recognized as already saved', async (open) => {
  const device = await open();
  const created = newRecord();
  await deliver(device, created);
  equal(await device.store.commit(created), { status: 'already-saved' }, 'the retry');
});

// --- Permanent deletion -------------------------------------------------------------------

async function expectGone(device: Device, text: string) {
  const everything = (await snapshot(device)) + (await device.raw());
  if (everything.includes(text)) throw new Error(`"${text}" can still be found`);
}

test('erasing a section keeps a history that still works', async (open) => {
  const { base, devices } = await diverged(open, ['A', 'B']);
  const [first, second] = devices;
  if (!first || !second) throw new Error('two devices are needed');
  const { device } = first;
  await deliver(device, second.edit);
  const both = [first.edit.changeId, second.edit.changeId];
  const resolution = change([putPart('body', both, SECRET)]);
  await save(device, resolution);
  const erasure = change([removePart('erase', 'body', [resolution.changeId])], {
    checks: [{ target: part('body'), revisions: [resolution.changeId], audience: DM }],
  });
  await save(device, erasure);

  await expectCurrent(device, part('body'), [erasure]);
  for (const text of [SECRET, 'original', 'by A', 'by B']) await expectGone(device, text);
  equal(await content(device, 'name'), 'Vex', 'the other section');
  const history = await device.store.history(RECORD);
  const erased = history.filter(({ ops }) => ops.some((op) => 'erased' in op));
  equal(
    erased.map(({ changeId }) => changeId),
    [base, first.edit, second.edit, resolution].map(({ changeId }) => changeId),
    'the changes that stay without content',
  );
  equal(
    erased.some((item) => 'commandId' in item),
    false,
    'links to commands',
  );
  equal(
    history.flatMap(({ checks }) => checks).some((check) => 'audience' in check),
    false,
    'audiences in checks',
  );

  await changesNothing(device, async () => {
    for (const item of [base, first.edit, second.edit, resolution]) {
      equal(
        await device.store.receive(item),
        { status: 'already-stored' },
        'erased change',
      );
    }
  });

  // An edit made offline from an erased version is new content, kept until someone decides.
  const offline = change([putPart('body', [second.edit.changeId], 'made offline')], {
    checks: [{ target: part('body'), revisions: [second.edit.changeId], audience: DM }],
  });
  await deliver(device, offline);
  await expectCurrent(device, part('body'), [erasure, offline]);
  equal(await content(device, 'body'), undefined, 'the main version');
  equal(await recovered(device, 'body', offline), 'made offline', 'the offline edit');
  const saved = (await device.store.history(RECORD)).at(-1);
  equal(
    saved?.checks.some((check) => 'audience' in check),
    false,
    'its audience check',
  );

  const oneParent = change([putPart('body', [erasure.changeId], 'x')]);
  await refused(device, oneParent, part('body'), [erasure, offline]);
  const decision = [erasure.changeId, offline.changeId];
  const settledBy = change([putPart('body', decision, 'decided')]);
  await save(device, settledBy, change([putPart('body', [settledBy.changeId], 'next')]));
});

test('erasing a record removes every copy of its content', async (open) => {
  const [a, b] = [await open('A'), await open('B')];
  const base = change([
    putHeader([], RECORD, 'secret-type'),
    putPart('name', [], `name: ${SECRET}`),
    putPart('body', [], `old: ${SECRET}`),
    putHeader([], 'vex', 'npc'),
    putPart('name', [], 'kept', { recordId: 'vex' }),
  ]);
  const secretUsers: Audience = { kind: 'users', userIds: ['secret-user'] };
  const [editA, editB] = ['A', 'B'].map((side) =>
    change([
      putPart('body', [base.changeId], `${side}: ${SECRET}`, { audience: secretUsers }),
    ]),
  );
  if (!editA || !editB) throw new Error('two edits are needed');
  const elsewhere = change(
    [putPart('name', [base.changeId], 'kept too', { recordId: 'vex' })],
    {
      checks: [
        { target: part('body'), revisions: [editA.changeId], audience: secretUsers },
        { target: header(), revisions: [base.changeId], status: 'published' },
      ],
    },
  );
  await save(a, base, editA, elsewhere);
  await save(b, base, editB);
  await deliver(a, editB);
  const covers = coverAll(['name', base], ['body', editA], ['body', editB]);
  const erasure = change([removeRecord('erase', [base.changeId], covers)]);
  await save(a, erasure);

  for (const text of [SECRET, 'secret-type', 'secret-user']) await expectGone(a, text);
  const erased = await read(a);
  const revision = erasure.changeId;
  equal(
    erased,
    {
      header: { id: RECORD, campaignId: CAMPAIGN, revision, erased: true },
      parts: ['name', 'body'].map((key) => ({
        recordId: RECORD,
        key,
        revision,
        erased: true,
      })),
      conflicts: [],
    },
    'what stays of the record',
  );
  equal(await a.store.query({ by: 'type', type: 'secret-type' }), [], 'found by type');
  const vex = await read(a, 'vex');
  equal('type' in vex.header && vex.header.type, 'npc', 'the other record');
  const kept = await a.store.history('vex');
  equal(
    kept.flatMap(({ checks }) => checks).some((c) => 'audience' in c || 'status' in c),
    false,
    'the erased audience and status in checks',
  );

  // Erased command IDs give the same answer as any other reused one.
  await changesNothing(a, async () => {
    const other = [putHeader([], 'new')];
    const attempts = [
      base,
      change(base.ops, { commandId: base.commandId }),
      change(other, { commandId: base.commandId }),
      change(other, { commandId: editB.commandId }),
      change(other, { commandId: elsewhere.commandId }),
    ];
    for (const attempt of attempts) {
      equal(await a.store.commit(attempt), { status: 'command-id-used' }, 'reused ID');
    }
  });

  // The other device kept working, then learns about the erasure.
  const offline = change([putPart('body', [editB.changeId], 'made offline')]);
  await save(b, offline);
  await deliver(b, editA, elsewhere, erasure);
  await deliver(a, offline);
  for (const device of [a, b]) {
    await expectGone(device, SECRET);
    await expectCurrent(device, header(), [erasure, offline]);
    await expectCurrent(device, part('body'), [erasure, offline]);
    equal((await read(device)).header.revision, revision, 'the main version');
    equal(await recovered(device, 'body', offline), 'made offline', 'the offline edit');
  }

  const decision = [erasure.changeId, offline.changeId];
  const restored = change([putHeader(decision), putPart('body', decision, 'decided')]);
  await save(a, restored);
  await expectCurrent(a, header(), [restored]);
  await expectCurrent(a, part('body'), [restored]);
  await save(a, change([putPart('body', [restored.changeId], 'next')]));

  const eraseBoth = coverAll(['name', erasure], ['body', erasure], ['body', offline]);
  const second = change([removeRecord('erase', decision, eraseBoth)]);
  await save(b, second);
  await expectGone(b, 'made offline');
  await expectCurrent(b, header(), [second]);
});

test('erasing a deleted record leaves nothing to restore', async (open) => {
  const device = await open();
  const base = newRecord(SECRET);
  const covers = coverAll(['name', base], ['body', base]);
  const deletion = change([removeRecord('tombstone', [base.changeId], covers)]);
  const erasure = change([removeRecord('erase', [deletion.changeId], covers)]);
  await save(device, base, deletion, erasure);
  await expectGone(device, SECRET);
  equal('erased' in (await read(device)).header, true, 'erased');
  const again = await device.store.commit(deletion);
  equal(again, { status: 'command-id-used' }, 'the deletion command');
});
