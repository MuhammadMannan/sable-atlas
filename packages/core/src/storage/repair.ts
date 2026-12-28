import { changesTo, commandKey, decideCommit } from './apply';
import type { State, Writes } from './apply';
import type { ChangeSet } from './changes';
import { canonicalJson } from './json';
import type { StoredRecord } from './records';
import { buildRecord, matchesHistory, versionsOf } from './versions';

/**
 * Works out what is still missing if only part of a change was saved: its place in the
 * history, but not its command or some of its records (ADR 0003). `state` must hold what
 * `stateNeededFor` names, and `change` must be the newest one in the database.
 *
 * It takes the change back and decides on it again. Anything that doesn't then come out
 * exactly as stored, and any deletion, returns undefined: nothing may be changed.
 */
export function finishChange(
  state: State,
  change: ChangeSet,
  campaignId: string,
): Writes | undefined {
  if (change.ops.some(({ action }) => action !== 'put')) return undefined;
  const key = commandKey(change);
  const command = state.commands.get(key);
  if (command && (command === 'erased' || command.changeId !== change.changeId)) {
    return undefined;
  }
  const before = {
    records: new Map(state.records),
    history: new Map(state.history),
    commands: new Map(state.commands),
  };
  before.history.delete(change.changeId);
  before.commands.delete(key);

  const alreadySaved = new Map<string, StoredRecord>();
  for (const id of new Set(change.ops.map(({ target }) => target.recordId))) {
    const record = state.records.get(id);
    const earlier = changesTo(before, id);
    if (matchesHistory(record, earlier)) continue;
    if (!record || !matchesHistory(record, changesTo(state, id))) return undefined;
    alreadySaved.set(id, record);
    if (earlier.length === 0) {
      before.records.delete(id);
      continue;
    }
    const versions = versionsOf(id, earlier);
    if (versions.header.size === 0) return undefined;
    before.records.set(id, buildRecord(id, campaignId, versions));
  }

  const { writes } = decideCommit(before, change, campaignId);
  if (!writes) return undefined;
  const stored = state.history.get(change.changeId);
  const sameHistory = canonicalJson(writes.history) === canonicalJson([stored]);
  const sameRecords = writes.records.every((record) => {
    const saved = alreadySaved.get(record.header.id);
    return !saved || canonicalJson(saved) === canonicalJson(record);
  });
  return sameHistory && sameRecords ? writes : undefined;
}
