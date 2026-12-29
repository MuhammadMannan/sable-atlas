/**
 * Trusted client runtime layer (ADR 0001, 0003, 0004, 0010, 0014).
 *
 * Acts as the single boundary between UI components and privileged platform/storage APIs.
 * - Never trusts caller-supplied roles or user IDs.
 * - Keeps raw `StoragePort`, `AssetPort`, `DevicePort`, `Gateway`, and `Session` private.
 * - Routes reads, writes, asset authorization, and AI Oracle retrieval/proposals strictly
 *   through the core gateway `Session`.
 * - Persists a durable `device.takeNumber()` sequence number on every write attempt.
 * - Reference-counts shared campaign stores/assets across concurrent handles (e.g. DM +
 *   preview-as-player) so closing one handle never breaks another.
 * - Does not implement archive activation or crash-recovery workarounds here.
 */

import {
  accessOf,
  answerFromContext,
  Catalog,
  createCampaign as initCampaignRecord,
  createGateway,
  isValidAssetId,
  MEMBER_TYPE,
  retrieveOracleContext,
  reviewOracleProposal as applyOracleProposal,
  type AssetId,
  type AssetPort,
  type AssetPutInput,
  type Gateway,
  type OracleProposal,
  type ProposalReviewDecision,
  type ProposalReviewResult,
  type Response,
  type Role,
  type Session,
  type Stamp,
  type StoragePort,
} from '@sable/core';
import type {
  CampaignSessionHandle,
  ClientRuntime,
  CreateCampaignInput,
  CreateCampaignResult,
  OpenCampaignOptions,
  OpenCampaignResult,
  OracleQueryResult,
  RuntimeAssetDeleteResult,
  RuntimeAssetPutResult,
  RuntimeAssetReadResult,
  RuntimeAssetStatResult,
  RuntimeCampaignSummary,
  RuntimePorts,
} from './types';

const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PROFILE_COMMANDS = new Set(['save-section', 'delete-section', 'erase-section']);
/**
 * Explicit asset reference token: `sable-asset:<64-char-lowercase-sha256>`.
 * Bounded so arbitrary prose containing a raw SHA-256 substring never grants access.
 */
const ASSET_URI_TOKEN =
  /(?:^|[^0-9a-zA-Z_-])sable-asset:([0-9a-f]{64})(?=$|[^0-9a-fA-F])/g;

function defaultUuid(): string {
  return crypto.randomUUID();
}

function defaultNow(): string {
  return new Date().toISOString();
}

/**
 * Checks whether a gateway-visible section value explicitly references `assetId`.
 * Matches ONLY:
 * 1. An exact 64-character lowercase SHA-256 string (`value.trim() === assetId`), OR
 * 2. An explicit `sable-asset:<64hex>` token bounded on both sides.
 */
function valueContainsAssetId(value: unknown, assetId: string): boolean {
  if (typeof value === 'string') {
    if (value.trim() === assetId) return true;
    ASSET_URI_TOKEN.lastIndex = 0;
    let match = ASSET_URI_TOKEN.exec(value);
    while (match !== null) {
      if (match[1] === assetId) return true;
      match = ASSET_URI_TOKEN.exec(value);
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => valueContainsAssetId(item, assetId));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).some((item) =>
      valueContainsAssetId(item, assetId),
    );
  }
  return false;
}

async function readLiveRole(session: Session): Promise<Role | undefined> {
  const res = await session.handle({ type: 'read', name: 'self-access', payload: {} });
  if (res.status === 'ok' && res.view === 'self') return res.role;
  return undefined;
}

async function isAssetVisibleToViewer(
  session: Session,
  assetId: AssetId,
): Promise<boolean> {
  const res = await session.handle({ type: 'read', name: 'list', payload: {} });
  if (res.status !== 'ok' || res.view !== 'player') return false;
  return res.records.some((record) =>
    record.sections.some((section) => valueContainsAssetId(section.data, assetId)),
  );
}

async function findActiveDmIds(store: StoragePort): Promise<string[]> {
  const members = await store.query({ by: 'type', type: MEMBER_TYPE });
  const dmIds: string[] = [];
  for (const record of members) {
    const access = accessOf(record.header.id, record);
    if (access?.role === 'dm') dmIds.push(record.header.id);
  }
  dmIds.sort();
  return dmIds;
}

