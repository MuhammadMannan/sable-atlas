import type { ChangeSet, Check, Operation, PartRevision } from './changes';
import { copyJson } from './json';
import type { Audience, HeaderValue, RecordStatus, TargetRef } from './records';

export type Fields = Record<string, unknown>;

/**
 * Checks a change set and copies only its known fields. Types aren't enough: a stray field
 * would be stored where permanent deletion doesn't look. Throws if anything is wrong.
 */
export function parseChangeSet(input: unknown, campaignId: string): ChangeSet {
  const change = object(input, 'change set', [
    'changeId',
    'commandId',
    'actorId',
    'replicaId',
    'seq',
    'at',
    'checks',
    'ops',
  ]);
  const changeId = text(change['changeId'], 'changeId');
  const ops = list(change['ops'], 'ops').map((op) => operation(op, campaignId));
  if (ops.length === 0) fail('a change set needs an operation');
  unique(
    ops.map((op) => targetKey(op.target)),
    'operation targets',
  );
  for (const op of ops) {
    if (op.parents.includes(changeId)) fail('a change cannot be its own parent');
    if ('covers' in op) {
      const { recordId } = op.target;
      if (op.covers.some(({ revision }) => revision === changeId)) {
        fail('a deletion cannot cover itself');
      }
      if (
        ops.some(({ target }) => target.kind === 'part' && target.recordId === recordId)
      ) {
        fail('a record deletion cannot also change its parts');
      }
    }
  }
  return {
    changeId,
    commandId: text(change['commandId'], 'commandId'),
    actorId: text(change['actorId'], 'actorId'),
    replicaId: text(change['replicaId'], 'replicaId'),
    seq: wholeNumber(change['seq'], 'seq'),
    at: text(change['at'], 'at'),
    checks: list(change['checks'], 'checks').map(check),
    ops,
  };
}

/** `parseChangeSet` with a refusal as a value. */
export function readChangeSet(
  input: unknown,
  campaignId: string,
): { change: ChangeSet } | { reason: string } {
  try {
    return { change: parseChangeSet(input, campaignId) };
  } catch (error) {
    return {
      reason: error instanceof Error ? error.message : 'the change set is invalid',
    };
  }
}

/** One string per target, for comparing and indexing. */
export function targetKey(target: TargetRef): string {
  return JSON.stringify(
    target.kind === 'header' ? [target.recordId] : [target.recordId, target.key],
  );
}

function operation(input: unknown, campaignId: string): Operation {
  const op = object(input, 'operation', [
    'target',
    'parents',
    'action',
    'value',
    'covers',
  ]);
  const ref = target(op['target']);
  const parents = ids(op['parents'], 'parents');
  const action = op['action'];
  if (action === 'put') {
    if ('covers' in op) fail('only a record deletion has covers');
    return ref.kind === 'header'
      ? { target: ref, parents, action, value: headerValue(op['value'], campaignId) }
      : { target: ref, parents, action, value: partValue(op['value']) };
  }
  if (action !== 'tombstone' && action !== 'erase') return fail('unknown action');
  if ('value' in op) fail('a deletion has no value');
  if (parents.length === 0) fail('a deletion needs a parent');
  if (ref.kind === 'header') {
    return { target: ref, parents, action, covers: covers(op['covers']) };
  }
  if ('covers' in op) fail('only a record deletion has covers');
  return { target: ref, parents, action };
}

export function covers(input: unknown): PartRevision[] {
  const revisions = list(input, 'covers').map((item) => {
    const entry = object(item, 'covers entry', ['key', 'revision']);
    return {
      key: text(entry['key'], 'key'),
      revision: text(entry['revision'], 'revision'),
    };
  });
  unique(
    revisions.map(({ key, revision }) => JSON.stringify([key, revision])),
    'covers',
  );
  return revisions;
}

function check(input: unknown): Check {
  const entry = object(input, 'check', ['target', 'revisions', 'audience', 'status']);
  const result: Check = {
    target: target(entry['target']),
    revisions: ids(entry['revisions'], 'revisions'),
  };
  if ('audience' in entry) {
    if (result.target.kind !== 'part') fail('only a part has an audience');
    result.audience = audience(entry['audience']);
  }
  if ('status' in entry) {
    if (result.target.kind !== 'header') fail('only a header has a status');
    result.status = status(entry['status']);
  }
  return result;
}

function target(input: unknown): TargetRef {
  const ref = object(input, 'target', ['kind', 'recordId', 'key']);
  const recordId = text(ref['recordId'], 'recordId');
  if (ref['kind'] === 'part') {
    return { kind: 'part', recordId, key: text(ref['key'], 'key') };
  }
  if (ref['kind'] !== 'header' || 'key' in ref) fail('unknown target');
  return { kind: 'header', recordId };
}

function headerValue(input: unknown, campaignId: string): HeaderValue {
  const value = object(input, 'header', [
    'campaignId',
    'type',
    'schemaVersion',
    'status',
    'createdBy',
  ]);
  if (value['campaignId'] !== campaignId) fail('the record is from another campaign');
  return {
    campaignId,
    type: text(value['type'], 'type'),
    schemaVersion: wholeNumber(value['schemaVersion'], 'schemaVersion'),
    status: status(value['status']),
    createdBy: text(value['createdBy'], 'createdBy'),
  };
}

function partValue(input: unknown) {
  const value = object(input, 'part', ['audience', 'data']);
  return { audience: audience(value['audience']), data: copyJson(value['data']) };
}

export function status(input: unknown): RecordStatus {
  return input === 'draft' || input === 'published' ? input : fail('unknown status');
}

export function audience(input: unknown): Audience {
  const value = object(input, 'audience', ['kind', 'userIds']);
  const kind = value['kind'];
  if (kind === 'users') {
    const userIds = ids(value['userIds'], 'userIds');
    return userIds.length > 0 ? { kind, userIds } : fail('no users in the audience');
  }
  if ('userIds' in value) fail('only a users audience has userIds');
  return kind === 'public' || kind === 'party' || kind === 'dm'
    ? { kind }
    : fail('unknown audience');
}

export function object(input: unknown, name: string, known: string[]): Fields {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail(`${name} must be an object`);
  }
  const unknown = Object.keys(input).find((key) => !known.includes(key));
  if (unknown !== undefined) fail(`${name} has an unknown field`);
  return input as Fields;
}

export function list(input: unknown, name: string): unknown[] {
  return Array.isArray(input) ? input : fail(`${name} must be a list`);
}

export function ids(input: unknown, name: string): string[] {
  const values = list(input, name).map((item) => text(item, name));
  unique(values, name);
  return values;
}

export function text(input: unknown, name: string): string {
  return typeof input === 'string' && input !== '' ? input : fail(`${name} is missing`);
}

function wholeNumber(input: unknown, name: string): number {
  return Number.isSafeInteger(input) && (input as number) > 0
    ? (input as number)
    : fail(`${name} must be a positive whole number`);
}

export function unique(values: string[], name: string): void {
  if (new Set(values).size !== values.length) fail(`${name} must not repeat`);
}

export function fail(reason: string): never {
  throw new Error(reason);
}
