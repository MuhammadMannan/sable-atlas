import type { DevicePort, LockedEntry } from './port';

/** Opens the database of one device. A name that is new stands for a new device. */
export type OpenTestDevice = (name: string) => Promise<DevicePort>;

export type DeviceTest = { name: string; run(open: OpenTestDevice): Promise<void> };

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The tests every device database must pass. Like `storageTests`, they run anywhere. */
export const deviceTests: DeviceTest[] = [
  {
    name: 'a new device gets a random ID and starts counting at 1',
    async run(open) {
      const first = await open('first');
      const id = first.installationId;
      equal(UUID.test(id), true, 'the ID is a UUID');
      equal(await first.takeNumber(), 1, 'the first number');
      equal(await first.takeNumber(), 2, 'the second number');
      await first.close();
      const second = await open('second');
      equal(second.installationId === id, false, 'both devices have the same ID');
      equal(await second.takeNumber(), 1, 'the first number of the other device');
      await second.close();
    },
  },
  {
    name: 'reopening keeps the ID and continues the numbers',
    async run(open) {
      const device = await open('main');
      const id = device.installationId;
      equal(await device.takeNumber(), 1, 'the first number');
      await device.close();
      for (const number of [2, 3]) {
        const reopened = await open('main');
        equal(reopened.installationId, id, 'the ID');
        equal(await reopened.takeNumber(), number, 'the next number');
        await reopened.close();
      }
    },
  },
  {
    name: 'numbers taken at the same time never repeat',
    async run(open) {
      const device = await open('main');
      const taken = await Promise.all(
        Array.from({ length: 50 }, () => device.takeNumber()),
      );
      const expected = Array.from({ length: 50 }, (_, index) => index + 1);
      equal(
        taken.sort((a, b) => a - b),
        expected,
        'the numbers',
      );
      await device.close();
    },
  },
  {
    name: 'a note stays after a restart and without its entry',
    async run(open) {
      const device = await open('main');
      const entry = await lock(device);
      equal(await entry.readNote(), undefined, 'before there is one');
      await entry.save({ state: 'ready' });
      await entry.saveNote({ memberId: 'dm', lastOpened: null });
      await entry.saveNote({ memberId: 'dm', lastOpened: '2026-12-28T00:00:00.000Z' });
      await entry.remove();
      await entry.release();
      const late = await entry.saveNote({ memberId: 'late', lastOpened: null }).then(
        () => 'saved',
        () => 'refused',
      );
      equal(late, 'refused', 'saving without the lock');
      const read = await entry.readNote().then(
        () => 'read',
        () => 'refused',
      );
      equal(read, 'refused', 'reading without the lock');
      await device.close();

      const reopened = await open('main');
      const again = await lock(reopened);
      equal(
        await again.readNote(),
        { campaignId: ID, memberId: 'dm', lastOpened: '2026-12-28T00:00:00.000Z' },
        'the note',
      );
      equal(await again.read(), undefined, 'the entry');
      await again.release();
      await reopened.close();
    },
  },
  {
    name: 'a closed device gives out no numbers',
    async run(open) {
      const device = await open('main');
      await device.close();
      const failed = await device.takeNumber().then(
        () => false,
        () => true,
      );
      equal(failed, true, 'taking a number fails');
      const reopened = await open('main');
      equal(await reopened.takeNumber(), 1, 'no number was used');
      await reopened.close();
    },
  },
];

const ID = '00000000-0000-4000-9000-000000000001';

async function lock(device: DevicePort): Promise<LockedEntry> {
  const entry = await device.lockEntry(ID, 0);
  if (!entry) throw new Error('the lock is taken');
  return entry;
}

function equal(actual: unknown, expected: unknown, what: string): void {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== b) throw new Error(`${what}: expected ${b} but got ${a}`);
}
