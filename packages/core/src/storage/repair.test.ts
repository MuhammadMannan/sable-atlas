import { describe, expect, it } from 'vitest';
import { createCampaign } from '../gateway/creation';
import { decideCommit } from './apply';
import type { State } from './apply';
import type { ChangeSet, Operation } from './changes';
import type { StoragePort } from './port';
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

/** Something saved earlier, because only a new campaign may be the first change. */
const earlier = change('0', [
  { ...created.ops[0], target: { kind: 'header', recordId: 'city' } } as Operation,
]);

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
    for (const changes of [
      [earlier, created],
      [earlier, created, edited],
    ]) {
      const last = changes.at(-1) ?? created;
      const whole = save(changes);
      const writes = finishChange(save(changes, [...skip]), last, 'campaign', false);
      expect(writes?.records).toEqual([whole.records.get('town')]);
      expect(writes?.commands).toEqual([...whole.commands].slice(-1));
    }
  });

  it('refuses every deletion', () => {
    for (const action of ['tombstone', 'erase'] as const) {
      const deletion = change('3', [{ target: body, parents: ['2'], action }]);
      const state = save([created, edited, deletion], ['records']);
      expect(finishChange(state, deletion, 'campaign', false)).toBeUndefined();
    }
  });

  it('refuses a change that would have been a conflict', () => {
    const divergent = change('3', [put(['1'], 'third')]);
    const state = save([created, edited]);
    const history = new Map([...state.history, ['3', divergent] as const]);
    const found = finishChange({ ...state, history }, divergent, 'campaign', false);
    expect(found).toBeUndefined();
  });
});

describe('finishChange for a new campaign', () => {
  /** What `createCampaign` really saves. */
  async function creation(): Promise<ChangeSet> {
    let saved: ChangeSet | undefined;
    const store = {
      commit: (item: ChangeSet) => {
        saved = item;
        return Promise.resolve({ status: 'saved' });
      },
    } as unknown as StoragePort;
    const contents = { name: 'Salt', cover: 'sea', description: 'Wet', ruleset: '5e' };
    const stamp = { changeId: '1', replicaId: 'here', seq: 1, at: 'now' };
    await createCampaign(store, 'campaign', 'dm', contents, stamp);
    if (!saved) throw new Error('nothing was saved');
    return saved;
  }

  const finish = (item: ChangeSet, isOnlyChange = true) =>
    finishChange(save([item], ['commands', 'records']), item, 'campaign', isOnlyChange);

  it('works out all of it', async () => {
    const whole = await creation();
    const writes = finish(whole);
    expect(writes?.records.map(({ header }) => header.id)).toEqual(['campaign', 'dm']);
    expect(writes?.records).toEqual([...save([whole]).records.values()]);
    expect(writes?.commands).toEqual([...save([whole]).commands]);
  });

  it('refuses one that isn’t the only change', async () => {
    expect(finish(await creation(), false)).toBeUndefined();
  });

  it('refuses a first change that creates something else', () => {
    expect(finish(created)).toBeUndefined();
  });

  it('refuses one without any single piece', async () => {
    const whole = await creation();
    expect(whole.ops).toHaveLength(6);
    for (const missing of whole.ops) {
      const ops = whole.ops.filter((op) => op !== missing);
      // Without a header its sections have nothing to belong to, so nothing would be saved.
      const { recordId, kind } = missing.target;
      const kept =
        kind === 'header' ? ops.filter((op) => op.target.recordId !== recordId) : ops;
      expect(finish({ ...whole, ops: kept })).toBeUndefined();
    }
  });

  it('refuses one with anything unusual', async () => {
    const whole = await creation();
    const altered = (index: number, value: object): ChangeSet => ({
      ...whole,
      ops: whole.ops.map((op, at) =>
        at === index && 'value' in op
          ? ({ ...op, value: { ...op.value, ...value } } as Operation)
          : op,
      ),
    });
    const second = whole.ops.slice(4).map((op) => ({
      ...op,
      target: { ...op.target, recordId: 'ana' },
    })) as Operation[];
    const unusual: Record<string, ChangeSet> = {
      'a second member': { ...whole, ops: [...whole.ops, ...second] },
      'another record': { ...whole, ops: [...whole.ops, ...earlier.ops] },
      'another author': { ...whole, actorId: 'ana' },
      'another creator': altered(0, { createdBy: 'ana' }),
      'another command ID': { ...whole, commandId: 'other' },
      'a shared name': altered(1, { audience: { kind: 'party' } }),
      'no name': altered(1, { data: { name: '', cover: 'sea' } }),
      'an extra value': altered(1, { data: { name: 'Salt', cover: 'sea', x: 1 } }),
      'another role': altered(5, { data: { role: 'player' } }),
      'a draft': altered(0, { status: 'draft' }),
    };
    for (const [what, item] of Object.entries(unusual)) {
      expect(finish(item), what).toBeUndefined();
    }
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
