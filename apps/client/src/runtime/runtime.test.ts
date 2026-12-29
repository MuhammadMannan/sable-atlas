import {
  createCampaign as initCampaign,
  createOracleProposal,
  inspectRecords,
  MemoryAssetStore,
  MemoryStore,
  sha256Hex,
  type AssetPort,
  type CampaignFinder,
  type StoredRecord,
} from '@sable/core';
import { memoryDevice, openMemoryDevice, type MemoryDevice } from '@sable/core/testing';
import { describe, expect, it } from 'vitest';
import { openSqliteAssetStore } from '../platform/sqlite/assets';
import { openSqliteDevice } from '../platform/sqlite/device';
import { createClientRuntime } from './runtime';

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const OTHER_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]);
const THIRD_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 4, 3, 2, 1]);
const FOURTH_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 7, 7, 7, 7]);
const FIFTH_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 8, 8, 8, 8]);

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(
  options: {
    savedDevice?: MemoryDevice;
    stores?: Map<string, MemoryStore>;
    assetStores?: Map<string, MemoryAssetStore>;
    wrapAssets?: (campaignId: string, base: MemoryAssetStore) => AssetPort;
    onSaveNote?: (
      note: Parameters<ReturnType<typeof openMemoryDevice>['saveNote']>[0],
    ) => Promise<undefined>;
    onLockEntry?: (campaignId: string) => void;
    beforeOpenStore?: (campaignId: string) => Promise<undefined>;
    beforeOpenAssets?: (campaignId: string) => Promise<undefined>;
  } = {},
) {
  const savedDevice = options.savedDevice ?? memoryDevice(1);
  const baseDevice = openMemoryDevice(savedDevice);
  const device: typeof baseDevice = {
    installationId: baseDevice.installationId,
    takeNumber: () => baseDevice.takeNumber(),
    entries: () => baseDevice.entries(),
    markForCheck: (ids) => baseDevice.markForCheck(ids),
    lockEntry: (campaignId, waitMs) => {
      options.onLockEntry?.(campaignId);
      return baseDevice.lockEntry(campaignId, waitMs);
    },
    notes: () => baseDevice.notes(),
    saveNote: async (note) => {
      if (options.onSaveNote) await options.onSaveNote(note);
      return baseDevice.saveNote(note);
    },
    archived: () => baseDevice.archived(),
    setArchived: (campaignId, archived, at, memberId) =>
      baseDevice.setArchived(campaignId, archived, at, memberId),
    close: () => baseDevice.close(),
  };
  const stores = options.stores ?? new Map<string, MemoryStore>();
  const assetStores = options.assetStores ?? new Map<string, MemoryAssetStore>();
  let openStoreCalls = 0;
  let closeStoreCalls = 0;
  let openAssetCalls = 0;
  let closeAssetCalls = 0;
  let uuidSeq = Math.floor(Math.random() * 1_000_000);
  const newUuid = () => {
    uuidSeq += 1;
    return `00000000-0000-4000-8000-${String(uuidSeq).padStart(12, '0')}`;
  };
  let tick = 0;
  const now = () => {
    tick += 1;
    return `2026-12-29T12:00:${String(tick % 60).padStart(2, '0')}.000Z`;
  };
  const campaigns: CampaignFinder = {
    find: () => Promise.resolve({ campaignIds: [...stores.keys()], otherFolders: [] }),
    async inspect(campaignId) {
      const store = stores.get(campaignId);
      if (!store) return { status: 'missing' };
      const records: StoredRecord[] = await store.query({ by: 'all' });
      return inspectRecords(campaignId, records, records.length === 0);
    },
  };
  const runtime = createClientRuntime({
    device,
    campaigns,
    newUuid,
    now,
    reportError: () => undefined,
    async openStore(campaignId) {
      if (options.beforeOpenStore) await options.beforeOpenStore(campaignId);
      openStoreCalls += 1;
      const store = stores.get(campaignId) ?? new MemoryStore(campaignId);
      stores.set(campaignId, store);
      return {
        status: 'open',
        store,
        close: () => {
          closeStoreCalls += 1;
          return Promise.resolve();
        },
      };
    },
    async openAssets(campaignId) {
      if (options.beforeOpenAssets) await options.beforeOpenAssets(campaignId);
      openAssetCalls += 1;
      const base = assetStores.get(campaignId) ?? new MemoryAssetStore(campaignId);
      assetStores.set(campaignId, base);
      const wrapped = options.wrapAssets ? options.wrapAssets(campaignId, base) : base;
      const port: AssetPort = {
        campaignId: wrapped.campaignId,
        put: (input) => wrapped.put(input),
        get: (id) => wrapped.get(id),
        has: (id) => wrapped.has(id),
        stat: (id) => wrapped.stat(id),
        list: () => wrapped.list(),
        delete: (id) => wrapped.delete(id),
        close: () => {
          closeAssetCalls += 1;
          return wrapped.close();
        },
      };
      return port;
    },
  });
  return {
    runtime,
    device,
    savedDevice,
    stores,
    assetStores,
    newUuid,
    now,
    counts: () => ({ openStoreCalls, closeStoreCalls, openAssetCalls, closeAssetCalls }),
  };
}

