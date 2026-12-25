/* eslint-disable @typescript-eslint/require-await -- The contract is asynchronous, but each
   call here runs without a pause, so no other call can interleave with a write. */
import type { ChangeSet, Operation, StoredChange } from './changes';
import { canonicalJson, copyJson } from './json';
import { parseChangeSet, targetKey } from './parse';
import type {
  CommitResult,
  CurrentVersions,
  IndexedQuery,
  ReceiveResult,
  Scope,
  StoragePort,
} from './port';
import type { StoredRecord, TargetRef } from './records';
import { buildRecord, storedVersions, versionsOf, withAncestors } from './versions';
import type { RecordVersions } from './versions';

/** A committed command: the change it wrote, or only that its content was erased. */
type Command = { changeId: string } | 'erased';

type State = {
  records: Map<string, StoredRecord>;
  history: Map<string, StoredChange>;
  commands: Map<string, Command>;
};

/**
 * Keeps one campaign in memory. This is the reference for the other databases and for unit
 * tests; nothing survives closing the app.
 *
 * Values in `state` are never changed in place. A write builds a new state and swaps it in as
 * its last step, so a failure before that leaves everything as it was.
 */
export class MemoryStore implements StoragePort {
  private state: State = { records: new Map(), history: new Map(), commands: new Map() };
  private readonly listeners = new Set<{
    scope: Scope;
    listener: (change: ChangeSet) => void;
  }>();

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
    return changesTo(this.state, recordId).map(copy);
  }

  async commit(input: ChangeSet): Promise<CommitResult> {
    const change = this.parse(input);
    if (typeof change === 'string') return { status: 'invalid', reason: change };

    // Before parents are checked, so a valid retry isn't mistaken for a conflict.
    const command = this.state.commands.get(commandKey(change));
    if (command) {
      const saved = command !== 'erased' && this.state.history.get(command.changeId);
      return saved && canonicalJson(saved.ops) === canonicalJson(change.ops)
        ? { status: 'already-saved' }
        : { status: 'command-id-used' };
    }
    if (this.state.history.has(change.changeId)) {
      return { status: 'invalid', reason: 'the change ID is already used' };
    }
    if (this.unknownRecords(change).length > 0) {
      return { status: 'invalid', reason: 'the record does not exist' };
    }
    const stale = this.staleTargets(change);
    if (stale.length > 0) return { status: 'conflict', stale };

    this.save(change);
    return { status: 'saved' };
  }

  async receive(input: ChangeSet): Promise<ReceiveResult> {
    const change = this.parse(input);
    if (typeof change === 'string') return { status: 'invalid', reason: change };
    if (this.state.history.has(change.changeId)) return { status: 'already-stored' };

    const named = change.ops.flatMap((op) => [...op.parents, ...coveredBy(op)]);
    const changeIds = [...new Set(named)].filter((id) => !this.state.history.has(id));
    const recordIds = this.unknownRecords(change);
    if (changeIds.length > 0 || recordIds.length > 0) {
      return { status: 'missing', changeIds, recordIds };
    }
    if (!change.ops.every((op) => this.namesOwnVersions(op))) {
      return { status: 'invalid', reason: 'a parent belongs to something else' };
    }
    this.save(change);
    return { status: 'saved' };
  }

  subscribe(scope: Scope, listener: (change: ChangeSet) => void): () => void {
    const entry = { scope, listener };
    this.listeners.add(entry);
    return () => void this.listeners.delete(entry);
  }

  private parse(input: ChangeSet): ChangeSet | string {
    try {
      return parseChangeSet(input, this.campaignId);
    } catch (error) {
      return error instanceof Error ? error.message : 'the change set is invalid';
    }
  }

  /** Records that the change adds a part to, but that exist neither here nor in the change. */
  private unknownRecords({ ops }: ChangeSet): string[] {
    const created = new Set(
      ops.filter((op) => op.target.kind === 'header').map((op) => op.target.recordId),
    );
    const ids = new Set(ops.map((op) => op.target.recordId));
    return [...ids].filter((id) => !created.has(id) && !this.state.records.has(id));
  }

  /** Whether a received operation only names versions of its own target. */
  private namesOwnVersions(op: Operation): boolean {
    const { recordId } = op.target;
    const { header, parts } = versionsOf(recordId, changesTo(this.state, recordId));
    if (op.target.kind === 'part') {
      const own = parts.get(op.target.key);
      return op.parents.every((id) => own?.has(id));
    }
    const covers = 'covers' in op ? op.covers : [];
    return (
      op.parents.every(
        (id) => header.has(id) || [...parts.values()].some((part) => part.has(id)),
      ) && covers.every(({ key, revision }) => parts.get(key)?.has(revision))
    );
  }

  /** Every target the change is out of date for. Empty means it may be committed. */
  private staleTargets(change: ChangeSet): CurrentVersions[] {
    const stale = new Map<string, CurrentVersions>();
    const expect = (target: TargetRef, revisions: string[], stillTrue = true) => {
      const current = storedVersions(this.state.records.get(target.recordId), target);
      if (!stillTrue || !sameItems(current, revisions)) {
        stale.set(targetKey(target), { target, current });
      }
    };
    const restored = new Set(
      change.ops
        .filter((op) => op.target.kind === 'header' && op.action === 'put')
        .map((op) => op.target.recordId),
    );

    for (const op of change.ops) {
      const { recordId } = op.target;
      const record = this.state.records.get(recordId);
      expect(op.target, op.parents);
      if (op.target.kind === 'part' && !restored.has(recordId) && isDeleted(record)) {
        // Editing a deleted record would discard either the edit or the deletion.
        expect({ kind: 'header', recordId }, [], false);
      }
      if ('covers' in op) {
        const keys = [...(record?.parts ?? []), ...op.covers].map(({ key }) => key);
        for (const key of new Set(keys)) {
          const covered = op.covers.filter((entry) => entry.key === key);
          expect(
            { kind: 'part', recordId, key },
            covered.map(({ revision }) => revision),
          );
        }
      }
    }
    for (const { target, revisions, audience, status } of change.checks) {
      const record = this.state.records.get(target.recordId);
      const main =
        target.kind === 'header'
          ? record?.header
          : record?.parts.find(({ key }) => key === target.key);
      const { audience: audienceNow, status: statusNow } = (main ?? {}) as Partial<
        Record<'audience' | 'status', unknown>
      >;
      expect(
        target,
        revisions,
        (audience === undefined ||
          (audienceNow !== undefined &&
            canonicalJson(audienceNow) === canonicalJson(audience))) &&
          (status === undefined || statusNow === status),
      );
    }
    return [...stale.values()];
  }

  /** Saves an accepted change: history, commands and records together, or none of them. */
  private save(change: ChangeSet): void {
    const next: State = {
      records: new Map(this.state.records),
      history: new Map(this.state.history),
      commands: new Map(this.state.commands),
    };
    this.beforeStep();
    next.history.set(change.changeId, change);
    const key = commandKey(change);
    // A received change may repeat a command this device already has. The first one stays.
    if (!next.commands.has(key)) next.commands.set(key, { changeId: change.changeId });

    this.beforeStep();
    for (const op of change.ops)
      if (op.action === 'erase') eraseContent(next, change, op);
    forgetErasedChecks(next);

    this.beforeStep();
    for (const recordId of new Set(change.ops.map((op) => op.target.recordId))) {
      const versions = versionsOf(recordId, changesTo(next, recordId));
      const previous = this.state.records.get(recordId);
      next.records.set(
        recordId,
        buildRecord(recordId, this.campaignId, versions, previous),
      );
    }

    this.beforeStep();
    this.state = next;
    this.notify({ ...change, checks: next.history.get(change.changeId)?.checks ?? [] });
  }

  /** Runs listeners afterwards, so an error in one can't look like a failed write. */
  private notify(change: ChangeSet): void {
    for (const entry of this.listeners) {
      const { scope, listener } = entry;
      const matches =
        scope.by === 'all' ||
        change.ops.some((op) => op.target.recordId === scope.recordId);
      if (!matches) continue;
      void Promise.resolve().then(() => {
        if (this.listeners.has(entry)) listener(copy(change));
      });
    }
  }
}

