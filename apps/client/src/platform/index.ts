import type { PlatformPort } from '@sable/core';
import { isTauri } from '@tauri-apps/api/core';
import { desktopPlatform } from './desktop';
import { webPlatform } from './web';

export const platform: PlatformPort = isTauri() ? desktopPlatform : webPlatform;
export { saveSpikeReport } from './desktop';
export { openPlatformRuntimePorts } from './runtime-ports';
export type {
  OpenedCampaignStore,
  OpenPlatformRuntimePortsResult,
  PlatformRuntimePorts,
} from './runtime-ports';
