/** Resolves once the lock is really free, which can take a moment. */
export type Release = () => Promise<void>;

/**
 * Takes a browser lock and returns how to release it, or nothing if another tab kept it too
 * long. The browser frees it when the tab closes or crashes.
 */
export function takeLock(
  name: string,
  mode: LockMode,
  waitMs = 0,
): Promise<Release | undefined> {
  return new Promise((resolve, reject) => {
    const options =
      waitMs === 0
        ? { mode, ifAvailable: true }
        : { mode, signal: AbortSignal.timeout(waitMs) };
    const ended = navigator.locks.request(name, options, (lock) => {
      if (!lock) {
        resolve(undefined);
        return undefined;
      }
      return new Promise<void>((free) => {
        resolve(async () => {
          free();
          await ended;
        });
      });
    });
    ended.catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        resolve(undefined);
      } else reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}