/**
 * Removes the content of every version the erasure descends from, and the link to the
 * commands that wrote them. Change IDs and parents stay (ADR 0011). An offline edit that the
 * erasure didn't know about isn't touched.
 */
function eraseContent(state: State, change: ChangeSet, erasure: Operation): void {
  const { recordId } = erasure.target;
  const versions = versionsOf(recordId, changesTo(state, recordId));
  const erased = new Map<string, Set<string>>();
  for (const { target, own } of ownVersions(recordId, versions)) {
    const wholeRecord = erasure.target.kind === 'header';
    if (!wholeRecord && targetKey(target) !== targetKey(erasure.target)) continue;
    erased.set(targetKey(target), withAncestors(own, [change.changeId]));
  }
  const isErased = (saved: StoredChange, op: StoredChange['ops'][number]) =>
    op.action !== 'erase' && erased.get(targetKey(op.target))?.has(saved.changeId);

  for (const saved of changesTo(state, recordId)) {
    if (!saved.ops.some((op) => isErased(saved, op))) continue;
    const { commandId, ...rest } = saved;
    if (commandId !== undefined) {
      state.commands.set(commandKey({ actorId: saved.actorId, commandId }), 'erased');
    }
    const ops = saved.ops.map((op) => (isErased(saved, op) ? withoutContent(op) : op));
    state.history.set(saved.changeId, { ...rest, ops });
  }
}

