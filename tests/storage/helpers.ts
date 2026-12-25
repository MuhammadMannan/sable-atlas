import type { ChangeSet, StoragePort } from '@sable/core';

export const CAMPAIGN = 'campaign';
let counter = 0;

/** A change to one section, which creates the record if it has no parents. */
export function edit(text: string, parents: string[] = []): ChangeSet {
  counter += 1;
  const id = `${text}-${String(counter)}`;
  const target = { recordId: 'town' };
  return {
    changeId: `change-${id}`,
    commandId: `command-${id}`,
    actorId: 'dm',
    replicaId: 'here',
    seq: counter,
    at: '2026-12-25T00:00:00.000Z',
    checks: [],
    ops: [
      ...(parents.length > 0
        ? []
        : [
            {
              target: { ...target, kind: 'header' as const },
              parents,
              action: 'put' as const,
              value: {
                campaignId: CAMPAIGN,
                type: 'entry',
                schemaVersion: 1,
                status: 'published' as const,
                createdBy: 'dm',
              },
            },
          ]),
      {
        target: { ...target, kind: 'part', key: 'body' },
        parents,
        action: 'put',
        value: { audience: { kind: 'dm' }, data: text },
      },
    ],
  };
}

export function equal(actual: unknown, expected: unknown, what: string): void {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== b) throw new Error(`${what}: expected ${b} but got ${a}`);
}

export async function body(store: StoragePort): Promise<unknown> {
  const [record] = await store.get(['town']);
  const part = record?.parts.find(({ key }) => key === 'body');
  return part && 'data' in part ? part.data : undefined;
}

export async function rejects(action: Promise<unknown>, what: string): Promise<void> {
  const failed = await action.then(
    () => false,
    () => true,
  );
  equal(failed, true, what);
}
