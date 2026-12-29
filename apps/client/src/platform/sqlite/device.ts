import type {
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

const open = (proposedId: string) => invoke<Opened>('open_device', { proposedId });

/**
 * Opens this installation's device database, which Rust owns (ADR 0014). The first copy of
 * the app to create it decides the ID. Every later one gets that same ID.
 */
export async function openSqliteDevice({
  openDevice = open,
} = {}): Promise<OpenedDevice> {
  const { status, installationId, created } = await openDevice(crypto.randomUUID());
  if (status !== 'open') return { status };
  if (installationId === null) throw new Error('The device database has no ID.');
  const device: DevicePort = {
    installationId,
    takeNumber: () => invoke<number>('take_change_number'),
    entries: () => invoke<CatalogEntry[]>('catalog_entries'),
    markForCheck: (campaigns) => invoke('mark_catalog', { campaigns }),
    lockEntry,
    close: () => invoke('close_device'),
  };
  return { status, device, created };
}

const LOCK_RETRY_MS = 20;

async function lockEntry(
  campaign: string,
  waitMs: number,
): Promise<LockedEntry | undefined> {
  const deadline = performance.now() + waitMs;
  // Waits here and not in Rust, where it could keep others from finishing.
  let token = await invoke<number | null>('lock_entry', { campaign });
  while (token === null) {
    if (performance.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    token = await invoke<number | null>('lock_entry', { campaign });
  }
  // Rust refuses each of these once the lock is released.
  return {
    read: async () =>
      (await invoke<CatalogEntry | null>('read_entry', { token })) ?? undefined,
    save: ({ state, details }) =>
      invoke('save_entry', { token, entry: { state, details } }),
    remove: () => invoke('remove_entry', { token }),
    readNote: async () =>
      (await invoke<DeviceNote | null>('read_note', { token })) ?? undefined,
    saveNote: ({ memberId, lastOpened }) =>
      invoke('save_note', { token, note: { memberId, lastOpened } }),
    release: () => invoke('unlock_entry', { token }),
  };
}
