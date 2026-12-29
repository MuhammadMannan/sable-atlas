import { describe, expect, it } from 'vitest';
import { createCampaign } from '../gateway/access';
import { createGateway } from '../gateway/gateway';
import { MemoryStore } from '../storage/memory';
import type { StoragePort } from '../storage/port';
import { matchesHistory } from '../storage/versions';
import {
  ARCHIVE_FORMAT_VERSION,
  commitStagedImport,
  exportGmFullArchive,
  exportPlayerReadOnlyArchive,
  stageSableImport,
  type ArchiveAssetStore,
  type ArchiveManifest,
} from './archive';
import { isSafeArchivePath, zipArchiveCodec } from './codec';
import { crc32, sha256Hex } from './crypto';
import { utf8Decode, utf8Encode } from './utf8';

function memoryAssets(): { store: ArchiveAssetStore; map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    store: {
      get: (hash) => Promise.resolve(map.get(hash)),
      put: (hash, bytes) => {
        map.set(hash, bytes);
        return Promise.resolve();
      },
    },
  };
}

let seq = 0;
const stamp = () => ({
  changeId: `arch-${String(++seq)}`,
  replicaId: 'here',
  seq,
  at: '2026-12-29T00:00:00.000Z',
});

async function seedCampaign() {
  const campaignId = '11111111-1111-4111-8111-111111111111';
  const dmId = '22222222-2222-4222-8222-222222222222';
  const playerId = '33333333-3333-4333-8333-333333333333';
  const townId = '44444444-4444-4444-8444-444444444444';
  const secretId = '55555555-5555-4555-8555-555555555555';
  const assetBytes = utf8Encode('PNG-BINARY-FIXTURE');
  const assetHash = sha256Hex(assetBytes);
  const assets = memoryAssets();
  await assets.store.put(assetHash, assetBytes);

  const secretBytes = utf8Encode('DM-ONLY-ASSET-FIXTURE');
  const secretHash = sha256Hex(secretBytes);
  await assets.store.put(secretHash, secretBytes);

  const store = new MemoryStore(campaignId);
  await createCampaign(store, campaignId, dmId, stamp(), {
    name: 'Sable Reach',
    cover: 'obsidian-citadel',
    description: 'Campaign desc',
  });
  const gateway = createGateway({
    store,
    campaignId,
    stamp,
    report: (err) => {
      throw err;
    },
  });
  const dm = gateway.openSession(dmId);
  await dm.handle({
    type: 'command',
    commandId: 'add-player',
    name: 'set-access',
    payload: { memberId: playerId, role: 'player', revisions: [] },
  });
  await dm.handle({
    type: 'command',
    commandId: 'make-town',
    name: 'create-record',
    payload: {
      recordId: townId,
      type: 'entry',
      status: 'published',
      sections: [
        {
          key: 'meta',
          audience: { kind: 'party' },
          data: { title: 'Ashwick', assetHash, mimeType: 'image/png' },
        },
        {
          key: 'secrets',
          audience: { kind: 'dm' },
          data: { markdown: 'SECRET_TOKEN_XYZ' },
        },
      ],
    },
  });
  await dm.handle({
    type: 'command',
    commandId: 'make-secret',
    name: 'create-record',
    payload: {
      recordId: secretId,
      type: 'entry',
      status: 'published',
      sections: [
        {
          key: 'meta',
          audience: { kind: 'dm' },
          data: { title: 'Vampire Mayor', assetHash: secretHash, mimeType: 'image/png' },
        },
      ],
    },
  });
  return {
    campaignId,
    dmId,
    playerId,
    townId,
    secretId,
    assetHash,
    secretHash,
    store,
    gateway,
    assets,
  };
}

describe('utf8 and sha256 primitives', () => {
  it('matches NIST SHA-256 vectors, padding boundaries, multi-block, and Unicode', () => {
    const vectors: [string, string][] = [
      ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
      [
        'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
        '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
      ],
      [
        'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
        'cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1',
      ],
      [
        'a'.repeat(55),
        '9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318',
      ],
      [
        'a'.repeat(56),
        'b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a',
      ],
      [
        'a'.repeat(63),
        '7d3e74a05d7db15bce4ad9ec0658ea98e3f06eeecf16b4c6fff2da457ddc2f34',
      ],
      [
        'a'.repeat(64),
        'ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb',
      ],
      [
        'a'.repeat(119),
        '31eba51c313a5c08226adf18d4a359cfdfd8d2e816b13f4af952f7ea6584dcfb',
      ],
      [
        'a'.repeat(120),
        '2f3d335432c70b580af0e8e1b3674a7c020d683aa5f73aaaedfdc55af904c21c',
      ],
      [
        'a'.repeat(128),
        '6836cf13bac400e9105071cd6af47084dfacad4e5e302c94bfed24e013afb73e',
      ],
    ];
    for (const [input, expected] of vectors) {
      expect(sha256Hex(utf8Encode(input)), `len=${String(input.length)}`).toBe(expected);
    }

    const sample = 'Sable Atlas — éàü — ⚔️';
    expect(utf8Decode(utf8Encode(sample))).toBe(sample);
    // Rejects RFC 3629-forbidden UTF-16 surrogate code point U+D800 encoded in 3-byte UTF-8.
    expect(() => utf8Decode(new Uint8Array([0xed, 0xa0, 0x80]))).toThrow();
  });
});

