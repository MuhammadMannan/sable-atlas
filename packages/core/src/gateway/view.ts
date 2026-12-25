import type { StoredChange } from '../storage/changes';
import { targetKey } from '../storage/parse';
import type {
  Audience,
  HeaderRef,
  HeaderValue,
  PartRef,
  PartValue,
  RecordHeader,
  StoredRecord,
} from '../storage/records';
import { CAMPAIGN_TYPE, MEMBER_TYPE, SCHEMA_VERSION, type Access } from './access';

/** The record types a person can create. Players never receive a type not listed here. */
export const CONTENT_TYPES = ['entry', 'note', 'session', 'map', 'scene'];
const KNOWN_TYPES = [...CONTENT_TYPES, CAMPAIGN_TYPE, MEMBER_TYPE];

/**
 * All that players and spectators receive about a record. Revisions, dates, authors,
 * audiences and drafts are left out, because they can reveal hidden edits or people.
 */
export type PlayerRecord = {
  id: string;
  type: string;
  sections: { key: string; data: unknown }[];
};

/**
 * What one person may see of a record, or nothing if that is how a missing one must look.
 * Denies by default. `history` is needed only if the record has conflicts.
 */
export function playerView(
  access: Access,
  record: StoredRecord,
  history: StoredChange[],
): PlayerRecord | undefined {
  const { header } = record;
  if ('erased' in header || 'deletedAt' in header) return;
  // A newer version of the app may have added something this one doesn't know to hide.
  if (!KNOWN_TYPES.includes(header.type) || header.schemaVersion !== SCHEMA_VERSION)
    return;

  // A conflicted target is shown only if every current version may be seen (ADR 0011).
  const all = <Value>(
    target: HeaderRef | PartRef,
    main: Value,
    maySee: (value: Value) => boolean,
  ) => {
    const others = record.conflicts
      .filter((entry) => targetKey(entry.target) === targetKey(target))
      .map(({ changeId }) => valueIn(history, changeId, target) as Value | undefined);
    return [main, ...others].every((value) => value !== undefined && maySee(value));
  };

  const headerRef: HeaderRef = { kind: 'header', recordId: header.id };
  if (!all<HeaderValue>(headerRef, header, (value) => maySeeRecord(access, value)))
    return;

  const sections = record.parts.flatMap((part) => {
    if ('erased' in part || 'deletedAt' in part) return [];
    const { key, data } = part;
    const ref: PartRef = { kind: 'part', recordId: header.id, key };
    return all<PartValue>(ref, part, ({ audience }) => maySeePart(access, audience))
      ? [{ key, data }]
      : [];
  });
  // Even that a record exists is hidden, unless something in it is visible.
  if (sections.length === 0) return;
  // The stored order can reveal when a section was first written, before it was shared.
  sections.sort((a, b) => compare(a.key, b.key));
  return { id: header.id, type: header.type, sections };
}

/** Sorts records by ID, so the order says nothing about when they were written. */
export function byId(a: { id: string }, b: { id: string }): number {
  return compare(a.id, b.id);
}

function maySeeRecord(
  { userId, role }: Access,
  { status, createdBy }: Pick<RecordHeader, 'status' | 'createdBy'>,
): boolean {
  return status === 'published' || role === 'dm' || createdBy === userId;
}

function maySeePart({ userId, role }: Access, audience: Audience): boolean {
  if (role === 'dm') return true;
  switch (audience.kind) {
    case 'public':
      return true;
    case 'party':
      return role === 'player';
    case 'users':
      return audience.userIds.includes(userId);
    default:
      // DM only, and any audience that a newer version of the app may add.
      return false;
  }
}

/** What a change wrote to a target. Nothing for a deletion or erased content. */
function valueIn(
  history: StoredChange[],
  changeId: string,
  target: HeaderRef | PartRef,
): HeaderValue | PartValue | undefined {
  const op = history
    .find((change) => change.changeId === changeId)
    ?.ops.find((item) => targetKey(item.target) === targetKey(target));
  return op && 'value' in op ? op.value : undefined;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
