/**
 * Campaign-scoped content-addressed binary asset port (ADR 0003).
 *
 * Pure TypeScript, zero external dependencies, DOM-free (`Uint8Array` only).
 * Platform adapters store bytes in IndexedDB (browser) or per-campaign folders (desktop).
 * Authorization is enforced by the trusted runtime layer above this port: never pass a
 * raw `AssetPort` directly to untrusted UI components or remote clients.
 */

import type { ArchiveAssetStore } from '../archive/archive';
import { sha256Hex } from '../archive/crypto';
import { validateAssetFile } from '../domain/assets';

/** Lowercase 64-character SHA-256 hex digest. */
export type AssetId = string;

const ASSET_ID_PATTERN = /^[0-9a-f]{64}$/;

export function isValidAssetId(id: string): boolean {
  return ASSET_ID_PATTERN.test(id);
}

export type AssetMetadata = {
  id: AssetId;
  byteLength: number;
  mimeType: string;
  createdAt: string;
};

export type AssetPutInput = {
  bytes: Uint8Array;
  mimeType: string;
  createdAt?: string;
};

export type AssetPutResult =
  | { status: 'saved'; id: AssetId; byteLength: number; deduplicated: boolean }
  | { status: 'invalid'; reason: string }
  | { status: 'storage-full' };

export type AssetReadResult =
  | {
      status: 'found';
      id: AssetId;
      bytes: Uint8Array;
      mimeType: string;
      byteLength: number;
      createdAt: string;
    }
  | { status: 'missing' }
  | { status: 'corrupt'; reason: string }
  | { status: 'invalid'; reason: string };

export type AssetStatResult =
  | { status: 'found'; metadata: AssetMetadata }
  | { status: 'missing' }
  | { status: 'corrupt'; reason: string }
  | { status: 'invalid'; reason: string };

export type AssetDeleteResult =
  { status: 'deleted' } | { status: 'missing' } | { status: 'invalid'; reason: string };

/**
 * Campaign-scoped binary asset storage contract (ADR 0003).
 *
 * Expected failures (invalid input/ID, missing, corrupt, storage-full) are returned as
 * discriminated values. Rejected promises indicate unexpected I/O errors or a closed port.
 */
export interface AssetPort {
  readonly campaignId: string;
  put(input: AssetPutInput): Promise<AssetPutResult>;
  get(id: AssetId): Promise<AssetReadResult>;
  has(id: AssetId): Promise<boolean>;
  stat(id: AssetId): Promise<AssetStatResult>;
  list(): Promise<AssetMetadata[]>;
  delete(id: AssetId): Promise<AssetDeleteResult>;
  close(): Promise<void>;
}

/** Validates input bytes/MIME and computes the content-addressed SHA-256 `AssetId`. */
export function prepareAssetPut(input: AssetPutInput):
  | {
      ok: true;
      id: AssetId;
      bytes: Uint8Array;
      mimeType: string;
      byteLength: number;
    }
  | { ok: false; reason: string } {
  const mimeType = input.mimeType.trim().toLowerCase();
  const validationError = validateAssetFile(mimeType, input.bytes.byteLength);
  if (validationError !== null) {
    return { ok: false, reason: validationError };
  }
  const bytes = input.bytes.slice();
  const id = sha256Hex(bytes);
  return { ok: true, id, bytes, mimeType, byteLength: bytes.byteLength };
}

type StoredAssetEntry = {
  metadata: AssetMetadata;
  bytes: Uint8Array;
};

export type MemoryAssetStoreOptions = {
  maxTotalBytes?: number;
  now?: () => string;
};

/** In-memory `AssetPort` implementation for core logic tests and contract testing. */
export class MemoryAssetStore implements AssetPort {
  readonly campaignId: string;
  private readonly entries = new Map<AssetId, StoredAssetEntry>();
  private readonly maxTotalBytes: number;
  private readonly now: () => string;
  private totalBytes = 0;
  private closed = false;

