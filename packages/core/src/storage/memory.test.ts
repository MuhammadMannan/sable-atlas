import { describe, expect, it } from 'vitest';
import type { ChangeSet } from './changes';
import { MemoryStore } from './memory';
import { openMemoryDatabase, rawState } from './memory.testing';
import { storageTests } from './suite';

describe('MemoryStore', () => {
  it.each(storageTests)('$name', async (test) => {
    await test.run(openMemoryDatabase);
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
