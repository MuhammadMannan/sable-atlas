/**
 * Portable `.sable` campaign archive export and staged import (ADR 0003, 0011, 0014).
 *
 * Archive layout:
 *   manifest.json
 *   records/<type>/<id>.json
 *   assets/<sha256>.<ext>
 *   licenses/ATTRIBUTION.md
 *
 * Security & durability guarantees:
 * - Permanently erased records/sections never enter `gm-full` exports (ADR 0011).
 * - `player-read-only` exports accept ONLY `PlayerRecord[]` from the viewer reader,
 *   omit members, roles, audiences, drafts, authors, revisions, dates, and history,
 *   and are refused on import even if `exportProfile` is tampered with (ADR 0014).
 * - Imports are staged and verified completely (path safety, checksums, manifest, schema,
 *   duplicate IDs, campaign record + DM member invariant) before touching any store.
 * - Replacement requires a succeeding backup callback before any write.
 * - Assets are written before records, and all records commit atomically.
 */

import {
  CAMPAIGN_TYPE,
  MEMBER_TYPE,
  SCHEMA_VERSION,
  type Stamp,
} from '../gateway/access';
import { CONTENT_TYPES, type PlayerRecord } from '../gateway/view';
import { validateValueLinks } from '../links/links';
import type { ChangeSet } from '../storage/changes';
import { copyJson } from '../storage/json';
import { audience as parseAudience, status as parseStatus } from '../storage/parse';
import type { StoragePort } from '../storage/port';
import type { Audience, RecordStatus, StoredRecord } from '../storage/records';
import { matchesHistory } from '../storage/versions';
import {
  DEFAULT_ARCHIVE_LIMITS,
  zipArchiveCodec,
  type ArchiveCodec,
  type ArchiveLimits,
} from './codec';
import { sha256Hex } from './crypto';
import { utf8Decode, utf8Encode } from './utf8';

export const ARCHIVE_FORMAT = 'sable-campaign';
export const ARCHIVE_FORMAT_VERSION = 1;

export type ExportProfile = 'gm-full' | 'player-read-only';

export type ArchiveRulesetRef = {
  id: string;
  version: string;
};

export type ArchiveFileEntry = {
  path: string;
  sha256: string;
  bytes: number;
};

export type ArchiveManifest = {
  format: typeof ARCHIVE_FORMAT;
  formatVersion: number;
  minReaderVersion: number;
  campaignId: string;
  exportedAt: string;
  exportProfile: ExportProfile;
  rulesets: ArchiveRulesetRef[];
  files: ArchiveFileEntry[];
};

export interface ArchiveAssetStore {
  get(hash: string): Promise<Uint8Array | undefined>;
  put(hash: string, bytes: Uint8Array): Promise<void>;
}

export type ArchiveAssetRef = {
  hash: string;
  ext: string;
};

type ExportedGmRecord = {
  id: string;
  campaignId: string;
  type: string;
  schemaVersion: number;
  status: RecordStatus;
  createdBy: string;
  deletedAt?: string;
  sections: {
    key: string;
    audience: Audience;
    data: unknown;
    deletedAt?: string;
  }[];
};

type ExportedPlayerRecord = {
  id: string;
  type: string;
  sections: { key: string; data: unknown }[];
};

const KNOWN_TYPES = new Set([...CONTENT_TYPES, CAMPAIGN_TYPE, MEMBER_TYPE]);
const SHA256_RE = /^[0-9a-f]{64}$/;
const EXT_RE = /^[a-z0-9]{1,10}$/;

const ATTRIBUTION_MD = `# Attribution

This archive was exported by Sable Atlas (AGPL-3.0-only).
The campaign content, maps, notes, and assets inside belong to their creators.
`;

function extractAssetRefs(value: unknown, out: Map<string, ArchiveAssetRef>): void {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
    } else if (typeof cur === 'object' && cur !== null) {
      const obj = cur as Record<string, unknown>;
      const hash = obj['assetHash'];
      if (typeof hash === 'string' && SHA256_RE.test(hash) && !out.has(hash)) {
        const mime = typeof obj['mimeType'] === 'string' ? obj['mimeType'] : '';
        out.set(hash, { hash, ext: extFromMime(mime) });
      }
      for (const v of Object.values(obj)) stack.push(v);
    }
  }
}

function extFromMime(mime: string): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    case 'model/gltf-binary':
      return 'glb';
    case 'model/gltf+json':
      return 'gltf';
    case 'application/pdf':
      return 'pdf';
    case 'application/json':
      return 'json';
    case 'text/markdown':
      return 'md';
    case 'text/plain':
      return 'txt';
    default:
      return 'bin';
  }
}

