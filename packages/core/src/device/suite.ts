import type { DevicePort } from './port';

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
  {
    name: 'saves, updates, and persists device notes across reopen',
    async run(open) {
      const c1 = '11111111-1111-4111-8111-111111111111';
      const c2 = '22222222-2222-4222-8222-222222222222';
      const m1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const m2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

      const device = await open('main');
      equal(await device.notes(), [], 'starts empty');
      await device.saveNote({
        campaignId: c2,
        memberId: m1,
        lastOpened: '2026-12-29T10:00:00.000Z',
      });
      await device.saveNote({
        campaignId: c1,
        memberId: null,
        lastOpened: null,
      });
      equal(
        await device.notes(),
        [
          { campaignId: c1, memberId: null, lastOpened: null },
          { campaignId: c2, memberId: m1, lastOpened: '2026-12-29T10:00:00.000Z' },
        ],
        'notes sorted by campaignId',
      );
      await device.saveNote({
        campaignId: c1,
        memberId: m2,
        lastOpened: '2026-12-29T11:00:00.000Z',
      });
      await device.close();

      const saveClosed = await device
        .saveNote({ campaignId: c1, memberId: null, lastOpened: null })
        .then(
          () => false,
          () => true,
        );
      equal(saveClosed, true, 'closed device refuses saveNote');

      const reopened = await open('main');
      equal(
        await reopened.notes(),
        [
          { campaignId: c1, memberId: m2, lastOpened: '2026-12-29T11:00:00.000Z' },
          { campaignId: c2, memberId: m1, lastOpened: '2026-12-29T10:00:00.000Z' },
        ],
        'notes persisted after reopen',
      );
      await reopened.close();
    },
  },
  {
    name: 'archives and restores campaigns per installation and per member across reopen',
    async run(open) {
      const c1 = '11111111-1111-4111-8111-111111111111';
      const c2 = '22222222-2222-4222-8222-222222222222';
      const m1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const m2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const t1 = '2026-12-29T10:00:00.000Z';
      const t2 = '2026-12-29T10:05:00.000Z';

      const device = await open('main');
      equal(await device.archived(), [], 'starts empty');

      // Installation-wide archive (default memberId '').
      await device.setArchived(c1, true, t1);
      // Independent per-member archives on the same campaign.
      await device.setArchived(c2, true, t1, m1);
      await device.setArchived(c2, true, t2, m2);
      equal(
        await device.archived(),
        [
          { campaignId: c1, memberId: '', archivedAt: t1 },
          { campaignId: c2, memberId: m1, archivedAt: t1 },
          { campaignId: c2, memberId: m2, archivedAt: t2 },
        ],
        'archived rows sorted',
      );

      // Restoring one member leaves the other archived; restoring installation-wide works.
      await device.setArchived(c2, false, t2, m1);
      await device.setArchived(c1, false, t2);
      await device.close();

      const archiveClosed = await device.setArchived(c1, true, t2).then(
        () => false,
        () => true,
      );
      equal(archiveClosed, true, 'closed device refuses setArchived');

      const reopened = await open('main');
      equal(
        await reopened.archived(),
        [{ campaignId: c2, memberId: m2, archivedAt: t2 }],
        'restoration persisted after reopen',
      );
      await reopened.close();
    },
  },
];

function equal(actual: unknown, expected: unknown, what: string): void {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== b) throw new Error(`${what}: expected ${b} but got ${a}`);
}
