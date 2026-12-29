import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../archive/crypto';
import { MemoryAssetStore, toArchiveAssetStore } from './assets';
import { assetTests } from './assets-suite';

const C1 = '11111111-1111-4111-8111-111111111111';
const SAMPLE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 10, 20, 30]);
const OTHER = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 40, 50, 60]);

describe('The shared AssetPort contract, in memory', () => {
  it.each(assetTests)('$name', async (test) => {
    const stores = new Map<string, MemoryAssetStore>();
    await test.run((campaignId) => {
      const existing = stores.get(campaignId);
      if (existing) return Promise.resolve(existing);
      const created = new MemoryAssetStore(campaignId);
      stores.set(campaignId, created);
      return Promise.resolve(created);
    });
  });
});

describe('MemoryAssetStore edge cases', () => {
  it('detects silent byte corruption via SHA-256 verification', async () => {
    const store = new MemoryAssetStore(C1);
    const saved = await store.put({ bytes: SAMPLE, mimeType: 'image/png' });
    expect(saved.status).toBe('saved');
    if (saved.status !== 'saved') return;

    store.corruptBytesForTest(saved.id, OTHER);
    const read = await store.get(saved.id);
    expect(read.status).toBe('corrupt');
  });

  it('reports storage-full without corrupting existing assets', async () => {
    const store = new MemoryAssetStore(C1, { maxTotalBytes: SAMPLE.byteLength });
    const first = await store.put({ bytes: SAMPLE, mimeType: 'image/png' });
    expect(first.status).toBe('saved');
    // Deduplicating an already-stored asset does not consume extra quota.
    const dup = await store.put({ bytes: SAMPLE, mimeType: 'image/png' });
    expect(dup).toMatchObject({ status: 'saved', deduplicated: true });

    const overflow = await store.put({ bytes: OTHER, mimeType: 'image/png' });
    expect(overflow).toEqual({ status: 'storage-full' });
    if (first.status === 'saved') {
      expect((await store.get(first.id)).status).toBe('found');
    }
  });

  it('bridges to ArchiveAssetStore and rejects hash mismatches', async () => {
    const port = new MemoryAssetStore(C1);
    const archiveStore = toArchiveAssetStore(port, 'image/png');
    const hash = sha256Hex(SAMPLE);
    await archiveStore.put(hash, SAMPLE);
    expect([...((await archiveStore.get(hash)) ?? [])]).toEqual([...SAMPLE]);
    await expect(archiveStore.put(sha256Hex(OTHER), SAMPLE)).rejects.toThrow(
      /do not match/i,
    );
    await expect(archiveStore.put('../bad', SAMPLE)).rejects.toThrow(/Invalid asset/i);
  });
});