describe('.sable campaign archive', () => {
  it('round-trips a full DM export into a new campaign ID with fresh history and assets', async () => {
    const ctx = await seedCampaign();
    const records = await ctx.store.query({ by: 'all' });
    const bytes = await exportGmFullArchive({
      campaignId: ctx.campaignId,
      exportedAt: '2026-12-29T12:00:00.000Z',
      rulesets: [{ id: 'generic-d20', version: '1.0.0' }],
      records,
      assets: ctx.assets.store,
    });

    const newCampaignId = '99999999-9999-4999-8999-999999999999';
    const staged = stageSableImport(bytes, {
      mode: 'new-campaign',
      newCampaignId,
      existingCampaignIds: new Set([ctx.campaignId]),
    });
    expect(staged.status).toBe('ready');
    if (staged.status !== 'ready') return;

    const targetStore = new MemoryStore(newCampaignId);
    const targetAssets = memoryAssets();
    let activated = false;
    const committed = await commitStagedImport(staged.staged, {
      openStaging: () =>
        Promise.resolve({
          stagingId: 'stg-new-campaign-1',
          store: targetStore,
          assets: targetAssets.store,
        }),
      activateStaging: () => {
        activated = true;
        return Promise.resolve({ status: 'activated' });
      },
      discardStaging: () => Promise.resolve(),
      stamp,
      actorId: ctx.dmId,
    });
    expect(activated).toBe(true);
    expect(committed).toEqual({
      status: 'imported',
      campaignId: newCampaignId,
      recordCount: records.length,
      assetCount: 2,
    });
    expect(targetAssets.map.has(ctx.assetHash)).toBe(true);
    expect((await targetStore.get([ctx.townId]))[0]?.header.campaignId).toBe(
      newCampaignId,
    );
  });

  it('faithfully preserves soft-deleted records and sections atomically across import and replace', async () => {
    const ctx = await seedCampaign();
    const dm = ctx.gateway.openSession(ctx.dmId);
    const [secretBefore] = await ctx.store.get([ctx.secretId]);
    if (!secretBefore) throw new Error('missing secret');
    const [townBefore] = await ctx.store.get([ctx.townId]);
    const townSecretSec = townBefore?.parts.find((p) => p.key === 'secrets');
    if (!townSecretSec) throw new Error('missing town secrets');

    // Soft-delete one section and one whole record.
    await dm.handle({
      type: 'command',
      commandId: 'del-town-sec',
      name: 'delete-section',
      payload: {
        recordId: ctx.townId,
        key: 'secrets',
        revisions: [townSecretSec.revision],
      },
    });
    await dm.handle({
      type: 'command',
      commandId: 'del-secret-rec',
      name: 'delete-record',
      payload: {
        recordId: ctx.secretId,
        revisions: [secretBefore.header.revision],
        covers: secretBefore.parts.map((p) => ({ key: p.key, revision: p.revision })),
      },
    });

    const originalRecords = await ctx.store.query({ by: 'all' });
    const origSecret = originalRecords.find((r) => r.header.id === ctx.secretId);
    const origTownSec = originalRecords
      .find((r) => r.header.id === ctx.townId)
      ?.parts.find((p) => p.key === 'secrets');
    const expectedRecDeletedAt =
      origSecret && 'deletedAt' in origSecret.header
        ? origSecret.header.deletedAt
        : undefined;
    const expectedSecDeletedAt =
      origTownSec && 'deletedAt' in origTownSec ? origTownSec.deletedAt : undefined;
    expect(expectedRecDeletedAt).toBeTruthy();
    expect(expectedSecDeletedAt).toBeTruthy();

    const archiveBytes = await exportGmFullArchive({
      campaignId: ctx.campaignId,
      exportedAt: '2026-12-29T12:00:00.000Z',
      rulesets: [],
      records: originalRecords,
      assets: ctx.assets.store,
    });

    const newId = '88888888-8888-4888-8888-888888888888';
    const staged = stageSableImport(archiveBytes, { newCampaignId: newId });
    expect(staged.status).toBe('ready');
    if (staged.status !== 'ready') return;

    let liveStore: StoragePort | undefined;
    const assets = memoryAssets();
    const res = await commitStagedImport(staged.staged, {
      openStaging: () =>
        Promise.resolve({
          stagingId: 'stg-soft-delete-1',
          store: new MemoryStore(newId),
          assets: assets.store,
        }),
      activateStaging: (_id, staging) => {
        liveStore = staging.store;
        return Promise.resolve({ status: 'activated' });
      },
      discardStaging: () => Promise.resolve(),
      stamp,
      actorId: ctx.dmId,
    });
    expect(res.status).toBe('imported');
    if (!liveStore) throw new Error('expected live store');

    const [impSecret] = await liveStore.get([ctx.secretId]);
    const [impTown] = await liveStore.get([ctx.townId]);
    if (!impSecret || !impTown) throw new Error('missing imported records');
    expect('deletedAt' in impSecret.header ? impSecret.header.deletedAt : undefined).toBe(
      expectedRecDeletedAt,
    );
    expect(
      'restorable' in impSecret.header ? impSecret.header.restorable.length : 0,
    ).toBeGreaterThan(0);

    const impSec = impTown.parts.find((p) => p.key === 'secrets');
    expect(impSec && 'deletedAt' in impSec ? impSec.deletedAt : undefined).toBe(
      expectedSecDeletedAt,
    );
    expect(
      impSec && 'restorable' in impSec ? impSec.restorable.length : 0,
    ).toBeGreaterThan(0);

    // Every imported record matches its history.
    for (const rec of await liveStore.query({ by: 'all' })) {
      expect(matchesHistory(rec, await liveStore.history(rec.header.id))).toBe(true);
    }

    // Player cannot see the soft-deleted record or section.
    const impGw = createGateway({
      store: liveStore,
      campaignId: newId,
      stamp,
      report: (err) => {
        throw err;
      },
    });
    const pList = await impGw
      .openSession(ctx.playerId)
      .handle({ type: 'read', name: 'list', payload: {} });
    if (pList.status !== 'ok' || pList.view !== 'player') throw new Error('player read');
    expect(pList.records.some((r) => r.id === ctx.secretId)).toBe(false);
    expect(
      pList.records
        .find((r) => r.id === ctx.townId)
        ?.sections.some((s) => s.key === 'secrets'),
    ).toBe(false);
  });

  it('excludes permanently erased records and sections from gm-full exports', async () => {
    const ctx = await seedCampaign();
    const [secret] = await ctx.store.get([ctx.secretId]);
    if (!secret) throw new Error('missing secret');
    const dm = ctx.gateway.openSession(ctx.dmId);
    await dm.handle({
      type: 'command',
      commandId: 'erase-secret',
      name: 'erase-record',
      payload: {
        recordId: ctx.secretId,
        revisions: [secret.header.revision],
        covers: secret.parts.map((p) => ({ key: p.key, revision: p.revision })),
      },
    });
    const records = await ctx.store.query({ by: 'all' });
    const bytes = await exportGmFullArchive({
      campaignId: ctx.campaignId,
      exportedAt: '2026-12-29T12:00:00.000Z',
      rulesets: [],
      records,
      assets: ctx.assets.store,
    });
    const decoded = zipArchiveCodec.decode(bytes);
    const allText = [...decoded.values()].map((b) => utf8Decode(b)).join('\n');
    expect(allText).not.toContain('Vampire Mayor');
    expect(allText).not.toContain(ctx.secretHash);
  });

  it('produces leak-free player exports and refuses importing them even if relabeled', async () => {
    const ctx = await seedCampaign();
    const playerRes = await ctx.gateway.openSession(ctx.playerId).handle({
      type: 'read',
      name: 'list',
      payload: {},
    });
    if (playerRes.status !== 'ok' || playerRes.view !== 'player') {
      throw new Error('player read failed');
    }
    const bytes = await exportPlayerReadOnlyArchive({
      campaignId: ctx.campaignId,
      exportedAt: '2026-12-29T12:00:00.000Z',
      rulesets: [],
      playerRecords: playerRes.records,
      assets: ctx.assets.store,
    });
    const decoded = zipArchiveCodec.decode(bytes);
    const allText = [...decoded.entries()]
      .map(([k, v]) => `${k}\n${utf8Decode(v)}`)
      .join('\n');

    expect(allText).toContain('Ashwick');
    expect(allText).not.toContain('SECRET_TOKEN_XYZ');
    expect(allText).not.toContain('Vampire Mayor');
    expect(allText).not.toContain(ctx.secretId);
    expect(allText).not.toContain(ctx.secretHash);
    expect(allText).not.toContain(ctx.dmId);
    expect(allText).not.toContain(ctx.playerId);

    // Direct import refused.
    expect(stageSableImport(bytes)).toMatchObject({
      status: 'rejected',
      code: 'player-export-not-importable',
    });

    // Tampered manifest relabeled as gm-full STILL refused because campaign/DM records are absent.
    const manifestRaw = decoded.get('manifest.json');
    if (!manifestRaw) throw new Error('missing manifest');
    const tampered = JSON.parse(utf8Decode(manifestRaw)) as ArchiveManifest;
    tampered.exportProfile = 'gm-full';
    decoded.set('manifest.json', utf8Encode(JSON.stringify(tampered)));
    const tamperedBytes = zipArchiveCodec.encode(decoded);
    expect(stageSableImport(tamperedBytes)).toMatchObject({
      status: 'rejected',
      code: 'invalid-record',
    });
  });

  it('rejects corrupt zips, checksum mismatches, missing/extra files, collisions, and unsupported versions', async () => {
    const ctx = await seedCampaign();
    const records = await ctx.store.query({ by: 'all' });
    const bytes = await exportGmFullArchive({
      campaignId: ctx.campaignId,
      exportedAt: '2026-12-29T12:00:00.000Z',
      rulesets: [],
      records,
    });

    // Corrupt bytes.
    expect(stageSableImport(new Uint8Array([1, 2, 3]))).toMatchObject({
      status: 'rejected',
      code: 'corrupt-archive',
    });

    // Campaign ID collision.
    expect(
      stageSableImport(bytes, { existingCampaignIds: new Set([ctx.campaignId]) }),
    ).toMatchObject({ status: 'rejected', code: 'campaign-id-collision' });

    // Size mismatch (adding a byte changes file length).
    const entries = zipArchiveCodec.decode(bytes);
    const targetPath = [...entries.keys()].find((k) => k.startsWith('records/'));
    if (!targetPath) throw new Error('missing record entry');
    const original = entries.get(targetPath);
    if (!original) throw new Error('missing record bytes');
    entries.set(targetPath, utf8Encode(utf8Decode(original) + ' '));
    expect(stageSableImport(zipArchiveCodec.encode(entries))).toMatchObject({
      status: 'rejected',
      code: 'size-mismatch',
    });

    // Checksum mismatch (flipping a byte while keeping identical byte length).
    const flipped = original.slice();
    flipped[0] = (flipped[0] ?? 0) ^ 0x01;
    entries.set(targetPath, flipped);
    expect(stageSableImport(zipArchiveCodec.encode(entries))).toMatchObject({
      status: 'rejected',
      code: 'checksum-mismatch',
    });

    // Extra unlisted file.
    const extraEntries = zipArchiveCodec.decode(bytes);
    extraEntries.set('unlisted.txt', utf8Encode('sneaky'));
    expect(stageSableImport(zipArchiveCodec.encode(extraEntries))).toMatchObject({
      status: 'rejected',
      code: 'unexpected-file',
    });

    // Missing file listed in manifest.
    const missingEntries = zipArchiveCodec.decode(bytes);
    missingEntries.delete('licenses/ATTRIBUTION.md');
    expect(stageSableImport(zipArchiveCodec.encode(missingEntries))).toMatchObject({
      status: 'rejected',
      code: 'missing-file',
    });

    // Unsupported minReaderVersion.
    const futureEntries = zipArchiveCodec.decode(bytes);
    const futureRaw = futureEntries.get('manifest.json');
    if (!futureRaw) throw new Error('missing manifest');
    const futureManifest = JSON.parse(utf8Decode(futureRaw)) as ArchiveManifest;
    futureManifest.minReaderVersion = ARCHIVE_FORMAT_VERSION + 1;
    futureEntries.set('manifest.json', utf8Encode(JSON.stringify(futureManifest)));
    expect(stageSableImport(zipArchiveCodec.encode(futureEntries))).toMatchObject({
      status: 'rejected',
      code: 'unsupported-version',
    });

    // Forward-compatible newer formatVersion with minReaderVersion = 1.
    const compatEntries = zipArchiveCodec.decode(bytes);
    const compatRaw = compatEntries.get('manifest.json');
    if (!compatRaw) throw new Error('missing manifest');
    const compatManifest = JSON.parse(utf8Decode(compatRaw)) as ArchiveManifest;
    compatManifest.formatVersion = ARCHIVE_FORMAT_VERSION + 1;
    compatManifest.minReaderVersion = 1;
    compatEntries.set('manifest.json', utf8Encode(JSON.stringify(compatManifest)));
    const compat = stageSableImport(zipArchiveCodec.encode(compatEntries), {
      newCampaignId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    expect(compat.status).toBe('ready');
    if (compat.status === 'ready')
      expect(compat.staged.warnings.length).toBeGreaterThan(0);

    // Path traversal, control chars, colon, and case-colliding duplicates rejected by codec.
    expect(isSafeArchivePath('a:b.txt')).toBe(false);
    expect(isSafeArchivePath('bad\u0007name.txt')).toBe(false);
    expect(() =>
      zipArchiveCodec.encode(new Map([['../escape.json', utf8Encode('{}')]])),
    ).toThrow();
    expect(() =>
      zipArchiveCodec.encode(
        new Map([
          ['Records/a.json', utf8Encode('{}')],
          ['records/a.json', utf8Encode('{}')],
        ]),
      ),
    ).toThrow();

    // File-count, archive-size, and entry-size limits enforced.
    expect(() =>
      zipArchiveCodec.decode(bytes, {
        maxArchiveBytes: 10,
        maxFiles: 100,
        maxFileBytes: 10000,
        maxTotalUncompressedBytes: 10000,
      }),
    ).toThrow();
    expect(() =>
      zipArchiveCodec.decode(bytes, {
        maxArchiveBytes: 100000,
        maxFiles: 1,
        maxFileBytes: 10000,
        maxTotalUncompressedBytes: 10000,
      }),
    ).toThrow();
    expect(() =>
      zipArchiveCodec.decode(bytes, {
        maxArchiveBytes: 100000,
        maxFiles: 100,
        maxFileBytes: 5,
        maxTotalUncompressedBytes: 10000,
      }),
    ).toThrow();

    // Trailing garbage after EOCD rejected.
    const withGarbage = new Uint8Array(bytes.length + 4);
    withGarbage.set(bytes, 0);
    expect(() => zipArchiveCodec.decode(withGarbage)).toThrow(/trailing bytes/i);

    // Build a minimal 2-entry ZIP and mutate flags / overlap / local header to test guards.
    const two = zipArchiveCodec.encode(
      new Map([
        ['a.txt', utf8Encode('hello')],
        ['b.txt', utf8Encode('world')],
      ]),
    );
    const dv = new DataView(two.buffer);
    // Find EOCD -> CD offset.
    const cdOffset = dv.getUint32(two.length - 6, true);
    // Encrypted flag set on CD entry 0 -> rejected.
    const enc = two.slice();
    new DataView(enc.buffer).setUint16(cdOffset + 8, 0x0001, true);
    expect(() => zipArchiveCodec.decode(enc)).toThrow(/Encrypted/i);
    // Data-descriptor flag set on CD entry 0 -> rejected.
    const dd = two.slice();
    new DataView(dd.buffer).setUint16(cdOffset + 8, 0x0008, true);
    expect(() => zipArchiveCodec.decode(dd)).toThrow(/data-descriptor/i);
    // Pointing CD entry 1 at entry 0's local header fails metadata cross-check.
    const overlap = two.slice();
    const secondCdOffset = cdOffset + 46 + 5;
    new DataView(overlap.buffer).setUint32(secondCdOffset + 42, 0, true);
    expect(() => zipArchiveCodec.decode(overlap)).toThrow(/mismatch/i);

    // Local CRC mismatch vs central directory -> rejected.
    const badLocalCrc = two.slice();
    new DataView(badLocalCrc.buffer).setUint32(14, 0xdeadbeef, true);
    expect(() => zipArchiveCodec.decode(badLocalCrc)).toThrow(/mismatch/i);
  });

  it('directly rejects a handcrafted ZIP whose valid local entry ranges overlap', () => {
    const nameA = utf8Encode('a.txt');
    const nameB = utf8Encode('b.txt');
    const dataB = utf8Encode('inner');
    const crcB = crc32(dataB);

    // Build a valid local entry for "b.txt" (header 30 + name 5 + data 5 = 40 bytes).
    const localB = new Uint8Array(30 + nameB.length + dataB.length);
    const lbv = new DataView(localB.buffer);
    lbv.setUint32(0, 0x04034b50, true);
    lbv.setUint16(4, 20, true);
    lbv.setUint16(6, 0x0800, true);
    lbv.setUint16(8, 0, true);
    lbv.setUint32(14, crcB, true);
    lbv.setUint32(18, dataB.length, true);
    lbv.setUint32(22, dataB.length, true);
    lbv.setUint16(26, nameB.length, true);
    localB.set(nameB, 30);
    localB.set(dataB, 30 + nameB.length);

    // Entry "a.txt" stores `localB` as its exact payload, so its range is [0, 75),
    // while "b.txt" points to offset 35 inside that payload with range [35, 75).
    const dataA = localB;
    const crcA = crc32(dataA);
    const localA = new Uint8Array(30 + nameA.length + dataA.length);
    const lav = new DataView(localA.buffer);
    lav.setUint32(0, 0x04034b50, true);
    lav.setUint16(4, 20, true);
    lav.setUint16(6, 0x0800, true);
    lav.setUint16(8, 0, true);
    lav.setUint32(14, crcA, true);
    lav.setUint32(18, dataA.length, true);
    lav.setUint32(22, dataA.length, true);
    lav.setUint16(26, nameA.length, true);
    localA.set(nameA, 30);
    localA.set(dataA, 30 + nameA.length);

    const makeCd = (name: Uint8Array, crc: number, size: number, localOffset: number) => {
      const cd = new Uint8Array(46 + name.length);
      const cv = new DataView(cd.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, name.length, true);
      cv.setUint32(42, localOffset, true);
      cd.set(name, 46);
      return cd;
    };

    const cdA = makeCd(nameA, crcA, dataA.length, 0);
    const cdB = makeCd(nameB, crcB, dataB.length, 30 + nameA.length);
    const cdOffset = localA.length;
    const cdSize = cdA.length + cdB.length;
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, 2, true);
    ev.setUint16(10, 2, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, cdOffset, true);

    const zip = new Uint8Array(localA.length + cdSize + eocd.length);
    zip.set(localA, 0);
    zip.set(cdA, cdOffset);
    zip.set(cdB, cdOffset + cdA.length);
    zip.set(eocd, cdOffset + cdSize);

    // Every header, filename, size, CRC-32, and EOCD check passes; overlap check rejects.
    expect(() => zipArchiveCodec.decode(zip)).toThrow(/overlapping local entries/i);
  });

  it('enforces explicit activation outcomes and never discards after ambiguous activation', async () => {
    const ctx = await seedCampaign();
    const records = await ctx.store.query({ by: 'all' });
    const bytes = await exportGmFullArchive({
      campaignId: ctx.campaignId,
      exportedAt: '2026-12-29T12:00:00.000Z',
      rulesets: [],
      records,
      assets: ctx.assets.store,
    });
    const staged = stageSableImport(bytes, { mode: 'replace-existing' });
    expect(staged.status).toBe('ready');
    if (staged.status !== 'ready') return;

    const liveAssets = memoryAssets();
    const liveSentinel = utf8Encode('LIVE-ASSET');
    const liveSentinelHash = sha256Hex(liveSentinel);
    await liveAssets.store.put(liveSentinelHash, liveSentinel);
    const liveStore = new MemoryStore(ctx.campaignId);
    let activeRef: { store: StoragePort; assets: Map<string, Uint8Array> } = {
      store: liveStore,
      assets: liveAssets.map,
    };
    let nextStagingSeq = 0;

    const runScenario = async (opts: {
      failOpenStaging?: boolean;
      emptyStagingId?: boolean;
      failOnAsset?: number;
      failOnCommit?: boolean;
      failHistoryCheck?: boolean;
      failBackup?: boolean;
      omitBackup?: boolean;
      activationMode?:
        'activated' | 'not-activated' | 'indeterminate' | 'mutate-then-throw';
      failCleanupPrevious?: boolean;
      failDiscard?: boolean;
    }) => {
      activeRef = { store: liveStore, assets: liveAssets.map };
      nextStagingSeq += 1;
      const stagingId = opts.emptyStagingId ? '   ' : `gen-${String(nextStagingSeq)}`;
      let opened = false;
      const discardedIds: string[] = [];
      let activated = false;
      let assetPuts = 0;
      const stagedAssets = memoryAssets();
      const baseStore = new MemoryStore(ctx.campaignId);
      const wrappedStore: StoragePort = {
        get: (ids) => baseStore.get(ids),
        query: (q) => baseStore.query(q),
        history: (id) =>
          opts.failHistoryCheck ? Promise.resolve([]) : baseStore.history(id),
        commit: (c) =>
          opts.failOnCommit
            ? Promise.reject(new Error('interrupted commit'))
            : baseStore.commit(c),
        receive: (c) => baseStore.receive(c),
        subscribe: (s, l) => baseStore.subscribe(s, l),
      };
      const wrappedAssets: ArchiveAssetStore = {
        get: (h) => stagedAssets.store.get(h),
        put: (h, b) => {
          assetPuts += 1;
          if (opts.failOnAsset === assetPuts) {
            return Promise.reject(new Error('asset write failed'));
          }
          return stagedAssets.store.put(h, b);
        },
      };

      const result = await commitStagedImport(staged.staged, {
        openStaging: () => {
          if (opts.failOpenStaging) {
            return Promise.reject(new Error('cannot create staging directory'));
          }
          opened = true;
          return Promise.resolve({
            stagingId,
            store: wrappedStore,
            assets: wrappedAssets,
          });
        },
        activateStaging: (_id, area) => {
          const mode = opts.activationMode ?? 'activated';
          if (mode === 'not-activated') {
            return Promise.resolve({
              status: 'not-activated',
              reason: 'campaign locked before swap',
            });
          }
          if (mode === 'indeterminate') {
            return Promise.resolve({
              status: 'indeterminate',
              reason: 'activation state unconfirmed',
            });
          }
          if (mode === 'mutate-then-throw') {
            // Deliberately promote live pointers BEFORE throwing, simulating an
            // interrupted acknowledgement or IPC drop after commit.
            activated = true;
            activeRef.store = area.store;
            activeRef.assets = stagedAssets.map;
            return Promise.reject(new Error('acknowledgement lost after commit'));
          }
          activated = true;
          activeRef.store = area.store;
          activeRef.assets = stagedAssets.map;
          return Promise.resolve({
            status: 'activated',
            ...(opts.failCleanupPrevious
              ? {
                  cleanupPrevious: () => Promise.reject(new Error('old folder locked')),
                }
              : {}),
          });
        },
        discardStaging: (_id, discardedStagingId) => {
          discardedIds.push(discardedStagingId);
          // Deliberately non-defensive mock: clearing stagedAssets.map simulates a
          // storage adapter where calling discardStaging on an activated generation
          // would destroy live assets — proving core itself prevents the hazard.
          stagedAssets.map.clear();
          if (opts.failDiscard) {
            return Promise.reject(new Error('discard failed'));
          }
          return Promise.resolve();
        },
        stamp,
        actorId: ctx.dmId,
        ...(opts.omitBackup
          ? {}
          : {
              backupBeforeReplace: () =>
                opts.failBackup
                  ? Promise.reject(new Error('disk full'))
                  : Promise.resolve(),
            }),
      });
      return {
        result,
        stagingId,
        opened,
        discardedIds,
        activated,
        stagedAssets,
        baseStore,
        activeAfter: activeRef,
      };
    };

    // 1. Pre-activation failures: openStaging error / empty stagingId skip discard;
    // asset write, commit, and history failures discard exactly once with stagingId.
    const cOpen = await runScenario({ failOpenStaging: true });
    expect(cOpen.result).toEqual({
      status: 'commit-failed',
      reason: 'cannot create staging directory',
    });
    expect(cOpen.discardedIds).toEqual([]);

    const cEmptyId = await runScenario({ emptyStagingId: true });
    expect(cEmptyId.result.status).toBe('commit-failed');
    expect(cEmptyId.discardedIds).toEqual([]);

    const cAsset = await runScenario({ failOnAsset: 2 });
    expect(cAsset.result.status).toBe('commit-failed');
    expect(cAsset.discardedIds).toEqual([cAsset.stagingId]);
    expect(cAsset.activated).toBe(false);
    expect(await cAsset.baseStore.query({ by: 'all' })).toEqual([]);
    expect(cAsset.activeAfter.assets.has(ctx.assetHash)).toBe(false);
    expect(cAsset.activeAfter.assets.has(liveSentinelHash)).toBe(true);

    const cCommit = await runScenario({ failOnCommit: true });
    expect(cCommit.result.status).toBe('commit-failed');
    expect(cCommit.discardedIds).toEqual([cCommit.stagingId]);
    expect(cCommit.activated).toBe(false);
    expect(cCommit.stagedAssets.map.size).toBe(0);
    expect(cCommit.activeAfter.assets.has(ctx.assetHash)).toBe(false);
    expect(cCommit.activeAfter.assets.has(liveSentinelHash)).toBe(true);

    const cHist = await runScenario({ failHistoryCheck: true });
    expect(cHist.result.status).toBe('commit-failed');
    expect(cHist.discardedIds).toEqual([cHist.stagingId]);
    expect(cHist.activated).toBe(false);
    expect(cHist.activeAfter.store).toBe(liveStore);

    const cNoBackup = await runScenario({ omitBackup: true });
    expect(cNoBackup.result.status).toBe('backup-failed');
    expect(cNoBackup.opened).toBe(false);
    const cFailBackup = await runScenario({ failBackup: true });
    expect(cFailBackup.result.status).toBe('backup-failed');
    expect(cFailBackup.opened).toBe(false);

    // 2. Explicit not-activated: staging discarded once with stagingId; live untouched.
    const cNotActivated = await runScenario({ activationMode: 'not-activated' });
    expect(cNotActivated.result).toEqual({
      status: 'commit-failed',
      reason: 'campaign locked before swap',
    });
    expect(cNotActivated.discardedIds).toEqual([cNotActivated.stagingId]);
    expect(cNotActivated.activated).toBe(false);
    expect(cNotActivated.activeAfter.store).toBe(liveStore);
    expect(cNotActivated.activeAfter.assets.has(liveSentinelHash)).toBe(true);

    // 3. Successful activation: staging never discarded; returns imported.
    const cActivated = await runScenario({ activationMode: 'activated' });
    expect(cActivated.result).toEqual({
      status: 'imported',
      campaignId: ctx.campaignId,
      recordCount: records.length,
      assetCount: 2,
    });
    expect(cActivated.discardedIds).toEqual([]);
    expect(cActivated.activated).toBe(true);
    expect(cActivated.activeAfter.store).not.toBe(liveStore);
    expect(cActivated.activeAfter.assets.has(ctx.assetHash)).toBe(true);

    // 4. Explicit indeterminate: staging is NOT discarded; campaignId and stagingId returned.
    const cIndeterminate = await runScenario({ activationMode: 'indeterminate' });
    expect(cIndeterminate.result).toEqual({
      status: 'indeterminate',
      campaignId: ctx.campaignId,
      stagingId: cIndeterminate.stagingId,
      reason: 'activation state unconfirmed',
    });
    expect(cIndeterminate.discardedIds).toEqual([]);
    expect(cIndeterminate.stagedAssets.map.has(ctx.assetHash)).toBe(true);

    // 5. CRITICAL REGRESSION — Activation mutates active state, then throws:
    // discardStaging MUST NOT be called, newly active records/assets stay intact,
    // and the result is indeterminate with campaignId and stagingId.
    const cMutateThenThrow = await runScenario({ activationMode: 'mutate-then-throw' });
    expect(cMutateThenThrow.result).toEqual({
      status: 'indeterminate',
      campaignId: ctx.campaignId,
      stagingId: cMutateThenThrow.stagingId,
      reason: 'acknowledgement lost after commit',
    });
    expect(cMutateThenThrow.discardedIds).toEqual([]);
    expect(cMutateThenThrow.activated).toBe(true);
    expect(cMutateThenThrow.activeAfter.store).not.toBe(liveStore);
    const activeTown = await cMutateThenThrow.activeAfter.store.get([ctx.townId]);
    expect(activeTown).toHaveLength(1);
    const activeAsset = cMutateThenThrow.activeAfter.assets.get(ctx.assetHash);
    expect(activeAsset?.byteLength).toBeGreaterThan(0);

    // 6. Cleanup failure after activation: import succeeds with cleanupWarning; never discarded.
    const cCleanupFail = await runScenario({
      activationMode: 'activated',
      failCleanupPrevious: true,
    });
    expect(cCleanupFail.result).toEqual({
      status: 'imported',
      campaignId: ctx.campaignId,
      recordCount: records.length,
      assetCount: 2,
      cleanupWarning: 'old folder locked',
    });
    expect(cCleanupFail.discardedIds).toEqual([]);
    expect(cCleanupFail.activated).toBe(true);
    expect(cCleanupFail.activeAfter.store).not.toBe(liveStore);
    expect(cCleanupFail.activeAfter.assets.has(ctx.assetHash)).toBe(true);

    // 7. Discard failure on pre-activation error: original error preserved, discarded once.
    const cDiscardFail = await runScenario({
      failOnCommit: true,
      failDiscard: true,
    });
    expect(cDiscardFail.result).toEqual({
      status: 'commit-failed',
      reason: 'interrupted commit',
    });
    expect(cDiscardFail.discardedIds).toEqual([cDiscardFail.stagingId]);
  });
});
