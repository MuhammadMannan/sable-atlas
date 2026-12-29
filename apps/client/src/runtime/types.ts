import type {
  AssetDeleteResult,
  AssetId,
  AssetPort,
  AssetPutInput,
  AssetPutResult,
  AssetReadResult,
  AssetStatResult,
  CampaignFinder,
  CampaignProfileInput,
  Checked,
  DevicePort,
  ListedCampaign,
  OracleAnswer,
  OracleContext,
  OracleProposal,
  ProposalReviewDecision,
  ProposalReviewResult,
  Response,
  Role,
  StoragePort,
} from '@sable/core';

export type RuntimeOpenedStore =
  | { status: 'open'; store: StoragePort; close(): Promise<void> }
  | { status: 'unavailable'; reason: string };

/** Privileged ports injected into `createClientRuntime`. Never expose these to UI code. */
export type RuntimePorts = {
  readonly device: DevicePort;
  readonly campaigns: CampaignFinder;
  openStore(campaignId: string): Promise<RuntimeOpenedStore>;
  openAssets(campaignId: string): Promise<AssetPort>;
  newUuid?: () => string;
  now?: () => string;
  reportError?: (error: unknown) => void;
};

export type RuntimeCampaignSummary = ListedCampaign & {
  lastOpened: string | null;
  memberHint: string | null;
  archived: boolean;
  archivedAt: string | null;
};

export type CreateCampaignInput = CampaignProfileInput;

export type CreateCampaignResult =
  | { status: 'created'; campaignId: string; dmId: string }
  | { status: 'busy' }
  | { status: 'exists' }
  | { status: 'invalid'; reason: string };

export type OpenCampaignOptions = {
  /** Required only when a device note is missing and multiple DM members exist (ADR 0014). */
  claimLocalDmId?: string;
  /** Real preview session as another member; allowed only when the local identity is DM. */
  previewAsMemberId?: string;
};

export type OpenCampaignResult =
  | { status: 'open'; handle: CampaignSessionHandle }
  | { status: 'busy' }
  | { status: 'unavailable'; reason: string }
  | { status: 'member-selection-required'; candidateDmIds: string[] }
  | { status: 'refused'; reason: string };

export type RuntimeAssetPutResult = AssetPutResult | { status: 'refused' };
export type RuntimeAssetReadResult = AssetReadResult | { status: 'refused' };
export type RuntimeAssetStatResult = AssetStatResult | { status: 'refused' };
export type RuntimeAssetDeleteResult = AssetDeleteResult | { status: 'refused' };

export type OracleQueryResult =
  | { status: 'ok'; context: OracleContext; answer: OracleAnswer }
  | { status: 'refused' | 'failed' };

/**
 * Capability handle given to UI code for one open campaign session.
 *
 * All reads, writes, asset accesses, and AI Oracle operations are authorized against the
 * live campaign database via the gateway `Session`. Raw `StoragePort`, `AssetPort`,
 * `DevicePort`, `Gateway`, and `Session` references are kept strictly private.
 */
export type CampaignSessionHandle = {
  readonly campaignId: string;
  readonly viewerId: string;
  readonly isPreview: boolean;
  selfAccess(): Promise<{ status: 'ok'; role: Role } | { status: 'refused' | 'failed' }>;
  readRecords(ids: string[]): Promise<Response>;
  listRecords(type?: string): Promise<Response>;
  readHistory(recordId: string): Promise<Response>;
  runCommand(commandId: string, name: string, payload: unknown): Promise<Response>;
  putAsset(input: AssetPutInput): Promise<RuntimeAssetPutResult>;
  readAsset(id: AssetId): Promise<RuntimeAssetReadResult>;
  statAsset(id: AssetId): Promise<RuntimeAssetStatResult>;
  deleteAsset(id: AssetId): Promise<RuntimeAssetDeleteResult>;
  queryOracle(
    query: string,
    options?: { maxChunks?: number; types?: string[] },
  ): Promise<OracleQueryResult>;
  reviewOracleProposal(
    proposal: OracleProposal,
    decision: ProposalReviewDecision,
  ): Promise<ProposalReviewResult>;
  close(): Promise<void>;
};

export type ClientRuntime = {
  listCampaigns(): Promise<RuntimeCampaignSummary[]>;
  createCampaign(input: CreateCampaignInput): Promise<CreateCampaignResult>;
  openCampaign(
    campaignId: string,
    options?: OpenCampaignOptions,
  ): Promise<OpenCampaignResult>;
  setCampaignArchived(campaignId: string, archived: boolean): Promise<void>;
  repairCatalog(): Promise<Checked[]>;
  rebuildCatalog(): Promise<{ campaigns: Checked[]; otherFolders: string[] }>;
  close(): Promise<void>;
};