function targetsCampaignProfile(
  campaignId: string,
  commandName: string,
  payload: unknown,
): boolean {
  if (!PROFILE_COMMANDS.has(commandName)) return false;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return false;
  }
  const fields = payload as Record<string, unknown>;
  return fields['recordId'] === campaignId && fields['key'] === 'profile';
}

type SharedCampaign = {
  readonly campaignId: string;
  readonly store: StoragePort;
  readonly assets: AssetPort;
  readonly gateway: Gateway;
  readonly closeStore: () => Promise<void>;
  refCount: number;
  released: boolean;
};

type OpeningEntry = {
  promise: Promise<AcquireResult>;
  waiters: number;
};

type AcquireResult =
  | { status: 'ready'; shared: SharedCampaign }
  | { status: 'busy' }
  | { status: 'unavailable'; reason: string };

export function createClientRuntime(ports: RuntimePorts): ClientRuntime {
  const newUuid = ports.newUuid ?? defaultUuid;
  const now = ports.now ?? defaultNow;
  const reportError =
    ports.reportError ??
    ((error: unknown) => {
      console.error('Sable Atlas runtime error:', error);
    });
  const catalog = new Catalog(ports.device, ports.campaigns);
  const activeCampaigns = new Map<string, SharedCampaign>();
  const openingCampaigns = new Map<string, OpeningEntry>();
  const openHandles = new Set<() => Promise<void>>();
  let closed = false;
  const isRuntimeClosed = () => closed;

  const closedRuntimeError = () => new Error('The client runtime is closed.');

  const makeStamp = async (): Promise<Stamp> => ({
    changeId: newUuid(),
    replicaId: ports.device.installationId,
    seq: await ports.device.takeNumber(),
    at: now(),
  });

  const releaseShared = async (shared: SharedCampaign): Promise<void> => {
    if (shared.released || shared.refCount <= 0) return;
    shared.refCount -= 1;
    if (shared.refCount > 0) return;
    shared.released = true;
    if (activeCampaigns.get(shared.campaignId) === shared) {
      activeCampaigns.delete(shared.campaignId);
    }
    await Promise.allSettled([shared.assets.close(), shared.closeStore()]);
  };

  const acquireShared = async (campaignId: string): Promise<AcquireResult> => {
    for (;;) {
      if (isRuntimeClosed()) throw closedRuntimeError();

      const existing = activeCampaigns.get(campaignId);
      if (existing && !existing.released) {
        existing.refCount += 1;
        return { status: 'ready', shared: existing };
      }

      const inFlight = openingCampaigns.get(campaignId);
      if (inFlight) {
        // Reserve this waiter's reference BEFORE awaiting so another waiter failing
        // or closing first can never drop refCount to 0 and close shared prematurely.
        inFlight.waiters += 1;
        const outcome = await inFlight.promise;
        if (outcome.status !== 'ready') return outcome;
        if (isRuntimeClosed()) {
          await releaseShared(outcome.shared);
          throw closedRuntimeError();
        }
        if (
          outcome.shared.released ||
          activeCampaigns.get(campaignId) !== outcome.shared
        ) {
          continue;
        }
        return outcome;
      }

      const entry: OpeningEntry = {
        waiters: 1,
        promise: Promise.resolve({ status: 'unavailable', reason: 'initializing' }),
      };

      const openPromise = (async (): Promise<AcquireResult> => {
        // Inspect BEFORE calling openStore so missing IDs never create empty DBs (ADR 0014).
        const inspection = await ports.campaigns.inspect(campaignId);
        if (isRuntimeClosed()) throw closedRuntimeError();
        if (inspection.status !== 'found') {
          return { status: 'unavailable', reason: inspection.status };
        }

        let openedClose: (() => Promise<void>) | undefined;
        let unavailableReason: string | undefined;
        const catalogOpen = await catalog.open(campaignId, async () => {
          const opened = await ports.openStore(campaignId);
          if (opened.status !== 'open') {
            unavailableReason = opened.reason;
            return undefined;
          }
          openedClose = () => opened.close();
          return opened.store;
        });
        if (isRuntimeClosed()) {
          await openedClose?.().catch(() => undefined);
          throw closedRuntimeError();
        }
        if (catalogOpen.status === 'busy') return { status: 'busy' };
        const store = catalogOpen.store;
        const closeStore = openedClose;
        if (!store || !closeStore) {
          return {
            status: 'unavailable',
            reason: unavailableReason ?? 'Campaign store could not be opened.',
          };
        }

        let assets: AssetPort | undefined;
        try {
          assets = await ports.openAssets(campaignId);
        } catch (error) {
          await closeStore().catch(() => undefined);
          throw error;
        }

        if (isRuntimeClosed()) {
          await Promise.allSettled([assets.close(), closeStore()]);
          throw closedRuntimeError();
        }

        const gateway = createGateway({
          store,
          campaignId,
          stamp: makeStamp,
          report: reportError,
        });

        const shared: SharedCampaign = {
          campaignId,
          store,
          assets,
          gateway,
          closeStore,
          // Pre-reserve one reference for every waiter that joined while opening.
          refCount: entry.waiters,
          released: false,
        };
        activeCampaigns.set(campaignId, shared);
        openingCampaigns.delete(campaignId);
        return { status: 'ready', shared };
      })();

      entry.promise = openPromise;
      openingCampaigns.set(campaignId, entry);
      try {
        const outcome = await openPromise;
        if (outcome.status === 'ready' && isRuntimeClosed()) {
          await releaseShared(outcome.shared);
          throw closedRuntimeError();
        }
        return outcome;
      } finally {
        if (openingCampaigns.get(campaignId) === entry) {
          openingCampaigns.delete(campaignId);
        }
      }
    }
  };

  const makeSessionHandle = (params: {
    shared: SharedCampaign;
    viewerId: string;
    isPreview: boolean;
    session: Session;
  }): CampaignSessionHandle => {
    const { shared, viewerId, isPreview, session } = params;
    const { campaignId, store, assets } = shared;
    let handleClosed = false;

    const isHandleClosed = () => handleClosed || closed;
    const closedHandleError = () => new Error('The campaign session is closed.');

    const close = async (): Promise<void> => {
      if (handleClosed) return;
      handleClosed = true;
      openHandles.delete(close);
      await releaseShared(shared);
    };

    if (isRuntimeClosed()) throw closedRuntimeError();
    openHandles.add(close);

    const handle: CampaignSessionHandle = {
      campaignId,
      viewerId,
      isPreview,

      async selfAccess() {
        if (isHandleClosed()) throw closedHandleError();
        const res = await session.handle({
          type: 'read',
          name: 'self-access',
          payload: {},
        });
        if (isHandleClosed()) throw closedHandleError();
        if (res.status === 'ok' && res.view === 'self') {
          return { status: 'ok', role: res.role };
        }
        return { status: res.status === 'failed' ? 'failed' : 'refused' };
      },

      async readRecords(ids: string[]): Promise<Response> {
        if (isHandleClosed()) throw closedHandleError();
        const res = await session.handle({
          type: 'read',
          name: 'records',
          payload: { ids },
        });
        if (isHandleClosed()) throw closedHandleError();
        return res;
      },

      async listRecords(type?: string): Promise<Response> {
        if (isHandleClosed()) throw closedHandleError();
        const res = await session.handle({
          type: 'read',
          name: 'list',
          payload: type === undefined ? {} : { type },
        });
        if (isHandleClosed()) throw closedHandleError();
        return res;
      },

      async readHistory(recordId: string): Promise<Response> {
        if (isHandleClosed()) throw closedHandleError();
        const res = await session.handle({
          type: 'read',
          name: 'history',
          payload: { recordId },
        });
        if (isHandleClosed()) throw closedHandleError();
        return res;
      },

      async runCommand(
        commandId: string,
        name: string,
        payload: unknown,
      ): Promise<Response> {
        if (isHandleClosed()) throw closedHandleError();
        const execute = () =>
          session.handle({ type: 'command', commandId, name, payload });
        // Keep the device catalog synchronized for save, delete, and erase of profile (ADR 0014).
        if (!targetsCampaignProfile(campaignId, name, payload)) {
          const result = await execute();
          if (isHandleClosed()) throw closedHandleError();
          return result;
        }
        // Avoid acquiring the device catalog lock for unauthorized non-DM callers.
        // The gateway remains the authoritative authorization boundary.
        const role = await readLiveRole(session);
        if (isHandleClosed()) throw closedHandleError();
        if (role !== 'dm') {
          const result = await execute();
          if (isHandleClosed()) throw closedHandleError();
          return result;
        }
        const changed = await catalog.change(campaignId, store, execute);
        if (isHandleClosed()) throw closedHandleError();
        if (changed.status === 'busy') return { status: 'failed' };
        return changed.result;
      },

      async putAsset(input: AssetPutInput): Promise<RuntimeAssetPutResult> {
        if (isHandleClosed()) throw closedHandleError();
        const role = await readLiveRole(session);
        if (isHandleClosed()) throw closedHandleError();
        if (role !== 'dm') return { status: 'refused' };
        const result = await assets.put(input);
        if (isHandleClosed()) throw closedHandleError();
        // AssetPort lacks a cross-store transaction with StoragePort: re-checking live
        // role prevents reporting authorized success after mid-flight revocation even
        // though an already-started adapter write cannot be rolled back.
        const roleAfter = await readLiveRole(session);
        if (isHandleClosed()) throw closedHandleError();
        if (roleAfter !== 'dm') return { status: 'refused' };
        return result;
      },

      async readAsset(id: AssetId): Promise<RuntimeAssetReadResult> {
        if (isHandleClosed()) throw closedHandleError();
        if (!isValidAssetId(id)) {
          return { status: 'invalid', reason: 'Invalid asset ID.' };
        }
        const role = await readLiveRole(session);
        if (isHandleClosed()) throw closedHandleError();
        if (!role) return { status: 'refused' };
        if (role !== 'dm') {
          const visible = await isAssetVisibleToViewer(session, id);
          if (isHandleClosed()) throw closedHandleError();
          if (!visible) return { status: 'refused' };
        }
        const result = await assets.get(id);
        if (isHandleClosed()) throw closedHandleError();
        // Post-read re-check so revocation during async I/O never leaks asset bytes.
        const roleAfter = await readLiveRole(session);
        if (isHandleClosed()) throw closedHandleError();
        if (!roleAfter) return { status: 'refused' };
        if (roleAfter !== 'dm') {
          const visibleAfter = await isAssetVisibleToViewer(session, id);
          if (isHandleClosed()) throw closedHandleError();
          if (!visibleAfter) return { status: 'refused' };
        }
        return result;
      },

      async statAsset(id: AssetId): Promise<RuntimeAssetStatResult> {
        if (isHandleClosed()) throw closedHandleError();
        if (!isValidAssetId(id)) {
          return { status: 'invalid', reason: 'Invalid asset ID.' };
        }
        const role = await readLiveRole(session);
        if (isHandleClosed()) throw closedHandleError();
        if (!role) return { status: 'refused' };
        if (role !== 'dm') {
          const visible = await isAssetVisibleToViewer(session, id);
          if (isHandleClosed()) throw closedHandleError();
          if (!visible) return { status: 'refused' };
        }
        const result = await assets.stat(id);
        if (isHandleClosed()) throw closedHandleError();
        // Post-read re-check so revocation during async I/O never leaks metadata.
        const roleAfter = await readLiveRole(session);
        if (isHandleClosed()) throw closedHandleError();
        if (!roleAfter) return { status: 'refused' };
        if (roleAfter !== 'dm') {
          const visibleAfter = await isAssetVisibleToViewer(session, id);
          if (isHandleClosed()) throw closedHandleError();
          if (!visibleAfter) return { status: 'refused' };
        }
        return result;
      },

      async deleteAsset(id: AssetId): Promise<RuntimeAssetDeleteResult> {
        if (isHandleClosed()) throw closedHandleError();
        if (!isValidAssetId(id)) {
          return { status: 'invalid', reason: 'Invalid asset ID.' };
        }
        const role = await readLiveRole(session);
        if (isHandleClosed()) throw closedHandleError();
        if (role !== 'dm') return { status: 'refused' };
        const result = await assets.delete(id);
        if (isHandleClosed()) throw closedHandleError();
        // AssetPort lacks a cross-store transaction with StoragePort: re-checking live
        // role prevents reporting authorized success after mid-flight revocation even
        // though an already-started adapter delete cannot be rolled back.
        const roleAfter = await readLiveRole(session);
        if (isHandleClosed()) throw closedHandleError();
        if (roleAfter !== 'dm') return { status: 'refused' };
        return result;
      },

      async queryOracle(
        query: string,
        options?: { maxChunks?: number; types?: string[] },
      ): Promise<OracleQueryResult> {
        if (isHandleClosed()) throw closedHandleError();
        const context = await retrieveOracleContext(session, query, options);
        if (isHandleClosed()) throw closedHandleError();
        if ('status' in context) return context;
        return {
          status: 'ok',
          context,
          answer: answerFromContext(context, query),
        };
      },

      async reviewOracleProposal(
        proposal: OracleProposal,
        decision: ProposalReviewDecision,
      ): Promise<ProposalReviewResult> {
        if (isHandleClosed()) throw closedHandleError();
        const result = await applyOracleProposal(session, proposal, decision);
        if (isHandleClosed()) throw closedHandleError();
        return result;
      },

      close,
    };

    return Object.freeze(handle);
  };

  return Object.freeze({
    async listCampaigns(): Promise<RuntimeCampaignSummary[]> {
      if (closed) throw closedRuntimeError();
      const [entries, notes, archivedRows] = await Promise.all([
        catalog.list(),
        ports.device.notes(),
        ports.device.archived(),
      ]);
      const notesByCampaign = new Map(notes.map((n) => [n.campaignId, n]));
      // Installation-wide archive rows use memberId '' (ADR 0014).
      const archivedByCampaign = new Map(
        archivedRows
          .filter((row) => row.memberId === '')
          .map((row) => [row.campaignId, row]),
      );
      return entries.map((entry) => {
        const note = notesByCampaign.get(entry.campaignId);
        const archivedRow = archivedByCampaign.get(entry.campaignId);
        return {
          ...entry,
          lastOpened: note?.lastOpened ?? null,
          memberHint: note?.memberId ?? null,
          archived: archivedRow !== undefined,
          archivedAt: archivedRow?.archivedAt ?? null,
        };
      });
    },

    async createCampaign(input: CreateCampaignInput): Promise<CreateCampaignResult> {
      if (closed) throw closedRuntimeError();
      const name = input.name.trim();
      if (!name) {
        return { status: 'invalid', reason: 'Campaign name is required.' };
      }
      const campaignId = newUuid();
      const dmId = newUuid();
      let closeStore: (() => Promise<void>) | undefined;
      try {
        const created = await catalog.create(campaignId, async () => {
          const opened = await ports.openStore(campaignId);
          if (opened.status !== 'open') {
            throw new Error(`Unable to create campaign store: ${opened.reason}`);
          }
          closeStore = () => opened.close();
          const stamp = await makeStamp();
          const profile: CreateCampaignInput = {
            name,
            ...(input.cover !== undefined ? { cover: input.cover } : {}),
            ...(input.ruleset !== undefined ? { ruleset: input.ruleset } : {}),
            ...(input.description !== undefined
              ? { description: input.description }
              : {}),
          };
          const outcome = await initCampaignRecord(
            opened.store,
            campaignId,
            dmId,
            stamp,
            profile,
          );
          if (outcome === 'exists') {
            throw new Error('Campaign already exists.');
          }
          return opened.store;
        });
        if (created.status !== 'created') {
          return created;
        }
        await ports.device.saveNote({
          campaignId,
          memberId: dmId,
          lastOpened: now(),
        });
        return { status: 'created', campaignId, dmId };
      } finally {
        await closeStore?.();
      }
    },

    async openCampaign(
      campaignId: string,
      options: OpenCampaignOptions = {},
    ): Promise<OpenCampaignResult> {
      if (closed) throw closedRuntimeError();
      if (!UUID_PATTERN.test(campaignId)) {
        return { status: 'refused', reason: 'Invalid campaign ID.' };
      }

      const acquired = await acquireShared(campaignId);
      if (acquired.status !== 'ready') return acquired;
      const { shared } = acquired;
      // Single-shot ownership guard guarantees exactly one releaseShared on every exit path.
      let ownsShared = true;
      const releaseOwned = async (): Promise<void> => {
        if (!ownsShared) return;
        ownsShared = false;
        await releaseShared(shared);
      };

      try {
        if (isRuntimeClosed()) throw closedRuntimeError();
        const notes = await ports.device.notes();
        if (isRuntimeClosed()) throw closedRuntimeError();
        const note = notes.find((n) => n.campaignId === campaignId);
        let localMemberId: string;
        let localRole: Role;

        if (note?.memberId !== undefined && note.memberId !== null) {
          // Recorded member identity exists: NEVER fall back to sole-DM recovery if revoked.
          const role = await readLiveRole(shared.gateway.openSession(note.memberId));
          if (isRuntimeClosed()) throw closedRuntimeError();
          if (!role) {
            await releaseOwned();
            return {
              status: 'refused',
              reason: 'The recorded member no longer has access to this campaign.',
            };
          }
          localMemberId = note.memberId;
          localRole = role;
        } else {
          // ADR 0014: sole-DM recovery runs ONLY when note.memberId is genuinely absent.
          const candidateDmIds = await findActiveDmIds(shared.store);
          if (isRuntimeClosed()) throw closedRuntimeError();
          if (candidateDmIds.length === 0) {
            await releaseOwned();
            return {
              status: 'refused',
              reason: 'No authorized member identity found for this campaign.',
            };
          }
          if (options.claimLocalDmId) {
            if (!candidateDmIds.includes(options.claimLocalDmId)) {
              await releaseOwned();
              return {
                status: 'refused',
                reason: 'Selected member is not an active DM of this campaign.',
              };
            }
            localMemberId = options.claimLocalDmId;
            localRole = 'dm';
          } else if (candidateDmIds.length === 1 && candidateDmIds[0]) {
            localMemberId = candidateDmIds[0];
            localRole = 'dm';
          } else {
            await releaseOwned();
            return { status: 'member-selection-required', candidateDmIds };
          }
        }

        let viewerId = localMemberId;
        let isPreview = false;
        if (options.previewAsMemberId && options.previewAsMemberId !== localMemberId) {
          if (localRole !== 'dm') {
            await releaseOwned();
            return {
              status: 'refused',
              reason: 'Only a DM may preview as another member.',
            };
          }
          viewerId = options.previewAsMemberId;
          isPreview = true;
        }

        if (isRuntimeClosed()) throw closedRuntimeError();

        // Always record the local member identity (never overwrite with preview target).
        await ports.device.saveNote({
          campaignId,
          memberId: localMemberId,
          lastOpened: now(),
        });

        // Re-check AFTER saveNote so runtime.close() racing with saveNote cannot leak a handle.
        if (isRuntimeClosed()) throw closedRuntimeError();

        const session = shared.gateway.openSession(viewerId);
        const handle = makeSessionHandle({
          shared,
          viewerId,
          isPreview,
          session,
        });
        ownsShared = false;
        return { status: 'open', handle };
      } catch (error) {
        await releaseOwned();
        throw error;
      }
    },

    async setCampaignArchived(campaignId: string, archived: boolean): Promise<void> {
      if (closed) throw closedRuntimeError();
      if (!UUID_PATTERN.test(campaignId)) {
        throw new Error('Invalid campaign ID.');
      }
      await ports.device.setArchived(campaignId, archived, now(), '');
    },

    async repairCatalog(): Promise<
      ReturnType<Catalog['repair']> extends Promise<infer T> ? T : never
    > {
      if (closed) throw closedRuntimeError();
      return catalog.repair();
    },

    async rebuildCatalog(): Promise<
      ReturnType<Catalog['rebuild']> extends Promise<infer T> ? T : never
    > {
      if (closed) throw closedRuntimeError();
      return catalog.rebuild();
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await Promise.allSettled([...openHandles].map((fn) => fn()));
      await ports.device.close();
    },
  });
}
