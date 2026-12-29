import type {
  ArchivedCampaign,
  CatalogEntry,
  DeviceContents,
  DeviceNote,
  DevicePort,
  LockedEntry,
  OpenedDevice,
} from '@sable/core';
import { lockEntry, markForCheck, readEntries } from './catalog';
import { openDatabase, type ContentCheck, type Migration } from './database';
import { takeLock, type Release } from './locks';
import { completed, done, openExisting, queueWrites } from './requests';

/*
 * This browser profile's device database (ADR 0014). It has a number, and the current one is
 * the highest number that also has a completion marker: an empty database beside it. One
 * without a marker was never finished, and is never used.
 */

export type Installation = { id: string; lastNumber: number };

/** The nth entry creates layout version n. Never change one that has been released. */
export const deviceMigrations: readonly Migration[] = [
  (database) => {
    // One row, called "only": the installation ID and the last number, replaced together.
    database.createObjectStore('installation');
    // The rest is for the campaign catalog, and matches the tables in layout.rs.
    database.createObjectStore('catalog', { keyPath: 'campaignId' });
    database.createObjectStore('notes', { keyPath: 'campaignId' });
    database.createObjectStore('archived', { keyPath: ['campaignId', 'memberId'] });
  },
];

const TABLES = ['catalog', 'notes', 'archived'] as const;
const STORES = ['installation', ...TABLES];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const databaseName = (prefix: string, number: number) =>
  `${prefix}-${String(number)}`;
const markerName = (prefix: string, number: number) =>
  `${databaseName(prefix, number)}-complete`;

export class Damaged extends Error {}

export type DeviceOptions = {
  prefix?: string;
  steps?: readonly Migration[];
  /** How long to wait for another tab that is starting. */
  waitMs?: number;
};

/** Opens the current device database, or creates the first one. */
export async function openIndexedDbDevice({
  prefix = 'sable-device',
  steps = deviceMigrations,
  waitMs = 5000,
}: DeviceOptions = {}): Promise<OpenedDevice> {
  const releaseSetup = await takeLock(`${prefix} setup`, 'exclusive', waitMs);
  if (!releaseSetup) return { status: 'busy' };
  let current: number | undefined;
  try {
    const lifetime = `${prefix} lifetime`;
    const copies = await findCopies(prefix);
    current = copies.current;
    const number = current ?? copies.highest + 1;
    const name = databaseName(prefix, number);
    if (current === undefined) {
      const refused = await create(prefix, number, steps, crypto.randomUUID());
      if (refused) return refused;
    } else {
      const refused = await migrate(name, lifetime, steps);
      if (refused) return refused;
    }

    // Taken before the setup lock is released, so recovery can't start in between.
    const release = await takeLock(lifetime, 'shared');
    if (!release) return { status: 'being-recovered' };
    try {
      const { database, installationId } = await openChecked(name);
      const device = new IndexedDbDevice(installationId, database, release, prefix);
      return { status: 'open', device, created: current === undefined };
    } catch (error) {
      await release();
      throw error;
    }
  } catch (error) {
    // If creating the first one fails, there is nothing to recover.
    if (current !== undefined && isDamage(error)) return { status: 'damaged' };
    throw error;
  } finally {
    await releaseSetup();
  }
}

class IndexedDbDevice implements DevicePort {
  /** Frees each update lock that is held. */
  private readonly updating = new Set<Release>();
  private closed = false;

  constructor(
    readonly installationId: string,
    private readonly database: IDBDatabase,
    private readonly release: Release,
    private readonly prefix: string,
  ) {}

  async takeNumber(): Promise<number> {
    const transaction = this.database.transaction('installation', 'readwrite', {
      durability: 'strict',
    });
    const end = completed(transaction);
    // If reading fails, that error is reported instead. One write can't be half saved.
    end.catch(() => undefined);
    const store = transaction.objectStore('installation');
    const saved = (await done(store.get('only'))) as Installation;
    const lastNumber = saved.lastNumber + 1;
    store.put({ ...saved, lastNumber }, 'only');
    await end;
    return lastNumber;
  }

  entries(): Promise<CatalogEntry[]> {
    return readEntries(this.database);
  }

  markForCheck(campaignIds: string[]): Promise<void> {
    return markForCheck(this.database, campaignIds);
  }