async function buildArchiveBytes(
  campaignId: string,
  exportedAt: string,
  exportProfile: ExportProfile,
  rulesets: readonly ArchiveRulesetRef[],
  entries: Map<string, Uint8Array>,
  assetRefs: Map<string, ArchiveAssetRef>,
  assets: ArchiveAssetStore | undefined,
  codec: ArchiveCodec,
): Promise<Uint8Array> {
  if (assets) {
    for (const ref of assetRefs.values()) {
      const bytes = await assets.get(ref.hash);
      if (bytes) {
        entries.set(`assets/${ref.hash}.${ref.ext}`, bytes);
      }
    }
  }
  entries.set('licenses/ATTRIBUTION.md', utf8Encode(ATTRIBUTION_MD));

  const manifestFiles: ArchiveFileEntry[] = [...entries.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, data]) => ({
      path,
      sha256: sha256Hex(data),
      bytes: data.length,
    }));

  const manifest: ArchiveManifest = {
    format: ARCHIVE_FORMAT,
    formatVersion: ARCHIVE_FORMAT_VERSION,
    minReaderVersion: 1,
    campaignId,
    exportedAt,
    exportProfile,
    rulesets: [...rulesets],
    files: manifestFiles,
  };
  entries.set('manifest.json', utf8Encode(JSON.stringify(manifest, null, 2)));
  return codec.encode(entries);
}

/**
 * Exports a full DM backup (`gm-full`). Strips permanently erased records and sections
 * and excludes change history so erased content never enters exports (ADR 0011).
 */
export async function exportGmFullArchive(options: {
  campaignId: string;
  exportedAt: string;
  rulesets: readonly ArchiveRulesetRef[];
  records: readonly StoredRecord[];
  assets?: ArchiveAssetStore;
  codec?: ArchiveCodec;
}): Promise<Uint8Array> {
  const {
    campaignId,
    exportedAt,
    rulesets,
    records,
    assets,
    codec = zipArchiveCodec,
  } = options;
  const entries = new Map<string, Uint8Array>();
  const assetRefs = new Map<string, ArchiveAssetRef>();

  const sorted = [...records].sort((a, b) =>
    a.header.id < b.header.id ? -1 : a.header.id > b.header.id ? 1 : 0,
  );
  for (const record of sorted) {
    if ('erased' in record.header) continue;
    const { header } = record;
    const sections = record.parts
      .filter(
        (part): part is Exclude<typeof part, { erased: true }> => !('erased' in part),
      )
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((part) => {
        extractAssetRefs(part.data, assetRefs);
        return {
          key: part.key,
          audience: part.audience,
          data: copyJson(part.data),
          ...(part.deletedAt ? { deletedAt: part.deletedAt } : {}),
        };
      });

    const payload: ExportedGmRecord = {
      id: header.id,
      campaignId: header.campaignId,
      type: header.type,
      schemaVersion: header.schemaVersion,
      status: header.status,
      createdBy: header.createdBy,
      ...(header.deletedAt ? { deletedAt: header.deletedAt } : {}),
      sections,
    };
    entries.set(
      `records/${header.type}/${header.id}.json`,
      utf8Encode(JSON.stringify(payload)),
    );
  }

  return buildArchiveBytes(
    campaignId,
    exportedAt,
    'gm-full',
    rulesets,
    entries,
    assetRefs,
    assets,
    codec,
  );
}

/**
 * Exports a safe player read-only copy (`player-read-only`).
 * Accepts ONLY `PlayerRecord[]` from the viewer-specific reader (ADR 0014).
 * Contains no members, roles, audiences, drafts, authors, revisions, or history.
 */
export async function exportPlayerReadOnlyArchive(options: {
  campaignId: string;
  exportedAt: string;
  rulesets: readonly ArchiveRulesetRef[];
  playerRecords: readonly PlayerRecord[];
  assets?: ArchiveAssetStore;
  codec?: ArchiveCodec;
}): Promise<Uint8Array> {
  const {
    campaignId,
    exportedAt,
    rulesets,
    playerRecords,
    assets,
    codec = zipArchiveCodec,
  } = options;
  const entries = new Map<string, Uint8Array>();
  const assetRefs = new Map<string, ArchiveAssetRef>();

  const sorted = [...playerRecords]
    .filter((r) => r.type !== MEMBER_TYPE)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (const record of sorted) {
    const sections = [...record.sections]
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((s) => {
        extractAssetRefs(s.data, assetRefs);
        return { key: s.key, data: copyJson(s.data) };
      });
    const payload: ExportedPlayerRecord = {
      id: record.id,
      type: record.type,
      sections,
    };
    entries.set(
      `records/${record.type}/${record.id}.json`,
      utf8Encode(JSON.stringify(payload)),
    );
  }

  return buildArchiveBytes(
    campaignId,
    exportedAt,
    'player-read-only',
    rulesets,
    entries,
    assetRefs,
    assets,
    codec,
  );
}

