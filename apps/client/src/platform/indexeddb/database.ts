import { matchesHistory } from '@sable/core';
import type { StoredChange, StoredRecord } from '@sable/core';

/** A change as stored. The ID lists are for the indexes and hold no content. */
export type ChangeRow = {
  /** This device's own order, set by the database. */
  position: number;
  /** The records it wrote to. */
  recordIds: string[];
  /** The records it only relied on. */
  checkedIds: string[];
  change: StoredChange;
};

/**
 * Moves the database layout up by one version. It may wait only for this transaction's own
 * requests: IndexedDB ends the transaction if it waits for anything else.
 */
export type Migration = (
  database: IDBDatabase,
  transaction: IDBTransaction,
) => void | Promise<void>;

/** The nth entry creates layout version n. Never change one that has been released. */
export const migrations: readonly Migration[] = [
  (database) => {
    const records = database.createObjectStore('records', { keyPath: 'header.id' });
    records.createIndex('type', 'header.type');
    const changes = database.createObjectStore('changes', {
      keyPath: 'position',
      autoIncrement: true,
    });
    changes.createIndex('changeId', 'change.changeId', { unique: true });
    changes.createIndex('recordIds', 'recordIds', { multiEntry: true });
    changes.createIndex('checkedIds', 'checkedIds', { multiEntry: true });
    database.createObjectStore('commands');
  },
];

export type OpenedDatabase =
  | { status: 'open'; database: IDBDatabase }
  /** A newer version of the app wrote it. It wasn't changed. */
  | { status: 'newer-version' }
  /** Another tab still uses the old layout and didn't let go in time. */
  | { status: 'blocked' }
  /** Nothing was changed. */
  | { status: 'migration-failed'; cause: unknown };

const BLOCKED_AFTER_MS = 5000;

/**
 * Opens a database, creating or migrating it if needed.
 *
 * All migrations and the check after them run in the one transaction IndexedDB gives an
 * upgrade. If anything fails, or the browser stops, the database stays exactly as it was.
 */
export function openDatabase(
  name: string,
  steps: readonly Migration[] = migrations,
): Promise<OpenedDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, steps.length);
    let failure: { cause: unknown } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abandoned = false;
    let migrating = false;

    request.onupgradeneeded = ({ oldVersion }) => {
      const { result: database, transaction } = request;
      if (!transaction) return;
      if (abandoned) {
        transaction.abort();
        return;
      }
      migrating = true;
      migrate(database, transaction, steps, oldVersion).then(
        () => {
          migrating = false;
        },
        (cause: unknown) => {
          failure = { cause };
          abort(transaction);
        },
      );
    };
    request.onblocked = () => {
      timer = setTimeout(() => {
        abandoned = true;
        resolve({ status: 'blocked' });
      }, BLOCKED_AFTER_MS);
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const database = request.result;
      if (abandoned) {
        database.close();
        return;
      }
      if (migrating) {
        // The transaction ended early, so the content was never checked.
        database.close();
        reject(new Error('A migration waited for something outside its transaction.'));
        return;
      }
      // Lets another tab migrate or delete it. Later calls here fail and save nothing.
      database.onversionchange = () => {
        database.close();
      };
      resolve({ status: 'open', database });
    };
    request.onerror = () => {
      clearTimeout(timer);
      if (failure) resolve({ status: 'migration-failed', cause: failure.cause });
      else if (request.error?.name === 'VersionError')
        resolve({ status: 'newer-version' });
      else reject(asError(request.error));
    };
  });
}

async function migrate(
  database: IDBDatabase,
  transaction: IDBTransaction,
  steps: readonly Migration[],
  from: number,
): Promise<void> {
  for (const step of steps.slice(from)) await step(database, transaction);
  if (from > 0) await checkContent(transaction);
}

/** Compares every record with its history, so a faulty migration is never kept. */
async function checkContent(transaction: IDBTransaction): Promise<void> {
  const changes = transaction.objectStore('changes').index('recordIds');
  const records = transaction.objectStore('records');
  const ids = await done(records.getAllKeys());
  for (const id of ids) {
    const record = (await done(records.get(id))) as StoredRecord;
    const rows = (await done(changes.getAll(id))) as ChangeRow[];
    const history = rows.map(({ change }) => change);
    if (!matchesHistory(record, history)) {
      throw new Error('A record no longer matches its history.');
    }
  }
  const known = new Set(ids);
  let cursor = await done(changes.openKeyCursor(null, 'nextunique'));
  while (cursor) {
    if (!known.has(cursor.key)) throw new Error('A record is missing.');
    const { request } = cursor;
    cursor.continue();
    cursor = await done(request as IDBRequest<IDBCursor | null>);
  }
}

/** The result of one request. */
export function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(asError(request.error));
    };
  });
}

/** Settles when a transaction ends. Until then, nothing in it counts as saved. */
export function completed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => {
      resolve();
    };
    transaction.onabort = () => {
      reject(asError(transaction.error));
    };
  });
}

/** Aborts a transaction, unless it has already ended. */
export function abort(transaction: IDBTransaction): void {
  try {
    transaction.abort();
  } catch {
    // It already ended, and its own events report how.
  }
}

function asError(error: DOMException | null): Error {
  return error ?? new DOMException('The transaction was aborted.', 'AbortError');
}
