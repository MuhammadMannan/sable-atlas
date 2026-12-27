import type {
  DeviceContents,
  DeviceRecovery,
  RecoverySession,
  Salvaged,
  SalvagedRows,
} from '@sable/core';
import {
  create,
  databaseName,
  deviceMigrations,
  findCopies,
  isDamage,
  openChecked,
  type DeviceOptions,
  type Installation,
} from './device';
import { takeLock } from './locks';
import { done, openExisting } from './requests';

/**
 * Recovers this browser profile's device database. Pages can't reach the browser's files, so
 * this can only read what the browser still returns, and it never writes to the damaged one.
 */
export function indexedDbRecovery({
  prefix = 'sable-device',
  steps = deviceMigrations,
  waitMs = 5000,
}: DeviceOptions = {}): DeviceRecovery {
  return {
    async begin() {
      const releaseSetup = await takeLock(`${prefix} setup`, 'exclusive', waitMs);
      if (!releaseSetup) return { status: 'busy' };
      const releaseAll = [releaseSetup];
      const end = async () => {
        for (const release of releaseAll.splice(0).reverse()) await release();
      };
      try {
        const releaseLifetime = await takeLock(`${prefix} lifetime`, 'exclusive');
        if (!releaseLifetime) {
          await end();
          return { status: 'in-use' };
        }
        releaseAll.push(releaseLifetime);

        const { current } = await findCopies(prefix);
        const status =
          current === undefined
            ? 'not-damaged'
            : await check(databaseName(prefix, current), steps.length);
        if (status !== 'damaged') {
          await end();
          return { status };
        }
        const session: RecoverySession = {
          salvaged: await salvage(databaseName(prefix, current ?? 0)),
          async finish(contents: DeviceContents) {
            if (releaseAll.length === 0) throw new Error('The recovery has ended.');
            const { highest } = await findCopies(prefix);
            const id = crypto.randomUUID();
            const refused = await create(prefix, highest + 1, steps, id, contents);
            if (refused) throw new Error('The new database is in use.');
            return id;
          },
          end,
        };
        return { status: 'ready', session };
      } catch (error) {
        await end();
        throw error;
      }
    },
  };
}

async function check(name: string, layout: number) {
  try {
    const existing = await openExisting(name);
    const version = existing?.version;
    existing?.close();
    if (version !== undefined && version > layout) return 'newer-version';
    // Throws if it is damaged or missing.
    const { database } = await openChecked(name);
    database.close();
    return version !== undefined && version < layout ? 'needs-migration' : 'not-damaged';
  } catch (error) {
    if (isDamage(error)) return 'damaged';
    throw error;
  }
}

async function salvage(name: string): Promise<Salvaged> {
  const database = await openExisting(name).catch(() => undefined);
  try {
    const { rows } = await readRows(database, 'installation');
    const [first] = rows as (Partial<Installation> | undefined)[];
    return {
      installationId: typeof first?.id === 'string' ? first.id : null,
      catalog: await readRows(database, 'catalog'),
      notes: await readRows(database, 'notes'),
      archived: await readRows(database, 'archived'),
      // The browser doesn't say whether it dropped anything.
      mayMissRecentChanges: true,
    };
  } finally {
    database?.close();
  }
}

/** Reads all rows at once or, if that fails, one by one to get around the unreadable ones. */
async function readRows(
  database: IDBDatabase | undefined,
  name: string,
): Promise<SalvagedRows> {
  const rows: unknown[] = [];
  let unreadable = 0;
  if (!database?.objectStoreNames.contains(name)) {
    return { rows, unreadable, complete: false };
  }
  // A failed read ends its transaction, so each one gets its own.
  const store = () => database.transaction(name).objectStore(name);
  try {
    return { rows: await done(store().getAll()), unreadable, complete: true };
  } catch {
    // Continues below.
  }
  let keys: IDBValidKey[];
  try {
    keys = await done(store().getAllKeys());
  } catch {
    return { rows, unreadable, complete: false };
  }
  for (const key of keys) {
    try {
      rows.push(await done(store().get(key)));
    } catch {
      unreadable += 1;
    }
  }
  return { rows, unreadable, complete: true };
}
