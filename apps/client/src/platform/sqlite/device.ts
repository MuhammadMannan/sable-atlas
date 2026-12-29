import type {
  ArchivedCampaign,
  CatalogEntry,
  DeviceNote,
  DevicePort,
  LockedEntry,
  OpenedDevice,
} from '@sable/core';
import { invoke } from '@tauri-apps/api/core';

// This matches the Rust type in apps/desktop/src-tauri/src/storage/commands.rs.
type Opened = {
  status: OpenedDevice['status'];
  installationId: string | null;
  created: boolean;
};

type InvokeFn = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export type OpenSqliteDeviceOptions = {
  openDevice?: (proposedId: string) => Promise<Opened>;
  invokeFn?: InvokeFn;
};

const defaultInvoke: InvokeFn = (command, args) => invoke(command, args);
const defaultOpen = (proposedId: string) => invoke<Opened>('open_device', { proposedId });

type TokenState = {
  state: 'held' | 'releasing' | 'released';
  inFlightRelease: Promise<void> | undefined;
};

/**
 * Counts open `SqliteDevice` handles per underlying `invokeFn` so closing one independent
 * handle does not invoke `close_device` while another handle is still active.
 */
const activeDevices = new WeakMap<InvokeFn, number>();

/**
 * Opens this installation's device database, which Rust owns (ADR 0014). The first copy of
 * the app to create it decides the ID. Every later one gets that same ID.
 */
export async function openSqliteDevice({
  openDevice = defaultOpen,
  invokeFn = defaultInvoke,
}: OpenSqliteDeviceOptions = {}): Promise<OpenedDevice> {
  const { status, installationId, created } = await openDevice(crypto.randomUUID());
  if (status !== 'open') return { status };
  if (installationId === null) throw new Error('The device database has no ID.');

  activeDevices.set(invokeFn, (activeDevices.get(invokeFn) ?? 0) + 1);
  const heldLocks = new Map<number, TokenState>();
  let closed = false;
  let closePromise: Promise<void> | undefined;
  const isClosed = () => closed;

  const ensureOpen = () => {
    if (isClosed()) return Promise.reject(new Error('The device database is closed.'));
    return undefined;
  };

  const unlockToken = (token: number, entryState: TokenState): Promise<void> => {
    if (entryState.state === 'released') return Promise.resolve();
    if (entryState.inFlightRelease) return entryState.inFlightRelease;
    entryState.state = 'releasing';
    const pending = invokeFn('unlock_entry', { token }).then(
      () => {
        entryState.state = 'released';
        entryState.inFlightRelease = undefined;
        heldLocks.delete(token);
      },
      (error: unknown) => {
        entryState.state = 'held';
        entryState.inFlightRelease = undefined;
        throw error;
      },
    );
    entryState.inFlightRelease = pending;
    return pending;
  };

  const lockEntry = async (
    campaign: string,
    waitMs: number,
  ): Promise<LockedEntry | undefined> => {
    if (isClosed()) throw new Error('The device database is closed.');
    const deadline = performance.now() + waitMs;
    // Waits here and not in Rust, where it could keep others from finishing.
    let token = await invokeFn<number | null>('lock_entry', { campaign });
    while (token === null) {
      if (isClosed()) throw new Error('The device database is closed.');
      if (performance.now() >= deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      token = await invokeFn<number | null>('lock_entry', { campaign });
    }
    if (isClosed()) {
      await invokeFn('unlock_entry', { token }).catch(() => undefined);
      throw new Error('The device database is closed.');
    }
    const entryState: TokenState = { state: 'held', inFlightRelease: undefined };
    heldLocks.set(token, entryState);
    const ensureEntryOpen = () => {
      if (isClosed()) return Promise.reject(new Error('The device database is closed.'));
      if (entryState.state !== 'held') {
        return Promise.reject(new Error("The campaign's update lock isn't held."));
      }
      return undefined;
    };
    // Rust refuses each of these once the lock is released.
    return {
      read: async () => {
        const refused = ensureEntryOpen();
        if (refused) return refused;
        return (
          (await invokeFn<CatalogEntry | null>('read_entry', { token })) ?? undefined
        );
      },
      save: ({ state, details }) =>
        ensureEntryOpen() ?? invokeFn('save_entry', { token, entry: { state, details } }),
      remove: () => ensureEntryOpen() ?? invokeFn('remove_entry', { token }),
      release() {
        if (isClosed()) {
          return Promise.reject(new Error('The device database is closed.'));
        }
        if (entryState.state === 'released') {
          return Promise.reject(new Error("The campaign's update lock isn't held."));
        }
        return unlockToken(token, entryState);
      },
    };
  };

  const device: DevicePort = {
    installationId,
    takeNumber: () => ensureOpen() ?? invokeFn<number>('take_change_number'),
    entries: () => ensureOpen() ?? invokeFn<CatalogEntry[]>('catalog_entries'),
    markForCheck: (campaigns) => ensureOpen() ?? invokeFn('mark_catalog', { campaigns }),
    lockEntry,
    notes: () => ensureOpen() ?? invokeFn<DeviceNote[]>('device_notes'),
    saveNote: (note) => ensureOpen() ?? invokeFn('save_device_note', { note }),
    archived: () => ensureOpen() ?? invokeFn<ArchivedCampaign[]>('archived_campaigns'),
    setArchived: (campaignId, archived, at, memberId = '') =>
      ensureOpen() ??
      invokeFn('set_campaign_archived', {
        campaign: campaignId,
        memberId,
        archived,
        at,
      }),
    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        const locks = [...heldLocks.entries()];
        await Promise.allSettled(
          locks.map(async ([token, entryState]) => {
            if (entryState.inFlightRelease) {
              await entryState.inFlightRelease.catch(() => undefined);
            }
            if (entryState.state === 'held') {
              await unlockToken(token, entryState).catch(() => undefined);
            }
          }),
        );
        heldLocks.clear();
        const remaining = (activeDevices.get(invokeFn) ?? 1) - 1;
        if (remaining <= 0) {
          activeDevices.delete(invokeFn);
          await invokeFn('close_device');
        } else {
          activeDevices.set(invokeFn, remaining);
        }
      })();
      return closePromise;
    },
  };
  return { status, device, created };
}

const LOCK_RETRY_MS = 20;
