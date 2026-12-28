import type { ChangeSet, Check } from '../storage/changes';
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
