import { describe, expect, it } from 'vitest';
import type { StoredRecord } from '../storage/records';
import { catalogTests } from './catalog-suite';
import { detailsOf } from './inspection';
import {
  memoryDevice,
  memoryWorld,
  openMemoryDevice,
  type MemoryDevice,
} from './memory.testing';
import { deviceTests } from './suite';

describe('The shared device tests, in memory', () => {
  it.each(deviceTests)('$name', async (test) => {
    const devices = new Map<string, MemoryDevice>();
    await test.run((name) => {
      const saved = devices.get(name) ?? memoryDevice(devices.size);
      devices.set(name, saved);
      return Promise.resolve(openMemoryDevice(saved));
    });
  });
});

describe('The shared catalog tests, in memory', () => {
  it.each(catalogTests)('$name', async (test) => {
    await test.run(memoryWorld());
  });
});

describe('The details of a campaign', () => {
  const record = (part?: object): StoredRecord => ({
    header: {
      id: 'c',
      campaignId: 'c',
      type: 'campaign',
      schemaVersion: 1,
      status: 'published',
      createdBy: 'dm',
      revision: 'h1',
    },
    parts: part
      ? [{ recordId: 'c', key: 'profile', revision: 'p1', ...part } as never]
      : [],
    conflicts: [],
  });
  const none = { name: null, cover: null };

  it.each([
    ['no profile', undefined],
    ['an erased profile', { erased: true }],
    ['a deleted profile', { data: { name: 'Gone' }, deletedAt: 'x', restorable: [] }],
    ['no content', { data: null }],
    ['content of the wrong kind', { data: { name: 5, cover: ['x'] } }],
  ])('have no name with %s', (_what, part) => {
    expect(detailsOf(record(part))).toMatchObject(none);
  });

  it('change with every revision', () => {
    const before = detailsOf(record({ data: { name: 'A' } }));
    const after = detailsOf(record({ data: { name: 'A' }, revision: 'p2' }));
    expect(before).toMatchObject({ name: 'A', cover: null });
    expect(after.revisions).not.toBe(before.revisions);
  });
});
