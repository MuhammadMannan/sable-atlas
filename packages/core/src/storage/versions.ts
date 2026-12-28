import type { StoredChange } from './changes';
import { canonicalJson } from './json';
import { targetKey } from './parse';
import type {
  ConflictEntry,
  HeaderRef,
  HeaderValue,
  PartRef,
  PartValue,
  StoredRecord,
  TargetRef,
} from './records';

/** One change to one target. `value` is missing for deletions and erased content. */
export type Version = {
  action: 'put' | 'tombstone' | 'erase';
  parents: string[];
  at: string;
  value?: HeaderValue | PartValue;
  /** Its content was permanently deleted by a later version. */
  erased?: true;
  /** For a record deletion: every part revision it covers. */
  covers?: string[];
};

/** Every version of one target by change ID, in the order this device saved them. */
export type Versions = Map<string, Version>;

export type RecordVersions = { header: Versions; parts: Map<string, Versions> };

/** Sorts a record's changes by target. Permanently deleting a record also writes its parts. */
export function versionsOf(recordId: string, changes: StoredChange[]): RecordVersions {
  const result: RecordVersions = { header: new Map(), parts: new Map() };
  const partVersions = (key: string) => {
    const versions = result.parts.get(key) ?? new Map<string, Version>();
    result.parts.set(key, versions);
    return versions;
  };
  for (const { changeId, at, ops } of changes) {
    for (const op of ops) {
      if (op.target.recordId !== recordId) continue;
      const covers = 'covers' in op ? op.covers : undefined;
      const version: Version = { action: op.action, parents: op.parents, at };
      if ('value' in op) version.value = op.value;
      if ('erased' in op) version.erased = true;
      if (covers) version.covers = covers.map(({ revision }) => revision);
      if (op.target.kind === 'part') {
        partVersions(op.target.key).set(changeId, version);
        continue;
      }
      result.header.set(changeId, version);
      if (op.action !== 'erase') continue;
      for (const key of new Set(covers?.map((covered) => covered.key))) {
        const parents = (covers ?? [])
          .filter((covered) => covered.key === key)
          .map(({ revision }) => revision);
        partVersions(key).set(changeId, { action: 'erase', parents, at });
      }
    }
  }
  return result;
}

/** The versions that no other version replaced. */
function unreplaced(versions: Versions): string[] {
  const replaced = new Set([...versions.values()].flatMap(({ parents }) => parents));
  return [...versions.keys()].filter((changeId) => !replaced.has(changeId));
}

/**
 * Every current version of a target. While a record is deleted, its header also counts each
 * part change that the deletion didn't cover, so nobody can miss an edit made offline.
 */
export function currentVersions(record: RecordVersions, target: TargetRef): string[] {
  if (target.kind === 'part') {
    return unreplaced(record.parts.get(target.key) ?? new Map<string, Version>());
  }
  const current = unreplaced(record.header);
  const deletions = current.filter((id) => record.header.get(id)?.action !== 'put');
  if (deletions.length === 0) return current;
  const covered = new Set(deletions.flatMap((id) => record.header.get(id)?.covers ?? []));
  const uncovered = [...record.parts.values()]
    .flatMap(unreplaced)
    .filter((changeId) => !covered.has(changeId));
  return [...new Set([...current, ...uncovered])];
}

/** A version and everything it descends from, for one target. */
export function withAncestors(versions: Versions, changeIds: string[]): Set<string> {
  const found = new Set<string>();
  const queue = [...changeIds];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (found.has(id) || !versions.has(id)) continue;
    found.add(id);
    queue.push(...(versions.get(id)?.parents ?? []));
  }
  return found;
}

/**
 * The versions whose content a version holds: itself, or for a tombstone every version it
 * deleted. Leaves out erased versions, and any that another one in the list replaced.
 */
function contentVersions(versions: Versions, changeId: string): string[] {
  const version = versions.get(changeId);
  if (version?.value) return [changeId];
  if (version?.action !== 'tombstone') return [];
  const found = [
    ...new Set(version.parents.flatMap((parent) => contentVersions(versions, parent))),
  ];
  return found.filter(
    (id) =>
      !found.some((other) => other !== id && withAncestors(versions, [other]).has(id)),
  );
}

