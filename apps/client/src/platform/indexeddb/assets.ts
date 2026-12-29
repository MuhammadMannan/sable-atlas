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
import {
  abort,
  asError,
  BLOCKED_AFTER_MS,
  completed,
  done,
  queueWrites,
} from './requests';

/**
 * Dedicated per-campaign asset database in the browser (ADR 0003).
 *
 * Kept strictly separate from `sable-campaign-*` and `sable-device-*` so neither database
 * bumps its layout version past 1. Note: layout version 1 does NOT make this database
 * migration-safe — binary-capable backup-before-migration and Firefox interrupted-upgrade
 * recovery are still required before any layout 2 release.
 */
export const ASSET_PREFIX = 'sable-assets-';
const STORE_NAME = 'assets';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type StoredAssetRow = {
  id: AssetId;
  bytes: Uint8Array;
  byteLength: number;
  mimeType: string;
  createdAt: string;
};

export type OpenedAssetStore =
  | { status: 'open'; store: AssetPort }
  | { status: 'newer-version' }
  | { status: 'blocked' }
  | { status: 'damaged'; reason: string };

export type IndexedDbAssetStoreOptions = {
  name?: string;
  now?: () => string;
  indexedDb?: IDBFactory;
  blockedAfterMs?: number;
};

function validateStoredAssetRow(
  expectedId: AssetId,
  row: unknown,
): { ok: true; row: StoredAssetRow } | { ok: false; reason: string } {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) {
    return { ok: false, reason: `Stored asset "${expectedId}" row is malformed.` };
  }
  const fields = row as Record<string, unknown>;
  if (fields['id'] !== expectedId) {
    return { ok: false, reason: `Stored asset "${expectedId}" has mismatched ID.` };
  }
  const mimeType = fields['mimeType'];
  const createdAt = fields['createdAt'];
  const byteLength = fields['byteLength'];
  const rawBytes = fields['bytes'];
  if (typeof mimeType !== 'string' || mimeType.trim().length === 0) {
    return { ok: false, reason: `Stored asset "${expectedId}" has invalid MIME type.` };
  }
  if (typeof createdAt !== 'string' || createdAt.trim().length === 0) {
    return { ok: false, reason: `Stored asset "${expectedId}" has invalid timestamp.` };
  }
  if (
    typeof byteLength !== 'number' ||
    !Number.isSafeInteger(byteLength) ||
    byteLength <= 0
  ) {
    return { ok: false, reason: `Stored asset "${expectedId}" has invalid byteLength.` };
  }
  let bytes: Uint8Array;
  if (rawBytes instanceof Uint8Array) {
    bytes = rawBytes.slice();
  } else if (ArrayBuffer.isView(rawBytes)) {
    bytes = new Uint8Array(
      rawBytes.buffer,
      rawBytes.byteOffset,
      rawBytes.byteLength,
    ).slice();
  } else {
    return {
      ok: false,
      reason: `Stored asset "${expectedId}" payload is not a Uint8Array.`,
    };
  }
  if (bytes.byteLength !== byteLength) {
    return {
      ok: false,
      reason: `Stored asset "${expectedId}" byteLength does not match payload length.`,
    };
  }
  return {
    ok: true,
    row: {
      id: expectedId,
      bytes,
      byteLength,
      mimeType,
      createdAt,
    },
  };
}

/**
 * Opens a campaign's dedicated layout-1 IndexedDB asset store safely.
 * Handles `VersionError`, blocked opens (`BLOCKED_AFTER_MS`), missing object stores,
 * and external `onversionchange` closes cleanly.
 */
export function openIndexedDbAssetStore(
  campaignId: string,
  options: IndexedDbAssetStoreOptions = {},
): Promise<OpenedAssetStore> {
  if (!UUID.test(campaignId)) {
    return Promise.reject(new Error('The campaign ID must be a lowercase UUID.'));
  }
  const factory = options.indexedDb ?? indexedDB;
  const dbName = options.name ?? `${ASSET_PREFIX}${campaignId}`;
  const blockedAfterMs = options.blockedAfterMs ?? BLOCKED_AFTER_MS;

  return new Promise<OpenedAssetStore>((resolve, reject) => {
    const request = factory.open(dbName, 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abandoned = false;

    request.onupgradeneeded = () => {
      if (abandoned) {
        request.transaction?.abort();
        return;
      }
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };

    request.onblocked = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        abandoned = true;
        resolve({ status: 'blocked' });
      }, blockedAfterMs);
    };

    request.onsuccess = () => {
      clearTimeout(timer);
      const database = request.result;
      if (abandoned) {
        database.close();
        return;
      }
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.close();
        resolve({
          status: 'damaged',
          reason: `The "${STORE_NAME}" object store is missing in "${dbName}".`,
        });
        return;
      }
      const store = new IndexedDbAssetStore(
        campaignId,
        database,
        options.now ?? (() => new Date().toISOString()),
      );
      database.onversionchange = () => {
        store.handleExternalClose();
      };
      resolve({ status: 'open', store });
    };

    request.onerror = () => {
      clearTimeout(timer);
      if (abandoned) return;
      if (request.error?.name === 'VersionError') {
        resolve({ status: 'newer-version' });
      } else {
        reject(asError(request.error));
      }
    };
  });
}

class IndexedDbAssetStore implements AssetPort {
  private closed = false;

  constructor(
    readonly campaignId: string,
    private readonly database: IDBDatabase,
    private readonly now: () => string,
  ) {}

  handleExternalClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }

  private closedError(): Error {
    return new Error('The asset store is closed.');
  }

  async put(input: AssetPutInput): Promise<AssetPutResult> {
    if (this.closed) throw this.closedError();
    const prepared = prepareAssetPut(input);
    if (!prepared.ok) {
      return { status: 'invalid', reason: prepared.reason };
    }
    const transaction = this.database.transaction(STORE_NAME, 'readwrite', {
      durability: 'strict',
    });
    const end = completed(transaction);
    let deduplicated = false;
    try {
      const store = transaction.objectStore(STORE_NAME);
      const existingRaw: unknown = await done(store.get(prepared.id));
      const existing =
        existingRaw !== undefined
          ? validateStoredAssetRow(prepared.id, existingRaw)
          : undefined;
      if (existing?.ok && sha256Hex(existing.row.bytes) === prepared.id) {
        deduplicated = true;
      } else {
        const row: StoredAssetRow = {
          id: prepared.id,
          bytes: prepared.bytes,
          byteLength: prepared.byteLength,
          mimeType: prepared.mimeType,
          createdAt: input.createdAt ?? this.now(),
        };
        await queueWrites(transaction, () => {
          store.put(row);
        });
      }
      await end;
    } catch (error) {
      abort(transaction);
      const ending = await end.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      if (isFull(error) || isFull(ending)) return { status: 'storage-full' };
      throw error;
    }
    return {
      status: 'saved',
      id: prepared.id,
      byteLength: prepared.byteLength,
      deduplicated,
    };
  }

  async get(id: AssetId): Promise<AssetReadResult> {
    if (this.closed) throw this.closedError();
    if (!isValidAssetId(id)) {
      return { status: 'invalid', reason: 'Invalid asset ID.' };
    }
    const store = this.database.transaction(STORE_NAME).objectStore(STORE_NAME);
    const raw: unknown = await done(store.get(id));
    if (raw === undefined) return { status: 'missing' };
    const validated = validateStoredAssetRow(id, raw);
    if (!validated.ok) {
      return { status: 'corrupt', reason: validated.reason };
    }
    if (sha256Hex(validated.row.bytes) !== id) {
      return {
        status: 'corrupt',
        reason: `Asset "${id}" failed SHA-256 verification.`,
      };
    }
    return {
      status: 'found',
      id: validated.row.id,
      bytes: validated.row.bytes,
      mimeType: validated.row.mimeType,
      byteLength: validated.row.byteLength,
      createdAt: validated.row.createdAt,
    };
  }

  async has(id: AssetId): Promise<boolean> {
    if (this.closed) throw this.closedError();
    if (!isValidAssetId(id)) return false;
    const store = this.database.transaction(STORE_NAME).objectStore(STORE_NAME);
    const key = await done<IDBValidKey | undefined>(store.getKey(id));
    return key !== undefined;
  }

  async stat(id: AssetId): Promise<AssetStatResult> {
    if (this.closed) throw this.closedError();
    if (!isValidAssetId(id)) {
      return { status: 'invalid', reason: 'Invalid asset ID.' };
    }
    const store = this.database.transaction(STORE_NAME).objectStore(STORE_NAME);
    const raw: unknown = await done(store.get(id));
    if (raw === undefined) return { status: 'missing' };
    const validated = validateStoredAssetRow(id, raw);
    if (!validated.ok) {
      return { status: 'corrupt', reason: validated.reason };
    }
    return {
      status: 'found',
      metadata: {
        id: validated.row.id,
        byteLength: validated.row.byteLength,
        mimeType: validated.row.mimeType,
        createdAt: validated.row.createdAt,
      },
    };
  }

  async list(): Promise<AssetMetadata[]> {
    if (this.closed) throw this.closedError();
    const store = this.database.transaction(STORE_NAME).objectStore(STORE_NAME);
    const rows = (await done(store.getAll())) as unknown[];
    const valid: AssetMetadata[] = [];
    for (const raw of rows) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      const candidateId = (raw as Record<string, unknown>)['id'];
      if (typeof candidateId !== 'string' || !isValidAssetId(candidateId)) continue;
      const validated = validateStoredAssetRow(candidateId, raw);
      if (!validated.ok) continue;
      valid.push({
        id: validated.row.id,
        byteLength: validated.row.byteLength,
        mimeType: validated.row.mimeType,
        createdAt: validated.row.createdAt,
      });
    }
    return valid.sort((a, b) => a.id.localeCompare(b.id));
  }

  async delete(id: AssetId): Promise<AssetDeleteResult> {
    if (this.closed) throw this.closedError();
    if (!isValidAssetId(id)) {
      return { status: 'invalid', reason: 'Invalid asset ID.' };
    }
    const transaction = this.database.transaction(STORE_NAME, 'readwrite', {
      durability: 'strict',
    });
    const end = completed(transaction);
    let existed = false;
    try {
      const store = transaction.objectStore(STORE_NAME);
      const existing = await done<IDBValidKey | undefined>(store.getKey(id));
      if (existing !== undefined) {
        existed = true;
        await queueWrites(transaction, () => {
          store.delete(id);
        });
      }
      await end;
    } catch (error) {
      abort(transaction);
      await end.catch(() => undefined);
      throw error;
    }
    return existed ? { status: 'deleted' } : { status: 'missing' };
  }

  close(): Promise<void> {
    this.handleExternalClose();
    return Promise.resolve();
  }
}

function isFull(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'QuotaExceededError';
}
