import type { ChangeSet, Operation, StoredChange } from './changes';
import { canonicalJson } from './json';
import { targetKey } from './parse';
import type { CommitResult, CurrentVersions, ReceiveResult } from './port';
import type { StoredRecord, TargetRef } from './records';
import { buildRecord, storedVersions, versionsOf, withAncestors } from './versions';
import type { RecordVersions } from './versions';

/** A committed command: the change it wrote, or only that its content was erased. */
export type Command = { changeId: string } | 'erased';

/** Stored data. `history` is in the order this device saved it. */
export type State = {
  records: ReadonlyMap<string, StoredRecord>;
  history: ReadonlyMap<string, StoredChange>;
  commands: ReadonlyMap<string, Command>;
};

type Draft = {
  records: Map<string, StoredRecord>;
  history: Map<string, StoredChange>;
  commands: Map<string, Command>;
};

/** What to save, all in one transaction. A change that isn't in the history yet goes last. */
export type Writes = {
  records: StoredRecord[];
  history: StoredChange[];
  commands: [key: string, command: Command][];
  /** The change as it was saved, for subscribers. */
  change: ChangeSet;
};

/** `writes` is missing if nothing may change. */
export type Decision<Result> = { result: Result; writes?: Writes };

/**
 * The part of the database that deciding on a change needs. A database loads this inside its
 * write transaction, so nothing can change between the decision and the write.
 */
export function stateNeededFor(change: ChangeSet) {
  const opRecords = change.ops.map(({ target }) => target.recordId);
  const erased = change.ops.filter(({ action }) => action === 'erase');
  return {
    /** This command, and the change it wrote. */
    command: commandKey(change),
    /** These records. */
    records: unique([
      ...opRecords,
      ...change.checks.map(({ target }) => target.recordId),
    ]),
    /** Every change that wrote to one of these records. */
    changesTo: unique(opRecords),
    /** Every change with a check on one of these records. */
    changesChecking: unique(erased.map(({ target }) => target.recordId)),
    /** These changes, as far as they exist. */
    changes: unique([
      change.changeId,
      ...change.ops.flatMap((op) => [...op.parents, ...coveredBy(op)]),
      ...change.checks.flatMap(({ revisions }) => revisions),
    ]),
  };
}

/** Decides on a local command. The change must come from `parseChangeSet`. */
export function decideCommit(
  state: State,
  change: ChangeSet,
  campaignId: string,
): Decision<CommitResult> {
  // Before parents are checked, so a valid retry isn't mistaken for a conflict.
  const command = state.commands.get(commandKey(change));
  if (command) {
    const saved = command !== 'erased' && state.history.get(command.changeId);
    const same = saved && canonicalJson(saved.ops) === canonicalJson(change.ops);
    return { result: { status: same ? 'already-saved' : 'command-id-used' } };
  }
  if (state.history.has(change.changeId)) {
    return { result: { status: 'invalid', reason: 'the change ID is already used' } };
  }
  if (unknownRecords(state, change).length > 0) {
    return { result: { status: 'invalid', reason: 'the record does not exist' } };
  }
  const stale = staleTargets(state, change);
  if (stale.length > 0) return { result: { status: 'conflict', stale } };
  return { result: { status: 'saved' }, writes: apply(state, change, campaignId) };
}

/** Decides on a change another device committed. It must come from `parseChangeSet`. */
export function decideReceive(
  state: State,
  change: ChangeSet,
  campaignId: string,
): Decision<ReceiveResult> {
  if (state.history.has(change.changeId)) return { result: { status: 'already-stored' } };

  const named = change.ops.flatMap((op) => [...op.parents, ...coveredBy(op)]);
  const changeIds = unique(named).filter((id) => !state.history.has(id));
  const recordIds = unknownRecords(state, change);
  if (changeIds.length > 0 || recordIds.length > 0) {
    return { result: { status: 'missing', changeIds, recordIds } };
  }
  if (!change.ops.every((op) => namesOwnVersions(state, op))) {
    const reason = 'a parent belongs to something else';
    return { result: { status: 'invalid', reason } };
  }
  return { result: { status: 'saved' }, writes: apply(state, change, campaignId) };
}

/** Works out everything an accepted change writes. */
function apply(state: State, change: ChangeSet, campaignId: string): Writes {
  const next: Draft = {
    records: new Map(state.records),
    history: new Map(state.history),
    commands: new Map(state.commands),
  };
  next.history.set(change.changeId, change);
  const key = commandKey(change);
  // A received change may repeat a command this device already has. The first one stays.
  if (!next.commands.has(key)) next.commands.set(key, { changeId: change.changeId });

  for (const op of change.ops) {
    if (op.action === 'erase') eraseContent(next, change, op);
  }
  forgetErasedChecks(next);

  for (const recordId of new Set(change.ops.map((op) => op.target.recordId))) {
    const versions = versionsOf(recordId, changesTo(next, recordId));
    const previous = state.records.get(recordId);
    next.records.set(recordId, buildRecord(recordId, campaignId, versions, previous));
  }
  return {
    records: changed(state.records, next.records).map(([, record]) => record),
    history: changed(state.history, next.history).map(([, saved]) => saved),
    commands: changed(state.commands, next.commands),
    change: { ...change, checks: next.history.get(change.changeId)?.checks ?? [] },
  };
}

/** Stored values are replaced, never edited, so a different object means a new value. */
function changed<T>(before: ReadonlyMap<string, T>, after: Map<string, T>) {
  return [...after].filter(([key, value]) => before.get(key) !== value);
}

/** Records that the change adds a part to, but that exist neither here nor in the change. */
function unknownRecords(state: State, { ops }: ChangeSet): string[] {
  const created = new Set(
    ops.filter((op) => op.target.kind === 'header').map((op) => op.target.recordId),
  );
  const ids = new Set(ops.map((op) => op.target.recordId));
  return [...ids].filter((id) => !created.has(id) && !state.records.has(id));
}

/** Whether a received operation only names versions of its own target. */
function namesOwnVersions(state: State, op: Operation): boolean {
  const { recordId } = op.target;
  const { header, parts } = versionsOf(recordId, changesTo(state, recordId));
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
function staleTargets(state: State, change: ChangeSet): CurrentVersions[] {
  const stale = new Map<string, CurrentVersions>();
  const expect = (target: TargetRef, revisions: string[], stillTrue = true) => {
    const current = storedVersions(state.records.get(target.recordId), target);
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
    const record = state.records.get(recordId);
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
    const record = state.records.get(target.recordId);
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

/**
 * Removes the content of every version the erasure descends from, and the link to the
 * commands that wrote them. Change IDs and parents stay (ADR 0011). An offline edit that the
 * erasure didn't know about isn't touched.
 */
function eraseContent(state: Draft, change: ChangeSet, erasure: Operation): void {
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
function forgetErasedChecks(state: Draft): void {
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

export function changesTo(state: State, recordId: string): StoredChange[] {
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
export function commandKey({
  actorId,
  commandId,
}: {
  actorId: string;
  commandId: string;
}) {
  return JSON.stringify([actorId, commandId]);
}

function sameItems(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item) => b.includes(item));
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