/** Lists what stays, so a field added later is erased unless someone adds it here. */
function withoutContent(op: StoredChange['ops'][number]): StoredChange['ops'][number] {
  const { target, parents, action } = op;
  if (action === 'erase') return op;
  const covers = 'covers' in op ? { covers: op.covers } : {};
  return { target, parents, action, ...covers, erased: true };
}

/** Removes any audience or status that a change noted about content that is now erased. */
function forgetErasedChecks(state: State): void {
  const isErased = (target: TargetRef, changeId: string) =>
    state.history
      .get(changeId)
      ?.ops.some((op) => 'erased' in op && targetKey(op.target) === targetKey(target));
  for (const saved of state.history.values()) {
    const affected = saved.checks.some(
      (check) =>
        ('audience' in check || 'status' in check) &&
        check.revisions.some((id) => isErased(check.target, id)),
    );
    if (!affected) continue;
    const checks = saved.checks.map((check) =>
      check.revisions.some((id) => isErased(check.target, id))
        ? { target: check.target, revisions: check.revisions }
        : check,
    );
    state.history.set(saved.changeId, { ...saved, checks });
  }
}

function ownVersions(recordId: string, { header, parts }: RecordVersions) {
  const headerRef: TargetRef = { kind: 'header', recordId };
  return [
    { target: headerRef, own: header },
    ...[...parts].map(([key, own]) => {
      const target: TargetRef = { kind: 'part', recordId, key };
      return { target, own };
    }),
  ];
}

function changesTo(state: State, recordId: string): StoredChange[] {
  return [...state.history.values()].filter(({ ops }) =>
    ops.some((op) => op.target.recordId === recordId),
  );
}

function coveredBy(op: Operation): string[] {
  return 'covers' in op ? op.covers.map(({ revision }) => revision) : [];
}

function isDeleted(record: StoredRecord | undefined): boolean {
  return (
    record !== undefined && ('erased' in record.header || 'deletedAt' in record.header)
  );
}

/** Command IDs belong to an actor, so two actors can use the same one. */
function commandKey({ actorId, commandId }: { actorId: string; commandId: string }) {
  return JSON.stringify([actorId, commandId]);
}

function sameItems(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item) => b.includes(item));
}

function copy<T>(value: T): T {
  return copyJson(value) as T;
}
