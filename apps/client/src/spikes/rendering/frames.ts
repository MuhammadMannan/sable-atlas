// Above the slowest frame seen with software rendering (about 3 s), so slow isn't "hidden".
export const STALL_MS = 15_000;

/**
 * Resolves with the next animation frame's timestamp. Systems stop drawing hidden or covered
 * windows, so this rejects after `timeoutMs` where a bare request would wait forever.
 *
 * macOS can also suspend a covered page, which stops this timer until the page is visible
 * again. Nothing automated may rely on it: see docs/adr/0006.
 */
export function nextFrame(timeoutMs = STALL_MS): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cancelAnimationFrame(request);
      reject(
        new Error(
          `Rendering surface unavailable: no frame was drawn for ${String(timeoutMs / 1000)} seconds ` +
            `(page is ${document.visibilityState}). Keep the window visible and run the check again.`,
        ),
      );
    }, timeoutMs);
    const request = requestAnimationFrame((now) => {
      clearTimeout(timer);
      resolve(now);
    });
  });
}
