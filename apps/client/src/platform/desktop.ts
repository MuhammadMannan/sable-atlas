import { parseDesktopInfo, type PlatformPort } from '@sable/core';
import { invoke, isTauri } from '@tauri-apps/api/core';

export const desktopPlatform: PlatformPort = {
  info: async () => parseDesktopInfo(await invoke('platform_info')),
};

/** Only the desktop binary built with the `spike` feature implements this command. */
export async function saveSpikeReport(report: unknown): Promise<void> {
  if (isTauri()) {
    await invoke('save_spike_report', { report: JSON.stringify(report, null, 2) });
  }
}
