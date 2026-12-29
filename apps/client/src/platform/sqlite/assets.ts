import {
  isValidAssetId,
  prepareAssetPut,
  sha256Hex,
  type AssetDeleteResult,
  type AssetId,
  type AssetMetadata,
  type AssetPort,
  type AssetPutInput,
  type AssetPutResult,
  type AssetReadResult,
  type AssetStatResult,
} from '@sable/core';
import { invoke } from '@tauri-apps/api/core';

// These match the Rust types in apps/desktop/src-tauri/src/storage/assets.rs.
type RawPutResult =
  | { status: 'saved'; deduplicated: boolean }
  | { status: 'invalid'; reason: string }
  | { status: 'storage-full' };

type RawReadResult =
  | {
      status: 'found';
      id: string;
      bytes: number[];
      byteLength: number;
      mimeType: string;
      createdAt: string;
    }
  | { status: 'missing' }
  | { status: 'corrupt'; reason: string }
  | { status: 'invalid'; reason: string };

type RawStatResult =
  | { status: 'found'; metadata: AssetMetadata }
  | { status: 'missing' }
  | { status: 'corrupt'; reason: string }
  | { status: 'invalid'; reason: string };

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export type SqliteAssetStoreOptions = {
  invokeFn?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  now?: () => string;
};

/**
 * Opens a campaign's desktop filesystem-backed `AssetPort` (owned by Rust per ADR 0003).
 * SQLite schemas remain untouched.
 */
export function openSqliteAssetStore(
  campaignId: string,
  options: SqliteAssetStoreOptions = {},
): AssetPort {
  if (!UUID.test(campaignId)) {
    throw new Error('The campaign ID must be a lowercase UUID.');
  }
  const call =
    options.invokeFn ??
    (<T>(command: string, args?: Record<string, unknown>) => invoke<T>(command, args));
  const now = options.now ?? (() => new Date().toISOString());
  let closed = false;

  const ensureOpen = () => {
    if (closed) throw new Error('The asset store is closed.');
  };

  return {
    campaignId,

    async put(input: AssetPutInput): Promise<AssetPutResult> {
      ensureOpen();
      const prepared = prepareAssetPut(input);
      if (!prepared.ok) {
        return { status: 'invalid', reason: prepared.reason };
      }
      const res = await call<RawPutResult>('put_campaign_asset', {
        campaign: campaignId,
        id: prepared.id,
        bytes: Array.from(prepared.bytes),
        mimeType: prepared.mimeType,
        createdAt: input.createdAt ?? now(),
      });
      if (res.status === 'saved') {
        return {
          status: 'saved',
          id: prepared.id,
          byteLength: prepared.byteLength,
          deduplicated: res.deduplicated,
        };
      }
      return res;
    },

    async get(id: AssetId): Promise<AssetReadResult> {
      ensureOpen();
      if (!isValidAssetId(id)) {
        return { status: 'invalid', reason: 'Invalid asset ID.' };
      }
      const res = await call<RawReadResult>('get_campaign_asset', {
        campaign: campaignId,
        id,
      });
      if (res.status !== 'found') return res;
      const bytes = Uint8Array.from(res.bytes);
      if (sha256Hex(bytes) !== id) {
        return {
          status: 'corrupt',
          reason: `Asset "${id}" failed SHA-256 verification.`,
        };
      }
      return {
        status: 'found',
        id: res.id,
        bytes,
        mimeType: res.mimeType,
        byteLength: res.byteLength,
        createdAt: res.createdAt,
      };
    },

    async has(id: AssetId): Promise<boolean> {
      ensureOpen();
      if (!isValidAssetId(id)) return false;
      return call<boolean>('has_campaign_asset', { campaign: campaignId, id });
    },

    async stat(id: AssetId): Promise<AssetStatResult> {
      ensureOpen();
      if (!isValidAssetId(id)) {
        return { status: 'invalid', reason: 'Invalid asset ID.' };
      }
      return call<RawStatResult>('stat_campaign_asset', {
        campaign: campaignId,
        id,
      });
    },

    async list(): Promise<AssetMetadata[]> {
      ensureOpen();
      return call<AssetMetadata[]>('list_campaign_assets', { campaign: campaignId });
    },

    async delete(id: AssetId): Promise<AssetDeleteResult> {
      ensureOpen();
      if (!isValidAssetId(id)) {
        return { status: 'invalid', reason: 'Invalid asset ID.' };
      }
      return call<AssetDeleteResult>('delete_campaign_asset', {
        campaign: campaignId,
        id,
      });
    },

    close(): Promise<void> {
      closed = true;
      return Promise.resolve();
    },
  };
}
