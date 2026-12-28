import type { ChangeSet } from '@sable/core';
import type { TestDatabase } from '@sable/core/testing';
import {
  migrations,
  openDatabase,
  type Migration,
} from '../../apps/client/src/platform/indexeddb/database';
import {
  createIndexedDbStore,
  openIndexedDbStore,
} from '../../apps/client/src/platform/indexeddb/store';
import { body, CAMPAIGN, edit, equal, rejects } from './helpers';

let databases = 0;

/** Opens an empty database for the shared suite. Each one stands for another device. */
export async function openTestDatabase(campaignId: string): Promise<TestDatabase> {
  databases += 1;
  const name = `device-${String(databases)}`;
  const store = await open({ campaignId, name });
  return {
    store,
    interruptBefore: (step) => {
      failOnPut(name, step, new Error('interrupted'));
    },
    raw: () => dump(name),
  };
}

export async function open({
  campaignId = CAMPAIGN,
  name = 'main',
  steps = migrations,
} = {}) {
  const created = await createIndexedDbStore(campaignId, { name, steps });
  if (created.status === 'created') return created.store;
  if (created.status !== 'exists') throw new Error(`not created: ${created.status}`);
  const opened = await openAndCheck({ campaignId, name, steps });
  if (opened.status !== 'open') throw new Error(`could not open: ${opened.status}`);
  return opened.store;
}

/** Opens and checks a database that must already exist, as the catalog does. */
export async function openAndCheck({
  campaignId = CAMPAIGN,
  name = 'main',
  steps = migrations,
} = {}) {
  const opened = await openIndexedDbStore(campaignId, { name, steps });
  return 'campaign' in opened ? opened.campaign.check() : opened;
}

const originalPut = Reflect.get(IDBObjectStorePrototype(), 'put') as (
  ...args: unknown[]
) => IDBRequest;

function IDBObjectStorePrototype(): object {
  // Playwright also loads this file in Node, to list the scenarios.
  return typeof IDBObjectStore === 'undefined'
    ? { put: () => undefined }
    : IDBObjectStore.prototype;
}

/** Makes the nth write to a database fail, after the earlier ones were really queued. */
export function failOnPut(name: string, step: number, error: Error): void {
  let left = step;
  Reflect.set(
    IDBObjectStore.prototype,
    'put',
    function (this: IDBObjectStore, ...args: unknown[]) {
      if (this.transaction.db.name === name) {
        left -= 1;
        if (left === 0) {
          stopFailing();
          throw error;
        }
      }
      return originalPut.apply(this, args);
    },
  );
}

export function stopFailing(): void {
  Reflect.set(IDBObjectStore.prototype, 'put', originalPut);
}

/** Everything in a database, read without the adapter. */
export async function dump(name: string): Promise<string> {
  const database = await request(indexedDB.open(name));
  const content: Record<string, unknown> = { version: database.version };
  const stores = [...database.objectStoreNames];
  const transaction = database.transaction(stores);
  for (const store of stores) {
    const source = transaction.objectStore(store);
    content[store] = {
      keys: await request(source.getAllKeys()),
      values: await request(source.getAll()),
      indexes: [...source.indexNames],
    };
  }
  database.close();
  return JSON.stringify(content);
}

export function request<T>(pending: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    pending.onsuccess = () => {
      resolve(pending.result);
    };
    pending.onerror = () => {
      reject(pending.error ?? new Error('the request failed'));
    };
  });
}

/** Creates the campaign with one saved edit, closes it and returns what was saved. */
export async function prepare() {
  const store = await open();
  const created = edit('first');
  const changed = edit('second', [created.changeId]);
  await store.commit(created);
  equal(await store.commit(changed), { status: 'saved' }, 'the edit');
  store.close();
  return { created, changed, before: await dump('main') };
}

export const addNotes: Migration = (database) => {
  database.createObjectStore('notes');
};

