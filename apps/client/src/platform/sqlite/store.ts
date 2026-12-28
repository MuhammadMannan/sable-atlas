import {
  decideCommit,
  decideReceive,
  matchesHistory,
  readChangeSet,
  stateNeededFor,
  Subscribers,
} from '@sable/core';
import type {
  ChangeSet,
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
  UncheckedCampaign,
  Writes,
} from '@sable/core';
import { invoke } from '@tauri-apps/api/core';

// These match the Rust types in apps/desktop/src-tauri/src/storage/campaign.rs.
type OpenStatus =
  | 'open'
  | 'already-open'
  | 'migrated'
  | 'migration-failed'
  | 'newer-version'
  | 'corrupt'
  | 'in-use'
  | 'missing'
  | 'empty'
  | 'exists';
type Loaded = {
  position: number;
  command: { changeId: string | null } | null;
  records: string[];
  changes: string[];
};
/** `finished` is the only one that may be shown as "deleted" (ADR 0011). */
export type Cleanup = 'finished' | 'database-in-use' | 'file-not-deleted';

type Opened =
  | { status: 'unchecked'; campaign: UncheckedCampaign<SqliteStore> }
  /** Nothing was changed, except that a failed migration leaves its backup. */
  | { status: Exclude<OpenStatus, 'open' | 'already-open' | 'migrated' | 'exists'> };

const createCampaign = (folder: string) =>
  invoke<OpenStatus>('create_campaign', { campaign: folder });
const openCampaign = (folder: string) =>
  invoke<OpenStatus>('open_campaign', { campaign: folder });

/**
 * Creates a campaign's own folder, with nothing in it. Never touches an existing one. The
 * folder must be a UUID.
 */
export async function createSqliteStore(
  campaignId: string,
  { folder = campaignId, create = createCampaign } = {},
): Promise<{ status: 'created'; store: SqliteStore } | { status: 'exists' | 'in-use' }> {
  const status = await create(folder);
  if (status === 'open') {
    return { status: 'created', store: new SqliteStore(campaignId, folder) };
  }
  if (status === 'exists' || status === 'in-use') return { status };
  throw new Error(`The campaign was not created: ${status}.`);
}

/** Looking at a campaign, for example to repair the list, keeps it locked for a moment. */
const IN_USE_WAIT_MS = 1000;
const IN_USE_RETRY_MS = 20;

/**
 * Opens a campaign's own folder if there is one. Creates nothing.
 *
 * SQLite never saves part of a change, so `check` has nothing to repair here. **It doesn't
 * compare the records with their history** (ADR 0003).
 */
export async function openSqliteStore(
  campaignId: string,
  { folder = campaignId, open = openCampaign } = {},
): Promise<Opened> {
  const deadline = performance.now() + IN_USE_WAIT_MS;
  let status = await open(folder);
  // Holds no lock meanwhile, so nobody can wait for this one.
  while (status === 'in-use' && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, IN_USE_RETRY_MS));
    status = await open(folder);
  }
  if (status === 'migrated') {
    const accept = await contentMatchesHistory(folder).catch(() => false);
    status = await invoke<OpenStatus>('finish_migration', { campaign: folder, accept });
  }
  if (status === 'migrated') throw new Error('The migration was never finished.');
  if (status === 'exists') throw new Error('This was not a creation.');
  if (status !== 'open' && status !== 'already-open') return { status };
  const store = new SqliteStore(campaignId, folder);
  // Rust has one connection for each campaign, so closing it would end the other opening too.
  const ownsConnection = status === 'open';
  return {
    status: 'unchecked',
    campaign: {
      check: () => Promise.resolve({ status: 'open', store, repaired: false }),
      close: () => (ownsConnection ? store.close() : Promise.resolve()),
    },
  };
}

/**
 * Keeps one campaign in SQLite, which Rust owns (ADR 0003 and 0011).
 *
 * The rules are in `@sable/core`. No transaction stays open while they run. Instead, Rust
 * refuses to save if anything was saved since loading, and this class decides again.
 */