describe('ClientRuntime trusted boundary', () => {
  it('prevents revoked-member escalation while preserving missing-note sole-DM recovery', async () => {
    const h = createHarness();
    const created = await h.runtime.createCampaign({ name: 'Escalation Guard' });
    if (created.status !== 'created') throw new Error('expected created');

    const dmOpen = await h.runtime.openCampaign(created.campaignId);
    if (dmOpen.status !== 'open') throw new Error('expected open');
    const dm = dmOpen.handle;

    const playerId = h.newUuid();
    expect(
      (
        await dm.runCommand('add-p', 'set-access', {
          memberId: playerId,
          revisions: [],
          role: 'player',
        })
      ).status,
    ).toBe('saved');

    // 1. Valid player note opens as player.
    await h.device.saveNote({
      campaignId: created.campaignId,
      memberId: playerId,
      lastOpened: h.now(),
    });
    const playerOpen = await h.runtime.openCampaign(created.campaignId);
    expect(playerOpen.status).toBe('open');
    if (playerOpen.status !== 'open') return;
    expect(playerOpen.handle.viewerId).toBe(playerId);
    expect(await playerOpen.handle.selfAccess()).toEqual({
      status: 'ok',
      role: 'player',
    });
    await playerOpen.handle.close();

    // 2 & 3. Revoke player -> saved player note is REFUSED and NOT overwritten with DM ID.
    const rawStore = h.stores.get(created.campaignId);
    const [playerRec] = (await rawStore?.get([playerId])) ?? [];
    const accessRev = playerRec?.parts.find((p) => p.key === 'access')?.revision;
    expect(accessRev).toBeTruthy();
    if (!accessRev) return;
    expect(
      (
        await dm.runCommand('revoke-p', 'set-access', {
          memberId: playerId,
          revisions: [accessRev],
          role: 'none',
        })
      ).status,
    ).toBe('saved');
    await dm.close();

    const revokedOpen = await h.runtime.openCampaign(created.campaignId);
    expect(revokedOpen.status).toBe('refused');
    expect(h.savedDevice.notes.get(created.campaignId)?.memberId).toBe(playerId);

    // 4. Genuinely missing note (deleted) still recovers the sole active DM (ADR 0014).
    h.savedDevice.notes.delete(created.campaignId);
    const recovered = await h.runtime.openCampaign(created.campaignId);
    expect(recovered.status).toBe('open');
    if (recovered.status !== 'open') return;
    expect(recovered.handle.viewerId).toBe(created.dmId);

    // 5. Multiple active DMs still require explicit selection when note is missing.
    const secondDmId = h.newUuid();
    expect(
      (
        await recovered.handle.runCommand('add-dm-2', 'set-access', {
          memberId: secondDmId,
          revisions: [],
          role: 'dm',
        })
      ).status,
    ).toBe('saved');
    await recovered.handle.close();
    h.savedDevice.notes.delete(created.campaignId);

    const ambiguous = await h.runtime.openCampaign(created.campaignId);
    expect(ambiguous.status).toBe('member-selection-required');
    if (ambiguous.status === 'member-selection-required') {
      expect(ambiguous.candidateDmIds).toEqual([created.dmId, secondDmId].sort());
    }
    const badClaim = await h.runtime.openCampaign(created.campaignId, {
      claimLocalDmId: h.newUuid(),
    });
    expect(badClaim.status).toBe('refused');
    const goodClaim = await h.runtime.openCampaign(created.campaignId, {
      claimLocalDmId: secondDmId,
    });
    expect(goodClaim.status).toBe('open');
    if (goodClaim.status === 'open') {
      expect(goodClaim.handle.viewerId).toBe(secondDmId);
      await goodClaim.handle.close();
    }

    // Zero active DMs refused.
    const zeroId = h.newUuid();
    const zeroStore = new MemoryStore(zeroId);
    h.stores.set(zeroId, zeroStore);
    const orphanDm = h.newUuid();
    await initCampaign(zeroStore, zeroId, orphanDm, {
      changeId: h.newUuid(),
      replicaId: h.device.installationId,
      seq: 1,
      at: h.now(),
    });
    const orphanRec = (await zeroStore.get([orphanDm]))[0];
    await zeroStore.commit({
      changeId: h.newUuid(),
      commandId: 'strip-dm',
      replicaId: h.device.installationId,
      seq: 2,
      at: h.now(),
      actorId: orphanDm,
      checks: [],
      ops: [
        {
          target: { kind: 'part', recordId: orphanDm, key: 'access' },
          parents: orphanRec?.parts.map((p) => p.revision) ?? [],
          action: 'put',
          value: { audience: { kind: 'dm' }, data: { role: 'none' } },
        },
      ],
    });
    expect((await h.runtime.openCampaign(zeroId)).status).toBe('refused');
    await h.runtime.close();
  });

  it('persists unique durable seq numbers across handles, concurrency, failures, and restart', async () => {
    const h1 = createHarness();
    const c1 = await h1.runtime.createCampaign({ name: 'Seq A' });
    const c2 = await h1.runtime.createCampaign({ name: 'Seq B' });
    if (c1.status !== 'created' || c2.status !== 'created') {
      throw new Error('expected created');
    }

    const open1 = await h1.runtime.openCampaign(c1.campaignId);
    const open2 = await h1.runtime.openCampaign(c2.campaignId);
    if (open1.status !== 'open' || open2.status !== 'open') {
      throw new Error('expected open');
    }

    const makeNoteCmd = (id: string) => ({
      recordId: h1.newUuid(),
      type: 'note',
      status: 'published',
      sections: [{ key: 'body', audience: { kind: 'dm' }, data: { text: id } }],
    });

    // Multiple sequential and concurrent writes across two simultaneously open handles.
    const seqResults = await Promise.all([
      open1.handle.runCommand('c1-a', 'create-record', makeNoteCmd('a')),
      open1.handle.runCommand('c1-b', 'create-record', makeNoteCmd('b')),
      open2.handle.runCommand('c2-a', 'create-record', makeNoteCmd('c')),
      open2.handle.runCommand('c2-b', 'create-record', makeNoteCmd('d')),
      // Failed write (conflict/duplicate commandId or nonexistent record) must not reuse seq.
      open1.handle.runCommand('c1-fail', 'delete-record', {
        recordId: h1.newUuid(),
        revisions: ['missing-rev'],
        covers: [],
      }),
    ]);
    expect(seqResults.slice(0, 4).every((r) => r.status === 'saved')).toBe(true);
    expect(seqResults[4].status).toBe('refused');

    await h1.runtime.close();

    // Simulated restart: brand new runtime over the same persistent MemoryDevice & stores.
    const h2 = createHarness({
      savedDevice: h1.savedDevice,
      stores: h1.stores,
      assetStores: h1.assetStores,
    });
    const reopen1 = await h2.runtime.openCampaign(c1.campaignId);
    if (reopen1.status !== 'open') throw new Error('expected reopen');
    expect(
      (await reopen1.handle.runCommand('c1-after', 'create-record', makeNoteCmd('after')))
        .status,
    ).toBe('saved');

    // Collect every persisted change seq across both campaigns and prove zero duplicates.
    const allSeqs: number[] = [];
    for (const store of [h1.stores.get(c1.campaignId), h1.stores.get(c2.campaignId)]) {
      if (!store) continue;
      for (const rec of await store.query({ by: 'all' })) {
        for (const ch of await store.history(rec.header.id)) {
          allSeqs.push(ch.seq);
        }
      }
    }
    // Deduplicate per changeId (one change touches multiple records).
    const seenChange = new Map<string, number>();
    for (const store of [h1.stores.get(c1.campaignId), h1.stores.get(c2.campaignId)]) {
      if (!store) continue;
      for (const rec of await store.query({ by: 'all' })) {
        for (const ch of await store.history(rec.header.id)) {
          seenChange.set(ch.changeId, ch.seq);
        }
      }
    }
    const changeSeqs = [...seenChange.values()];
    expect(allSeqs.length).toBeGreaterThan(0);
    expect(new Set(changeSeqs).size).toBe(changeSeqs.length);
    await h2.runtime.close();
  });

  it('never calls openStore or openAssets for missing campaigns', async () => {
    const h = createHarness();
    const before = h.counts();
    const missing = await h.runtime.openCampaign('99999999-9999-4999-8999-999999999999');
    expect(missing).toEqual({ status: 'unavailable', reason: 'missing' });
    expect(h.counts()).toEqual(before);
    await h.runtime.close();
  });

  it('reference-counts shared resources across DM and preview handles', async () => {
    const h = createHarness();
    const created = await h.runtime.createCampaign({ name: 'RefCount' });
    if (created.status !== 'created') throw new Error('expected created');
    const countsAfterCreate = h.counts();

    const dmOpen = await h.runtime.openCampaign(created.campaignId);
    if (dmOpen.status !== 'open') throw new Error('expected open');
    const dm = dmOpen.handle;
    const playerId = h.newUuid();
    await dm.runCommand('add-p', 'set-access', {
      memberId: playerId,
      revisions: [],
      role: 'player',
    });

    const preview1Open = await h.runtime.openCampaign(created.campaignId, {
      previewAsMemberId: playerId,
    });
    if (preview1Open.status !== 'open') throw new Error('expected preview');
    const preview1 = preview1Open.handle;

    // Only one store/asset open was performed for both handles.
    expect(h.counts().openStoreCalls - countsAfterCreate.openStoreCalls).toBe(1);
    expect(h.counts().openAssetCalls - countsAfterCreate.openAssetCalls).toBe(1);

    // Close preview first: DM handle keeps working and underlying resources stay open.
    await preview1.close();
    await preview1.close(); // Idempotent repeated close.
    expect(h.counts().closeStoreCalls - countsAfterCreate.closeStoreCalls).toBe(0);
    expect(h.counts().closeAssetCalls - countsAfterCreate.closeAssetCalls).toBe(0);
    expect((await dm.selfAccess()).status).toBe('ok');

    // Open a second preview, close DM first: preview2 keeps working.
    const preview2Open = await h.runtime.openCampaign(created.campaignId, {
      previewAsMemberId: playerId,
    });
    if (preview2Open.status !== 'open') throw new Error('expected preview2');
    const preview2 = preview2Open.handle;
    await dm.close();
    expect(h.counts().closeStoreCalls - countsAfterCreate.closeStoreCalls).toBe(0);
    expect(await preview2.selfAccess()).toEqual({ status: 'ok', role: 'player' });

    // Closing the final handle closes store and assets exactly once.
    await preview2.close();
    expect(h.counts().closeStoreCalls - countsAfterCreate.closeStoreCalls).toBe(1);
    expect(h.counts().closeAssetCalls - countsAfterCreate.closeAssetCalls).toBe(1);
    await h.runtime.close();
  });

  it('syncs device catalog on save, delete, and erase of campaign profile and archives safely', async () => {
    const h = createHarness();
    const created = await h.runtime.createCampaign({
      name: 'Ashfall',
      description: 'DM secret chronicle',
    });
    if (created.status !== 'created') throw new Error('expected created');

    const opened = await h.runtime.openCampaign(created.campaignId);
    if (opened.status !== 'open') throw new Error('expected open');
    const dm = opened.handle;

    expect(Object.isFrozen(dm)).toBe(true);
    expect('store' in dm).toBe(false);
    expect('assets' in dm).toBe(false);
    expect('device' in dm).toBe(false);
    expect('gateway' in dm).toBe(false);
    expect('session' in dm).toBe(false);

    const rawStore = h.stores.get(created.campaignId);
    const getProfileRev = async () => {
      const [rec] = (await rawStore?.get([created.campaignId])) ?? [];
      return rec?.parts.find((p) => p.key === 'profile')?.revision;
    };

    // save-section syncs catalog name.
    const rev1 = await getProfileRev();
    expect(rev1).toBeTruthy();
    if (!rev1) return;
    expect(
      (
        await dm.runCommand('rename', 'save-section', {
          recordId: created.campaignId,
          key: 'profile',
          revisions: [rev1],
          audience: { kind: 'dm' },
          data: { name: 'Ashfall Reborn', cover: null, ruleset: null },
        })
      ).status,
    ).toBe('saved');
    expect((await h.runtime.listCampaigns())[0]?.details?.name).toBe('Ashfall Reborn');

    // Archiving never mutates campaign records.
    const beforeArchive = await rawStore?.query({ by: 'all' });
    await h.runtime.setCampaignArchived(created.campaignId, true);
    expect((await h.runtime.listCampaigns())[0]?.archived).toBe(true);
    expect(await rawStore?.query({ by: 'all' })).toEqual(beforeArchive);
    await h.runtime.setCampaignArchived(created.campaignId, false);
    expect((await h.runtime.listCampaigns())[0]?.archived).toBe(false);

    // delete-section clears stale name from catalog.
    const rev2 = await getProfileRev();
    if (!rev2) return;
    expect(
      (
        await dm.runCommand('del-prof', 'delete-section', {
          recordId: created.campaignId,
          key: 'profile',
          revisions: [rev2],
        })
      ).status,
    ).toBe('saved');
    expect((await h.runtime.listCampaigns())[0]?.details?.name).toBeNull();

    // Restore then erase-section also clears stale name from catalog.
    const rev3 = await getProfileRev();
    if (!rev3) return;
    expect(
      (
        await dm.runCommand('restore-prof', 'save-section', {
          recordId: created.campaignId,
          key: 'profile',
          revisions: [rev3],
          audience: { kind: 'dm' },
          data: { name: 'Ashfall Again', cover: null, ruleset: null },
        })
      ).status,
    ).toBe('saved');
    expect((await h.runtime.listCampaigns())[0]?.details?.name).toBe('Ashfall Again');

    const rev4 = await getProfileRev();
    if (!rev4) return;
    expect(
      (
        await dm.runCommand('erase-prof', 'erase-section', {
          recordId: created.campaignId,
          key: 'profile',
          revisions: [rev4],
        })
      ).status,
    ).toBe('saved');
    expect((await h.runtime.listCampaigns())[0]?.details?.name).toBeNull();

    // Closed methods all reject asynchronously (compatible with .catch()).
    await dm.close();
    await h.runtime.close();
    await expect(
      dm.reviewOracleProposal(
        createOracleProposal({
          id: 'p',
          summary: 's',
          rationale: 'r',
          derivedFromDmContent: false,
          citations: [],
          command: { name: 'create-record', payload: {} },
        }),
        { approved: false, commandId: 'x' },
      ),
    ).rejects.toThrow(/closed/i);
    await expect(h.runtime.repairCatalog()).rejects.toThrow(/closed/i);
    await expect(h.runtime.rebuildCatalog()).rejects.toThrow(/closed/i);
    await expect(dm.listRecords()).rejects.toThrow(/closed/i);
  });

  it('enforces strict asset references, audiences, Oracle isolation, and async TOCTOU checks', async () => {
    let pendingGetGate: Deferred<undefined> | undefined;
    const h = createHarness({
      wrapAssets: (_campaignId, base) => ({
        campaignId: base.campaignId,
        put: (input) => base.put(input),
        async get(id) {
          const result = await base.get(id);
          if (pendingGetGate) {
            await pendingGetGate.promise;
          }
          return result;
        },
        has: (id) => base.has(id),
        stat: (id) => base.stat(id),
        list: () => base.list(),
        delete: (id) => base.delete(id),
        close: () => base.close(),
      }),
    });
    const campA = await h.runtime.createCampaign({ name: 'Campaign A' });
    const campB = await h.runtime.createCampaign({ name: 'Campaign B' });
    if (campA.status !== 'created' || campB.status !== 'created') {
      throw new Error('expected created');
    }
    const openA = await h.runtime.openCampaign(campA.campaignId);
    const openB = await h.runtime.openCampaign(campB.campaignId);
    if (openA.status !== 'open' || openB.status !== 'open') {
      throw new Error('expected open');
    }
    const dmA = openA.handle;
    const dmB = openB.handle;

    const playerId = h.newUuid();
    const otherPlayerId = h.newUuid();
    const spectatorId = h.newUuid();
    for (const [cmdId, memberId, role] of [
      ['add-p1', playerId, 'player'],
      ['add-p2', otherPlayerId, 'player'],
      ['add-sp', spectatorId, 'spectator'],
    ] as const) {
      expect(
        (await dmA.runCommand(cmdId, 'set-access', { memberId, revisions: [], role }))
          .status,
      ).toBe('saved');
    }

    const dmAsset = await dmA.putAsset({ bytes: PNG, mimeType: 'image/png' });
    const partyAsset = await dmA.putAsset({ bytes: OTHER_PNG, mimeType: 'image/png' });
    const uriAsset = await dmA.putAsset({ bytes: THIRD_PNG, mimeType: 'image/png' });
    const namedAsset = await dmA.putAsset({ bytes: FOURTH_PNG, mimeType: 'image/png' });
    const publicAsset = await dmA.putAsset({ bytes: FIFTH_PNG, mimeType: 'image/png' });
    if (
      dmAsset.status !== 'saved' ||
      partyAsset.status !== 'saved' ||
      uriAsset.status !== 'saved' ||
      namedAsset.status !== 'saved' ||
      publicAsset.status !== 'saved'
    ) {
      throw new Error('expected all assets saved');
    }

    // Campaign isolation.
    expect(await dmB.readAsset(dmAsset.id)).toEqual({ status: 'missing' });

    // Published record with public, party, named-user, prose-substring (must NOT authorize!),
    // explicit sable-asset:<sha256>, and DM-only secret sections.
    expect(
      (
        await dmA.runCommand('seed-entry', 'create-record', {
          recordId: h.newUuid(),
          type: 'entry',
          status: 'published',
          sections: [
            {
              key: 'public-sec',
              audience: { kind: 'public' },
              data: { title: 'Public', banner: publicAsset.id },
            },
            {
              key: 'party-sec',
              audience: { kind: 'party' },
              data: {
                name: 'Guide',
                portraitHash: partyAsset.id,
                markdown: `See ![map](sable-asset:${uriAsset.id}) and note prose ${dmAsset.id} here.`,
              },
            },
            {
              key: 'named-sec',
              audience: { kind: 'users', userIds: [playerId] },
              data: { handout: namedAsset.id },
            },
            {
              key: 'secret-sec',
              audience: { kind: 'dm' },
              data: { note: 'ZZZ-SECRET-ORACLE-TOKEN' },
            },
          ],
        })
      ).status,
    ).toBe('saved');

    // Draft record referencing dmAsset in party section: still hidden from players.
    expect(
      (
        await dmA.runCommand('seed-draft', 'create-record', {
          recordId: h.newUuid(),
          type: 'entry',
          status: 'draft',
          sections: [
            {
              key: 'body',
              audience: { kind: 'party' },
              data: { ref: dmAsset.id },
            },
          ],
        })
      ).status,
    ).toBe('saved');

    const p1 = await h.runtime.openCampaign(campA.campaignId, {
      previewAsMemberId: playerId,
    });
    const p2 = await h.runtime.openCampaign(campA.campaignId, {
      previewAsMemberId: otherPlayerId,
    });
    const sp = await h.runtime.openCampaign(campA.campaignId, {
      previewAsMemberId: spectatorId,
    });
    if (p1.status !== 'open' || p2.status !== 'open' || sp.status !== 'open') {
      throw new Error('expected previews open');
    }

    // Prose substring dmAsset.id MUST NOT authorize access!
    expect(await p1.handle.readAsset(dmAsset.id)).toEqual({ status: 'refused' });
    expect(await p1.handle.statAsset(dmAsset.id)).toEqual({ status: 'refused' });

    // Exact 64-hex and explicit sable-asset:<sha256> DO authorize.
    expect((await p1.handle.readAsset(partyAsset.id)).status).toBe('found');
    expect((await p1.handle.readAsset(uriAsset.id)).status).toBe('found');
    expect((await p1.handle.readAsset(publicAsset.id)).status).toBe('found');

    // Named-user audience: playerId allowed, otherPlayerId and spectator refused.
    expect((await p1.handle.readAsset(namedAsset.id)).status).toBe('found');
    expect(await p2.handle.readAsset(namedAsset.id)).toEqual({ status: 'refused' });
    expect(await sp.handle.readAsset(namedAsset.id)).toEqual({ status: 'refused' });

    // Spectator can read public asset, cannot read party-only asset, cannot upload/delete.
    expect((await sp.handle.readAsset(publicAsset.id)).status).toBe('found');
    expect(await sp.handle.readAsset(partyAsset.id)).toEqual({ status: 'refused' });
    expect(await sp.handle.statAsset(partyAsset.id)).toEqual({ status: 'refused' });
    expect((await sp.handle.putAsset({ bytes: PNG, mimeType: 'image/png' })).status).toBe(
      'refused',
    );
    expect((await sp.handle.deleteAsset(publicAsset.id)).status).toBe('refused');

    // AI Oracle zero-leak check.
    const playerSecretQuery = await p1.handle.queryOracle('ZZZ-SECRET-ORACLE-TOKEN');
    expect(playerSecretQuery.status).toBe('ok');
    if (playerSecretQuery.status === 'ok') {
      expect(playerSecretQuery.context.chunks).toEqual([]);
      expect(playerSecretQuery.answer.citations).toEqual([]);
    }
    const playerGuideQuery = await p1.handle.queryOracle('Guide');
    expect(playerGuideQuery.status).toBe('ok');
    if (playerGuideQuery.status === 'ok') {
      expect(playerGuideQuery.context.chunks.length).toBeGreaterThan(0);
      expect(playerGuideQuery.answer.text).not.toContain('ZZZ-SECRET-ORACLE-TOKEN');
    }

    // TOCTOU test 1: revoke player WHILE assets.get is in-flight -> returns refused!
    const rawStoreA = h.stores.get(campA.campaignId);
    const getRev = async (memberId: string) => {
      const [rec] = (await rawStoreA?.get([memberId])) ?? [];
      return rec?.parts.find((p) => p.key === 'access')?.revision;
    };
    const gate1 = deferred<undefined>();
    pendingGetGate = gate1;
    const inFlightRead = p1.handle.readAsset(partyAsset.id);
    const p1Rev = await getRev(playerId);
    if (!p1Rev) throw new Error('missing rev');
    expect(
      (
        await dmA.runCommand('revoke-mid-read', 'set-access', {
          memberId: playerId,
          revisions: [p1Rev],
          role: 'none',
        })
      ).status,
    ).toBe('saved');
    gate1.resolve(undefined);
    pendingGetGate = undefined;
    expect(await inFlightRead).toEqual({ status: 'refused' });

    // TOCTOU test 2: close handle WHILE assets.get is in-flight -> rejects as closed!
    const gate2 = deferred<undefined>();
    pendingGetGate = gate2;
    const inFlightP2 = p2.handle.readAsset(partyAsset.id);
    await p2.handle.close();
    gate2.resolve(undefined);
    pendingGetGate = undefined;
    await expect(inFlightP2).rejects.toThrow(/closed/i);

    await p1.handle.close();
    await sp.handle.close();
    await dmA.close();
    await dmB.close();
    await h.runtime.close();
  });

  it('guards SqliteDevice per-handle closure and verifies SqliteAssetStore corruption check', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    let closeDeviceCalls = 0;
    const sharedInvoke = <T>(command: string): Promise<T> => {
      if (command === 'close_device') closeDeviceCalls += 1;
      if (command === 'take_change_number') return Promise.resolve(1 as T);
      if (command === 'get_campaign_asset') {
        return Promise.resolve({
          status: 'found',
          id: sha256Hex(PNG),
          bytes: Array.from(OTHER_PNG),
          byteLength: OTHER_PNG.byteLength,
          mimeType: 'image/png',
          createdAt: '2026-12-29T10:00:00.000Z',
        } as T);
      }
      return Promise.resolve({ status: 'missing' } as T);
    };

    const d1 = await openSqliteDevice({
      openDevice: () =>
        Promise.resolve({ status: 'open', installationId: id, created: false }),
      invokeFn: sharedInvoke,
    });
    const d2 = await openSqliteDevice({
      openDevice: () =>
        Promise.resolve({ status: 'open', installationId: id, created: false }),
      invokeFn: sharedInvoke,
    });
    if (d1.status !== 'open' || d2.status !== 'open') throw new Error('expected open');

    await d1.device.close();
    expect(closeDeviceCalls).toBe(0); // d2 is still open!
    await expect(d1.device.takeNumber()).rejects.toThrow(/closed/i);
    expect(await d2.device.takeNumber()).toBe(1);
    await d2.device.close();
    expect(closeDeviceCalls).toBe(1);

    const assetPort = openSqliteAssetStore(id, { invokeFn: sharedInvoke });
    expect((await assetPort.get(sha256Hex(PNG))).status).toBe('corrupt');
    expect(await assetPort.get('../escape')).toEqual({
      status: 'invalid',
      reason: 'Invalid asset ID.',
    });
    await assetPort.close();
  });

  it('guards SqliteDevice LockedEntry methods after parent handle close without affecting siblings', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const calls: string[] = [];
    const sharedInvoke = <T>(command: string): Promise<T> => {
      calls.push(command);
      if (command === 'lock_entry') return Promise.resolve(42 as T);
      if (command === 'take_change_number') return Promise.resolve(7 as T);
      return Promise.resolve(null as T);
    };

    const d1 = await openSqliteDevice({
      openDevice: () =>
        Promise.resolve({ status: 'open', installationId: id, created: false }),
      invokeFn: sharedInvoke,
    });
    const d2 = await openSqliteDevice({
      openDevice: () =>
        Promise.resolve({ status: 'open', installationId: id, created: false }),
      invokeFn: sharedInvoke,
    });
    if (d1.status !== 'open' || d2.status !== 'open') throw new Error('expected open');

    const entry = await d1.device.lockEntry(id, 0);
    expect(entry).toBeDefined();
    if (!entry) return;

    await d1.device.close();
    expect(calls).toContain('unlock_entry');
    expect(calls).not.toContain('close_device');

    const beforeEntryCalls = calls.length;
    await expect(entry.read()).rejects.toThrow(/closed/i);
    await expect(entry.save({ state: 'ready' })).rejects.toThrow(/closed/i);
    await expect(entry.remove()).rejects.toThrow(/closed/i);
    await expect(entry.release()).rejects.toThrow(/closed/i);
    // No IPC issued through closed parent handle.
    expect(calls.length).toBe(beforeEntryCalls);

    // Sibling handle remains operational.
    expect(await d2.device.takeNumber()).toBe(7);
    await d2.device.close();
    expect(calls).toContain('close_device');
  });

  it('retains SqliteDevice lock tracking on failed unlock and coalesces concurrent release/close', async () => {
    const id = '11111111-1111-4111-8111-111111111111';

    // 1. Failed unlock_entry keeps the token tracked for retry and for device.close().
    let nextToken = 10;
    let failUnlock = true;
    const events1: string[] = [];
    const invoke1 = <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
      events1.push(
        command === 'unlock_entry' ? `unlock:${String(args?.['token'])}` : command,
      );
      if (command === 'lock_entry') return Promise.resolve(nextToken++ as T);
      if (command === 'unlock_entry' && failUnlock) {
        return Promise.reject(new Error('transient unlock failure'));
      }
      return Promise.resolve(null as T);
    };
    const d1 = await openSqliteDevice({
      openDevice: () =>
        Promise.resolve({ status: 'open', installationId: id, created: false }),
      invokeFn: invoke1,
    });
    if (d1.status !== 'open') throw new Error('expected open');

    const e1 = await d1.device.lockEntry(id, 0);
    if (!e1) throw new Error('expected lock');
    await expect(e1.release()).rejects.toThrow('transient unlock failure');
    failUnlock = false;
    await e1.release();
    await expect(e1.release()).rejects.toThrow(/isn't held/i);
    expect(events1.filter((e) => e === 'unlock:10')).toHaveLength(2);

    const e2 = await d1.device.lockEntry(id, 0);
    if (!e2) throw new Error('expected second lock');
    failUnlock = true;
    await expect(e2.release()).rejects.toThrow('transient unlock failure');
    failUnlock = false;
    await d1.device.close();
    const unlock11Idx = events1.lastIndexOf('unlock:11');
    const closeIdx = events1.indexOf('close_device');
    expect(unlock11Idx).toBeGreaterThan(-1);
    expect(closeIdx).toBeGreaterThan(unlock11Idx);

    // 2. Concurrent device.close() racing with in-flight release() (success path).
    let unlockGate2 = deferred<undefined>();
    const events2: string[] = [];
    let unlockCount2 = 0;
    const invoke2 = <T>(command: string): Promise<T> => {
      events2.push(command);
      if (command === 'lock_entry') return Promise.resolve(20 as T);
      if (command === 'unlock_entry') {
        unlockCount2 += 1;
        return unlockGate2.promise.then(() => null as T);
      }
      return Promise.resolve(null as T);
    };
    const d2 = await openSqliteDevice({
      openDevice: () =>
        Promise.resolve({ status: 'open', installationId: id, created: false }),
      invokeFn: invoke2,
    });
    if (d2.status !== 'open') throw new Error('expected open');
    const entry2 = await d2.device.lockEntry(id, 0);
    if (!entry2) throw new Error('expected lock');

    const releasePromise2 = entry2.release();
    await expect(entry2.read()).rejects.toThrow(/isn't held/i);
    const closePromise2 = d2.device.close();
    expect(unlockCount2).toBe(1);
    expect(events2).not.toContain('close_device');
    unlockGate2.resolve(undefined);
    await Promise.all([releasePromise2, closePromise2]);
    expect(unlockCount2).toBe(1);
    expect(events2.indexOf('close_device')).toBeGreaterThan(
      events2.indexOf('unlock_entry'),
    );

    // 3. Concurrent device.close() racing with in-flight release() (failure path with sibling).
    unlockGate2 = deferred<undefined>();
    let unlockAttempt3 = 0;
    let activeUnlocks3 = 0;
    let maxConcurrentUnlocks3 = 0;
    let closeDeviceCalls3 = 0;
    const invoke3 = <T>(command: string): Promise<T> => {
      if (command === 'lock_entry') return Promise.resolve(30 as T);
      if (command === 'take_change_number') return Promise.resolve(99 as T);
      if (command === 'close_device') {
        closeDeviceCalls3 += 1;
        return Promise.resolve(null as T);
      }
      if (command === 'unlock_entry') {
        unlockAttempt3 += 1;
        activeUnlocks3 += 1;
        maxConcurrentUnlocks3 = Math.max(maxConcurrentUnlocks3, activeUnlocks3);
        const attempt = unlockAttempt3;
        return unlockGate2.promise
          .then(() => {
            if (attempt === 1) throw new Error('first unlock failed');
            return null as T;
          })
          .finally(() => {
            activeUnlocks3 -= 1;
          });
      }
      return Promise.resolve(null as T);
    };
    const d3a = await openSqliteDevice({
      openDevice: () =>
        Promise.resolve({ status: 'open', installationId: id, created: false }),
      invokeFn: invoke3,
    });
    const d3b = await openSqliteDevice({
      openDevice: () =>
        Promise.resolve({ status: 'open', installationId: id, created: false }),
      invokeFn: invoke3,
    });
    if (d3a.status !== 'open' || d3b.status !== 'open') {
      throw new Error('expected open');
    }
    const entry3 = await d3a.device.lockEntry(id, 0);
    if (!entry3) throw new Error('expected lock');

    const release3 = entry3.release();
    const close3a = d3a.device.close();
    expect(unlockAttempt3).toBe(1);
    unlockGate2.resolve(undefined);
    await expect(release3).rejects.toThrow('first unlock failed');
    await close3a;
    expect(unlockAttempt3).toBe(2);
    expect(maxConcurrentUnlocks3).toBe(1);
    expect(closeDeviceCalls3).toBe(0);
    expect(await d3b.device.takeNumber()).toBe(99);
    await d3b.device.close();
    expect(closeDeviceCalls3).toBe(1);

    // 4. Concurrent double entry.release() coalesces onto a single unlock_entry IPC.
    const unlockGate4 = deferred<undefined>();
    let unlockCount4 = 0;
    const invoke4 = <T>(command: string): Promise<T> => {
      if (command === 'lock_entry') return Promise.resolve(40 as T);
      if (command === 'unlock_entry') {
        unlockCount4 += 1;
        return unlockGate4.promise.then(() => null as T);
      }
      return Promise.resolve(null as T);
    };
    const d4 = await openSqliteDevice({
      openDevice: () =>
        Promise.resolve({ status: 'open', installationId: id, created: false }),
      invokeFn: invoke4,
    });
    if (d4.status !== 'open') throw new Error('expected open');
    const entry4 = await d4.device.lockEntry(id, 0);
    if (!entry4) throw new Error('expected lock');

    const r4a = entry4.release();
    const r4b = entry4.release();
    expect(unlockCount4).toBe(1);
    unlockGate4.resolve(undefined);
    await Promise.all([r4a, r4b]);
    await expect(entry4.release()).rejects.toThrow(/isn't held/i);
    await d4.device.close();
  });

  it('prevents concurrent acquireShared refusal, immediate close, and failure races', async () => {
    // Test A & B: Concurrent open with immediate refusal and immediate close.
    let assetGate: Deferred<undefined> | undefined;
    let shouldFailAssets = false;
    const h = createHarness({
      beforeOpenAssets: async () => {
        if (assetGate) await assetGate.promise;
        if (shouldFailAssets) throw new Error('asset adapter failed');
      },
    });
    const created = await h.runtime.createCampaign({ name: 'Race Test' });
    if (created.status !== 'created') throw new Error('expected created');
    const dmOpen = await h.runtime.openCampaign(created.campaignId);
    if (dmOpen.status !== 'open') throw new Error('expected open');
    const playerId = h.newUuid();
    await dmOpen.handle.runCommand('add-p', 'set-access', {
      memberId: playerId,
      revisions: [],
      role: 'player',
    });
    await dmOpen.handle.close();

    // Clear note so first caller with invalid claimLocalDmId fails while second succeeds.
    h.savedDevice.notes.delete(created.campaignId);
    const afterSetup = h.counts();
    assetGate = deferred<undefined>();
    const openA = h.runtime.openCampaign(created.campaignId, {
      claimLocalDmId: h.newUuid(), // Will fail identity validation and release its ref.
    });
    const openB = h.runtime.openCampaign(created.campaignId); // Sole-DM valid open.
    assetGate.resolve(undefined);
    assetGate = undefined;
    const [resA, resB] = await Promise.all([openA, openB]);
    expect(resA.status).toBe('refused');
    expect(resB.status).toBe('open');
    expect(h.counts().openStoreCalls - afterSetup.openStoreCalls).toBe(1);
    expect(h.counts().openAssetCalls - afterSetup.openAssetCalls).toBe(1);
    expect(h.counts().closeStoreCalls - afterSetup.closeStoreCalls).toBe(0);
    expect(h.counts().closeAssetCalls - afterSetup.closeAssetCalls).toBe(0);
    if (resB.status === 'open') {
      expect(await resB.handle.selfAccess()).toEqual({ status: 'ok', role: 'dm' });
      await resB.handle.close();
    }
    expect(h.counts().closeStoreCalls - afterSetup.closeStoreCalls).toBe(1);
    expect(h.counts().closeAssetCalls - afterSetup.closeAssetCalls).toBe(1);

    // Test B: Concurrent open + immediate close on first handle keeps second handle healthy.
    const beforeB = h.counts();
    assetGate = deferred<undefined>();
    const b1 = h.runtime.openCampaign(created.campaignId);
    const b2 = h.runtime.openCampaign(created.campaignId);
    assetGate.resolve(undefined);
    assetGate = undefined;
    const [br1, br2] = await Promise.all([b1, b2]);
    if (br1.status !== 'open' || br2.status !== 'open') {
      throw new Error('expected both open');
    }
    await br1.handle.close();
    expect(h.counts().closeStoreCalls - beforeB.closeStoreCalls).toBe(0);
    expect(await br2.handle.selfAccess()).toEqual({ status: 'ok', role: 'dm' });
    await br2.handle.close();
    expect(h.counts().closeStoreCalls - beforeB.closeStoreCalls).toBe(1);
    expect(h.counts().closeAssetCalls - beforeB.closeAssetCalls).toBe(1);

    // Test C: Re-open after full release acquires a fresh valid handle (no dead reuse).
    const cReopen = await h.runtime.openCampaign(created.campaignId);
    expect(cReopen.status).toBe('open');
    if (cReopen.status === 'open') {
      expect(await cReopen.handle.selfAccess()).toEqual({ status: 'ok', role: 'dm' });
      await cReopen.handle.close();
    }

    // Test D: Concurrent acquisition failure cleans up partially opened store exactly once.
    const beforeD = h.counts();
    assetGate = deferred<undefined>();
    shouldFailAssets = true;
    const d1 = h.runtime.openCampaign(created.campaignId);
    const d2 = h.runtime.openCampaign(created.campaignId);
    assetGate.resolve(undefined);
    assetGate = undefined;
    await expect(d1).rejects.toThrow(/asset adapter failed/i);
    await expect(d2).rejects.toThrow(/asset adapter failed/i);
    expect(h.counts().openStoreCalls - beforeD.openStoreCalls).toBe(1);
    expect(h.counts().closeStoreCalls - beforeD.closeStoreCalls).toBe(1);
    shouldFailAssets = false;
    await h.runtime.close();
  });

  it('prevents leaked handles when runtime.close() races with saveNote or acquisition', async () => {
    // Test E: Shutdown during saveNote (explicit entry barrier, zero timing assumptions).
    let saveNoteEntered: Deferred<undefined> | undefined;
    let saveNoteGate: Deferred<undefined> | undefined;
    const hE = createHarness({
      onSaveNote: async () => {
        saveNoteEntered?.resolve(undefined);
        if (saveNoteGate) await saveNoteGate.promise;
      },
    });
    const cE = await hE.runtime.createCampaign({ name: 'Shutdown Note' });
    if (cE.status !== 'created') throw new Error('expected created');
    const beforeE = hE.counts();
    saveNoteEntered = deferred<undefined>();
    saveNoteGate = deferred<undefined>();
    const openE = hE.runtime.openCampaign(cE.campaignId);
    await saveNoteEntered.promise;
    const closePromiseE = hE.runtime.close();
    saveNoteGate.resolve(undefined);
    saveNoteGate = undefined;
    saveNoteEntered = undefined;
    await expect(openE).rejects.toThrow(/closed/i);
    await closePromiseE;
    expect(hE.counts().openStoreCalls - beforeE.openStoreCalls).toBe(1);
    expect(hE.counts().closeStoreCalls - beforeE.closeStoreCalls).toBe(1);
    expect(hE.counts().openAssetCalls - beforeE.openAssetCalls).toBe(1);
    expect(hE.counts().closeAssetCalls - beforeE.closeAssetCalls).toBe(1);

    // Test F: Shutdown during shared acquisition (paused openAssets via explicit barrier).
    let assetEnteredF: Deferred<undefined> | undefined;
    let assetGateF: Deferred<undefined> | undefined;
    const hF = createHarness({
      beforeOpenAssets: async () => {
        assetEnteredF?.resolve(undefined);
        if (assetGateF) await assetGateF.promise;
      },
    });
    const cF = await hF.runtime.createCampaign({ name: 'Shutdown Assets' });
    if (cF.status !== 'created') throw new Error('expected created');
    const beforeF = hF.counts();
    assetEnteredF = deferred<undefined>();
    assetGateF = deferred<undefined>();
    const openF = hF.runtime.openCampaign(cF.campaignId);
    await assetEnteredF.promise;
    const closePromiseF = hF.runtime.close();
    assetGateF.resolve(undefined);
    assetGateF = undefined;
    assetEnteredF = undefined;
    await expect(openF).rejects.toThrow(/closed/i);
    await closePromiseF;
    expect(hF.counts().openStoreCalls - beforeF.openStoreCalls).toBe(1);
    expect(hF.counts().closeStoreCalls - beforeF.closeStoreCalls).toBe(1);
    expect(hF.counts().openAssetCalls - beforeF.openAssetCalls).toBe(1);
    expect(hF.counts().closeAssetCalls - beforeF.closeAssetCalls).toBe(1);

    // Test G: Concurrent shutdown with multiple pending opens across campaigns.
    let assetEnteredCount = 0;
    const bothEnteredG = deferred<undefined>();
    let assetGateG: Deferred<undefined> | undefined;
    const hG = createHarness({
      beforeOpenAssets: async () => {
        assetEnteredCount += 1;
        if (assetEnteredCount === 2) bothEnteredG.resolve(undefined);
        if (assetGateG) await assetGateG.promise;
      },
    });
    const cG1 = await hG.runtime.createCampaign({ name: 'Multi 1' });
    const cG2 = await hG.runtime.createCampaign({ name: 'Multi 2' });
    if (cG1.status !== 'created' || cG2.status !== 'created') {
      throw new Error('expected created');
    }
    const beforeG = hG.counts();
    assetGateG = deferred<undefined>();
    const pendingG = [
      hG.runtime.openCampaign(cG1.campaignId),
      hG.runtime.openCampaign(cG1.campaignId),
      hG.runtime.openCampaign(cG2.campaignId),
    ];
    await bothEnteredG.promise;
    const closeG = hG.runtime.close();
    assetGateG.resolve(undefined);
    assetGateG = undefined;
    const settledG = await Promise.allSettled(pendingG);
    await closeG;
    expect(settledG.every((s) => s.status === 'rejected')).toBe(true);
    expect(hG.counts().closeStoreCalls - beforeG.closeStoreCalls).toBe(
      hG.counts().openStoreCalls - beforeG.openStoreCalls,
    );
    expect(hG.counts().closeAssetCalls - beforeG.closeAssetCalls).toBe(
      hG.counts().openAssetCalls - beforeG.openAssetCalls,
    );
  });

  it('skips device catalog locking for unauthorized profile edits and checks close post-await', async () => {
    let lockCalls = 0;
    const h = createHarness({
      onLockEntry: () => {
        lockCalls += 1;
      },
    });
    const created = await h.runtime.createCampaign({ name: 'Original Name' });
    if (created.status !== 'created') throw new Error('expected created');
    const dmOpen = await h.runtime.openCampaign(created.campaignId);
    if (dmOpen.status !== 'open') throw new Error('expected open');
    const playerId = h.newUuid();
    await dmOpen.handle.runCommand('add-p', 'set-access', {
      memberId: playerId,
      revisions: [],
      role: 'player',
    });
    const playerOpen = await h.runtime.openCampaign(created.campaignId, {
      previewAsMemberId: playerId,
    });
    if (playerOpen.status !== 'open') throw new Error('expected open');

    const lockBefore = lockCalls;
    expect(
      await playerOpen.handle.runCommand('p-save', 'save-section', {
        recordId: created.campaignId,
        key: 'profile',
        revisions: [],
        audience: { kind: 'party' },
        data: { name: 'Hacked', cover: null, ruleset: null },
      }),
    ).toEqual({ status: 'refused' });
    expect(
      await playerOpen.handle.runCommand('p-del', 'delete-section', {
        recordId: created.campaignId,
        key: 'profile',
        revisions: ['r1'],
      }),
    ).toEqual({ status: 'refused' });
    expect(
      await playerOpen.handle.runCommand('p-erase', 'erase-section', {
        recordId: created.campaignId,
        key: 'profile',
        revisions: ['r1'],
      }),
    ).toEqual({ status: 'refused' });
    // Unauthorized non-DM never touched the device catalog lock.
    expect(lockCalls).toBe(lockBefore);
    expect((await h.runtime.listCampaigns())[0]?.details?.name).toBe('Original Name');

    // Authorized DM edit still synchronizes catalog and locks normally.
    const [campRec] =
      (await h.stores.get(created.campaignId)?.get([created.campaignId])) ?? [];
    const rev = campRec?.parts.find((p) => p.key === 'profile')?.revision;
    if (!rev) throw new Error('missing profile rev');
    expect(
      (
        await dmOpen.handle.runCommand('dm-save', 'save-section', {
          recordId: created.campaignId,
          key: 'profile',
          revisions: [rev],
          audience: { kind: 'dm' },
          data: { name: 'DM Updated', cover: null, ruleset: null },
        })
      ).status,
    ).toBe('saved');
    expect(lockCalls).toBeGreaterThan(lockBefore);
    expect((await h.runtime.listCampaigns())[0]?.details?.name).toBe('DM Updated');

    await playerOpen.handle.close();
    await dmOpen.handle.close();
    await h.runtime.close();
  });

  it('enforces post-await authorization and closure on deferred putAsset, deleteAsset, and statAsset', async () => {
    let putGate: Deferred<undefined> | undefined;
    let deleteGate: Deferred<undefined> | undefined;
    let statGate: Deferred<undefined> | undefined;
    const h = createHarness({
      wrapAssets: (_campaignId, base) => ({
        campaignId: base.campaignId,
        async put(input) {
          if (putGate) await putGate.promise;
          return base.put(input);
        },
        get: (id) => base.get(id),
        has: (id) => base.has(id),
        async stat(id) {
          if (statGate) await statGate.promise;
          return base.stat(id);
        },
        list: () => base.list(),
        async delete(id) {
          if (deleteGate) await deleteGate.promise;
          return base.delete(id);
        },
        close: () => base.close(),
      }),
    });
    const created = await h.runtime.createCampaign({ name: 'Asset TOCTOU' });
    if (created.status !== 'created') throw new Error('expected created');
    const dm1Open = await h.runtime.openCampaign(created.campaignId);
    if (dm1Open.status !== 'open') throw new Error('expected open');
    const dm1 = dm1Open.handle;

    const dm2Id = h.newUuid();
    const playerId = h.newUuid();
    await dm1.runCommand('add-dm2', 'set-access', {
      memberId: dm2Id,
      revisions: [],
      role: 'dm',
    });
    await dm1.runCommand('add-p', 'set-access', {
      memberId: playerId,
      revisions: [],
      role: 'player',
    });
    const dm2Open = await h.runtime.openCampaign(created.campaignId, {
      previewAsMemberId: dm2Id,
    });
    const pOpen = await h.runtime.openCampaign(created.campaignId, {
      previewAsMemberId: playerId,
    });
    if (dm2Open.status !== 'open' || pOpen.status !== 'open') {
      throw new Error('expected open');
    }
    const dm2 = dm2Open.handle;
    const p = pOpen.handle;

    const saved = await dm1.putAsset({ bytes: PNG, mimeType: 'image/png' });
    if (saved.status !== 'saved') throw new Error('expected saved');
    await dm1.runCommand('share-asset', 'create-record', {
      recordId: h.newUuid(),
      type: 'entry',
      status: 'published',
      sections: [{ key: 'body', audience: { kind: 'party' }, data: { img: saved.id } }],
    });

    const getRev = async (memberId: string) => {
      const [rec] = (await h.stores.get(created.campaignId)?.get([memberId])) ?? [];
      return rec?.parts.find((part) => part.key === 'access')?.revision;
    };

    // 1. Deferred statAsset: revoke player while stat is in-flight -> refused.
    statGate = deferred<undefined>();
    const pendingStat = p.statAsset(saved.id);
    const pRev1 = await getRev(playerId);
    if (!pRev1) throw new Error('missing p rev');
    await dm1.runCommand('revoke-p-stat', 'set-access', {
      memberId: playerId,
      revisions: [pRev1],
      role: 'none',
    });
    statGate.resolve(undefined);
    statGate = undefined;
    expect(await pendingStat).toEqual({ status: 'refused' });

    // 2. Deferred putAsset: revoke dm2 while put is in-flight -> refused.
    putGate = deferred<undefined>();
    const pendingPut = dm2.putAsset({ bytes: OTHER_PNG, mimeType: 'image/png' });
    const dm2Rev1 = await getRev(dm2Id);
    if (!dm2Rev1) throw new Error('missing dm2 rev');
    await dm1.runCommand('revoke-dm2-put', 'set-access', {
      memberId: dm2Id,
      revisions: [dm2Rev1],
      role: 'none',
    });
    putGate.resolve(undefined);
    putGate = undefined;
    expect(await pendingPut).toEqual({ status: 'refused' });

    // 3. Deferred deleteAsset: restore dm2, start delete, revoke dm2 -> refused.
    const dm2Rev2 = await getRev(dm2Id);
    if (!dm2Rev2) throw new Error('missing dm2 rev 2');
    await dm1.runCommand('restore-dm2', 'set-access', {
      memberId: dm2Id,
      revisions: [dm2Rev2],
      role: 'dm',
    });
    deleteGate = deferred<undefined>();
    const pendingDelete = dm2.deleteAsset(saved.id);
    const dm2Rev3 = await getRev(dm2Id);
    if (!dm2Rev3) throw new Error('missing dm2 rev 3');
    await dm1.runCommand('revoke-dm2-del', 'set-access', {
      memberId: dm2Id,
      revisions: [dm2Rev3],
      role: 'none',
    });
    deleteGate.resolve(undefined);
    deleteGate = undefined;
    expect(await pendingDelete).toEqual({ status: 'refused' });

    // 4. Deferred putAsset / deleteAsset / statAsset: handle closed mid-flight -> rejects.
    putGate = deferred<undefined>();
    const closedPut = dm1.putAsset({ bytes: THIRD_PNG, mimeType: 'image/png' });
    await dm1.close();
    putGate.resolve(undefined);
    putGate = undefined;
    await expect(closedPut).rejects.toThrow(/closed/i);

    await p.close();
    await dm2.close();
    await h.runtime.close();
  });
});
