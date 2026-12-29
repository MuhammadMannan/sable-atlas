import { sha256Hex } from '@sable/core';
import { describe, expect, it } from 'vitest';
import { openIndexedDbAssetStore } from './assets';

const CAMPAIGN_ID = '11111111-1111-4111-8111-111111111111';
const SAMPLE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const SAMPLE_HASH = sha256Hex(SAMPLE);

type FakeReq = {
  result: unknown;
  error: DOMException | null;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onupgradeneeded: (() => void) | null;
  onblocked: (() => void) | null;
};

function makeFakeRequest(): FakeReq {
  return {
    result: undefined,
    error: null,
    onsuccess: null,
    onerror: null,
    onupgradeneeded: null,
    onblocked: null,
  };
}

function makeFakeDb(rows: Map<string, unknown>, stores = ['assets']) {
  let closed = false;
  let versionChangeHandler: (() => void) | null = null;
  const makeTx = () => {
    const tx: {
      objectStoreNames: string[];
      oncomplete: (() => void) | null;
      onabort: (() => void) | null;
      error: DOMException | null;
      abort: () => void;
      objectStore: () => {
        get: (key: IDBValidKey) => FakeReq;
        getKey: (key: IDBValidKey) => FakeReq;
        getAll: () => FakeReq;
        put: (value: unknown) => void;
        delete: (key: IDBValidKey) => void;
      };
    } = {
      objectStoreNames: stores,
      oncomplete: null,
      onabort: null,
      error: null,
      abort: () => {
        tx.onabort?.();
      },
      objectStore: () => ({
        get: (key) => {
          const req = makeFakeRequest();
          queueMicrotask(() => {
            req.result = typeof key === 'string' ? rows.get(key) : undefined;
            req.onsuccess?.();
          });
          return req;
        },
        getKey: (key) => {
          const req = makeFakeRequest();
          queueMicrotask(() => {
            req.result = typeof key === 'string' && rows.has(key) ? key : undefined;
            req.onsuccess?.();
            // Flush transaction completion after request events settle.
            queueMicrotask(() => {
              tx.oncomplete?.();
            });
          });
          return req;
        },
        getAll: () => {
          const req = makeFakeRequest();
          queueMicrotask(() => {
            req.result = [...rows.values()];
            req.onsuccess?.();
          });
          return req;
        },
        put: (value) => {
          const id = (value as { id: string }).id;
          rows.set(id, value);
        },
        delete: (key) => {
          if (typeof key === 'string') rows.delete(key);
        },
      }),
    };
    return tx;
  };
  const db = {
    objectStoreNames: { contains: (name: string) => stores.includes(name) },
    transaction: () => makeTx(),
    close: () => {
      closed = true;
    },
    set onversionchange(fn: (() => void) | null) {
      versionChangeHandler = fn;
    },
    get onversionchange() {
      return versionChangeHandler;
    },
    triggerVersionChange: () => {
      versionChangeHandler?.();
    },
    isClosed: () => closed,
  };
  return db;
}

