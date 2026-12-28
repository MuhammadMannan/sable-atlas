import type { ChangeSet, Operation, StoragePort } from '@sable/core';
import { backupName } from '../../apps/client/src/platform/indexeddb/backup';
import {
  markForCheck,
  readEntries,
} from '../../apps/client/src/platform/indexeddb/catalog';
import {
  migrations,
  openDatabase,
} from '../../apps/client/src/platform/indexeddb/database';
import { queueWrites } from '../../apps/client/src/platform/indexeddb/requests';
import {
  InconsistentContent,
  openIndexedDbStore,
} from '../../apps/client/src/platform/indexeddb/store';
import { change as changeRaw } from './backup';
import { body, CAMPAIGN, edit, equal } from './helpers';
import { addNotes, dump, open, request } from './scenarios';

/*
 * Firefox can keep part of a transaction if the page closes while it is being written (ADR
 * 0003). These tests close pages at every write, and open what such a page used to leave.
 */

// --- Changes that write in several steps --------------------------------------------------

const onlyFor = (recordId: string, ops: Operation[]) =>
  ops.map((op) => ({ ...op, target: { ...op.target, recordId } }) as Operation);

/** A change that touches two records. The second one is new. */
function editTwo(text: string, parents: string[]): ChangeSet {
  const next = edit(text, parents);
  return { ...next, ops: [...next.ops, ...onlyFor('village', edit(text).ops)] };
}

function remove(action: 'tombstone' | 'erase', parent: string): ChangeSet {
  const target = { kind: 'part', recordId: 'town', key: 'body' } as const;
  return { ...edit(action, [parent]), ops: [{ target, parents: [parent], action }] };
}

/** Each kind of change, and how many writes it takes. */
export const kinds = {
  edit: 3,
  'new record': 3,
  'edit of two records': 4,
  deletion: 3,
  // Two older versions and the erasure, a command for each, and the record.
  'permanent deletion': 7,
} as const;
export type Kind = keyof typeof kinds;

type Prepared = { next: ChangeSet; before: string; earlier: string[] };

/** Saves two edits and returns the change to test after them. */
async function prepareFor(kind: Kind): Promise<Prepared> {
  const store = await open();
  const first = edit('first');
  const second = edit('second', [first.changeId]);
  equal(await store.commit(first), { status: 'saved' }, 'the first edit');
  equal(await store.commit(second), { status: 'saved' }, 'the second edit');
  store.close();
  const parent = second.changeId;
  const changes: Record<Kind, () => ChangeSet> = {
    edit: () => edit('third', [parent]),
    'new record': () => {
      const created = edit('third');
      return { ...created, ops: onlyFor('village', created.ops) };
    },
    'edit of two records': () => editTwo('third', [parent]),
    deletion: () => remove('tombstone', parent),
    'permanent deletion': () => remove('erase', parent),
  };
  const next = changes[kind]();
  return { next, before: await dump('main'), earlier: [first.changeId, parent] };
}

// --- Closing a page during a write --------------------------------------------------------

type Put = (this: IDBObjectStore, ...args: unknown[]) => IDBRequest;
// Playwright also loads this file in Node, which has no IndexedDB.
const prototype: object =
  typeof IDBObjectStore === 'undefined' ? {} : IDBObjectStore.prototype;
const originalPut = Reflect.get(prototype, 'put') as Put;

/** Long enough for the test to close the page. The code under test only sees a slow `put`. */
const STUCK_MS = 5000;

/** After the nth write to a database is queued, reports it and keeps the page busy. */
function getStuckAfter(name: string, step: number, stuck: () => void): void {
  let left = step;
  const put: Put = function (...args) {
    const pending = originalPut.apply(this, args);
    if (this.transaction.db.name !== name) return pending;
    left -= 1;
    if (left === 0) {
      stuck();
      const end = performance.now() + STUCK_MS;
      while (performance.now() < end);
    }
    return pending;
  };
  Reflect.set(prototype, 'put', put);
}

const keep = (item: unknown) => {
  localStorage.setItem('prepared', JSON.stringify(item));
};
const kept = () => JSON.parse(localStorage.getItem('prepared') ?? 'null') as unknown;