export type ImportRejectionCode =
  | 'corrupt-archive'
  | 'invalid-manifest'
  | 'unsupported-version'
  | 'player-export-not-importable'
  | 'missing-file'
  | 'unexpected-file'
  | 'checksum-mismatch'
  | 'size-mismatch'
  | 'invalid-record'
  | 'duplicate-id'
  | 'missing-campaign-record'
  | 'missing-dm-member'
  | 'campaign-id-collision';

export type StagedImport = {
  mode: 'new-campaign' | 'replace-existing';
  targetCampaignId: string;
  sourceCampaignId: string;
  requiresBackup: boolean;
  manifest: ArchiveManifest;
  records: ExportedGmRecord[];
  assets: Map<string, Uint8Array>;
  warnings: string[];
};

export type StageImportResult =
  | { status: 'ready'; staged: StagedImport }
  | { status: 'rejected'; code: ImportRejectionCode; reason: string };

export type StageImportOptions = {
  mode?: 'new-campaign' | 'replace-existing';
  newCampaignId?: string;
  existingCampaignIds?: ReadonlySet<string>;
  codec?: ArchiveCodec;
  limits?: ArchiveLimits;
};

const reject = (code: ImportRejectionCode, reason: string): StageImportResult => ({
  status: 'rejected',
  code,
  reason,
});

/**
 * Validates and stages a `.sable` archive for import without modifying any store.
 * Accepts only `gm-full` archives with a valid campaign record and at least one DM member.
 */
