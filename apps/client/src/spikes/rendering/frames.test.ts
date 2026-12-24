import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nextFrame } from './frames';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('resolves with the timestamp of the next frame', async () => {
  const frame = nextFrame(1000);
  await vi.advanceTimersByTimeAsync(20);
  await expect(frame).resolves.toBeGreaterThan(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('reports an unavailable surface when no frame arrives', async () => {
  const cancel = vi.fn();
  vi.stubGlobal('requestAnimationFrame', () => 7);
  vi.stubGlobal('cancelAnimationFrame', cancel);
  const outcome = expect(nextFrame(1000)).rejects.toThrow(
    /surface unavailable.*1 seconds/,
  );
  await vi.advanceTimersByTimeAsync(1000);
  await outcome;
  expect(cancel).toHaveBeenCalledWith(7);
});