/**
 * Picks the version that screens show. This device's main version stays unless it was
 * replaced, except that a deletion always comes before an edit.
 */
function mainVersion(versions: Versions, current: string[], previous?: string): string {
  const own = current.filter((id) => versions.has(id));
  const deletions = own.filter((id) => versions.get(id)?.action !== 'put');
  const candidates = deletions.length > 0 ? deletions : own;
  const main =
    previous !== undefined && candidates.includes(previous)
      ? previous
      : candidates.at(-1);
  if (main === undefined) throw new Error('A stored target has no current version.');
  return main;
}

/** Builds the stored record and its conflict index entries from its history. */
export function buildRecord(
  recordId: string,
  campaignId: string,
  record: RecordVersions,
  previous?: StoredRecord,
): StoredRecord {
  const conflicts: ConflictEntry[] = [];
  const settle = (target: HeaderRef | PartRef, versions: Versions, before?: string) => {
    const current = currentVersions(record, target);
    const revision = mainVersion(versions, current, before);
    for (const changeId of current) {
      if (changeId !== revision) conflicts.push({ target, changeId });
    }
    const version = versions.get(revision);
    const restorable = contentVersions(versions, revision);
    const deleted =
      version && version.action !== 'put' ? { deletedAt: version.at, restorable } : {};
    const [shown] = restorable;
    const content = shown === undefined ? undefined : versions.get(shown)?.value;
    return { revision, deleted, content };
  };

  const main = settle(
    { kind: 'header', recordId },
    record.header,
    previous?.header.revision,
  );
  const header: StoredRecord['header'] = main.content
    ? {
        ...(main.content as HeaderValue),
        id: recordId,
        revision: main.revision,
        ...main.deleted,
      }
    : { id: recordId, campaignId, revision: main.revision, erased: true };

  const parts = [...record.parts].map(
    ([key, versions]): StoredRecord['parts'][number] => {
      const before = previous?.parts.find((part) => part.key === key)?.revision;
      const part = settle({ kind: 'part', recordId, key }, versions, before);
      return part.content
        ? {
            ...(part.content as PartValue),
            recordId,
            key,
            revision: part.revision,
            ...part.deleted,
          }
        : { recordId, key, revision: part.revision, erased: true };
    },
  );
  return { header, parts, conflicts };
}

/** The current versions recorded on a stored record, main version first. */
export function storedVersions(
  record: StoredRecord | undefined,
  target: TargetRef,
): string[] {
  const main =
    target.kind === 'header'
      ? record?.header
      : record?.parts.find((part) => part.key === target.key);
  if (!record || !main) return [];
  const key = targetKey(target);
  const others = record.conflicts.filter((entry) => targetKey(entry.target) === key);
  return [main.revision, ...others.map(({ changeId }) => changeId)];
}

/** Whether every erased version has an erasure that descends from it, as it always should. */
function erasedByErasure(versions: Versions): boolean {
  const erasures = [...versions].filter(([, { action }]) => action === 'erase');
  const covered = withAncestors(
    versions,
    erasures.map(([changeId]) => changeId),
  );
  return [...versions].every(
    ([changeId, { erased }]) => !erased || covered.has(changeId),
  );
}

/**
 * Whether a stored record matches its own history. `changes` must be all changes that wrote
 * to it. A record that doesn't exist matches only an empty history.
 */
export function matchesHistory(
  record: StoredRecord | undefined,
  changes: StoredChange[],
): boolean {
  if (!record) return changes.length === 0;
  const { id, campaignId } = record.header;
  const versions = versionsOf(id, changes);
  if (versions.header.size === 0) return false;
  if (![versions.header, ...versions.parts.values()].every(erasedByErasure)) return false;
  const rebuilt = buildRecord(id, campaignId, versions, record);
  return canonicalJson(rebuilt) === canonicalJson(record);
}