export function stageSableImport(
  archiveBytes: Uint8Array,
  options: StageImportOptions = {},
): StageImportResult {
  const codec = options.codec ?? zipArchiveCodec;
  const limits = options.limits ?? DEFAULT_ARCHIVE_LIMITS;
  const mode = options.mode ?? 'new-campaign';

  let files: Map<string, Uint8Array>;
  try {
    files = codec.decode(archiveBytes, limits);
  } catch (error) {
    return reject(
      'corrupt-archive',
      error instanceof Error ? error.message : 'Unable to decode archive.',
    );
  }

  const manifestBytes = files.get('manifest.json');
  if (!manifestBytes) {
    return reject('invalid-manifest', 'Archive is missing manifest.json.');
  }

  let parsedManifest: ArchiveManifest;
  try {
    parsedManifest = parseManifest(JSON.parse(utf8Decode(manifestBytes)) as unknown);
  } catch (error) {
    return reject(
      'invalid-manifest',
      error instanceof Error ? error.message : 'Manifest is invalid.',
    );
  }

  if (parsedManifest.minReaderVersion > ARCHIVE_FORMAT_VERSION) {
    return reject(
      'unsupported-version',
      `Archive requires reader version ${String(parsedManifest.minReaderVersion)}, but this version supports up to ${String(ARCHIVE_FORMAT_VERSION)}.`,
    );
  }

  const warnings: string[] = [];
  if (parsedManifest.formatVersion > ARCHIVE_FORMAT_VERSION) {
    warnings.push(
      `Archive format version ${String(parsedManifest.formatVersion)} is newer than ${String(ARCHIVE_FORMAT_VERSION)}; unknown optional metadata may be ignored.`,
    );
  }

  if (parsedManifest.exportProfile !== 'gm-full') {
    return reject(
      'player-export-not-importable',
      'Only full DM archives ("gm-full") can be imported.',
    );
  }

  // Verify manifest file list matches archive contents exactly + verify byte lengths & SHA-256.
  const listedPaths = new Set<string>();
  for (const entry of parsedManifest.files) {
    if (listedPaths.has(entry.path)) {
      return reject('invalid-manifest', `Duplicate manifest file entry "${entry.path}".`);
    }
    listedPaths.add(entry.path);
    const data = files.get(entry.path);
    if (!data) {
      return reject('missing-file', `Manifest references missing file "${entry.path}".`);
    }
    if (data.length !== entry.bytes) {
      return reject('size-mismatch', `Size mismatch for "${entry.path}".`);
    }
    if (sha256Hex(data) !== entry.sha256) {
      return reject(
        'checksum-mismatch',
        `SHA-256 checksum mismatch for "${entry.path}".`,
      );
    }
  }
  for (const path of files.keys()) {
    if (path === 'manifest.json') continue;
    if (!listedPaths.has(path)) {
      return reject('unexpected-file', `Archive contains unlisted file "${path}".`);
    }
  }

  // Parse and validate every record file.
  const records: ExportedGmRecord[] = [];
  const seenIds = new Set<string>();
  const assets = new Map<string, Uint8Array>();

  for (const [path, data] of files) {
    if (path === 'manifest.json' || path === 'licenses/ATTRIBUTION.md') continue;
    if (path.startsWith('assets/')) {
      const filename = path.slice('assets/'.length);
      const dot = filename.indexOf('.');
      const hash = dot > 0 ? filename.slice(0, dot) : '';
      const ext = dot > 0 ? filename.slice(dot + 1) : '';
      if (!SHA256_RE.test(hash) || !EXT_RE.test(ext)) {
        return reject('invalid-manifest', `Invalid asset filename "${path}".`);
      }
      if (sha256Hex(data) !== hash) {
        return reject(
          'checksum-mismatch',
          `Asset content does not match hash "${hash}".`,
        );
      }
      assets.set(hash, data);
      continue;
    }
    if (!path.startsWith('records/') || !path.endsWith('.json')) {
      return reject('unexpected-file', `Unexpected file path "${path}".`);
    }
    const parts = path.split('/');
    if (parts.length !== 3) {
      return reject('invalid-record', `Invalid record path "${path}".`);
    }
    const pathType = parts[1] ?? '';
    const pathId = (parts[2] ?? '').slice(0, -'.json'.length);

    let rec: ExportedGmRecord;
    try {
      rec = parseExportedGmRecord(
        JSON.parse(utf8Decode(data)) as unknown,
        parsedManifest.campaignId,
      );
    } catch (error) {
      return reject(
        'invalid-record',
        `Invalid record "${path}": ${error instanceof Error ? error.message : 'malformed JSON'}`,
      );
    }
    if (rec.type !== pathType || rec.id !== pathId) {
      return reject('invalid-record', `Record path "${path}" does not match its header.`);
    }
    if (rec.schemaVersion > SCHEMA_VERSION) {
      return reject(
        'unsupported-version',
        `Record "${rec.id}" uses schema version ${String(rec.schemaVersion)} (max supported: ${String(SCHEMA_VERSION)}).`,
      );
    }
    if (seenIds.has(rec.id)) {
      return reject('duplicate-id', `Duplicate record ID "${rec.id}".`);
    }
    seenIds.add(rec.id);
    records.push(rec);
  }

  // Must contain the campaign's own record AND at least one published DM member (ADR 0014).
  const campaignRec = records.find(
    (r) => r.id === parsedManifest.campaignId && r.type === CAMPAIGN_TYPE,
  );
  if (!campaignRec) {
    return reject('missing-campaign-record', 'Archive is missing the campaign record.');
  }
  if (campaignRec.deletedAt !== undefined) {
    return reject('invalid-record', 'The campaign record itself cannot be soft-deleted.');
  }
  const hasDm = records.some(
    (r) =>
      r.type === MEMBER_TYPE &&
      r.status === 'published' &&
      !r.deletedAt &&
      r.sections.some(
        (s) =>
          s.key === 'access' &&
          !s.deletedAt &&
          (s.data as { role?: unknown } | null)?.role === 'dm',
      ),
  );
  if (!hasDm) {
    return reject(
      'missing-dm-member',
      'Archive must contain at least one published DM member record.',
    );
  }

  // Deliberate campaign ID collision handling.
  const existing = options.existingCampaignIds ?? new Set<string>();
  const targetCampaignId =
    mode === 'new-campaign'
      ? (options.newCampaignId ?? parsedManifest.campaignId)
      : parsedManifest.campaignId;
  if (!targetCampaignId) {
    return reject('invalid-manifest', 'Target campaign ID cannot be empty.');
  }
  if (mode === 'new-campaign' && existing.has(targetCampaignId)) {
    return reject(
      'campaign-id-collision',
      `Campaign ID "${targetCampaignId}" already exists. Provide a new campaign ID.`,
    );
  }

  return {
    status: 'ready',
    staged: {
      mode,
      targetCampaignId,
      sourceCampaignId: parsedManifest.campaignId,
      requiresBackup: mode === 'replace-existing',
      manifest: parsedManifest,
      records,
      assets,
      warnings,
    },
  };
}

/**
 * Isolated staging area for both records and binary assets during `.sable` import.
 *
 * `stagingId` is a unique, stable identifier for this staging generation shared by its
 * staged records and staged assets. An identifier alone does NOT provide crash recovery:
 * platform adapters remain responsible for durable generation tracking, atomic activation,
 * and startup/open reconciliation.
 */
export type StagedImportArea = {
  readonly stagingId: string;
  readonly store: StoragePort;
  readonly assets: ArchiveAssetStore;
};

/**
 * Explicit outcome of promoting a staged generation into the live campaign.
 *
 * - `activated`: both campaign records and assets are known to be active together.
 * - `not-activated`: the adapter guarantees that the staging generation did NOT become
 *   active and that the previous generation remains authoritative.
 * - `indeterminate`: the adapter cannot establish whether activation completed (including
 *   partial swaps or interrupted acknowledgements). Core MUST NOT discard staging.
 */
export type ActivateStagingResult =
  | { status: 'activated'; cleanupPrevious?: () => Promise<void> }
  | { status: 'not-activated'; reason: string }
  | { status: 'indeterminate'; reason: string };