/** Saves a change and gets stuck after its nth write. */
export async function saveAndGetStuck(kind: Kind, step: number, stuck: () => void) {
  const prepared = await prepareFor(kind);
  keep(prepared);
  const store = await open();
  getStuckAfter('main', step, stuck);
  await store.commit(prepared.next);
}

/** Checks from a new page that the change was saved completely or not at all. */
export async function expectWholeSave(kind: Kind): Promise<'saved' | 'not saved'> {
  const { next, before, earlier } = kept() as Prepared;
  const after = await dump('main');
  const opened = await openIndexedDbStore(CAMPAIGN, { name: 'main' });
  if (opened.status !== 'open') throw new Error(`could not open: ${opened.status}`);
  equal(opened.repaired, false, 'nothing needed a repair');
  const { store } = opened;
  const history = await store.history('town');
  equal(
    history.slice(0, 2).map(({ changeId }) => changeId),
    earlier,
    'the edits saved before',
  );
  const nothing = after === before;
  equal(
    (await store.commit(next)).status,
    nothing ? 'saved' : 'already-saved',
    'saving it again',
  );
  if (!nothing) equal(await dump('main'), after, 'the retry changed nothing');
  await expectApplied(kind, store);
  return nothing ? 'not saved' : 'saved';
}

async function expectApplied(kind: Kind, store: StoragePort): Promise<void> {
  const shown = {
    edit: 'third',
    'new record': 'second',
    'edit of two records': 'third',
    // Still there to restore, but marked as deleted.
    deletion: 'second',
    'permanent deletion': undefined,
  };
  equal(await body(store), shown[kind], 'the section');
  const [town, village] = await store.get(['town', 'village']);
  const isNew = kind === 'new record' || kind === 'edit of two records';
  equal(village !== undefined, isNew, 'the other record');
  const [section] = town?.parts ?? [];
  equal(section && 'deletedAt' in section, kind === 'deletion', 'marked as deleted');
  if (kind === 'permanent deletion') {
    const stored = await dump('main');
    equal(
      /first|second/.test(stored.replaceAll(/c(hange|ommand)-\w+/g, '')),
      false,
      'text',
    );
  }
}

/** The smallest case, without a store: two rows that belong together. */
export async function plainWrites(how: 'after an await' | 'together', stuck: () => void) {
  const opening = indexedDB.open('plain', 1);
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore('rows');
  };
  const database = await request(opening);
  const transaction = database.transaction('rows', 'readwrite');
  const rows = transaction.objectStore('rows');
  getStuckAfter('plain', 1, stuck);
  const write = () => {
    rows.put('one', 1);
    rows.put('two', 2);
  };
  if (how === 'together') {
    await queueWrites(transaction, write);
  } else {
    await request(rows.count());
    write();
  }
}

export async function plainRows(): Promise<number> {
  const database = await request(indexedDB.open('plain'));
  return request(database.transaction('rows').objectStore('rows').count());
}

const CATALOG = 'catalog-test';

/** Marks one listed and two new campaigns, and gets stuck after the nth write. */
export async function markAndGetStuck(step: number, stuck: () => void) {
  const opening = indexedDB.open(CATALOG, 1);
  opening.onupgradeneeded = () => {
    const catalog = opening.result.createObjectStore('catalog', {
      keyPath: 'campaignId',
    });
    catalog.put({ campaignId: 'a', state: 'ready' });
  };
  const database = await request(opening);
  getStuckAfter(CATALOG, step, stuck);
  await markForCheck(database, ['a', 'b', 'c']);
}

export async function markedEntries(): Promise<string[]> {
  const entries = await readEntries(await request(indexedDB.open(CATALOG)));
  return entries.map(({ campaignId, state }) => `${campaignId} ${state}`);
}

const newer = [...migrations, addNotes];
const backup = backupName('main', migrations.length);

/** Leaves a complete backup, then replaces it and gets stuck after the nth write. */
export async function backUpAndGetStuck(step: number, stuck: () => void) {
  const { next } = await prepareFor('edit');
  const fails = () => Promise.reject(new Error('a mistake'));
  await openDatabase('main', [...newer, fails]);
  const store = await open();
  equal(await store.commit(next), { status: 'saved' }, 'an edit after the backup');
  store.close();
  keep({ before: await dump('main'), rows: await backupRows() });
  getStuckAfter(backup, step, stuck);
  await openDatabase('main', [...newer, fails]);
}

