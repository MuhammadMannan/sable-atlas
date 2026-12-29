import type { ChangeSet, StoredChange } from './changes';
import type { StoredRecord, TargetRef } from './records';

/** Every current version of a target, main version first. Empty if it doesn't exist. */
export type CurrentVersions = { target: TargetRef; current: string[] };

/** There is no room for the change. Nothing was saved. */
export type StorageFull = { status: 'storage-full' };

/**
 * A stored record that the change writes to or relies on doesn't match its history. Nothing was
 * saved, and nothing should be until the campaign is opened again, which checks all of it. **Only
 * the browser store looks for this** (ADR 0003).
 */
export type Inconsistent = { status: 'inconsistent' };

export type CommitResult =
  | { status: 'saved' }
  /** The same command was committed before. Nothing changed. */
  | { status: 'already-saved' }
  /** The command ID was used for something else, or its content was permanently deleted. */
  | { status: 'command-id-used' }
  /** Nothing was saved. Lists each stale target. */
  | { status: 'conflict'; stale: CurrentVersions[] }
  | StorageFull
  | Inconsistent
  | { status: 'invalid'; reason: string };

export type ReceiveResult =
  | { status: 'saved' }
  | { status: 'already-stored' }
  /** Nothing was saved. Send these first, then this change again. */
  | { status: 'missing'; changeIds: string[]; recordIds: string[] }
  | StorageFull
  | Inconsistent
  | { status: 'invalid'; reason: string };

export type IndexedQuery = { by: 'all' } | { by: 'type'; type: string };
export type Scope = { by: 'all' } | { by: 'record'; recordId: string };

/**
 * One campaign's database (ADR 0003 and 0011). It returns everything, including secrets and
 * deleted records, and doesn't authorize anyone. **Only trusted code may hold it.**
 *
 * Expected failures are results. A rejected promise means the write was not saved.
 */
export interface StoragePort {
  /**
   * Records in the order asked for. Unknown IDs are left out. All are from the same moment,
   * because the gateway reads a person's access together with what they ask for.
   */
  get(ids: string[]): Promise<StoredRecord[]>;
  query(query: IndexedQuery): Promise<StoredRecord[]>;
  /** Every change that touched a record, oldest first. Holds all versions of a conflict. */
  history(recordId: string): Promise<StoredChange[]>;
  /** The only write for local commands. Saves everything or nothing. */
  commit(change: ChangeSet): Promise<CommitResult>;
  /**
   * Saves a change another device already committed: everything or nothing, keeping divergent
   * versions side by side. In Phase 1 only the storage tests call it.
   */
  receive(change: ChangeSet): Promise<ReceiveResult>;
  /** Called after a change is saved. Returns a function that stops it. */
  subscribe(scope: Scope, listener: (change: ChangeSet) => void): () => void;
}