/**
 * Platform adapter boundary for committing a validated `StagedImport`.
 *
 * Future platform adapter responsibilities (outside `packages/core`):
 * - Associate staged records and staged assets with one generation (`stagingId`).
 * - Preserve the previous generation untouched until activation is known to have succeeded.
 * - Use one durable activation boundary binding records and assets together so a campaign
 *   can never expose records and assets from different import generations.
 * - Treat any ambiguous activation outcome (including post-mutation or interrupted
 *   acknowledgement errors) as `{ status: 'indeterminate' }`, never `{ status: 'not-activated' }`.
 * - Make `discardStaging` idempotent and prevent it from deleting the active generation.
 * - Reconcile incomplete staging generations and superseded previous generations during
 *   startup/open rather than relying solely on the ephemeral `cleanupPrevious` callback.
 *
 * Architectural direction for future adapters (not implemented here; layout version 1 stays
 * locked per ADR 0003 & ADR 0014):
 * - Browser / IndexedDB: generation-scoped campaign DB (`sable-campaign-<campaignId>-<N>`)
 *   and assets bound to a single completion-marker DB
 *   (`sable-campaign-<campaignId>-<N>-complete`), following the existing ADR 0014
 *   numbered-copy + completion-marker idiom without bumping layout version 1.
 * - Desktop / SQLite + local files: generation-scoped directory (`gen-<N>/` holding both
 *   `campaign.db` and `assets/`) flipped atomically via a single durable completion marker
 *   or atomic pointer rename after `fsync`.
 */
export type CommitImportTarget = {
  openStaging: (campaignId: string) => Promise<StagedImportArea>;
  activateStaging: (
    campaignId: string,
    staging: StagedImportArea,
  ) => Promise<ActivateStagingResult>;
  discardStaging: (campaignId: string, stagingId: string) => Promise<void>;
  stamp: () => Stamp;
  actorId: string;
  backupBeforeReplace?: (campaignId: string) => Promise<void>;
};

export type CommitImportResult =
  | {
      status: 'imported';
      campaignId: string;
      recordCount: number;
      assetCount: number;
      /** Present only if activation succeeded and best-effort cleanup of the previous store failed. */
      cleanupWarning?: string;
    }
  | { status: 'backup-failed'; reason: string }
  | { status: 'commit-failed'; reason: string }
  | {
      status: 'indeterminate';
      campaignId: string;
      stagingId: string;
      reason: string;
    };

/**
 * Commits a validated `StagedImport` through six distinct phases:
 * 1. Backup-before-replace (required for `replace-existing`).
 * 2. Open isolated staging (`stagingId`, `store`, `assets`).
 * 3. Write assets to `staging.assets`, then records and tombstones to `staging.store`.
 * 4. Verify history (`matchesHistory`) and soft-deletion state (`deletedAt`, `restorable`).
 * 5. Activate staging using the explicit three-way `ActivateStagingResult`.
 * 6. Best-effort cleanup of the previous generation (`cleanupPrevious`).
 *
 * Core guarantees:
 * - For `replace-existing`, `backupBeforeReplace` MUST succeed before `openStaging` runs.
 * - Pre-activation failures (Phases 3–4) call `discardStaging(campaignId, stagingId)` at
 *   most once and never invoke `activateStaging`.
 * - An explicit `{ status: 'not-activated' }` calls `discardStaging` at most once and
 *   returns `{ status: 'commit-failed', reason }`.
 * - `{ status: 'indeterminate' }` or any unexpected thrown exception from `activateStaging`
 *   NEVER calls `discardStaging` and returns `{ status: 'indeterminate', campaignId, stagingId, reason }`.
 * - `{ status: 'activated' }` NEVER calls `discardStaging`; any failure in the optional
 *   `cleanupPrevious` hook returns `{ status: 'imported', cleanupWarning }`.
 *
 * Platform-dependent guarantees (not enforceable inside `packages/core`):
 * - Isolation, durability, and single-boundary atomicity across records and assets.
 * - Crash cleanup of orphaned/superseded generations on startup/open.
 * - Durability of `backupBeforeReplace`.
 */