/** Checks that the older backup is still whole, or was replaced by a whole new one. */
export async function expectWholeBackup(): Promise<void> {
  const { before, rows } = kept() as { before: string; rows: number[] };
  equal(await dump('main'), before, 'the campaign');
  const now = await backupRows();
  // The later edit added a change and a command.
  const whole = [rows, rows.map((count) => count + 2)];
  equal(
    whole.some((item) => String(item) === String(now)),
    true,
    `backup ${String(now)}`,
  );
}

/** How many rows the backup has, and how many its marker says. */
async function backupRows(): Promise<number[]> {
  const database = await request(indexedDB.open(backup));
  const transaction = database.transaction(['rows', 'marker']);
  const marker = request(transaction.objectStore('marker').get('complete'));
  const rows = await request(transaction.objectStore('rows').count());
  database.close();
  return [rows, ((await marker) as { rows: number }).rows];
}

// --- Opening what was left by a half save -------------------------------------------------

/** Saves only the first writes of a change, as Firefox used to when a page closed. */
async function saveInPart(
  save: () => Promise<unknown>,
  writes: number,
  expected?: number,
): Promise<void> {
  let count = 0;
  const put: Put = function (...args) {
    count += 1;
    return count <= writes
      ? originalPut.apply(this, args)
      : this.transaction.objectStore(this.name).count();
  };
  Reflect.set(prototype, 'put', put);
  await save();
  Reflect.set(prototype, 'put', originalPut);
  if (expected !== undefined) equal(count, expected, 'the number of writes');
}

async function leaveHalfSave(kind: Kind, writes: number): Promise<Prepared> {
  const prepared = await prepareFor(kind);
  const store = await open();
  await saveInPart(() => store.commit(prepared.next), writes, kinds[kind]);
  store.close();
  return prepared;
}

async function expectRefused(what: string): Promise<void> {
  const before = await dump('main');
  for (const attempt of ['', ', again']) {
    const { status } = await openIndexedDbStore(CAMPAIGN, { name: 'main' });
    equal(status, 'inconsistent', `opening ${what}${attempt}`);
  }
  equal(await dump('main'), before, `the data after ${what}`);
}

async function expectInconsistent(action: Promise<unknown>, what: string) {
  const error = await action.then(
    (result) => JSON.stringify(result),
    (reason: unknown) => reason,
  );
  if (!(error instanceof InconsistentContent)) {
    throw new Error(`${what}: got ${String(error)}`);
  }
}

async function clear(): Promise<void> {
  await request(indexedDB.deleteDatabase('main'));
}

async function eachHalfSave(
  chosen: Kind[],
  test: (prepared: Prepared, what: string, kind: Kind) => Promise<void>,
): Promise<void> {
  for (const kind of chosen) {
    for (let writes = 1; writes < kinds[kind]; writes += 1) {
      const what = `${kind} after ${String(writes)} writes`;
      await test(await leaveHalfSave(kind, writes), what, kind);
      await clear();
    }
  }
}

/** Damages a half-saved edit further, so that finishing it would be a guess. */
const uncertain: Record<string, (transaction: IDBTransaction, last: ChangeSet) => void> =
  {
    'its command belongs to another change': (transaction, last) => {
      const key = JSON.stringify([last.actorId, last.commandId]);
      transaction.objectStore('commands').put({ changeId: 'other' }, key);
    },
    'its command was erased': (transaction, last) => {
      const key = JSON.stringify([last.actorId, last.commandId]);
      transaction.objectStore('commands').put('erased', key);
    },
    'the record matches no point in its history': (transaction) => {
      const records = transaction.objectStore('records');
      records.get('town').onsuccess = ({ target }) => {
        const record = (target as IDBRequest<{ parts: unknown }>).result;
        records.put({ ...record, parts: [] });
      };
    },
    'the record is gone': (transaction) => {
      transaction.objectStore('records').delete('town');
    },
    'an earlier change is gone': (transaction) => {
      const changes = transaction.objectStore('changes');
      changes.openCursor().onsuccess = ({ target }) => {
        (target as IDBRequest<IDBCursorWithValue>).result.delete();
      };
    },
    'the change is not complete': (transaction) => {
      transaction.objectStore('changes').openCursor(null, 'prev').onsuccess = ({
        target,
      }) => {
        const cursor = (target as IDBRequest<IDBCursorWithValue>).result;
        const row = cursor.value as { change: { commandId?: string } };
        delete row.change.commandId;
        cursor.update(row);
      };
    },
  };

