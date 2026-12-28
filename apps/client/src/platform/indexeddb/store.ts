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
  Inconsistent,
  IndexedQuery,
  ReceiveResult,
  Scope,
  State,
  StorageFull,
  StoragePort,
  StoredChange,
  StoredRecord,
  UncheckedCampaign,
  Writes,
} from '@sable/core';
import {
  historyIsIndexed,
  inconsistentRecords,
  migrations,
  openDatabase,
} from './database';
import type { ChangeRow, OpenedDatabase } from './database';
import { abort, completed, done, queueWrites } from './requests';

type OpenFailure<Not extends string> = Exclude<
  OpenedDatabase,
  { status: 'open' } | { status: Not }
>;
type Created = { status: 'created'; store: IndexedDbStore } | OpenFailure<'missing'>;
type Opened =
  | { status: 'unchecked'; campaign: UncheckedCampaign<IndexedDbStore> }
  | OpenFailure<'exists'>;

export const CAMPAIGN_PREFIX = 'sable-campaign-';
const databaseName = (campaignId: string) => `${CAMPAIGN_PREFIX}${campaignId}`;
const CAMPAIGN_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Creates a campaign's own database, with nothing in it. Never touches an existing one. */
export async function createIndexedDbStore(
  campaignId: string,
  { name = databaseName(campaignId), steps = migrations } = {},
): Promise<Created> {
  const opened = await openDatabase(name, steps, undefined, 'create');
  if (opened.status === 'missing') throw new Error('A new database was never created.');
  if (opened.status !== 'open') return opened;
  return { status: 'created', store: new IndexedDbStore(campaignId, opened.database) };
}

/** Opens a campaign's own database if there is one. Creates nothing, and checks nothing yet. */
export async function openIndexedDbStore(
  campaignId: string,
  { name, steps = migrations }: { name?: string; steps?: typeof migrations } = {},
): Promise<Opened> {
  if (name === undefined && !CAMPAIGN_ID.test(campaignId)) return { status: 'missing' };
  const wanted = name ?? databaseName(campaignId);
  // Just looking at the names can't leave anything behind, even if the page closes now.
  const found = (await indexedDB.databases()).some((item) => item.name === wanted);
  if (!found) return { status: 'missing' };
  // It may be gone by now, and is not created then either.
  const opened = await openDatabase(wanted, steps, undefined, 'existing');
  if (opened.status === 'exists') throw new Error('This was not a creation.');
  if (opened.status !== 'open') return opened;
  return { status: 'unchecked', campaign: unchecked(campaignId, opened.database) };
}

function unchecked(
  campaignId: string,
  database: IDBDatabase,
): UncheckedCampaign<IndexedDbStore> {
  let store: IndexedDbStore | undefined;
  const close = () => {
    if (store) store.close();
    else database.close();
    return Promise.resolve();
  };
  return {
    async check() {
      const content = await settle(database, campaignId);
      if (content === 'inconsistent' || content === 'empty') {
        await close();
        return { status: content };
      }
      store = new IndexedDbStore(campaignId, database);
      return { status: 'open', store, repaired: content === 'repaired' };
    },
    close,
  };
}

const STORES = ['records', 'changes', 'commands'];

/** What a whole campaign looks like. `wrong` lists the records that differ from it. */
async function examine(transaction: IDBTransaction) {
  const [records, changes] = await Promise.all(
    ['records', 'changes'].map((name) => done(transaction.objectStore(name).count())),
  );
  return {
    isEmpty: records === 0 && changes === 0,
    isOnlyChange: changes === 1,
    isIndexed: await historyIsIndexed(transaction),
    wrong: await inconsistentRecords(transaction),
  };
}

/** Finishes a change that was only partly saved, if that is certain to be all that's wrong. */
async function settle(
  database: IDBDatabase,
  campaignId: string,
): Promise<'empty' | 'consistent' | 'repaired' | 'inconsistent'> {
  const found = await examine(database.transaction(STORES));
  if (found.isEmpty) return 'empty';
  if (!found.isIndexed) return 'inconsistent';
  if (found.wrong.length === 0) return 'consistent';

  const transaction = database.transaction(STORES, 'readwrite', { durability: 'strict' });
  const end = completed(transaction);
  end.catch(() => undefined);
  // Again, because an older tab may have changed it since.
  const { isIndexed, isOnlyChange, wrong } = await examine(transaction);
  if (!isIndexed) return 'inconsistent';
  if (wrong.length === 0) return 'consistent';
  const changes = transaction.objectStore('changes');
  const last = (await done(changes.openCursor(null, 'prev')))?.value as
    ChangeRow | undefined;
  if (!last || !wrong.every((id) => last.recordIds.includes(id))) return 'inconsistent';
  // Refuses a change with erased content.
  const read = readChangeSet(last.change, campaignId);
  if ('reason' in read) return 'inconsistent';
  if (isOnlyChange) {
    const commands = await done(transaction.objectStore('commands').getAllKeys());
    const { command } = stateNeededFor(read.change);
    if (commands.some((key) => key !== command)) return 'inconsistent';
  }
  const { state } = await load(transaction, read.change);
  const writes = finishChange(state, read.change, campaignId, isOnlyChange);
  if (!writes) return 'inconsistent';
  await queueWrites(transaction, () => {
    // Its place in the history is already saved.
    save(transaction, { ...writes, history: [] }, new Map());
  });
  // All of it once more, before any of it is kept.
  const after = await examine(transaction);
  if (!after.isIndexed || after.wrong.length > 0) {
    abort(transaction);
    await end.catch(() => undefined);
    return 'inconsistent';
  }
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
  ): Promise<
    Result | StorageFull | Inconsistent | { status: 'invalid'; reason: string }
  > {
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
        await end;
        return { status: 'inconsistent' };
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