class SqliteStore implements StoragePort {
  private readonly subscribers = new Subscribers();

  constructor(
    private readonly campaignId: string,
    private readonly folder: string,
  ) {}

  async close(): Promise<void> {
    await this.call('close_campaign');
  }

  async get(ids: string[]): Promise<StoredRecord[]> {
    return parseAll(await this.call('get_records', { ids }));
  }

  async query(query: IndexedQuery): Promise<StoredRecord[]> {
    const ofType = query.by === 'type' ? query.type : null;
    return parseAll(await this.call('query_records', { ofType }));
  }

  async history(recordId: string): Promise<StoredChange[]> {
    return parseAll(await this.call('record_history', { recordId }));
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

  /**
   * Clears old copies of permanently deleted content, and says whether any are left. Saving
   * the deletion already tried once. Safe to repeat.
   */
  finishErasing(): Promise<Cleanup> {
    return this.call('finish_erasing');
  }

  private call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    return invoke<T>(command, { campaign: this.folder, ...args });
  }

  private async write<Result>(
    input: ChangeSet,
    decide: (state: State, change: ChangeSet, campaignId: string) => Decision<Result>,
  ): Promise<Result | StorageFull | { status: 'invalid'; reason: string }> {
    const read = readChangeSet(input, this.campaignId);
    if ('reason' in read) return { status: 'invalid', reason: read.reason };
    const { change } = read;
    const needed = stateNeededFor(change);

    for (;;) {
      const loaded = await this.call<Loaded>('load_for_change', { needed });
      const state = stateFrom(loaded, needed.command);
      const { result, writes } = decide(state, change, this.campaignId);
      if (!writes) return result;
      const erases = change.ops.some(({ action }) => action === 'erase');
      const saved = await this.call<'saved' | 'moved' | 'full'>('save_change', {
        writes: {
          position: loaded.position,
          ...rowsFrom(writes),
          erasure: erases ? change.changeId : null,
        },
      });
      if (saved === 'full') return { status: 'storage-full' };
      if (saved === 'saved') {
        this.subscribers.notify(writes.change);
        return result;
      }
      // Another write was saved in between, so this always gets a turn.
    }
  }
}

/** Compares every record with its history, so a faulty migration is never kept. */
async function contentMatchesHistory(campaign: string): Promise<boolean> {
  const ids = new Set(await invoke<string[]>('changed_records', { campaign }));
  const records = parseAll<StoredRecord>(
    await invoke<string[]>('query_records', { campaign, ofType: null }),
  );
  if (records.length !== ids.size) return false;
  for (const record of records) {
    const recordId = record.header.id;
    const history = await invoke<string[]>('record_history', { campaign, recordId });
    if (!ids.has(recordId) || !matchesHistory(record, parseAll(history))) return false;
  }
  return true;
}

function parseAll<T>(rows: string[]): T[] {
  return rows.map((row) => JSON.parse(row) as T);
}

function stateFrom({ command, records, changes }: Loaded, key: string): State {
  return {
    records: new Map(
      parseAll<StoredRecord>(records).map((record) => [record.header.id, record]),
    ),
    history: new Map(
      parseAll<StoredChange>(changes).map((change) => [change.changeId, change]),
    ),
    commands: new Map(
      command
        ? [[key, command.changeId === null ? 'erased' : { changeId: command.changeId }]]
        : [],
    ),
  };
}

function rowsFrom({ records, history, commands }: Writes) {
  return {
    records: records.map((record) => ({
      id: record.header.id,
      type: 'type' in record.header ? record.header.type : null,
      json: JSON.stringify(record),
    })),
    changes: history.map((change) => ({
      id: change.changeId,
      recordIds: recordsOf(change.ops),
      checkedIds: recordsOf(change.checks),
      json: JSON.stringify(change),
    })),
    commands: commands.map(([key, command]) => ({
      key,
      changeId: command === 'erased' ? null : command.changeId,
    })),
  };
}

function recordsOf(items: { target: { recordId: string } }[]): string[] {
  return [...new Set(items.map(({ target }) => target.recordId))];
}