export async function commitStagedImport(
  staged: StagedImport,
  target: CommitImportTarget,
): Promise<CommitImportResult> {
  // Phase 1: Backup-before-replace.
  if (staged.requiresBackup) {
    if (!target.backupBeforeReplace) {
      return {
        status: 'backup-failed',
        reason:
          'Replacing an existing campaign requires a backup-before-replace handler.',
      };
    }
    try {
      await target.backupBeforeReplace(staged.targetCampaignId);
    } catch (error) {
      return {
        status: 'backup-failed',
        reason: error instanceof Error ? error.message : 'Backup before replace failed.',
      };
    }
  }

  // Phase 2: Open isolated staging (no staging object exists if this throws).
  let staging: StagedImportArea;
  try {
    staging = await target.openStaging(staged.targetCampaignId);
  } catch (error) {
    return {
      status: 'commit-failed',
      reason: error instanceof Error ? error.message : 'Unable to open staging area.',
    };
  }
  if (staging.stagingId.trim().length === 0) {
    return {
      status: 'commit-failed',
      reason: 'Staging area must provide a non-empty stagingId.',
    };
  }

  let discarded = false;
  const discardPreActivation = async () => {
    if (discarded) return;
    discarded = true;
    try {
      await target.discardStaging(staged.targetCampaignId, staging.stagingId);
    } catch {
      // Never mask the original import error or retry discard.
    }
  };

  // Phases 3 & 4: Write assets/records and verify history/tombstones.
  // Activation is deliberately outside this try/catch so ambiguous activation
  // errors can NEVER trigger pre-activation discard.
  try {
    // Write assets into the ISOLATED staging asset store BEFORE records (ADR 0003).
    for (const [hash, bytes] of staged.assets) {
      await staging.assets.put(hash, bytes);
    }

    const stagingStore = staging.store;

    const putStamp = target.stamp();
    const putChangeId = putStamp.changeId;
    const putOps: ChangeSet['ops'] = [];
    const partRevisions = new Map<string, Map<string, string>>();
    const tombstonedSectionsByAt = new Map<
      string,
      { recordId: string; key: string; parent: string }[]
    >();
    const tombstonedRecordsByAt = new Map<
      string,
      { recordId: string; parent: string; sectionKeys: string[] }[]
    >();

    for (const rec of staged.records) {
      const mappedId =
        rec.id === staged.sourceCampaignId ? staged.targetCampaignId : rec.id;
      putOps.push({
        target: { kind: 'header', recordId: mappedId },
        parents: [],
        action: 'put',
        value: {
          campaignId: staged.targetCampaignId,
          type: rec.type,
          schemaVersion: rec.schemaVersion,
          status: rec.status,
          createdBy: rec.createdBy,
        },
      });
      const revMap = new Map<string, string>();
      partRevisions.set(mappedId, revMap);

      for (const sec of rec.sections) {
        putOps.push({
          target: { kind: 'part', recordId: mappedId, key: sec.key },
          parents: [],
          action: 'put',
          value: { audience: sec.audience, data: copyJson(sec.data) },
        });
        revMap.set(sec.key, putChangeId);
        if (sec.deletedAt !== undefined) {
          const list = tombstonedSectionsByAt.get(sec.deletedAt) ?? [];
          list.push({ recordId: mappedId, key: sec.key, parent: putChangeId });
          tombstonedSectionsByAt.set(sec.deletedAt, list);
        }
      }
      if (rec.deletedAt !== undefined) {
        const list = tombstonedRecordsByAt.get(rec.deletedAt) ?? [];
        list.push({
          recordId: mappedId,
          parent: putChangeId,
          sectionKeys: rec.sections.map((s) => s.key),
        });
        tombstonedRecordsByAt.set(rec.deletedAt, list);
      }
    }

    const putResult = await stagingStore.commit({
      ...putStamp,
      commandId: putChangeId,
      actorId: target.actorId,
      checks: [],
      ops: putOps,
    });
    if (putResult.status !== 'saved') {
      await discardPreActivation();
      return {
        status: 'commit-failed',
        reason: `Staged import put failed with status "${putResult.status}".`,
      };
    }

    // Apply soft-deleted sections inside the staging store before header tombstones so
    // record tombstones cover the exact final revision of every section (ADR 0011).
    for (const [deletedAt, items] of tombstonedSectionsByAt) {
      const s = target.stamp();
      const ops: ChangeSet['ops'] = items.map((item) => ({
        target: { kind: 'part', recordId: item.recordId, key: item.key },
        parents: [item.parent],
        action: 'tombstone',
      }));
      const res = await stagingStore.commit({
        ...s,
        at: deletedAt,
        commandId: s.changeId,
        actorId: target.actorId,
        checks: [],
        ops,
      });
      if (res.status !== 'saved') {
        await discardPreActivation();
        return {
          status: 'commit-failed',
          reason: `Staged section tombstone failed with status "${res.status}".`,
        };
      }
      for (const item of items) {
        partRevisions.get(item.recordId)?.set(item.key, s.changeId);
      }
    }

    // Apply soft-deleted record headers inside the staging store.
    for (const [deletedAt, items] of tombstonedRecordsByAt) {
      const s = target.stamp();
      const ops: ChangeSet['ops'] = items.map((item) => {
        const revMap = partRevisions.get(item.recordId);
        const covers = item.sectionKeys.map((key) => ({
          key,
          revision: revMap?.get(key) ?? putChangeId,
        }));
        return {
          target: { kind: 'header', recordId: item.recordId },
          parents: [item.parent],
          action: 'tombstone',
          covers,
        };
      });
      const res = await stagingStore.commit({
        ...s,
        at: deletedAt,
        commandId: s.changeId,
        actorId: target.actorId,
        checks: [],
        ops,
      });
      if (res.status !== 'saved') {
        await discardPreActivation();
        return {
          status: 'commit-failed',
          reason: `Staged record tombstone failed with status "${res.status}".`,
        };
      }
    }

    // Verify staged store integrity and tombstone preservation before activation.
    const stagedRecords = await stagingStore.query({ by: 'all' });
    const byId = new Map(stagedRecords.map((r) => [r.header.id, r]));
    for (const rec of staged.records) {
      const mappedId =
        rec.id === staged.sourceCampaignId ? staged.targetCampaignId : rec.id;
      const stored = byId.get(mappedId);
      if (!stored) {
        await discardPreActivation();
        return {
          status: 'commit-failed',
          reason: `Staged record "${mappedId}" is missing after commit.`,
        };
      }
      const hist = await stagingStore.history(mappedId);
      if (!matchesHistory(stored, hist)) {
        await discardPreActivation();
        return {
          status: 'commit-failed',
          reason: `Staged record "${mappedId}" does not match its history.`,
        };
      }
      if (rec.deletedAt !== undefined) {
        if (
          !('deletedAt' in stored.header) ||
          stored.header.deletedAt !== rec.deletedAt ||
          !stored.header.restorable?.length
        ) {
          await discardPreActivation();
          return {
            status: 'commit-failed',
            reason: `Staged record "${mappedId}" did not preserve soft-deletion state.`,
          };
        }
      }
      for (const sec of rec.sections) {
        if (sec.deletedAt === undefined) continue;
        const storedPart = stored.parts.find((p) => p.key === sec.key);
        if (
          !storedPart ||
          !('deletedAt' in storedPart) ||
          storedPart.deletedAt !== sec.deletedAt ||
          !storedPart.restorable?.length
        ) {
          await discardPreActivation();
          return {
            status: 'commit-failed',
            reason: `Staged section "${mappedId}/${sec.key}" did not preserve soft-deletion state.`,
          };
        }
      }
    }
  } catch (error) {
    await discardPreActivation();
    return {
      status: 'commit-failed',
      reason: error instanceof Error ? error.message : 'Import commit threw an error.',
    };
  }

  // Phase 5: Activate staging with explicit three-way outcome.
  // Never assume a thrown exception means activation did not happen.
  let activation: ActivateStagingResult;
  try {
    activation = await target.activateStaging(staged.targetCampaignId, staging);
  } catch (error) {
    return {
      status: 'indeterminate',
      campaignId: staged.targetCampaignId,
      stagingId: staging.stagingId,
      reason:
        error instanceof Error
          ? error.message
          : 'Activation threw an unexpected error; outcome is indeterminate.',
    };
  }

  switch (activation.status) {
    case 'not-activated':
      await discardPreActivation();
      return { status: 'commit-failed', reason: activation.reason };
    case 'indeterminate':
      return {
        status: 'indeterminate',
        campaignId: staged.targetCampaignId,
        stagingId: staging.stagingId,
        reason: activation.reason,
      };
    case 'activated':
      break;
  }

  // Phase 6: Best-effort cleanup of the previous generation.
  // Activation succeeded: never discard the newly active staging area.
  let cleanupWarning: string | undefined;
  if (activation.cleanupPrevious) {
    try {
      await activation.cleanupPrevious();
    } catch (error) {
      cleanupWarning =
        error instanceof Error
          ? error.message
          : 'Failed to clean up previous campaign store after activation.';
    }
  }

  return {
    status: 'imported',
    campaignId: staged.targetCampaignId,
    recordCount: staged.records.length,
    assetCount: staged.assets.size,
    ...(cleanupWarning !== undefined ? { cleanupWarning } : {}),
  };
}

