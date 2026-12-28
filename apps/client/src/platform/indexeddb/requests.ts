/** How long to wait for another tab to let go of a database. */
export const BLOCKED_AFTER_MS = 5000;

/** The result of one request. */
export function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(asError(request.error));
    };
  });
}

/** Settles when a transaction ends. Until then, nothing in it counts as saved. */
export function completed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => {
      resolve();
    };
    transaction.onabort = () => {
      reject(asError(transaction.error));
    };
  });
}

/**
 * Queues writes that belong together. **Use this for every transaction with more than one.**
 *
 * If a page closes partway through code that runs after an `await`, Firefox still saves what
 * was queued until then (ADR 0003). Inside a request's own event it cancels the transaction
 * instead. `write` must therefore queue everything at once and wait for nothing.
 */
export function queueWrites(
  transaction: IDBTransaction,
  write: () => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const [name = ''] = transaction.objectStoreNames;
    // Any request will do. This one finds nothing.
    const request = transaction.objectStore(name).getKey(0);
    request.onsuccess = () => {
      try {
        write();
        resolve();
      } catch (error) {
        abort(transaction);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    request.onerror = () => {
      reject(asError(request.error));
    };
  });
}

/** Opens a database as it is. If there is none, it isn't created. */
export function openExisting(name: string): Promise<IDBDatabase | undefined> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    let missing = false;
    request.onupgradeneeded = () => {
      missing = true;
      request.transaction?.abort();
    };
    request.onsuccess = () => {
      const database = request.result;
      // Lets another tab migrate or delete it.
      database.onversionchange = () => {
        database.close();
      };
      resolve(database);
    };
    request.onerror = () => {
      if (missing) resolve(undefined);
      else reject(asError(request.error));
    };
  });
}

/** Aborts a transaction, unless it has already ended. */
export function abort(transaction: IDBTransaction): void {
  try {
    transaction.abort();
  } catch {
    // It already ended, and its own events report how.
  }
}

export function asError(error: DOMException | null): Error {
  return error ?? new DOMException('The transaction was aborted.', 'AbortError');
}
