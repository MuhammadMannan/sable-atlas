import type { DevicePort, OpenedDevice } from '@sable/core';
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
    close: () => invoke('close_device'),
  };
  return { status, device, created };
}