/** What only IndexedDB can get wrong. Each one runs in a browser with no stored data. */
export const scenarios: Record<string, () => Promise<void>> = {
  'keeps everything after closing and reopening': async () => {
    const { created, changed, before } = await prepare();
    const store = await open();
    equal(await dump('main'), before, 'the stored data');
    equal(await body(store), 'second', 'the section');
    equal(await store.commit(changed), { status: 'already-saved' }, 'a retry');
    const stale = await store.commit(edit('stale', [created.changeId]));
    equal(stale.status, 'conflict', 'a stale edit');
    const next = await store.commit(edit('third', [changed.changeId]));
    equal(next, { status: 'saved' }, 'the next edit');
  },

  'uses a separate database for each campaign': async () => {
    const [a, b] = [await createIndexedDbStore('a'), await createIndexedDbStore('b')];
    if (a.status !== 'created' || b.status !== 'created') throw new Error('not created');
    const created = edit('only in a');
    for (const op of created.ops) {
      if ('value' in op && 'campaignId' in op.value) op.value.campaignId = 'a';
    }
    equal(await a.store.commit(created), { status: 'saved' }, 'in its own campaign');
    equal((await b.store.commit(created)).status, 'invalid', 'in another campaign');
    equal(await b.store.query({ by: 'all' }), [], 'the other campaign');
  },

  'a transaction aborted after every write saves nothing': async () => {
    const { changed, before } = await prepare();
    const store = await open();
    const heard: string[] = [];
    store.subscribe({ by: 'all' }, ({ changeId }) => heard.push(changeId));
    // The last write is the record, so all others are queued by then.
    Reflect.set(
      IDBObjectStore.prototype,
      'put',
      function (this: IDBObjectStore, ...args: unknown[]) {
        const pending = originalPut.apply(this, args);
        if (this.name === 'records') {
          pending.addEventListener('success', () => {
            this.transaction.abort();
          });
        }
        return pending;
      },
    );
    const next = edit('third', [changed.changeId]);
    await rejects(store.commit(next), 'the aborted commit is reported');
    stopFailing();
    equal(await dump('main'), before, 'the stored data');
    equal(heard, [], 'subscribers');
    equal(await store.commit(next), { status: 'saved' }, 'the same commit again');
  },

  'closing while a commit runs still reports that it was saved': async () => {
    const { changed } = await prepare();
    const store = await open();
    const next = edit('third', [changed.changeId]);
    const running = store.commit(next);
    store.close();
    equal(await running, { status: 'saved' }, 'the running commit');
    equal(await body(await open()), 'third', 'the section');
    await rejects(store.commit(edit('late', [next.changeId])), 'a commit after closing');
  },

  'reports full storage as a result and saves nothing': async () => {
    const { changed, before } = await prepare();
    const store = await open();
    const next = edit('third', [changed.changeId]);
    for (const step of [1, 2, 3]) {
      failOnPut('main', step, new DOMException('full', 'QuotaExceededError'));
      equal(
        await store.commit(next),
        { status: 'storage-full' },
        `write ${String(step)}`,
      );
      equal(await dump('main'), before, 'the stored data');
    }
    stopFailing();
    equal(await store.commit(next), { status: 'saved' }, 'once there is room');
  },

  'two tabs: only one simultaneous edit is saved, and the other tab hears of it':
    async () => {
      const { changed } = await prepare();
      const [a, b] = [await open(), await open()];
      const heard: string[] = [];
      const told = new Promise<void>((resolve) => {
        for (const store of [a, b]) {
          store.subscribe({ by: 'record', recordId: 'town' }, ({ changeId }) => {
            heard.push(changeId);
            if (heard.length === 2) resolve();
          });
        }
      });
      const edits = [edit('by a', [changed.changeId]), edit('by b', [changed.changeId])];
      const [first, second] = await Promise.all(
        [a, b].map((store, index) => store.commit(edits[index] as ChangeSet)),
      );
      const statuses = [first?.status, second?.status];
      equal([...statuses].sort(), ['conflict', 'saved'], 'results');
      await told;
      const winner = edits[statuses.indexOf('saved')]?.changeId;
      equal(heard, [winner, winner], 'both tabs heard of the saved edit');
    },

  'migrates an older layout and keeps its content': async () => {
    const { changed, before } = await prepare();
    const seen: string[] = [];
    const fill: Migration = async (_database, transaction) => {
      const count = await request(transaction.objectStore('changes').count());
      seen.push(`${String(count)} changes`);
      transaction.objectStore('notes').put('added', 'note');
    };
    const store = await open({ steps: [...migrations, addNotes, fill] });
    equal(seen, ['2 changes'], 'the later migration ran once');
    const after = JSON.parse(await dump('main')) as Record<string, unknown>;
    const { version, notes, ...kept } = after;
    equal(version, migrations.length + 2, 'the layout version');
    equal(notes, { keys: ['note'], values: ['added'], indexes: [] }, 'the new data');
    const original = JSON.parse(before) as Record<string, unknown>;
    equal({ version: original['version'], ...kept }, original, 'the older data');
    const next = await store.commit(edit('third', [changed.changeId]));
    equal(next, { status: 'saved' }, 'the next edit');
  },

  'a failed migration changes nothing': async () => {
    const { before } = await prepare();
    const deleteHistory: Migration = (_database, transaction) => {
      transaction.objectStore('changes').clear();
    };
    const loseRecord: Migration = (_database, transaction) => {
      transaction.objectStore('records').clear();
    };
    const changeRecord: Migration = async (_database, transaction) => {
      const records = transaction.objectStore('records');
      const record = await request(records.get('town') as IDBRequest<{ parts: unknown }>);
      records.put({ ...record, parts: [] });
    };
    const throws: Migration = () => {
      throw new Error('a mistake in the migration');
    };
    const faults = { throws, deleteHistory, loseRecord, changeRecord };
    for (const [name, fault] of Object.entries(faults)) {
      const opened = await openDatabase('main', [...migrations, addNotes, fault]);
      equal(opened.status, 'migration-failed', name);
      equal(await dump('main'), before, `the data after ${name}`);
    }
    equal(await body(await open()), 'second', 'the section');
  },

  'a migration that waits for other work is never opened as if it were checked':
    async () => {
      await prepare();
      const waits: Migration = () => new Promise((resolve) => setTimeout(resolve, 200));
      await rejects(openDatabase('main', [...migrations, waits]), 'the open');
    },

  'refuses a database from a newer version without changing it': async () => {
    await prepare();
    (await open({ steps: [...migrations, addNotes] })).close();
    const before = await dump('main');
    equal((await openDatabase('main')).status, 'newer-version', 'the result');
    equal(await dump('main'), before, 'the stored data');
  },

  'lets go of the database when another tab migrates it': async () => {
    const { changed } = await prepare();
    const old = await open();
    const newer = await open({ steps: [...migrations, addNotes] });
    const next = edit('third', [changed.changeId]);
    await rejects(old.commit(next), 'the old tab saves nothing');
    equal(await newer.commit(next), { status: 'saved' }, 'the new tab');
  },

  'reports a tab that holds on to the old layout, and can migrate later': async () => {
    const { before } = await prepare();
    const stuck = await request(indexedDB.open('main'));
    const steps = [...migrations, addNotes];
    equal((await openDatabase('main', steps)).status, 'blocked', 'while it is held');
    stuck.close();
    equal(await dump('main'), before, 'the data after giving up');
    const store = await open({ steps });
    equal(await body(store), 'second', 'the section');
  },
};

