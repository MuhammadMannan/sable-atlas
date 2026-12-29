import { isTauri } from '@tauri-apps/api/core';
import type { OpenedDevice, StoragePort, AssetPort, CampaignFinder } from '@sable/core';
import { openIndexedDbAssetStore } from './indexeddb/assets';
import { openIndexedDbDevice } from './indexeddb/device';
import { indexedDbCampaigns } from './indexeddb/finder';
import { openIndexedDbStore } from './indexeddb/store';
import { openSqliteAssetStore } from './sqlite/assets';
import { openSqliteDevice } from './sqlite/device';
import { sqliteCampaigns } from './sqlite/finder';
import { openSqliteStore } from './sqlite/store';

export type OpenedCampaignStore =
  | { status: 'open'; store: StoragePort; close(): Promise<void> }
  | { status: 'unavailable'; reason: string };

export type PlatformRuntimePorts = {
  readonly kind: 'desktop' | 'web';
  readonly device: Extract<OpenedDevice, { status: 'open' }>['device'];
  readonly campaigns: CampaignFinder;
  openStore(campaignId: string): Promise<OpenedCampaignStore>;
  openAssets(campaignId: string): Promise<AssetPort>;
};

export type OpenPlatformRuntimePortsResult =
  | { status: 'open'; ports: PlatformRuntimePorts }
  | Exclude<OpenedDevice, { status: 'open' }>;

/**
 * Opens platform storage adapters for the trusted client runtime layer.
 *
 * Only trusted runtime setup may call this. Ordinary UI components must receive the
 * restricted `ClientRuntime` / `CampaignSessionHandle` interfaces instead.
 */
export async function openPlatformRuntimePorts(): Promise<OpenPlatformRuntimePortsResult> {
  if (isTauri()) {
    const opened = await openSqliteDevice();
    if (opened.status !== 'open') return opened;
    return {
      status: 'open',
      ports: {
        kind: 'desktop',
        device: opened.device,
        campaigns: sqliteCampaigns,
        async openStore(campaignId: string): Promise<OpenedCampaignStore> {
          const store = await openSqliteStore(campaignId);
          if (store.status !== 'open') {
            return { status: 'unavailable', reason: store.status };
          }
          return {
            status: 'open',
            store: store.store,
            close: () => store.store.close(),
          };
        },
        openAssets: (campaignId: string) =>
          Promise.resolve(openSqliteAssetStore(campaignId)),
      },
    };
  }

  const opened = await openIndexedDbDevice();
  if (opened.status !== 'open') return opened;
  return {
    status: 'open',
    ports: {
      kind: 'web',
      device: opened.device,
      campaigns: indexedDbCampaigns,
      async openStore(campaignId: string): Promise<OpenedCampaignStore> {
        const store = await openIndexedDbStore(campaignId);
        if (store.status !== 'open') {
          return { status: 'unavailable', reason: store.status };
        }
        return {
          status: 'open',
          store: store.store,
          close: () => {
            store.store.close();
            return Promise.resolve();
          },
        };
      },
      openAssets: async (campaignId: string) => {
        const openedAssets = await openIndexedDbAssetStore(campaignId);
        if (openedAssets.status !== 'open') {
          throw new Error(`Unable to open asset store: ${openedAssets.status}.`);
        }
        return openedAssets.store;
      },
    },
  };
}
