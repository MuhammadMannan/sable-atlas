import {
  backupName,
  restoreBackup,
} from '../../apps/client/src/platform/indexeddb/backup';
import {
  checkContent,
  migrations,
  openDatabase,
  type Migration,
} from '../../apps/client/src/platform/indexeddb/database';
import { body, edit, equal } from './helpers';
import {
  addNotes,
  dump,
  failOnPut,
  open,
  prepare,
  request,
  saveEdits,
  stopFailing,
} from './scenarios';

/** A second layout that exists only in these tests. */
const newer = [...migrations, addNotes];
const layout = migrations.length;
const backup = backupName('main', layout);

const migrate = () => openDatabase('main', newer);
const restore = (newName: string) =>
  restoreBackup({ name: 'main', layout }, newName, migrations, checkContent);

export async function databases(): Promise<string[]> {
  return (await indexedDB.databases()).map(({ name }) => name ?? '').sort();
}

/** The status, and the message of the error behind it. */
async function failure(opening: ReturnType<typeof openDatabase>): Promise<string[]> {
  const opened = await opening;
  if (opened.status === 'open') opened.database.close();
  return 'cause' in opened ? [opened.status, String(opened.cause)] : [opened.status];
}

/** Changes a database without the adapter. */
export async function change(
  name: string,
  action: (transaction: IDBTransaction) => unknown,
) {
  const database = await request(indexedDB.open(name));
  const transaction = database.transaction([...database.objectStoreNames], 'readwrite');
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => {
      resolve();
    };
    transaction.onabort = () => {
      reject(transaction.error ?? new Error('aborted'));
    };
    action(transaction);
  });
  database.close();
}

// Playwright also loads this file in Node, which has no IndexedDB.
const factory: object = typeof IDBFactory === 'undefined' ? {} : IDBFactory.prototype;
const originalOpen = Reflect.get(factory, 'open') as IDBFactory['open'];

const realOpen = (...args: Parameters<IDBFactory['open']>) =>
  Reflect.apply(originalOpen, indexedDB, args[1] === undefined ? [args[0]] : args);

/**
 * Runs an action just before the code under test opens a database with this version, or as it
 * is if there is no version. The code only sees a slow browser.
 */
export function beforeOpening(
  name: string,
  version: number | undefined,
  action: () => Promise<void>,
): () => void {
  Reflect.set(factory, 'open', (opened: string, wanted?: number) => {
    if (opened !== name || wanted !== version) return realOpen(opened, wanted);
    let real: IDBOpenDBRequest | undefined;
    const handlers: Partial<IDBOpenDBRequest> = {};
    const events = ['onupgradeneeded', 'onsuccess', 'onerror', 'onblocked'] as const;
    void action().then(() => {
      const pending = realOpen(opened, wanted);
      real = pending;
      for (const event of events) Reflect.set(pending, event, handlers[event]);
    });
    return new Proxy(handlers, {
      get: (target, key) => Reflect.get(real ?? target, key) as unknown,
    });
  });
  return () => {
    Reflect.set(factory, 'open', originalOpen);
  };
}