  async lockEntry(campaignId: string, waitMs: number): Promise<LockedEntry | undefined> {
    const name = `${this.prefix} campaign ${campaignId}`;
    const release = await takeLock(name, 'exclusive', waitMs);
    if (!release) return undefined;
    if (this.closed) {
      await release();
      throw new Error('The device database is closed.');
    }
    const free = async () => {
      this.updating.delete(free);
      await release();
    };
    this.updating.add(free);
    return lockEntry(this.database, campaignId, free);
  }

  async notes(): Promise<DeviceNote[]> {
    this.ensureOpen();
    const store = this.database.transaction('notes').objectStore('notes');
    const rows = (await done(store.getAll())) as DeviceNote[];
    return rows
      .map((row) => ({
        campaignId: row.campaignId,
        memberId: row.memberId,
        lastOpened: row.lastOpened,
      }))
      .sort((a, b) => a.campaignId.localeCompare(b.campaignId));
  }

  async saveNote(note: DeviceNote): Promise<void> {
    this.ensureOpen();
    if (!UUID.test(note.campaignId)) {
      throw new Error('The campaign ID must be a lowercase UUID.');
    }
    const row: DeviceNote = {
      campaignId: note.campaignId,
      memberId: note.memberId,
      lastOpened: note.lastOpened,
    };
    const transaction = this.database.transaction('notes', 'readwrite', {
      durability: 'strict',
    });
    const end = completed(transaction);
    end.catch(() => undefined);
    await queueWrites(transaction, () => {
      transaction.objectStore('notes').put(row);
    });
    await end;
  }

  async archived(): Promise<ArchivedCampaign[]> {
    this.ensureOpen();
    const store = this.database.transaction('archived').objectStore('archived');
    const rows = (await done(store.getAll())) as ArchivedCampaign[];
    return rows
      .map((row) => ({
        campaignId: row.campaignId,
        memberId: row.memberId,
        archivedAt: row.archivedAt,
      }))
      .sort(
        (a, b) =>
          a.campaignId.localeCompare(b.campaignId) ||
          a.memberId.localeCompare(b.memberId),
      );
  }

  async setArchived(
    campaignId: string,
    archived: boolean,
    at: string,
    memberId = '',
  ): Promise<void> {
    this.ensureOpen();
    if (!UUID.test(campaignId)) {
      throw new Error('The campaign ID must be a lowercase UUID.');
    }
    if (archived && at.length === 0) {
      throw new Error('An archive timestamp is required.');
    }
    const transaction = this.database.transaction('archived', 'readwrite', {
      durability: 'strict',
    });
    const end = completed(transaction);
    end.catch(() => undefined);
    await queueWrites(transaction, () => {
      const store = transaction.objectStore('archived');
      if (archived) {
        const row: ArchivedCampaign = { campaignId, memberId, archivedAt: at };
        store.put(row);
      } else {
        store.delete([campaignId, memberId]);
      }
    });
    await end;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.database.close();
    await Promise.all([...this.updating].map((free) => free()));
    await this.release();
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('The device database is closed.');
  }
}

/** The current number, and the highest one that any database or marker has. */
export async function findCopies(prefix: string) {
  let current: number | undefined;
  let highest = 0;
  for (const { name = '' } of await indexedDB.databases()) {
    if (!name.startsWith(`${prefix}-`)) continue;
    const match = /^([1-9][0-9]*)(-complete)?$/.exec(name.slice(prefix.length + 1));
    if (!match) continue;
    const number = Number(match[1]);
    highest = Math.max(highest, number);
    if (match[2]) current = Math.max(current ?? 0, number);
  }
  return { current, highest };
}

/**
 * Browsers use these names when their own files can't be read. It may pass, but reporting
 * damage changes nothing, and recovery looks again before it does anything.
 */
export const isDamage = (error: unknown) =>
  error instanceof Damaged ||
  (error instanceof DOMException &&
    ['UnknownError', 'DataError', 'NotReadableError'].includes(error.name));

/**
 * Builds a database and makes it the current one. The marker comes last, once the rest is
 * saved and read back, so stopping anywhere leaves a finished database or an unused one.
 */
