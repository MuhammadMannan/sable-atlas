import type { Audience, HeaderRef, HeaderValue, PartRef, PartValue } from './records';
import type { RecordStatus, TargetRef } from './records';

export type PartRevision = { key: string; revision: string };

/**
 * One write to one target. `parents` are the change IDs it replaces: none for new content,
 * one for an edit, and every current version for a resolution.
 *
 * - `tombstone` deletes but keeps the content, so it can be restored.
 * - `erase` deletes permanently. On a header it erases the whole record.
 * - `covers` lists every part revision that a record deletion deletes.
 */
export type Operation =
  | { target: HeaderRef; parents: string[]; action: 'put'; value: HeaderValue }
  | { target: PartRef; parents: string[]; action: 'put'; value: PartValue }
  | {
      target: HeaderRef;
      parents: string[];
      action: 'tombstone' | 'erase';
      covers: PartRevision[];
    }
  | { target: PartRef; parents: string[]; action: 'tombstone' | 'erase' };

/**
 * Something the decision relied on. A commit fails unless the target's current versions are
 * exactly `revisions` (none means it must not exist) and its main version still has the
 * given audience or status.
 */
export type Check = {
  target: TargetRef;
  revisions: string[];
  audience?: Audience;
  status?: RecordStatus;
};

/** Built by trusted code only. `actorId` comes from the session, never from a request. */
export type ChangeSet = {
  changeId: string;
  commandId: string;
  actorId: string;
  replicaId: string;
  seq: number;
  /** For display, never for ordering. */
  at: string;
  checks: Check[];
  ops: Operation[];
};

/** An operation whose content was permanently deleted. Its place in the history stays. */
export type ErasedOperation = {
  target: TargetRef;
  parents: string[];
  action: 'put' | 'tombstone';
  covers?: PartRevision[];
  erased: true;
};

/** A change as kept in the history. Permanent deletion removes `commandId`. */
export type StoredChange = Omit<ChangeSet, 'commandId' | 'ops'> & {
  commandId?: string;
  ops: (Operation | ErasedOperation)[];
};
