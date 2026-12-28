import { matchesHistory } from '@sable/core';
import type { StoredChange, StoredRecord } from '@sable/core';
import { holdsSnapshot, removeBackup, saveBackup, takeSnapshot } from './backup';
import type { Snapshot } from './backup';
import { abort, asError, BLOCKED_AFTER_MS, done, openExisting } from './requests';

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

/** Throws if the content is wrong. The rule about waiting is the same as for a migration. */
export type ContentCheck = (transaction: IDBTransaction) => Promise<void>;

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
  /** There is none, and it was only to be opened. */
  | { status: 'missing' }
  /** There is one, and it was only to be created. */
  | { status: 'exists' }
  /** A newer version of the app wrote it. It wasn't changed. */
  | { status: 'newer-version' }
  /** Another tab still uses the old layout and didn't let go in time. */
  | { status: 'blocked' }
  /** There is no verified backup, so no migration was tried. Nothing was changed. */
  | { status: 'backup-failed'; cause: unknown }
  /** Nothing was changed. The backup stays. */
  | { status: 'migration-failed'; cause: unknown };

/** Whether opening a database may create it, must create it, or never does. */
export type OpenMode = 'create-if-missing' | 'create' | 'existing';

const BACKUP_ATTEMPTS = 3;

/**
 * Opens a database, creating it as far as `mode` allows, and migrating it if needed.
 *
 * An older database is backed up first (ADR 0003). No transaction covers both databases, so
 * the upgrade begins by comparing the original with what was backed up.
 */
export async function openDatabase(
  name: string,
  steps: readonly Migration[] = migrations,
  check: ContentCheck = checkContent,
  mode: OpenMode = 'create-if-missing',
): Promise<OpenedDatabase> {
  if (mode === 'create' || !(await isOlder(name, steps.length))) {
    const opened = await upgrade(name, steps, check, mode);
    if (opened.status !== 'not-backed-up') return opened;
  }
  // One tab at a time. The browser frees the lock if the tab closes or crashes.
  return navigator.locks.request(`migrate ${name}`, () =>
    backUpAndUpgrade(name, steps, check, mode),
  );
}

async function isOlder(name: string, layout: number): Promise<boolean> {
  if (layout === 1) return false;
  const database = await openExisting(name);
  database?.close();
  return database !== undefined && database.version < layout;
}

async function backUpAndUpgrade(
  name: string,
  steps: readonly Migration[],
  check: ContentCheck,
  mode: OpenMode,
): Promise<OpenedDatabase> {
  for (let attempt = 0; attempt < BACKUP_ATTEMPTS; attempt += 1) {
    let snapshot: Snapshot | undefined;
    try {
      // Another tab may have migrated it while this one waited for the lock.
      if (await isOlder(name, steps.length)) {
        snapshot = await takeSnapshot(name, check);
        await saveBackup(snapshot);
      }
    } catch (cause) {
      return { status: 'backup-failed', cause };
    }
    const opened = await upgrade(name, steps, check, mode, snapshot);
    if (opened.status !== 'not-backed-up') return opened;
    if (snapshot) await removeBackup(snapshot);
  }
  const cause = new Error('The database kept changing while it was backed up.');
  return { status: 'backup-failed', cause };
}

/**
 * Opens a database and brings it to the newest layout. An existing one is migrated only if it
 * still holds exactly what the snapshot does.
 *
 * That comparison, all migrations and the check after them run in the one transaction
 * IndexedDB gives an upgrade. If anything fails, the database stays exactly as it was.
 * **Not so if the page closes meanwhile in Firefox:** it can keep an unfinished migration
 * under the new version number. That must be solved before a second layout is released
 * (ADR 0003).
 */
