import {
  decideCommit,
  decideReceive,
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
import { migrations, openDatabase } from './database';
import type { ChangeRow, OpenedDatabase } from './database';
import { abort, completed, done } from './requests';

type OpenedStore =
  { status: 'open'; store: IndexedDbStore } | Exclude<OpenedDatabase, { status: 'open' }>;

export const CAMPAIGN_PREFIX = 'sable-campaign-';
const databaseName = (campaignId: string) => `${CAMPAIGN_PREFIX}${campaignId}`;

/** Opens a campaign's own database, creating it if it doesn't exist. */
export async function openIndexedDbStore(
  campaignId: string,
  { name = databaseName(campaignId), steps = migrations } = {},
): Promise<OpenedStore> {
  const opened = await openDatabase(name, steps);
  if (opened.status !== 'open') return opened;
  return { status: 'open', store: new IndexedDbStore(campaignId, opened.database) };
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

    const transaction = this.database.transaction(
      ['records', 'changes', 'commands'],
      'readwrite',
      { durability: 'strict' },
    );
    const end = completed(transaction);
    let decision: Decision<Result>;
    try {
      const { state, rows } = await load(transaction, read.change);
      decision = decide(state, read.change, this.campaignId);
      if (decision.writes) save(transaction, decision.writes, rows);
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

/** Loads what the decision needs, as `stateNeededFor` lists it. */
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
    all(needed.changesTo, (id) => changeStore.index('recordIds').getAll(id)),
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
  return { state, rows };
}

function all(ids: string[], request: (id: string) => IDBRequest): Promise<unknown[]> {
  return Promise.all(ids.map((id) => done(request(id))));
}

/** Queues every write. The transaction saves all of them or none. */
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
