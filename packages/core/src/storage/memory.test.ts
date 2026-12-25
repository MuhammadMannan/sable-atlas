import { describe, expect, it } from 'vitest';
import type { ChangeSet } from './changes';
import { MemoryStore } from './memory';
import { storageTests } from './suite';
import type { TestDatabase } from './suite';

function open(campaignId: string): Promise<TestDatabase> {
  let stepsLeft = Infinity;
  const store = new MemoryStore(campaignId, () => {
    stepsLeft -= 1;
    if (stepsLeft > 0) return;
    stepsLeft = Infinity;
    throw new Error('interrupted');
  });
  return Promise.resolve({
    store,
    interruptBefore: (step: number) => {
      stepsLeft = step;
    },
    raw: () => Promise.resolve(JSON.stringify(rawState(store))),
  });
}

function rawState(store: MemoryStore) {
  const { records, history, commands } = store['state'];
  return { records: [...records], history: [...history], commands: [...commands] };
}

describe('MemoryStore', () => {
  it.each(storageTests)('$name', async (test) => {
    await test.run(open);
  });

  it('keeps no link between an erased command and its change', async () => {
    const store = new MemoryStore('campaign');
    const target = { kind: 'part', recordId: 'town', key: 'body' } as const;
    const fields = { actorId: 'dm', replicaId: 'here', at: 'now', checks: [] };
    const created: ChangeSet = {
      ...fields,
      changeId: 'change-1',
      commandId: 'command-1',
      seq: 1,
      ops: [
        {
          target: { kind: 'header', recordId: 'town' },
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
        {
          target,
          parents: [],
          action: 'put',
          value: { audience: { kind: 'dm' }, data: 'secret' },
        },
      ],
    };
    const erasure: ChangeSet = {
      ...fields,
      changeId: 'change-2',
      commandId: 'command-2',
      seq: 2,
      ops: [{ target, parents: ['change-1'], action: 'erase' }],
    };
    expect(await store.commit(created)).toEqual({ status: 'saved' });
    expect(await store.commit(erasure)).toEqual({ status: 'saved' });

    const state = rawState(store);
    expect(state.commands).toEqual([
      ['["dm","command-1"]', 'erased'],
      ['["dm","command-2"]', { changeId: 'change-2' }],
    ]);
    expect(JSON.stringify([state.records, state.history])).not.toContain('command-1');
  });
});