/** What can go wrong between a backup and a migration, in one browser session. */
export const backupScenarios: Record<string, () => Promise<void>> = {
  'only one layout is released, and opening it makes no backup': async () => {
    equal(migrations.length, 1, 'released layouts');
    await prepare();
    (await open()).close();
    equal(await databases(), ['main'], 'databases');
  },

  'backs up before migrating, and restores exactly that': async () => {
    const { created, changed, before } = await prepare();
    equal(await failure(migrate()), ['open'], 'the migration');
    equal(await databases(), [backup, 'main'], 'databases');
    const migrated = await dump('main');

    equal(await restore('copy'), { status: 'restored' }, 'restoring');
    equal(await dump('copy'), before, 'the restored data');
    equal(await dump('main'), migrated, 'the migrated campaign');
    const store = await open({ name: 'copy' });
    const history = (await store.history('town')).map(({ changeId }) => changeId);
    equal(history, [created.changeId, changed.changeId], 'the history');
    const stale = await store.commit(edit('stale', [created.changeId]));
    equal(stale.status, 'conflict', 'a stale edit in the copy');
    const next = await store.commit(edit('third', [changed.changeId]));
    equal(next, { status: 'saved' }, 'the next edit in the copy');
    equal((await store.history('town')).length, 3, 'the longer history');
  },

  'restoring never replaces a database, and creates all of it or nothing': async () => {
    const { before } = await prepare();
    equal(await restore('copy'), { status: 'no-backup' }, 'without a backup');
    equal(await failure(migrate()), ['open'], 'the migration');
    const migrated = await dump('main');
    equal(await restore('main'), { status: 'name-taken' }, 'over the campaign');
    equal(await dump('main'), migrated, 'the campaign');
    let step = 1;
    for (; ; step += 1) {
      failOnPut('copy', step, new Error('interrupted'));
      const restored = await restore('copy');
      if (restored.status === 'restored') break;
      equal(restored.status, 'restore-failed', `write ${String(step)}`);
      equal(await databases(), [backup, 'main'], 'nothing was created');
    }
    stopFailing();
    equal(step, 6, 'every row was interrupted once');
    equal(await dump('copy'), before, 'the restored data');
  },

  'a backup interrupted at any write leaves no backup and starts no migration':
    async () => {
      const { before } = await prepare();
      const full = new DOMException('full', 'QuotaExceededError');
      for (const error of [new Error('interrupted'), full]) {
        // Five rows and the marker.
        for (let step = 1; step <= 6; step += 1) {
          failOnPut(backup, step, error);
          const what = `write ${String(step)}`;
          equal(await failure(migrate()), ['backup-failed', String(error)], what);
          equal(await dump('main'), before, `the campaign after ${what}`);
          equal(await databases(), ['main'], `databases after ${what}`);
        }
      }
      stopFailing();
      equal(await body(await open()), 'second', 'the campaign still opens');
      equal(await failure(migrate()), ['open'], 'the next attempt');
    },

  'a failed attempt keeps the complete backup from an earlier one': async () => {
    const { changed, before } = await prepare();
    const fails = [...newer, () => Promise.reject(new Error('a mistake'))];
    const attempt = () => failure(openDatabase('main', fails));
    equal(await attempt(), ['migration-failed', 'Error: a mistake'], 'the migration');
    equal(await dump('main'), before, 'the campaign');
    equal(await restore('first'), { status: 'restored' }, 'the first backup');
    equal(await dump('first'), before, 'its content');

    const store = await open();
    await store.commit(edit('third', [changed.changeId]));
    store.close();
    failOnPut(backup, 3, new Error('interrupted'));
    equal((await attempt())[0], 'backup-failed', 'an interrupted backup');
    equal(await restore('again'), { status: 'restored' }, 'the backup after that');
    equal(await dump('again'), before, 'is still the first one');

    const later = await dump('main');
    equal((await attempt())[0], 'migration-failed', 'another failed migration');
    equal(await restore('second'), { status: 'restored' }, 'the second backup');
    equal(await dump('second'), later, 'has the newer content');
  },

  'an incomplete backup is never restored or used, and is replaced': async () => {
    const { before } = await prepare();
    const damage: Record<string, (transaction: IDBTransaction) => unknown> = {
      'no marker': (transaction) => transaction.objectStore('marker').clear(),
      'a missing row': (transaction) => {
        const rows = transaction.objectStore('rows');
        rows.openCursor().onsuccess = ({ target }) =>
          (target as IDBRequest<IDBCursorWithValue>).result.delete();
      },
    };
    const fails = [...newer, () => Promise.reject(new Error('a mistake'))];
    for (const [what, action] of Object.entries(damage)) {
      await openDatabase('main', fails);
      await change(backup, action);
      equal(await restore('copy'), { status: 'no-backup' }, what);
      failOnPut(backup, 1, new Error('interrupted'));
      equal((await failure(migrate()))[0], 'backup-failed', `a retry after ${what}`);
      stopFailing();
      equal(await databases(), ['main'], `${what} is cleaned up`);
      equal(await dump('main'), before, 'the campaign');
    }
    await openDatabase('main', fails);
    await change(backup, (transaction) => transaction.objectStore('marker').clear());
    equal(await failure(migrate()), ['open'], 'the migration');
    equal(await restore('copy'), { status: 'restored' }, 'the new backup');
    equal(await dump('copy'), before, 'its content');
  },

  'a backup that differs from the original stops the migration': async () => {
    const { before } = await prepare();
    const faults: Record<string, (transaction: IDBTransaction) => unknown> = {
      'changed content': (transaction) =>
        transaction.objectStore('rows').put({ changed: true }, ['records', 'town']),
      'a swapped row': (transaction) => {
        transaction.objectStore('rows').delete(['records', 'town']);
        transaction.objectStore('rows').put('extra', ['records', 'village']);
      },
      'no marker': (transaction) => transaction.objectStore('marker').clear(),
    };
    for (const [what, fault] of Object.entries(faults)) {
      let damaged = false;
      const stop = beforeOpening(backup, undefined, async () => {
        if (damaged) return;
        damaged = true;
        await change(backup, fault);
      });
      const result = await failure(migrate());
      stop();
      const expected = ['backup-failed', 'Error: The backup differs from the original.'];
      equal(result, expected, what);
      equal(await dump('main'), before, `the campaign after ${what}`);
      equal(await databases(), ['main'], `databases after ${what}`);
    }
  },

  'a damaged original is never migrated and never replaces a good backup': async () => {
    const { before } = await prepare();
    await openDatabase('main', [...newer, () => Promise.reject(new Error('a mistake'))]);
    await change('main', (transaction) => transaction.objectStore('changes').clear());
    const damaged = await dump('main');
    equal((await failure(migrate()))[0], 'backup-failed', 'the migration');
    equal(await dump('main'), damaged, 'the damaged campaign');
    equal(await restore('copy'), { status: 'restored' }, 'the earlier backup');
    equal(await dump('copy'), before, 'its content');
  },

  'an edit saved after the backup is noticed, and the backup is made again': async () => {
    const { changed } = await prepare();
    let edits = 0;
    let after = '';
    const stop = beforeOpening('main', newer.length, async () => {
      edits += 1;
      if (edits > 1) return;
      const store = await open();
      equal(
        await store.commit(edit('late', [changed.changeId])),
        { status: 'saved' },
        'late',
      );
      store.close();
      after = await dump('main');
    });
    const store = await open({ steps: newer });
    stop();
    equal(edits, 2, 'attempts');
    equal(await body(store), 'late', 'the migrated section');
    equal(await restore('copy'), { status: 'restored' }, 'the backup');
    equal(await dump('copy'), after, 'has the late edit');
  },

  'a layout changed by another tab is noticed, even if every row is the same':
    async () => {
      await prepare();
      const steps: Migration[] = [...newer, () => undefined];
      let attempts = 0;
      const stop = beforeOpening('main', steps.length, async () => {
        attempts += 1;
        if (attempts > 1) return;
        const other = realOpen('main', newer.length);
        other.onupgradeneeded = () => {
          other.result.createObjectStore('notes');
        };
        (await request(other)).close();
      });
      equal(await failure(openDatabase('main', steps)), ['open'], 'the migration');
      stop();
      equal(await databases(), [backupName('main', newer.length), 'main'], 'databases');
    },

  'gives up without migrating if the original keeps changing': async () => {
    const { changed } = await prepare();
    let last = changed.changeId;
    let attempts = 0;
    const stop = beforeOpening('main', newer.length, async () => {
      attempts += 1;
      const store = await open();
      const next = edit(`edit ${String(attempts)}`, [last]);
      await store.commit(next);
      last = next.changeId;
      store.close();
    });
    equal((await failure(migrate()))[0], 'backup-failed', 'the migration');
    stop();
    equal(attempts, 3, 'attempts');
    equal(await databases(), ['main'], 'no stale backup stays');
    const store = await open();
    equal(await body(store), 'edit 3', 'the campaign has every edit');
    equal((await store.history('town')).length, 5, 'and its whole history');
  },

  'a failed backup leaves other tabs working': async () => {
    const { changed } = await prepare();
    const other = await open();
    failOnPut(backup, 2, new Error('interrupted'));
    equal((await failure(migrate()))[0], 'backup-failed', 'the migration');
    const next = await other.commit(edit('third', [changed.changeId]));
    equal(next, { status: 'saved' }, 'an edit in the other tab');
  },

  'two tabs migrating at once make one backup and migrate once': async () => {
    await prepare();
    let runs = 0;
    const count: Migration = () => {
      runs += 1;
    };
    let backups = 0;
    const stop = beforeOpening(backup, 1, () => {
      backups += 1;
      return Promise.resolve();
    });
    const steps = [...newer, count];
    const both = await Promise.all([
      failure(openDatabase('main', steps)),
      failure(openDatabase('main', steps)),
    ]);
    equal(both, [['open'], ['open']], 'both tabs');
    stop();
    equal(runs, 1, 'runs');
    equal(backups, 1, 'backups');
  },

  'protects a database of any other shape': async () => {
    const first: Migration = (database) => {
      database.createObjectStore('settings');
      database.createObjectStore('items', { keyPath: 'id' });
    };
    const check = async (transaction: IDBTransaction) => {
      const count = await request(transaction.objectStore('items').count());
      if (count !== 1) throw new Error('an item is missing');
    };
    const created = await openDatabase('other', [first], check);
    if (created.status !== 'open') throw new Error('could not create it');
    created.database.close();
    await change('other', (transaction) => {
      transaction.objectStore('settings').put(7, 'counter');
      transaction.objectStore('items').put({ id: 'a' });
    });
    const before = await dump('other');
    const loses: Migration = (_database, transaction) => {
      transaction.objectStore('items').clear();
    };
    const lost = await failure(openDatabase('other', [first, loses], check));
    equal(lost, ['migration-failed', 'Error: an item is missing'], 'its own check');
    equal(await dump('other'), before, 'the original');
    const source = { name: 'other', layout: 1 };
    const restored = await restoreBackup(source, 'copy', [first], check);
    equal(restored, { status: 'restored' }, 'restoring');
    equal(await dump('copy'), before, 'the copy');

    // The last row disappears after the backup, so the backup has one too many.
    let attempts = 0;
    const stop = beforeOpening('other', 2, async () => {
      attempts += 1;
      if (attempts > 1) return;
      await change('other', (transaction) =>
        transaction.objectStore('settings').delete('counter'),
      );
    });
    const later = await failure(openDatabase('other', [first, loses], check));
    stop();
    equal([later[0], attempts], ['migration-failed', 2], 'a deleted row');
    const again = await restoreBackup(source, 'smaller', [first], check);
    equal(again, { status: 'restored' }, 'restoring the smaller one');
    equal(await dump('smaller'), await dump('other'), 'the smaller copy');
    await change('other', (transaction) => {
      transaction.objectStore('items').clear();
      transaction.objectStore('items').put({ id: 'b' });
    });
    await openDatabase('other', [first, loses], check);
    await restoreBackup(source, 'replaced', [first], check);
    equal(await dump('replaced'), await dump('other'), 'no row of the earlier backup');

    // Such a value can't be compared, so it can't be backed up safely.
    await change('other', (transaction) =>
      transaction.objectStore('settings').put(new Date(0), 'date'),
    );
    const refused = await failure(openDatabase('other', [first, addNotes], check));
    equal(refused[0], 'backup-failed', 'content that is not JSON');
  },
};