function parseManifest(input: unknown): ArchiveManifest {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Manifest must be a JSON object.');
  }
  const m = input as Record<string, unknown>;
  if (m['format'] !== ARCHIVE_FORMAT) {
    throw new Error(`Unsupported archive format "${String(m['format'])}".`);
  }
  const formatVersion = m['formatVersion'];
  const minReaderVersion = m['minReaderVersion'];
  if (
    typeof formatVersion !== 'number' ||
    !Number.isInteger(formatVersion) ||
    formatVersion < 1
  ) {
    throw new Error('Manifest formatVersion must be a positive integer.');
  }
  if (
    typeof minReaderVersion !== 'number' ||
    !Number.isInteger(minReaderVersion) ||
    minReaderVersion < 1
  ) {
    throw new Error('Manifest minReaderVersion must be a positive integer.');
  }
  if (typeof m['campaignId'] !== 'string' || !m['campaignId']) {
    throw new Error('Manifest campaignId is required.');
  }
  if (typeof m['exportedAt'] !== 'string' || !m['exportedAt']) {
    throw new Error('Manifest exportedAt is required.');
  }
  const exportProfile = m['exportProfile'];
  if (exportProfile !== 'gm-full' && exportProfile !== 'player-read-only') {
    throw new Error(`Unknown exportProfile "${String(exportProfile)}".`);
  }
  if (!Array.isArray(m['rulesets']) || !Array.isArray(m['files'])) {
    throw new Error('Manifest rulesets and files must be arrays.');
  }
  const rulesets: ArchiveRulesetRef[] = m['rulesets'].map((item: unknown) => {
    if (typeof item !== 'object' || item === null)
      throw new Error('Invalid ruleset entry.');
    const r = item as Record<string, unknown>;
    if (typeof r['id'] !== 'string' || typeof r['version'] !== 'string') {
      throw new Error('Ruleset entry requires string id and version.');
    }
    return { id: r['id'], version: r['version'] };
  });
  const files: ArchiveFileEntry[] = m['files'].map((item: unknown) => {
    if (typeof item !== 'object' || item === null) throw new Error('Invalid file entry.');
    const f = item as Record<string, unknown>;
    if (
      typeof f['path'] !== 'string' ||
      typeof f['sha256'] !== 'string' ||
      !SHA256_RE.test(f['sha256']) ||
      typeof f['bytes'] !== 'number' ||
      !Number.isInteger(f['bytes']) ||
      f['bytes'] < 0
    ) {
      throw new Error('Manifest file entry is invalid.');
    }
    return { path: f['path'], sha256: f['sha256'], bytes: f['bytes'] };
  });
  return {
    format: ARCHIVE_FORMAT,
    formatVersion,
    minReaderVersion,
    campaignId: m['campaignId'],
    exportedAt: m['exportedAt'],
    exportProfile,
    rulesets,
    files,
  };
}

