import type { CatalogEntry, DeviceNote, LockedEntry } from '@sable/core';
import type { Release } from './locks';
import { abort, completed, done, queueWrites } from './requests';

/*
 * The campaign catalog in the device database (ADR 0014). The rules for keeping it right are
 * in `Catalog` in `@sable/core`.
 */

/**
 * Runs one transaction, all or nothing: `write` gets all entries and queues what to save.
 * That is saved once this resolves.
 */
async function change(
  database: IDBDatabase,
  write: (catalog: IDBObjectStore, entries: CatalogEntry[]) => void,
): Promise<void> {
  const transaction = database.transaction('catalog', 'readwrite', {
    durability: 'strict',
  });
  const end = completed(transaction);
  try {
    const catalog = transaction.objectStore('catalog');
    const entries = (await done(catalog.getAll())) as CatalogEntry[];
    await queueWrites(transaction, () => {
      write(catalog, entries);
    });
  } catch (error) {
    // Otherwise what it wrote before it failed would still be saved.
    abort(transaction);
    await end.catch(() => undefined);
    throw error;
  }
  await end;
}

export async function readEntries(database: IDBDatabase): Promise<CatalogEntry[]> {
  const catalog = database.transaction('catalog').objectStore('catalog');
  return (await done(catalog.getAll())) as CatalogEntry[];
}

export function markForCheck(
  database: IDBDatabase,
  campaignIds: string[],
): Promise<void> {
  return change(database, (catalog, entries) => {
    for (const entry of entries) {
      if (entry.state === 'ready') catalog.put({ ...entry, state: 'check' });
    }
    const listed = new Set(entries.map(({ campaignId }) => campaignId));
    for (const campaignId of campaignIds) {
      if (!listed.has(campaignId)) catalog.put({ campaignId, state: 'check' });
    }
  });
}

/** `release` frees the lock that the caller took. */
export function lockEntry(
  database: IDBDatabase,
  campaignId: string,
  release: Release,
): LockedEntry {
  let held = true;
  const checkLock = () => {
    if (!held) throw new Error("The campaign's update lock isn't held.");
  };
  return {
    async read() {
      checkLock();
      const catalog = database.transaction('catalog').objectStore('catalog');
      return (await done(catalog.get(campaignId))) as CatalogEntry | undefined;
    },
    async save({ state, details }) {
      checkLock();
      const entry: CatalogEntry = { campaignId, state, ...(details && { details }) };
      await change(database, (catalog) => {
        catalog.put(entry);
      });
    },
    async remove() {
      checkLock();
      await change(database, (catalog) => {
        catalog.delete(campaignId);
      });
    },
    async readNote() {
      checkLock();
      const notes = database.transaction('notes').objectStore('notes');
      return (await done(notes.get(campaignId))) as DeviceNote | undefined;
    },
    async saveNote({ memberId, lastOpened }) {
      checkLock();
      const transaction = database.transaction('notes', 'readwrite', {
        durability: 'strict',
      });
      const end = completed(transaction);
      const note: DeviceNote = { campaignId, memberId, lastOpened };
      transaction.objectStore('notes').put(note);
      await end;
    },
    async release() {
      held = false;
      await release();
    },
  };
}