export async function create(
  prefix: string,
  number: number,
  steps: readonly Migration[],
  installationId: string,
  contents?: DeviceContents,
): Promise<{ status: 'busy' } | undefined> {
  const name = databaseName(prefix, number);
  const opened = await openDatabase(name, steps);
  if (opened.status !== 'open') return { status: 'busy' };
  const installation: Installation = { id: installationId, lastNumber: 0 };
  try {
    const transaction = opened.database.transaction(STORES, 'readwrite', {
      durability: 'strict',
    });
    const end = completed(transaction);
    end.catch(() => undefined);
    await queueWrites(transaction, () => {
      transaction.objectStore('installation').put(installation, 'only');
      for (const table of TABLES) {
        for (const row of contents?.[table] ?? []) {
          transaction.objectStore(table).put(row);
        }
      }
    });
    await end;
  } finally {
    opened.database.close();
  }

  const { database, installationId: savedId } = await openChecked(name);
  try {
    if (savedId !== installationId) throw new Error('The new ID was not saved.');
    if (contents) await compare(database, contents);
  } finally {
    database.close();
  }

  const request = indexedDB.open(markerName(prefix, number), 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('empty');
  };
  const marker = await done(request);
  try {
    // Creating a database can't ask for strict durability, but this can. It leaves no row.
    const transaction = marker.transaction('empty', 'readwrite', {
      durability: 'strict',
    });
    const end = completed(transaction);
    transaction.objectStore('empty').put(true, 'flush');
    transaction.objectStore('empty').delete('flush');
    await end;
  } finally {
    marker.close();
  }
  return undefined;
}

/**
 * Brings an older layout up to date, with the verified backup that `openDatabase` requires.
 * Only one layout is released, so the app never gets that far today.
 */
async function migrate(
  name: string,
  lifetime: string,
  steps: readonly Migration[],
): Promise<OpenedDevice | undefined> {
  const existing = await openExisting(name);
  if (!existing) throw new Damaged('The database is gone, but its marker is not.');
  const { version } = existing;
  existing.close();
  if (version > steps.length) return { status: 'newer-version' };
  if (version === steps.length) return undefined;

  // No other tab may have it open. The setup lock keeps new ones away.
  const release = await takeLock(lifetime, 'exclusive');
  if (!release) return { status: 'busy' };
  try {
    await openChecked(name).then(({ database }) => {
      database.close();
    });
    const opened = await openDatabase(name, steps, async (transaction) => {
      await checkDevice(transaction);
    });
    if (opened.status === 'open') {
      opened.database.close();
      return undefined;
    }
    return 'cause' in opened
      ? { status: 'needs-migration', cause: opened.cause }
      : { status: 'needs-migration' };
  } finally {
    await release();
  }
}

/** Throws unless the database holds exactly these rows. */
async function compare(database: IDBDatabase, contents: DeviceContents): Promise<void> {
  const transaction = database.transaction(TABLES);
  for (const table of TABLES) {
    const saved = await done(transaction.objectStore(table).getAll());
    const sorted = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).sort();
    if (JSON.stringify(sorted(saved)) !== JSON.stringify(sorted(contents[table]))) {
      throw new Error(`The recovered ${table} rows were not saved correctly.`);
    }
  }
}

/** Opens a database that must exist, and only reads it. */
export async function openChecked(name: string) {
  const database = await openExisting(name);
  if (!database) throw new Damaged('The database is missing.');
  try {
    if (STORES.some((store) => !database.objectStoreNames.contains(store))) {
      throw new Damaged('A store is missing.');
    }
    const transaction = database.transaction([...database.objectStoreNames]);
    return { database, installationId: await checkDevice(transaction) };
  } catch (error) {
    database.close();
    throw error;
  }
}

/** Returns the installation ID, or throws if the content is wrong. */
async function checkDevice(transaction: Parameters<ContentCheck>[0]): Promise<string> {
  const store = transaction.objectStore('installation');
  const keys = await done(store.getAllKeys());
  const saved = (await done(store.get('only'))) as Partial<Installation> | undefined;
  const { id, lastNumber } = saved ?? {};
  if (
    keys.length !== 1 ||
    typeof id !== 'string' ||
    !UUID.test(id) ||
    !Number.isSafeInteger(lastNumber) ||
    Number(lastNumber) < 0
  ) {
    throw new Damaged('The installation row is wrong.');
  }
  return id;
}
