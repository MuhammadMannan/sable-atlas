/* eslint-disable @typescript-eslint/require-await -- The contract is asynchronous, but each
   call here runs without a pause, so no other call can interleave with a write. */
import { decideCommit, decideReceive } from './apply';
import type { Decision, State } from './apply';
import type { ChangeSet, StoredChange } from './changes';
import { copyJson } from './json';
import { readChangeSet } from './parse';
import type {
  CommitResult,
  IndexedQuery,
  ReceiveResult,
  Scope,
  StoragePort,
} from './port';
import type { StoredRecord } from './records';
import { Subscribers } from './subscribers';

/**
 * Keeps one campaign in memory. This is the reference for the other databases and for unit
 * tests; nothing survives closing the app.
 *
 * Values in `state` are never changed in place. A write builds a new state and swaps it in as
 * its last step, so a failure before that leaves everything as it was.
 */
export class MemoryStore implements StoragePort {
  private state: State = { records: new Map(), history: new Map(), commands: new Map() };
  private readonly subscribers = new Subscribers();

  /** `beforeStep` runs before each step of a write. Tests throw from it to interrupt one. */
  constructor(
    private readonly campaignId: string,
    private readonly beforeStep: () => void = () => undefined,
  ) {}

  async get(ids: string[]): Promise<StoredRecord[]> {
    return ids.flatMap((id) => {
      const record = this.state.records.get(id);
      return record ? [copy(record)] : [];
    });
  }

  async query(query: IndexedQuery): Promise<StoredRecord[]> {
    return [...this.state.records.values()]
      .filter(
        ({ header }) =>
          query.by === 'all' || (!('erased' in header) && header.type === query.type),
      )
      .map(copy);
  }

  async history(recordId: string): Promise<StoredChange[]> {
    return [...this.state.history.values()]
      .filter(({ ops }) => ops.some((op) => op.target.recordId === recordId))
      .map(copy);
  }

  async commit(input: ChangeSet): Promise<CommitResult> {
    const read = readChangeSet(input, this.campaignId);
    if ('reason' in read) return { status: 'invalid', reason: read.reason };
    return this.save(decideCommit(this.state, read.change, this.campaignId));
  }

  async receive(input: ChangeSet): Promise<ReceiveResult> {
    const read = readChangeSet(input, this.campaignId);
    if ('reason' in read) return { status: 'invalid', reason: read.reason };
    return this.save(decideReceive(this.state, read.change, this.campaignId));
  }

  subscribe(scope: Scope, listener: (change: ChangeSet) => void): () => void {
    return this.subscribers.add(scope, listener);
  }

  private save<Result>({ result, writes }: Decision<Result>): Result {
    if (!writes) return result;
    const records = new Map(this.state.records);
    const history = new Map(this.state.history);
    const commands = new Map(this.state.commands);
    for (const change of writes.history) {
      this.beforeStep();
      history.set(change.changeId, change);
    }
    for (const [key, command] of writes.commands) {
      this.beforeStep();
      commands.set(key, command);
    }
    for (const record of writes.records) {
      this.beforeStep();
      records.set(record.header.id, record);
    }
    this.beforeStep();
    this.state = { records, history, commands };
    this.subscribers.notify(writes.change);
    return result;
  }
}

function copy<T>(value: T): T {
  return copyJson(value) as T;
}
