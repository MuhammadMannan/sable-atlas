import { describe, expect, it } from 'vitest';
import { decideCommit } from './apply';
import type { State } from './apply';
import type { ChangeSet, Operation } from './changes';
import { finishChange } from './repair';
import { matchesHistory } from './versions';

const town = { kind: 'header', recordId: 'town' } as const;
const body = { kind: 'part', recordId: 'town', key: 'body' } as const;

const put = (parents: string[], data: string): Operation => ({
  target: body,
  parents,
  action: 'put',
  value: { audience: { kind: 'dm' }, data },
});

function change(id: string, ops: Operation[]): ChangeSet {
  const fields = { actorId: 'dm', replicaId: 'here', seq: 1, at: 'now', checks: [] };
  return { ...fields, changeId: id, commandId: `command ${id}`, ops };
}

const created = change('1', [
  {
    target: town,
    parents: [],
    action: 'put',
    value: {
      campaignId: 'campaign',
      type: 'entry',
      schemaVersion: 1,
      status: 'draft',
      createdBy: 'dm',
    },
  },
  put([], 'first'),
]);
const edited = change('2', [put(['1'], 'second')]);

const empty: State = { records: new Map(), history: new Map(), commands: new Map() };

/** Saves changes completely, except for what `skip` leaves out of the last one. */
function save(changes: ChangeSet[], skip: ('commands' | 'records')[] = []): State {
  let state = empty;
  changes.forEach((item, index) => {
    const { writes } = decideCommit(state, item, 'campaign');
    if (!writes) throw new Error('the change was refused');
    const skipped = index === changes.length - 1 ? skip : [];
    const { records, commands } = writes;
    state = {
      history: new Map([
        ...state.history,
        ...writes.history.map((saved) => [saved.changeId, saved] as const),
      ]),
      commands: skipped.includes('commands')
        ? state.commands
        : new Map([...state.commands, ...commands]),
      records: skipped.includes('records')
        ? state.records
        : new Map([
            ...state.records,
            ...records.map((record) => [record.header.id, record] as const),
          ]),
    };
  });
  return state;
}

describe('finishChange', () => {
  it.each([
    ['only the history', ['commands', 'records']],
    ['everything but the record', ['records']],
  ] as const)('works out the rest when %s was saved', (_name, skip) => {
    for (const changes of [[created], [created, edited]]) {
      const last = changes.at(-1) ?? created;
      const whole = save(changes);
      const writes = finishChange(save(changes, [...skip]), last, 'campaign');
      expect(writes?.records).toEqual([...whole.records.values()]);
      expect(writes?.commands).toEqual([...whole.commands].slice(-1));
    }
  });

  it('refuses every deletion', () => {
    for (const action of ['tombstone', 'erase'] as const) {
      const deletion = change('3', [{ target: body, parents: ['2'], action }]);
      const state = save([created, edited, deletion], ['records']);
      expect(finishChange(state, deletion, 'campaign')).toBeUndefined();
    }
  });

  it('refuses a change that would have been a conflict', () => {
    const divergent = change('3', [put(['1'], 'third')]);
    const state = save([created, edited]);
    const history = new Map([...state.history, ['3', divergent] as const]);
    expect(finishChange({ ...state, history }, divergent, 'campaign')).toBeUndefined();
  });
});

describe('matchesHistory', () => {
  it('notices erased content without the erasure that erased it', () => {
    const erasure = change('3', [{ target: body, parents: ['2'], action: 'erase' }]);
    const state = save([created, edited, erasure]);
    const [first, second, third] = [...state.history.values()];
    if (!first || !second || !third) throw new Error('a change is missing');
    expect(matchesHistory(state.records.get('town'), [first, second, third])).toBe(true);
    // The record still shows its content, so nothing else gives this away.
    const before = save([created, edited]).records.get('town');
    expect(matchesHistory(before, [created, edited])).toBe(true);
    expect(matchesHistory(before, [first, edited])).toBe(false);
  });

  it('matches a missing record only with an empty history', () => {
    expect(matchesHistory(undefined, [])).toBe(true);
    expect(matchesHistory(undefined, [created])).toBe(false);
  });
});
