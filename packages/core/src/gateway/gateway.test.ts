import { describe, it } from 'vitest';
import { openMemoryDatabase } from '../storage/memory.testing';
import { gatewayTests } from './suite';

describe('the gateway over MemoryStore', () => {
  it.each(gatewayTests)('$name', async (test) => {
    await test.run(openMemoryDatabase);
  });
});
