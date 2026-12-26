import { describe, it } from 'vitest';
import type { DevicePort } from './port';
import { deviceTests } from './suite';

/** The simplest thing that keeps the contract, to check the suite itself. */
function memoryDevices() {
  const devices = new Map<string, { id: string; last: number }>();
  return (name: string): Promise<DevicePort> => {
    const digits = String(devices.size).padStart(12, '0');
    const id = `00000000-0000-4000-8000-${digits}`;
    const saved = devices.get(name) ?? { id, last: 0 };
    devices.set(name, saved);
    let open = true;
    return Promise.resolve({
      installationId: saved.id,
      takeNumber: () => {
        if (!open) return Promise.reject(new Error('closed'));
        saved.last += 1;
        return Promise.resolve(saved.last);
      },
      close: () => {
        open = false;
        return Promise.resolve();
      },
    });
  };
}

describe('The shared device tests, in memory', () => {
  it.each(deviceTests)('$name', async (test) => {
    await test.run(memoryDevices());
  });
});