function upgrade(
  name: string,
  steps: readonly Migration[],
  check: ContentCheck,
  mode: OpenMode,
  snapshot?: Snapshot,
): Promise<OpenedDatabase | { status: 'not-backed-up' }> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, steps.length);
    let failure: { cause: unknown } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abandoned = false;
    let backedUp = true;
    let migrating = false;
    let creating = false;
    let refused: 'missing' | 'exists' | undefined;

    request.onupgradeneeded = ({ oldVersion }) => {
      const { result: database, transaction } = request;
      if (!transaction) return;
      if (abandoned) {
        transaction.abort();
        return;
      }
      creating = oldVersion === 0;
      if (creating ? mode === 'existing' : mode === 'create') {
        // Ends the request with an error, and leaves everything as it was.
        refused = creating ? 'missing' : 'exists';
        transaction.abort();
        return;
      }
      migrating = true;
      const run = async () => {
        if (oldVersion > 0) {
          backedUp =
            snapshot?.layout === oldVersion &&
            (await holdsSnapshot(transaction, snapshot));
          if (!backedUp) {
            abort(transaction);
            return;
          }
        }
        for (const step of steps.slice(oldVersion)) await step(database, transaction);
        if (oldVersion > 0) await check(transaction);
      };
      run().then(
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
      if (mode === 'create' && !creating) {
        database.close();
        resolve({ status: 'exists' });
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
      if (refused) resolve({ status: refused });
      else if (!backedUp) resolve({ status: 'not-backed-up' });
      else if (failure) resolve({ status: 'migration-failed', cause: failure.cause });
      else if (request.error?.name === 'VersionError')
        resolve({ status: 'newer-version' });
      else reject(asError(request.error));
    };
  });
}

/** Compares records and history in both directions, so a faulty migration is never kept. */
export async function checkContent(transaction: IDBTransaction): Promise<void> {
  const isIndexed = await historyIsIndexed(transaction);
  if (!isIndexed || (await inconsistentRecords(transaction)).length > 0) {
    throw new Error('A record no longer matches its history.');
  }
}

const ROWS_AT_ONCE = 500;

/**
 * Whether each change is listed under exactly the records it wrote to. Everything else finds
 * a record's history through that list, so nothing else would notice a change it leaves out.
 */
export async function historyIsIndexed(transaction: IDBTransaction): Promise<boolean> {
  const changes = transaction.objectStore('changes');
  let after = 0;
  for (;;) {
    const range = IDBKeyRange.lowerBound(after, true);
    const rows = (await done(changes.getAll(range, ROWS_AT_ONCE))) as ChangeRow[];
    for (const { position, recordIds, change } of rows) {
      const written = new Set(change.ops.map(({ target }) => target.recordId));
      const listed = new Set(recordIds);
      if (written.size !== listed.size || [...written].some((id) => !listed.has(id))) {
        return false;
      }
      after = position;
    }
    if (rows.length < ROWS_AT_ONCE) return true;
  }
}

/**
 * The IDs of records that differ from their history, or are missing. Deleted and erased
 * records stay as marked rows, so a missing one is never a deletion. **Anything that removes
 * rows must change this first** (ADR 0003).
 */
export async function inconsistentRecords(
  transaction: IDBTransaction,
): Promise<string[]> {
  const changes = transaction.objectStore('changes').index('recordIds');
  const records = transaction.objectStore('records');
  const ids = await done(records.getAllKeys());
  const found: string[] = [];
  for (const id of ids) {
    const record = (await done(records.get(id))) as StoredRecord;
    const rows = (await done(changes.getAll(id))) as ChangeRow[];
    const history = rows.map(({ change }) => change);
    if (!matchesHistory(record, history)) found.push(record.header.id);
  }
  const known = new Set(ids);
  let cursor = await done(changes.openKeyCursor(null, 'nextunique'));
  while (cursor) {
    if (!known.has(cursor.key)) found.push(cursor.key as string);
    const { request } = cursor;
    cursor.continue();
    cursor = await done(request as IDBRequest<IDBCursor | null>);
  }
  return found;
}