function parseExportedGmRecord(
  input: unknown,
  expectedCampaignId: string,
): ExportedGmRecord {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Record must be a JSON object.');
  }
  const r = input as Record<string, unknown>;
  if (typeof r['id'] !== 'string' || !r['id']) throw new Error('Record id missing.');
  if (r['campaignId'] !== expectedCampaignId) {
    throw new Error('Record campaignId does not match manifest.');
  }
  if (typeof r['type'] !== 'string' || !KNOWN_TYPES.has(r['type'])) {
    throw new Error(`Unknown record type "${String(r['type'])}".`);
  }
  if (
    typeof r['schemaVersion'] !== 'number' ||
    !Number.isInteger(r['schemaVersion']) ||
    r['schemaVersion'] < 1
  ) {
    throw new Error('Record schemaVersion must be a positive integer.');
  }
  const status = parseStatus(r['status']);
  if (typeof r['createdBy'] !== 'string' || !r['createdBy']) {
    throw new Error('Record createdBy missing.');
  }
  if (!Array.isArray(r['sections'])) throw new Error('Record sections must be an array.');

  const keys = new Set<string>();
  const sections = r['sections'].map((item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error('Section must be an object.');
    }
    const s = item as Record<string, unknown>;
    if (typeof s['key'] !== 'string' || !s['key'])
      throw new Error('Section key missing.');
    if (keys.has(s['key'])) throw new Error(`Duplicate section key "${s['key']}".`);
    keys.add(s['key']);
    const aud = parseAudience(s['audience']);
    const data = copyJson(s['data']);
    const linkCheck = validateValueLinks(data);
    if (!linkCheck.valid) throw new Error(linkCheck.reason);
    let deletedAt: string | undefined;
    if ('deletedAt' in s && s['deletedAt'] !== undefined) {
      if (typeof s['deletedAt'] !== 'string' || !s['deletedAt'].trim()) {
        throw new Error('Section deletedAt must be a non-empty string.');
      }
      deletedAt = s['deletedAt'];
    }
    return {
      key: s['key'],
      audience: aud,
      data,
      ...(deletedAt !== undefined ? { deletedAt } : {}),
    };
  });

  let deletedAt: string | undefined;
  if ('deletedAt' in r && r['deletedAt'] !== undefined) {
    if (typeof r['deletedAt'] !== 'string' || !r['deletedAt'].trim()) {
      throw new Error('Record deletedAt must be a non-empty string.');
    }
    deletedAt = r['deletedAt'];
  }

  return {
    id: r['id'],
    campaignId: expectedCampaignId,
    type: r['type'],
    schemaVersion: r['schemaVersion'],
    status,
    createdBy: r['createdBy'],
    ...(deletedAt !== undefined ? { deletedAt } : {}),
    sections,
  };
}
