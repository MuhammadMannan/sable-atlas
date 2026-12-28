import {
  decideCommit,
  decideReceive,
  finishChange,
  matchesHistory,
  readChangeSet,
  stateNeededFor,
  Subscribers,
} from '@sable/core';
import type {
  ChangeSet,
  Command,
  CommitResult,
  Decision,
  IndexedQuery,
  ReceiveResult,
  Scope,
  State,
  StorageFull,
  StoragePort,
  StoredChange,
  StoredRecord,
  Writes,
} from '@sable/core';
import { inconsistentRecords, migrations, openDatabase } from './database';
import type { ChangeRow, OpenedDatabase } from './database';
import { abort, completed, done, queueWrites } from './requests';

type OpenedStore =
  /** `repaired` means that the last change was only partly saved, and was finished now. */
  | { status: 'open'; store: IndexedDbStore; repaired: boolean }
  /** Records differ from their history, and it isn't certain why. Nothing was changed. */
  | { status: 'inconsistent' }
  | Exclude<OpenedDatabase, { status: 'open' }>;

/** A record that a write needs differs from its history. Nothing was saved. */
export class InconsistentContent extends Error {}

export const CAMPAIGN_PREFIX = 'sable-campaign-';
const databaseName = (campaignId: string) => `${CAMPAIGN_PREFIX}${campaignId}`;

/**
 * Opens a campaign's own database, creating it if it doesn't exist. Every record is compared
 * with its history first.
 */
export async function openIndexedDbStore(
  campaignId: string,
  { name = databaseName(campaignId), steps = migrations } = {},
): Promise<OpenedStore> {
  const opened = await openDatabase(name, steps);
  if (opened.status !== 'open') return opened;
  const { database } = opened;
  try {
    const content = await settle(database, campaignId);
    if (content === 'inconsistent') {
      database.close();
      return { status: 'inconsistent' };
    }
    const store = new IndexedDbStore(campaignId, database);
    return { status: 'open', store, repaired: content === 'repaired' };
  } catch (error) {
    database.close();
    throw error;
  }
}

const STORES = ['records', 'changes', 'commands'];

/** Finishes a change that was only partly saved, if that is certain to be all that's wrong. */
async function settle(
  database: IDBDatabase,
  campaignId: string,
): Promise<'consistent' | 'repaired' | 'inconsistent'> {
  const found = await inconsistentRecords(database.transaction(STORES));
  if (found.length === 0) return 'consistent';

  const transaction = database.transaction(STORES, 'readwrite', { durability: 'strict' });
  const end = completed(transaction);
  end.catch(() => undefined);
  // Again, because another tab may have repaired it since.
  const wrong = await inconsistentRecords(transaction);
  if (wrong.length === 0) return 'consistent';
  const changes = transaction.objectStore('changes');
  const last = (await done(changes.openCursor(null, 'prev')))?.value as
    ChangeRow | undefined;
  if (!last || !wrong.every((id) => last.recordIds.includes(id))) return 'inconsistent';
  // Refuses a change with erased content.
  const read = readChangeSet(last.change, campaignId);
  if ('reason' in read) return 'inconsistent';
  const { state } = await load(transaction, read.change);
  const writes = finishChange(state, read.change, campaignId);
  if (!writes) return 'inconsistent';
  await queueWrites(transaction, () => {
    // Its place in the history is already saved.
    save(transaction, { ...writes, history: [] }, new Map());
  });
  await end;
  return 'repaired';
}

/**
 * Keeps one campaign in the browser (ADR 0003 and 0011).
 *
 * The rules are in `@sable/core`. This class loads what they need, lets them decide, and
 * saves the outcome, all in one transaction. The browser runs such transactions one at a
 * time, across tabs too, so nothing can change between the decision and the write.
 */
class IndexedDbStore implements StoragePort {
  private readonly subscribers = new Subscribers();
  private readonly otherTabs: BroadcastChannel;

  constructor(
    private readonly campaignId: string,
    private readonly database: IDBDatabase,
  ) {
    this.otherTabs = new BroadcastChannel(database.name);
    this.otherTabs.onmessage = ({ data }: MessageEvent<ChangeSet>) => {
      this.subscribers.notify(data);
    };
  }

  /** Waits for nothing: writes already under way still finish. */
  close(): void {
    this.otherTabs.close();
    this.database.close();
  }

  async get(ids: string[]): Promise<StoredRecord[]> {
    const records = this.read('records');
    const found = await Promise.all(ids.map((id) => done(records.get(id))));
    return (found as (StoredRecord | undefined)[]).filter(
      (record) => record !== undefined,
    );
  }

  async query(query: IndexedQuery): Promise<StoredRecord[]> {
    const records = this.read('records');
    const request =
      query.by === 'all' ? records.getAll() : records.index('type').getAll(query.type);
    return (await done(request)) as StoredRecord[];
  }

  async history(recordId: string): Promise<StoredChange[]> {
    // Rows with the same index key come in order of their position.
    const rows = await done(this.read('changes').index('recordIds').getAll(recordId));
    return (rows as ChangeRow[]).map(({ change }) => change);
  }