export const halfSaveScenarios: Record<string, () => Promise<void>> = {
  'finishes a half-saved edit or new record, and says so': () =>
    eachHalfSave(
      ['edit', 'new record', 'edit of two records'],
      async (saved, what, kind) => {
        const opened = await openIndexedDbStore(CAMPAIGN, { name: 'main' });
        if (opened.status !== 'open') throw new Error(`${what}: ${opened.status}`);
        const { store, repaired } = opened;
        equal(repaired, true, `repaired: ${what}`);
        await expectApplied(kind, store);
        const history = (await store.history('town')).map(({ changeId }) => changeId);
        equal(history.slice(0, 2), saved.earlier, 'the earlier edits');
        const finished = await dump('main');
        equal(await store.commit(saved.next), { status: 'already-saved' }, 'a retry');
        store.close();

        // It is now exactly what an undisturbed save would have left.
        const again = await openIndexedDbStore(CAMPAIGN, { name: 'main' });
        equal('repaired' in again && again.repaired, false, 'the next time');
        if (again.status === 'open') again.store.close();
        const target = await request(indexedDB.open('main'));
        target.close();
        await clear();
        const whole = await open();
        const { changes } = JSON.parse(finished) as {
          changes: { values: { change: ChangeSet }[] };
        };
        for (const { change } of changes.values) {
          equal(await whole.commit(change), { status: 'saved' }, 'the same edit');
        }
        equal(await dump('main'), finished, `the same data: ${what}`);
        whole.close();
      },
    ),

  'never finishes a half-saved deletion, and changes nothing': () =>
    eachHalfSave(['deletion', 'permanent deletion'], async (_saved, what) => {
      await expectRefused(what);
    }),

  'never guesses when more than the last change is wrong': async () => {
    for (const [what, damage] of Object.entries(uncertain)) {
      const { next } = await leaveHalfSave('edit', 1);
      await changeRaw('main', (transaction) => {
        damage(transaction, next);
      });
      await expectRefused(what);
      await clear();
    }
  },

  'refuses a half save that is no longer the last change': async () => {
    const { next } = await prepareFor('edit');
    const store = await open();
    await saveInPart(() => store.commit(next), 1);
    const other = edit('other');
    const ops = onlyFor('village', other.ops);
    equal(await store.commit({ ...other, ops }), { status: 'saved' }, 'another record');
    store.close();
    await expectRefused('an older half save');
  },

  'refuses a half-received change that conflicts': async () => {
    const { earlier } = await prepareFor('edit');
    const store = await open();
    const divergent = edit('elsewhere', earlier.slice(0, 1));
    await saveInPart(() => store.receive(divergent), 1, 3);
    store.close();
    await expectRefused('a conflict');
  },

  'an open store never saves over a half save or calls it saved': async () => {
    for (const kind of Object.keys(kinds) as Kind[]) {
      for (let writes = 1; writes < kinds[kind]; writes += 1) {
        const what = `${kind} after ${String(writes)} writes`;
        const { next } = await prepareFor(kind);
        const store = await open();
        await saveInPart(() => store.commit(next), writes, kinds[kind]);
        const before = await dump('main');
        await expectInconsistent(store.commit(next), `a retry: ${what}`);
        await expectInconsistent(store.receive(next), `receiving: ${what}`);

        // A decision that relies on the record, for example on someone's role.
        const recordId = next.ops.at(-1)?.target.recordId ?? '';
        const relies: ChangeSet = {
          ...edit('relies'),
          checks: [{ target: { kind: 'header', recordId }, revisions: [] }],
          ops: onlyFor('city', edit('relies').ops),
        };
        await expectInconsistent(store.commit(relies), `relying: ${what}`);
        equal(await dump('main'), before, `the data: ${what}`);
        store.close();
        await clear();
      }
    }
  },
};