// --- Steps for tests that restart the browser ---------------------------------------------

/** Random, because browsers compress repeated text and then need less room. */
function randomText(length: number): string {
  let text = '';
  while (text.length < length) text += Math.random().toString(36).slice(2);
  return text;
}

/** Saves edits one after another and reports each one once it is saved. */
export async function saveEdits(count: number, saved: (id: string) => unknown, size = 0) {
  const store = await open();
  let parents: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const next = edit(`edit ${String(index)}${randomText(size)}`, parents);
    equal(await store.commit(next), { status: 'saved' }, 'an edit');
    parents = [next.changeId];
    saved(next.changeId);
  }
}

/** The saved change IDs in order, after checking that the database is intact. */
export async function savedEdits(): Promise<{ ids: string[]; body: unknown }> {
  // Migrating to a layout with one more store runs the content check.
  (await open({ steps: [...migrations, addNotes] })).close();
  const store = await open({ steps: [...migrations, addNotes] });
  const history = await store.history('town');
  return { ids: history.map(({ changeId }) => changeId), body: await body(store) };
}

/** Saves large edits until the browser reports that it is out of room. */
export async function fillStorage(): Promise<{ saved: number; intact: boolean }> {
  const store = await open();
  let parents: string[] = [];
  for (let saved = 0; saved < 100; saved += 1) {
    const next = edit(`${String(saved)} `.padEnd(1_000_000, 'x'), parents);
    const before = await dump('main');
    const result = await store.commit(next);
    if (result.status === 'storage-full') {
      return { saved, intact: (await dump('main')) === before };
    }
    equal(result, { status: 'saved' }, 'a large edit');
    parents = [next.changeId];
  }
  throw new Error('the storage never filled up');
}
