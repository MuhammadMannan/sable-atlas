import type { DeviceRecovery, RecoveryRefused, Salvaged } from '@sable/core';
import { invoke } from '@tauri-apps/api/core';

// These match the Rust types in apps/desktop/src-tauri/src/storage.
type Begun =
  | { status: RecoveryRefused['status']; salvaged: null }
  | { status: 'ready'; salvaged: Salvaged };

/** Recovers this installation's device database. Rust holds the locks and all the files. */
export const sqliteRecovery: DeviceRecovery = {
  async begin() {
    const begun = await invoke<Begun>('begin_recovery');
    if (begun.status !== 'ready') return { status: begun.status };
    return {
      status: 'ready',
      session: {
        salvaged: begun.salvaged,
        async finish(contents) {
          const proposedId = crypto.randomUUID();
          await invoke('finish_recovery', { proposedId, contents });
          return proposedId;
        },
        end: () => invoke('end_recovery'),
      },
    };
  },
};
