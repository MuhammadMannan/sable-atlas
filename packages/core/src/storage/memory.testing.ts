import { MemoryStore } from './memory';
import type { TestDatabase } from './suite';

/** An empty `MemoryStore` for the shared suites. */
export function openMemoryDatabase(campaignId: string): Promise<TestDatabase> {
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

export function rawState(store: MemoryStore) {
  const { records, history, commands } = store['state'];
  return { records: [...records], history: [...history], commands: [...commands] };
}
