import { canonicalJson, copyJson } from '@sable/core';
import type { ContentCheck, Migration } from './database';
import {
  abort,
  asError,
  BLOCKED_AFTER_MS,
  completed,
  done,
  openExisting,
  queueWrites,
} from './requests';

/** Everything a database held at one moment. */
export type Snapshot = { name: string; layout: number; rows: Row[] };

/** The key holds the store's name and the row's own key, so rows sort the same everywhere. */
type Row = { key: [store: string, key: IDBValidKey]; value: unknown };

/** Written in the same transaction as the rows. A backup without it is incomplete. */
type Marker = { layout: number; rows: number; completedAt: string };

/** The backup made before a database leaves this layout. A later attempt replaces it. */
export const backupName = (name: string, layout: number) =>
  `backup-before-layout-${String(layout + 1)}-of-${name}`;

/** Reads a whole database in one transaction, and refuses one whose content is wrong. */
export async function takeSnapshot(name: string, check: ContentCheck): Promise<Snapshot> {
  const database = await openExisting(name);
  if (!database) throw new Error('There is no database to back up.');
  try {
    const transaction = database.transaction([...database.objectStoreNames]);
    const rows = await readRows(transaction);
    await check(transaction);
    return { name, layout: database.version, rows };
  } finally {
    database.close();
  }
}

/** Whether a database still holds exactly what the snapshot does. */
export async function holdsSnapshot(
  transaction: IDBTransaction,
  { rows }: Snapshot,
): Promise<boolean> {
  return sameRows(await readRows(transaction), rows);
}

/** Saves a snapshot in a database of its own, then reads it back to compare it. */
export async function saveBackup(snapshot: Snapshot): Promise<void> {
  const { name, layout, rows } = snapshot;
  try {
    await writeBackup(snapshot);
  } catch (error) {
    // An earlier, complete backup is still there and stays.
    if (!(await readBackup(name, layout))) await removeBackup(snapshot);
    throw error;
  }
  const saved = await readBackup(name, layout);
  if (saved && sameRows(saved.rows, rows)) return;
  await removeBackup(snapshot);
  throw new Error('The backup differs from the original.');
}

/** Saves all rows and the marker, or nothing. */
async function writeBackup({ name, layout, rows }: Snapshot): Promise<void> {
  const request = indexedDB.open(backupName(name, layout), 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('rows');
    request.result.createObjectStore('marker');
  };
  const database = await done(request);
  const transaction = database.transaction(['rows', 'marker'], 'readwrite', {
    durability: 'strict',
  });
  const end = completed(transaction);
  try {
    await queueWrites(transaction, () => {
      const target = transaction.objectStore('rows');
      target.clear();
      for (const { key, value } of rows) target.put(value, key);
      const completedAt = new Date().toISOString();
      const marker: Marker = { layout, rows: rows.length, completedAt };
      transaction.objectStore('marker').put(marker, 'complete');
    });
  } catch (error) {
    abort(transaction);
    await end.catch(() => undefined);
    throw error;
  } finally {
    // Closing waits for the transaction.
    database.close();
  }
  await end;
}

/** The backup of a database at this layout, if there is a complete one. */
async function readBackup(name: string, layout: number): Promise<Snapshot | undefined> {
  const database = await openExisting(backupName(name, layout));
  if (!database) return undefined;
  try {
    const transaction = database.transaction(['rows', 'marker']);
    const [marker, keys, values] = await Promise.all([
      done(transaction.objectStore('marker').get('complete')) as Promise<
        Marker | undefined
      >,
      done(transaction.objectStore('rows').getAllKeys()) as Promise<Row['key'][]>,
      done(transaction.objectStore('rows').getAll()) as Promise<unknown[]>,
    ]);
    if (marker?.layout !== layout || marker.rows !== keys.length) return undefined;
    return { name, layout, rows: keys.map((key, i) => ({ key, value: values[i] })) };
  } finally {
    database.close();
  }
}

/** If it can't be deleted, the next attempt replaces it. */
export function removeBackup({ name, layout }: Snapshot): Promise<void> {
  const request = indexedDB.deleteDatabase(backupName(name, layout));
  return new Promise((resolve) => {
    const finish = () => {
      resolve();
    };
    request.onsuccess = finish;
    request.onerror = finish;
    request.onblocked = () => {
      setTimeout(finish, BLOCKED_AFTER_MS);
    };
  });
}

async function readRows(transaction: IDBTransaction): Promise<Row[]> {
  const stores = await Promise.all(
    [...transaction.objectStoreNames].map(async (name) => {
      const store = transaction.objectStore(name);
      const [keys, values] = await Promise.all([
        done(store.getAllKeys()),
        done(store.getAll()) as Promise<unknown[]>,
      ]);
      return keys.map((key, i): Row => ({ key: [name, key], value: values[i] }));
    }),
  );
  return stores.flat();
}

/** Throws if a row isn't plain JSON, because then it can't be compared. */
function sameRows(a: Row[], b: Row[]): boolean {
  const text = ({ key, value }: Row) => canonicalJson(copyJson([key, value]));
  return (
    a.length === b.length &&
    a.every((row, i) => {
      const other = b[i];
      return other !== undefined && text(row) === text(other);
    })
  );
}

export type Restored =
  | { status: 'restored' }
  /** There is no backup, or it was never completed. */
  | { status: 'no-backup' }
  /** The new name is already used. That database wasn't changed. */
  | { status: 'name-taken' }
  /** Nothing was created. The backup stays. */
  | { status: 'restore-failed'; cause: unknown };

/**
 * Creates a new database from a backup, at the layout the backup was made from. Creating,
 * filling and checking it is one transaction, so it appears complete or not at all. The
 * exception is a page that closes meanwhile in Firefox, which can leave it empty (ADR 0003).
 */
export async function restoreBackup(
  { name, layout }: { name: string; layout: number },
  newName: string,
  steps: readonly Migration[],
  check: ContentCheck,
): Promise<Restored> {
  try {
    const backup = await readBackup(name, layout);
    if (!backup) return { status: 'no-backup' };
    const existing = await openExisting(newName);
    existing?.close();
    if (existing) return { status: 'name-taken' };
    await createFrom(backup, newName, steps, check);
    return { status: 'restored' };
  } catch (cause) {
    return { status: 'restore-failed', cause };
  }
}

function createFrom(
  backup: Snapshot,
  newName: string,
  steps: readonly Migration[],
  check: ContentCheck,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(newName, backup.layout);
    // Replaced once the new database is being filled.
    let failure: Error | undefined = new Error('Another tab just used the name.');

    const fill = async (database: IDBDatabase, transaction: IDBTransaction) => {
      for (const step of steps.slice(0, backup.layout)) await step(database, transaction);
      await queueWrites(transaction, () => {
        for (const { key, value } of backup.rows) {
          const store = transaction.objectStore(key[0]);
          if (store.keyPath === null) store.put(value, key[1]);
          else store.put(value);
        }
      });
      if (!(await holdsSnapshot(transaction, backup))) {
        throw new Error('The restored content differs from the backup.');
      }
      await check(transaction);
    };
    request.onupgradeneeded = ({ oldVersion }) => {
      const { result: database, transaction } = request;
      if (!transaction) return;
      if (oldVersion > 0) {
        transaction.abort();
        return;
      }
      failure = undefined;
      fill(database, transaction).catch((error: unknown) => {
        failure = error as Error;
        abort(transaction);
      });
    };
    request.onsuccess = () => {
      request.result.close();
      if (failure === undefined) resolve();
      else reject(failure);
    };
    request.onerror = () => {
      reject(failure ?? asError(request.error));
    };
  });
}
