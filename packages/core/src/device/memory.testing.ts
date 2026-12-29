import { MemoryStore } from '../storage/memory';
import type { StoredRecord } from '../storage/records';
import type { CatalogWorld } from './catalog-suite';
import { inspectRecords, type CampaignFinder } from './inspection';
import type {
  ArchivedCampaign,
  CatalogEntry,
  DeviceNote,
  DevicePort,
  LockedEntry,
} from './port';

/** The simplest things that keep the contracts, to check the shared tests themselves. */
export type MemoryDevice = {
  id: string;
  last: number;
  entries: Map<string, CatalogEntry>;
  notes: Map<string, DeviceNote>;
  archived: Map<string, ArchivedCampaign>;
  /** Who waits for each held lock. */
  locks: Map<string, (() => void)[]>;
};

export function memoryDevice(number: number): MemoryDevice {
  const id = `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
  return {
    id,
    last: 0,
    entries: new Map(),
    notes: new Map(),
    archived: new Map(),
    locks: new Map(),
  };
}

export function openMemoryDevice(saved: MemoryDevice): DevicePort {
  let open = true;
  // Asynchronous like the others, so that calls can interleave.
  const run = async <T>(action: () => T): Promise<T> => {
    await Promise.resolve();
    if (!open) throw new Error('closed');
    return action();
  };
  return {
    installationId: saved.id,
    takeNumber: () => run(() => (saved.last += 1)),
    entries: () => run(() => [...saved.entries.values()]),
    markForCheck: (campaignIds) =>
      run(() => {
        for (const [campaignId, entry] of saved.entries) {
          if (entry.state !== 'ready') continue;
          saved.entries.set(campaignId, { ...entry, state: 'check' });
        }
        for (const campaignId of campaignIds) {
          if (saved.entries.has(campaignId)) continue;
          saved.entries.set(campaignId, { campaignId, state: 'check' });
        }
      }),
    async lockEntry(campaignId, waitMs) {
      const waiting = saved.locks.get(campaignId);
      if (waiting && waitMs === 0) return undefined;
      // Whoever releases it hands it over, so it is never free in between.
      if (waiting) await new Promise<void>((resolve) => waiting.push(resolve));
      else saved.locks.set(campaignId, []);
      return lockedEntry(saved, campaignId, run);
    },
    close: () => {
      open = false;
      return Promise.resolve();
    },
    notes: () =>
      run(() =>
        [...saved.notes.values()]
          .map((note) => ({ ...note }))
          .sort((a, b) => a.campaignId.localeCompare(b.campaignId)),
      ),
    saveNote: (note) =>
      run(() => {
        if (!note.campaignId) throw new Error('A campaign ID is required.');
        saved.notes.set(note.campaignId, {
          campaignId: note.campaignId,
          memberId: note.memberId,
          lastOpened: note.lastOpened,
        });
      }),
    archived: () =>
      run(() =>
        [...saved.archived.values()]
          .map((row) => ({ ...row }))
          .sort(
            (a, b) =>
              a.campaignId.localeCompare(b.campaignId) ||
              a.memberId.localeCompare(b.memberId),
          ),
      ),
    setArchived: (campaignId, isArchived, at, memberId = '') =>
      run(() => {
        if (!campaignId) throw new Error('A campaign ID is required.');
        const key = JSON.stringify([campaignId, memberId]);
        if (isArchived) {
          if (!at) throw new Error('An archive timestamp is required.');
          saved.archived.set(key, { campaignId, memberId, archivedAt: at });
        } else {
          saved.archived.delete(key);
        }
      }),
  };
}

function lockedEntry(
  { entries, locks }: MemoryDevice,
  campaignId: string,
  run: <T>(action: () => T) => Promise<T>,
): LockedEntry {
  let held = true;
  const whileHeld = <T>(action: () => T) =>
    run(() => {
      if (!held) throw new Error('released');
      return action();
    });
  return {
    read: () => whileHeld(() => entries.get(campaignId)),
    save: (entry) =>
      whileHeld(() => {
        entries.set(campaignId, { campaignId, ...entry });
      }),
    remove: () =>
      whileHeld(() => {
        entries.delete(campaignId);
      }),
    release: () =>
      whileHeld(() => {
        held = false;
        const next = locks.get(campaignId)?.shift();
        if (next) next();
        else locks.delete(campaignId);
      }),
  };
}

export function memoryWorld(): CatalogWorld {
  const stores = new Map<string, MemoryStore>();
  let ids = 0;
  const campaigns: CampaignFinder = {
    find: () => Promise.resolve({ campaignIds: [...stores.keys()], otherFolders: [] }),
    async inspect(campaignId) {
      const store = stores.get(campaignId);
      if (!store) return { status: 'missing' };
      const records: StoredRecord[] = await store.query({ by: 'all' });
      return inspectRecords(campaignId, records, records.length === 0);
    },
  };
  return {
    device: openMemoryDevice(memoryDevice(0)),
    campaigns,
    newId: () => {
      ids += 1;
      return `campaign-${String(ids)}`;
    },
    openStore: (campaignId) => {
      const store = stores.get(campaignId) ?? new MemoryStore(campaignId);
      stores.set(campaignId, store);
      return Promise.resolve({ store, close: () => Promise.resolve() });
    },
  };
}