// --- Steps for tests that kill the browser ------------------------------------------------

export type Stage = 'writing the backup' | 'before verification' | 'migrating';

/** Starts a migration that stops at a stage and stays there, and says when it does. */
export async function migrateAndStop(stage: Stage, stopped: () => void): Promise<void> {
  /** Requests without end keep the transaction open. */
  const hold = (transaction: IDBTransaction) => {
    const [name = ''] = transaction.objectStoreNames;
    const again = () => {
      transaction.objectStore(name).count().onsuccess = again;
    };
    again();
    stopped();
  };
  if (stage === 'before verification') {
    beforeOpening(backup, undefined, () => {
      stopped();
      return new Promise(() => undefined);
    });
  }
  if (stage === 'writing the backup') {
    const put = Reflect.get(IDBObjectStore.prototype, 'put') as (
      ...args: unknown[]
    ) => IDBRequest;
    Reflect.set(
      IDBObjectStore.prototype,
      'put',
      function (this: IDBObjectStore, ...args: unknown[]) {
        // Every row is queued by now. Only the marker is missing.
        if (this.transaction.db.name === backup && this.name === 'marker') {
          hold(this.transaction);
          return undefined;
        }
        return put.apply(this, args);
      },
    );
  }
  const stops: Migration = async (_database, transaction) => {
    transaction.objectStore('records').clear();
    await request(transaction.objectStore('records').count());
    hold(transaction);
    await new Promise(() => undefined);
  };
  await openDatabase('main', stage === 'migrating' ? [...newer, stops] : newer);
}

/** What is left after the browser was killed, and whether a new attempt then works. */
export async function stateAfterStop() {
  const main = await dump('main');
  const interrupted = await restore('interrupted');
  const retried = (await failure(migrate()))[0];
  const restored = await restore('copy');
  return {
    main,
    interrupted: interrupted.status,
    interruptedContent:
      interrupted.status === 'restored' ? await dump('interrupted') : undefined,
    retried,
    restored: restored.status,
    copy: await dump('copy'),
  };
}

/** Saves edits of about a megabyte each. */
export const fill = (edits: number) => saveEdits(edits, () => undefined, 1_000_000);

export async function migrateWithoutRoom() {
  const before = await dump('main');
  const [status, cause] = await failure(migrate());
  const intact = (await dump('main')) === before;
  return { status, cause, intact, databases: await databases() };
}
