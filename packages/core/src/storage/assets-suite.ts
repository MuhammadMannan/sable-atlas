import { MAX_ASSET_BYTES } from '../domain/assets';
import type { AssetPort } from './assets';

export type AssetTest = {
  name: string;
  run(open: (campaignId: string) => Promise<AssetPort>): Promise<void>;
};

const C1 = '11111111-1111-4111-8111-111111111111';
const C2 = '22222222-2222-4222-8222-222222222222';
const PNG_SAMPLE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const PNG_OTHER = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 5, 6, 7, 8]);
const MISSING_HASH = '0'.repeat(64);

function equal(actual: unknown, expected: unknown, what: string): void {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== b) throw new Error(`${what}: expected ${b} but got ${a}`);
}

/** Shared contract suite for every `AssetPort` implementation. */
export const assetTests: AssetTest[] = [
  {
    name: 'supports put, get, has, stat, list, deduplication, and delete',
    async run(open) {
      const store = await open(C1);
      equal(await store.list(), [], 'starts empty');
      equal(await store.has(MISSING_HASH), false, 'missing has');

      const first = await store.put({
        bytes: PNG_SAMPLE,
        mimeType: 'image/png',
        createdAt: '2026-12-29T10:00:00.000Z',
      });
      if (first.status !== 'saved') throw new Error(`unexpected put: ${first.status}`);
      equal(first.deduplicated, false, 'first save not deduplicated');
      equal(first.byteLength, PNG_SAMPLE.byteLength, 'byte length');

      const dup = await store.put({
        bytes: PNG_SAMPLE,
        mimeType: 'image/png',
        createdAt: '2026-12-29T11:00:00.000Z',
      });
      if (dup.status !== 'saved') throw new Error(`unexpected dup put: ${dup.status}`);
      equal(dup.id, first.id, 'content-addressed id stable');
      equal(dup.deduplicated, true, 'second identical save deduplicated');

      equal(await store.has(first.id), true, 'has after put');

      const stat = await store.stat(first.id);
      equal(
        stat,
        {
          status: 'found',
          metadata: {
            id: first.id,
            byteLength: PNG_SAMPLE.byteLength,
            mimeType: 'image/png',
            createdAt: '2026-12-29T10:00:00.000Z',
          },
        },
        'stat matches original metadata',
      );

      const read = await store.get(first.id);
      if (read.status !== 'found') throw new Error(`unexpected get: ${read.status}`);
      equal([...read.bytes], [...PNG_SAMPLE], 'bytes match');
      equal(read.mimeType, 'image/png', 'mimeType matches');

      const listed = await store.list();
      equal(listed.length, 1, 'list count');
      equal(listed[0]?.id, first.id, 'list id');

      equal(await store.delete(first.id), { status: 'deleted' }, 'first delete');
      equal(await store.delete(first.id), { status: 'missing' }, 'second delete');
      equal(await store.has(first.id), false, 'has after delete');
      equal(await store.get(first.id), { status: 'missing' }, 'get after delete');
      equal(await store.stat(first.id), { status: 'missing' }, 'stat after delete');
      await store.close();
    },
  },
  {
    name: 'rejects invalid references and invalid upload inputs',
    async run(open) {
      const store = await open(C1);
      for (const badId of ['', '../escape', 'A'.repeat(64), 'deadbeef', 'z'.repeat(64)]) {
        equal(await store.has(badId), false, `has(${badId})`);
        equal((await store.get(badId)).status, 'invalid', `get(${badId})`);
        equal((await store.stat(badId)).status, 'invalid', `stat(${badId})`);
        equal((await store.delete(badId)).status, 'invalid', `delete(${badId})`);
      }

      equal(
        (await store.put({ bytes: new Uint8Array(), mimeType: 'image/png' })).status,
        'invalid',
        'empty bytes',
      );
      equal(
        (await store.put({ bytes: PNG_SAMPLE, mimeType: 'text/html' })).status,
        'invalid',
        'unsupported mime',
      );
      equal(
        (
          await store.put({
            bytes: new Uint8Array(MAX_ASSET_BYTES + 1),
            mimeType: 'image/png',
          })
        ).status,
        'invalid',
        'oversized asset',
      );
      await store.close();
    },
  },
  {
    name: 'defensively copies bytes and isolates campaigns',
    async run(open) {
      const a = await open(C1);
      const b = await open(C2);
      const input = PNG_SAMPLE.slice();
      const put = await a.put({ bytes: input, mimeType: 'image/png' });
      if (put.status !== 'saved') throw new Error('expected saved');
      input.fill(0);

      const readA = await a.get(put.id);
      if (readA.status !== 'found') throw new Error('expected found');
      equal([...readA.bytes], [...PNG_SAMPLE], 'input mutation did not corrupt store');
      readA.bytes.fill(9);

      const readAAgain = await a.get(put.id);
      if (readAAgain.status !== 'found') throw new Error('expected found again');
      equal([...readAAgain.bytes], [...PNG_SAMPLE], 'output mutation did not corrupt');

      // Campaign B cannot see Campaign A's asset.
      equal(await b.has(put.id), false, 'campaign B does not have asset A');
      equal(await b.get(put.id), { status: 'missing' }, 'campaign B get missing');
      equal(await b.list(), [], 'campaign B list empty');

      const putB = await b.put({ bytes: PNG_OTHER, mimeType: 'image/png' });
      if (putB.status !== 'saved') throw new Error('expected saved in B');
      equal(await a.has(putB.id), false, 'campaign A does not have asset B');

      await a.close();
      await b.close();
    },
  },
  {
    name: 'refuses operations after close',
    async run(open) {
      const store = await open(C1);
      await store.close();
      const closed = await store.list().then(
        () => false,
        () => true,
      );
      equal(closed, true, 'list throws after close');
      const putClosed = await store
        .put({ bytes: PNG_SAMPLE, mimeType: 'image/png' })
        .then(
          () => false,
          () => true,
        );
      equal(putClosed, true, 'put throws after close');
    },
  },
];