describe('IndexedDB asset adapter safety', () => {
  it('maps VersionError to newer-version', async () => {
    const fakeFactory = {
      open: () => {
        const req = makeFakeRequest();
        queueMicrotask(() => {
          req.error = { name: 'VersionError', message: 'newer' } as DOMException;
          req.onerror?.();
        });
        return req;
      },
    } as unknown as IDBFactory;

    const opened = await openIndexedDbAssetStore(CAMPAIGN_ID, {
      indexedDb: fakeFactory,
    });
    expect(opened).toEqual({ status: 'newer-version' });
  });

  it('returns blocked after timeout and closes late connections', async () => {
    const db = makeFakeDb(new Map());
    const req = makeFakeRequest();
    const fakeFactory = {
      open: () => {
        queueMicrotask(() => {
          req.onblocked?.();
        });
        return req;
      },
    } as unknown as IDBFactory;

    const opened = await openIndexedDbAssetStore(CAMPAIGN_ID, {
      indexedDb: fakeFactory,
      blockedAfterMs: 10,
    });
    expect(opened).toEqual({ status: 'blocked' });
    req.result = db;
    req.onsuccess?.();
    expect(db.isClosed()).toBe(true);
  });

  it('aborts a late onupgradeneeded transaction after the open request was abandoned', async () => {
    let aborted = false;
    let createdStore = false;
    const db = {
      objectStoreNames: { contains: () => false },
      createObjectStore: () => {
        createdStore = true;
      },
      close: () => {
        closed = true;
      },
      onversionchange: null as (() => void) | null,
    };
    let closed = false;
    const req = {
      ...makeFakeRequest(),
      transaction: {
        abort: () => {
          aborted = true;
        },
      },
    };
    const fakeFactory = {
      open: () => {
        queueMicrotask(() => {
          req.onblocked?.();
        });
        return req;
      },
    } as unknown as IDBFactory;

    const opened = await openIndexedDbAssetStore(CAMPAIGN_ID, {
      indexedDb: fakeFactory,
      blockedAfterMs: 10,
    });
    expect(opened).toEqual({ status: 'blocked' });

    // Simulate late upgrade and success events after abandonment.
    req.result = db;
    req.onupgradeneeded?.();
    expect(aborted).toBe(true);
    expect(createdStore).toBe(false);

    req.onsuccess?.();
    expect(closed).toBe(true);
  });

  it('reports damaged when the assets object store is missing', async () => {
    const db = makeFakeDb(new Map(), []);
    const fakeFactory = {
      open: () => {
        const req = makeFakeRequest();
        queueMicrotask(() => {
          req.result = db;
          req.onsuccess?.();
        });
        return req;
      },
    } as unknown as IDBFactory;

    const opened = await openIndexedDbAssetStore(CAMPAIGN_ID, {
      indexedDb: fakeFactory,
    });
    expect(opened.status).toBe('damaged');
    expect(db.isClosed()).toBe(true);
  });

  it('closes and marks adapter closed on external onversionchange', async () => {
    const db = makeFakeDb(new Map());
    const fakeFactory = {
      open: () => {
        const req = makeFakeRequest();
        queueMicrotask(() => {
          req.result = db;
          req.onsuccess?.();
        });
        return req;
      },
    } as unknown as IDBFactory;

    const opened = await openIndexedDbAssetStore(CAMPAIGN_ID, {
      indexedDb: fakeFactory,
    });
    expect(opened.status).toBe('open');
    if (opened.status !== 'open') return;

    db.triggerVersionChange();
    expect(db.isClosed()).toBe(true);
    await expect(opened.store.has(SAMPLE_HASH)).rejects.toThrow(/closed/i);
    await expect(opened.store.get(SAMPLE_HASH)).rejects.toThrow(/closed/i);
    await expect(opened.store.stat(SAMPLE_HASH)).rejects.toThrow(/closed/i);
    await expect(opened.store.list()).rejects.toThrow(/closed/i);
    await expect(opened.store.delete(SAMPLE_HASH)).rejects.toThrow(/closed/i);
  });

  it('returns corrupt for malformed rows and heals corrupt rows on re-upload', async () => {
    const rows = new Map<string, unknown>();
    const db = makeFakeDb(rows);
    const fakeFactory = {
      open: () => {
        const req = makeFakeRequest();
        queueMicrotask(() => {
          req.result = db;
          req.onsuccess?.();
        });
        return req;
      },
    } as unknown as IDBFactory;

    const opened = await openIndexedDbAssetStore(CAMPAIGN_ID, {
      indexedDb: fakeFactory,
    });
    expect(opened.status).toBe('open');
    if (opened.status !== 'open') return;

    // Non-Uint8Array bytes.
    rows.set(SAMPLE_HASH, {
      id: SAMPLE_HASH,
      bytes: 'not-bytes',
      byteLength: SAMPLE.byteLength,
      mimeType: 'image/png',
      createdAt: '2026-12-29T10:00:00.000Z',
    });
    expect((await opened.store.get(SAMPLE_HASH)).status).toBe('corrupt');
    expect((await opened.store.stat(SAMPLE_HASH)).status).toBe('corrupt');
    expect(await opened.store.list()).toEqual([]);

    // Mismatched byteLength.
    rows.set(SAMPLE_HASH, {
      id: SAMPLE_HASH,
      bytes: SAMPLE.slice(0, 4),
      byteLength: SAMPLE.byteLength,
      mimeType: 'image/png',
      createdAt: '2026-12-29T10:00:00.000Z',
    });
    expect((await opened.store.get(SAMPLE_HASH)).status).toBe('corrupt');
    expect((await opened.store.stat(SAMPLE_HASH)).status).toBe('corrupt');

    // Valid re-upload heals corrupt row instead of claiming deduplicated.
    const healed = await opened.store.put({
      bytes: SAMPLE,
      mimeType: 'image/png',
      createdAt: '2026-12-29T11:00:00.000Z',
    });
    expect(healed).toEqual({
      status: 'saved',
      id: SAMPLE_HASH,
      byteLength: SAMPLE.byteLength,
      deduplicated: false,
    });
    const read = await opened.store.get(SAMPLE_HASH);
    expect(read.status).toBe('found');
    expect(await opened.store.list()).toHaveLength(1);
  });
});