  constructor(campaignId: string, options: MemoryAssetStoreOptions = {}) {
    this.campaignId = campaignId;
    this.maxTotalBytes = options.maxTotalBytes ?? Number.POSITIVE_INFINITY;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  put(input: AssetPutInput): Promise<AssetPutResult> {
    if (this.closed) {
      return Promise.reject(new Error('The asset store is closed.'));
    }
    const prepared = prepareAssetPut(input);
    if (!prepared.ok) {
      return Promise.resolve({ status: 'invalid', reason: prepared.reason });
    }
    if (this.entries.has(prepared.id)) {
      return Promise.resolve({
        status: 'saved',
        id: prepared.id,
        byteLength: prepared.byteLength,
        deduplicated: true,
      });
    }
    if (this.totalBytes + prepared.byteLength > this.maxTotalBytes) {
      return Promise.resolve({ status: 'storage-full' });
    }
    this.entries.set(prepared.id, {
      metadata: {
        id: prepared.id,
        byteLength: prepared.byteLength,
        mimeType: prepared.mimeType,
        createdAt: input.createdAt ?? this.now(),
      },
      bytes: prepared.bytes,
    });
    this.totalBytes += prepared.byteLength;
    return Promise.resolve({
      status: 'saved',
      id: prepared.id,
      byteLength: prepared.byteLength,
      deduplicated: false,
    });
  }

  get(id: AssetId): Promise<AssetReadResult> {
    if (this.closed) {
      return Promise.reject(new Error('The asset store is closed.'));
    }
    if (!isValidAssetId(id)) {
      return Promise.resolve({ status: 'invalid', reason: 'Invalid asset ID.' });
    }
    const entry = this.entries.get(id);
    if (!entry) return Promise.resolve({ status: 'missing' });
    const actualHash = sha256Hex(entry.bytes);
    if (actualHash !== id) {
      return Promise.resolve({
        status: 'corrupt',
        reason: `Asset "${id}" failed SHA-256 verification.`,
      });
    }
    return Promise.resolve({
      status: 'found',
      id: entry.metadata.id,
      bytes: entry.bytes.slice(),
      mimeType: entry.metadata.mimeType,
      byteLength: entry.metadata.byteLength,
      createdAt: entry.metadata.createdAt,
    });
  }

  has(id: AssetId): Promise<boolean> {
    if (this.closed) {
      return Promise.reject(new Error('The asset store is closed.'));
    }
    if (!isValidAssetId(id)) return Promise.resolve(false);
    return Promise.resolve(this.entries.has(id));
  }

  stat(id: AssetId): Promise<AssetStatResult> {
    if (this.closed) {
      return Promise.reject(new Error('The asset store is closed.'));
    }
    if (!isValidAssetId(id)) {
      return Promise.resolve({ status: 'invalid', reason: 'Invalid asset ID.' });
    }
    const entry = this.entries.get(id);
    if (!entry) return Promise.resolve({ status: 'missing' });
    return Promise.resolve({ status: 'found', metadata: { ...entry.metadata } });
  }

  list(): Promise<AssetMetadata[]> {
    if (this.closed) {
      return Promise.reject(new Error('The asset store is closed.'));
    }
    return Promise.resolve(
      [...this.entries.values()]
        .map((entry) => ({ ...entry.metadata }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
  }

  delete(id: AssetId): Promise<AssetDeleteResult> {
    if (this.closed) {
      return Promise.reject(new Error('The asset store is closed.'));
    }
    if (!isValidAssetId(id)) {
      return Promise.resolve({ status: 'invalid', reason: 'Invalid asset ID.' });
    }
    const entry = this.entries.get(id);
    if (!entry) return Promise.resolve({ status: 'missing' });
    this.entries.delete(id);
    this.totalBytes -= entry.metadata.byteLength;
    return Promise.resolve({ status: 'deleted' });
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }

  /** Test helper for simulating silent byte corruption on stored content. */
  corruptBytesForTest(id: AssetId, replacement: Uint8Array): void {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Cannot corrupt missing asset "${id}".`);
    entry.bytes = replacement.slice();
  }
}

/**
 * Adapts an `AssetPort` to the minimal `ArchiveAssetStore` interface used by `.sable`
 * export/import. Verifies that written bytes match their declared SHA-256 hash.
 */
export function toArchiveAssetStore(
  port: AssetPort,
  defaultMimeType = 'image/png',
): ArchiveAssetStore {
  return {
    async get(hash: string): Promise<Uint8Array | undefined> {
      const result = await port.get(hash);
      if (result.status === 'found') return result.bytes;
      if (result.status === 'corrupt') {
        throw new Error(result.reason);
      }
      return undefined;
    },
    async put(hash: string, bytes: Uint8Array): Promise<void> {
      if (!isValidAssetId(hash)) {
        throw new Error(`Invalid asset hash "${hash}".`);
      }
      if (sha256Hex(bytes) !== hash) {
        throw new Error(`Asset bytes do not match declared hash "${hash}".`);
      }
      const result = await port.put({ bytes, mimeType: defaultMimeType });
      if (result.status !== 'saved') {
        throw new Error(
          result.status === 'storage-full'
            ? 'Asset storage is full.'
            : `Asset write refused: ${result.reason}`,
        );
      }
    },
  };
}
