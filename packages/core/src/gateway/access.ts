import { validateValueLinks } from '../links/links';
import type { ChangeSet, Check } from '../storage/changes';
import type { StoragePort } from '../storage/port';
import type { PartRef, StoredRecord } from '../storage/records';

export const ROLES = ['dm', 'player', 'spectator'] as const;
export type Role = (typeof ROLES)[number];

/** Who is asking, and what the campaign's own data lets them be right now. */
export type Access = {
  userId: string;
  role: Role;
  /** Added to every change, so it isn't saved if this access changed in the meantime. */
  checks: Check[];
};

/** A member is a record whose ID is the user ID. This section of it holds their role. */
export const ACCESS_KEY = 'access';
export const MEMBER_TYPE = 'member';
export const CAMPAIGN_TYPE = 'campaign';
/** The version of record content this app writes and can show to players. */
export const SCHEMA_VERSION = 1;

export const accessRef = (userId: string): PartRef => ({
  kind: 'part',
  recordId: userId,
  key: ACCESS_KEY,
});

/**
 * Reads a user's access from their member record. Anything unusual means no access: no
 * record, another type of record, a deletion, an unresolved conflict or an unknown role.
 */
export function accessOf(
  userId: string,
  member: StoredRecord | undefined,
): Access | undefined {
  if (!member || member.header.id !== userId || member.conflicts.length > 0) return;
  const { header } = member;
  if ('erased' in header || 'deletedAt' in header) return;
  if (header.type !== MEMBER_TYPE || header.status !== 'published') return;
  const part = member.parts.find(({ key }) => key === ACCESS_KEY);
  if (!part || 'erased' in part || 'deletedAt' in part) return;
  const stored = (part.data as { role?: unknown } | null)?.role;
  const role = ROLES.find((known) => known === stored);
  if (!role) return;
  return {
    userId,
    role,
    checks: [
      { target: { kind: 'header', recordId: userId }, revisions: [header.revision] },
      { target: accessRef(userId), revisions: [part.revision] },
    ],
  };
}

/** What trusted code adds to every change. None of it comes from a request. */
export type Stamp = Pick<ChangeSet, 'changeId' | 'replicaId' | 'seq' | 'at'>;

export type CampaignProfileInput = {
  name: string;
  cover?: string | null;
  ruleset?: string | null;
  description?: string;
};

/**
 * Creates an empty campaign and makes one user its DM. For the app itself, never for a
 * request: it is the only write that nobody's stored access allows. It works once, because
 * the campaign's own record can only be created once.
 */
export async function createCampaign(
  store: StoragePort,
  campaignId: string,
  dmId: string,
  stamp: Stamp,
  profile?: CampaignProfileInput,
): Promise<'created' | 'exists'> {
  const header = (type: string) => ({
    campaignId,
    type,
    schemaVersion: SCHEMA_VERSION,
    status: 'published' as const,
    createdBy: dmId,
  });
  const extraOps: ChangeSet['ops'] = [];
  if (profile) {
    const profileData = {
      name: profile.name,
      cover: profile.cover ?? null,
      ruleset: profile.ruleset ?? null,
    };
    const profileLinks = validateValueLinks(profileData);
    if (!profileLinks.valid) throw new Error(profileLinks.reason);
    extraOps.push({
      target: { kind: 'part', recordId: campaignId, key: 'profile' },
      parents: [],
      action: 'put',
      value: {
        // New campaign content defaults to DM only until explicitly shared (ADR 0004 & 0014).
        audience: { kind: 'dm' },
        data: profileData,
      },
    });
    if (profile.description !== undefined) {
      const descriptionData = { markdown: profile.description };
      const descriptionLinks = validateValueLinks(descriptionData);
      if (!descriptionLinks.valid) throw new Error(descriptionLinks.reason);
      extraOps.push({
        target: { kind: 'part', recordId: campaignId, key: 'description' },
        parents: [],
        action: 'put',
        value: {
          audience: { kind: 'dm' },
          data: descriptionData,
        },
      });
    }
  }
  const result = await store.commit({
    ...stamp,
    commandId: stamp.changeId,
    actorId: dmId,
    checks: [],
    ops: [
      {
        target: { kind: 'header', recordId: campaignId },
        parents: [],
        action: 'put',
        value: header(CAMPAIGN_TYPE),
      },
      ...extraOps,
      {
        target: { kind: 'header', recordId: dmId },
        parents: [],
        action: 'put',
        value: header(MEMBER_TYPE),
      },
      {
        target: accessRef(dmId),
        parents: [],
        action: 'put',
        value: { audience: { kind: 'dm' }, data: { role: 'dm' } },
      },
    ],
  });
  if (result.status === 'saved') return 'created';
  if (result.status === 'conflict' || result.status === 'already-saved') return 'exists';
  throw new Error(`The campaign was not created: ${result.status}.`);
}