  commit(input: ChangeSet): Promise<CommitResult> {
    return this.write<CommitResult>(input, decideCommit);
  }

  receive(input: ChangeSet): Promise<ReceiveResult> {
    return this.write<ReceiveResult>(input, decideReceive);
  }

  subscribe(scope: Scope, listener: (change: ChangeSet) => void): () => void {
    return this.subscribers.add(scope, listener);
  }

  /** The change is saved by now, so a failure here must not look like a failed write. */
  private tellOtherTabs(change: ChangeSet): void {
    try {
      this.otherTabs.postMessage(change);
    } catch {
      // This store was closed while the change was being saved.
    }
  }

  private read(store: 'records' | 'changes'): IDBObjectStore {
    return this.database.transaction(store).objectStore(store);
  }

  private async write<Result>(
    input: ChangeSet,
    decide: (state: State, change: ChangeSet, campaignId: string) => Decision<Result>,
  ): Promise<Result | StorageFull | { status: 'invalid'; reason: string }> {
    const read = readChangeSet(input, this.campaignId);
    if ('reason' in read) return { status: 'invalid', reason: read.reason };

    const transaction = this.database.transaction(STORES, 'readwrite', {
      durability: 'strict',
    });
    const end = completed(transaction);
    let decision: Decision<Result>;
    try {
      const { state, rows, consistent } = await load(transaction, read.change);
      // Before deciding, so that nothing is called saved that isn't in the record.
      if (!consistent) {
        throw new InconsistentContent('A record no longer matches its history.');
      }
      decision = decide(state, read.change, this.campaignId);
      const { writes } = decision;
      if (writes) {
        await queueWrites(transaction, () => {
          save(transaction, writes, rows);
        });
      }
      await end;
    } catch (error) {
      abort(transaction);
      // Only once it has ended is it certain that nothing was saved.
      const ending = await end.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      if (isFull(error) || isFull(ending)) return { status: 'storage-full' };
      throw error;
    }
    if (decision.writes) {
      this.subscribers.notify(decision.writes.change);
      this.tellOtherTabs(decision.writes.change);
    }
    return decision.result;
  }
}

/**
 * Loads what the decision needs, as `stateNeededFor` lists it, and whether each record it
 * writes or relies on matches its history.
 */
async function load(transaction: IDBTransaction, change: ChangeSet) {
  const needed = stateNeededFor(change);
  const recordStore = transaction.objectStore('records');
  const changeStore = transaction.objectStore('changes');
  const byChangeId = changeStore.index('changeId');

  const command = (await done(
    transaction.objectStore('commands').get(needed.command),
  )) as Command | undefined;
  const changeIds = [...needed.changes];
  if (command && command !== 'erased') changeIds.push(command.changeId);

  const [records, writing, checking, named] = (await Promise.all([
    all(needed.records, (id) => recordStore.get(id)),
    all(needed.records, (id) => changeStore.index('recordIds').getAll(id)),
    all(needed.changesChecking, (id) => changeStore.index('checkedIds').getAll(id)),
    all(changeIds, (id) => byChangeId.get(id)),
  ])) as [
    (StoredRecord | undefined)[],
    ChangeRow[][],
    ChangeRow[][],
    (ChangeRow | undefined)[],
  ];

  const rows = new Map<string, ChangeRow>();
  for (const row of [...writing.flat(), ...checking.flat(), ...named]
    .filter((item) => item !== undefined)
    .sort((a, b) => a.position - b.position)) {
    rows.set(row.change.changeId, row);
  }
  const state: State = {
    records: new Map(
      records
        .filter((record) => record !== undefined)
        .map((record) => [record.header.id, record]),
    ),
    history: new Map([...rows].map(([id, row]) => [id, row.change])),
    commands: new Map(command ? [[needed.command, command]] : []),
  };
  const consistent = needed.records.every((_, i) =>
    matchesHistory(
      records[i],
      (writing[i] ?? []).map((row) => row.change),
    ),
  );
  return { state, rows, consistent };
}

function all(ids: string[], request: (id: string) => IDBRequest): Promise<unknown[]> {
  return Promise.all(ids.map((id) => done(request(id))));
}

/** Queues every write. Only for `queueWrites`. */
function save(
  transaction: IDBTransaction,
  writes: Writes,
  rows: Map<string, ChangeRow>,
): void {
  const changes = transaction.objectStore('changes');
  for (const change of writes.history) {
    const row = rows.get(change.changeId);
    if (row) {
      changes.put({ ...row, change });
      continue;
    }
    const recordIds = [...new Set(change.ops.map(({ target }) => target.recordId))];
    const checkedIds = [...new Set(change.checks.map(({ target }) => target.recordId))];
    changes.put({ recordIds, checkedIds, change });
  }
  for (const [key, command] of writes.commands) {
    transaction.objectStore('commands').put(command, key);
  }
  for (const record of writes.records) transaction.objectStore('records').put(record);
}

function isFull(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'QuotaExceededError';
}
