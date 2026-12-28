import { Catalog, recoverDevice } from '@sable/core';
import type {
  ArchivedCampaign,
  CampaignFinder,
  DeviceNote,
  DevicePort,
  DeviceRecovery,
  OpenedDevice,
} from '@sable/core';
import { saveNew, type CatalogWorld } from '@sable/core/testing';
import { campaign, create } from './catalog';
import { equal } from './helpers';

/*
 * Steps for tests that recover a damaged device database, and that stop or kill a recovery.
 * The browser and the desktop app run the same ones over their own databases.
 */

export type RecoveryWorld = Omit<CatalogWorld, 'device'> & {
  open(): Promise<OpenedDevice>;
  recovery: DeviceRecovery;
  /** Adds rows that nothing in the app writes yet, and removes the installation row. */
  damage(notes: DeviceNote[], archived: ArchivedCampaign[]): Promise<void>;
};

const [LISTED, UNLISTED, MISSING, UNSAVED] = [
  campaign(0),
  campaign(1),
  campaign(2),
  campaign(3),
] as const;
const LOST = { name: 'Lost', cover: null, revisions: '{}' };

export async function openDevice(world: RecoveryWorld): Promise<DevicePort> {
  const opened = await world.open();
  if (opened.status !== 'open') throw new Error(`could not open: ${opened.status}`);
  return opened.device;
}

/** Leaves a closed and damaged device database. Returns the ID it had. */
export async function prepareDamaged(world: RecoveryWorld): Promise<string> {
  const device = await openDevice(world);
  await device.takeNumber();
  await device.takeNumber();
  await (await create({ ...world, device }, LISTED, 'Listed')).close();
  const unlisted = await world.openStore(UNLISTED);
  await saveNew(unlisted.store, UNLISTED, 'Unlisted');
  await unlisted.close();
  const missing = await device.lockEntry(MISSING, 0);
  await missing?.save({ state: 'ready', details: LOST });
  const unsaved = await device.lockEntry(UNSAVED, 0);
  await unsaved?.save({ state: 'creating' });
  await device.close();
  await world.damage(
    [LISTED, MISSING].map((campaignId) => ({
      campaignId,
      memberId: 'dm',
      lastOpened: null,
    })),
    [{ campaignId: LISTED, memberId: '', archivedAt: '2026-12-26T00:00:00.000Z' }],
  );
  await expectDamaged(world);
  return device.installationId;
}

/** Starting the app reports the damage each time, and never uses anything else. */
export async function expectDamaged(world: RecoveryWorld): Promise<void> {
  equal((await world.open()).status, 'damaged', 'the first start');
  equal((await world.open()).status, 'damaged', 'the second start');
}

/** Recovers what `prepareDamaged` left, and checks the report. */
export async function recover(world: RecoveryWorld): Promise<string> {
  const result = await recoverDevice(world.recovery, world.campaigns);
  if (result.status !== 'recovered') throw new Error(`it is ${result.status}`);
  const { installationId, campaigns, mayMissRecentChanges, ...report } = result.report;
  equal(typeof mayMissRecentChanges, 'boolean', 'whether changes may be missing');
  equal(
    // Browsers list databases in any order.
    campaigns.map(({ campaignId, status }) => `${campaignId} ${status}`).sort(),
    [`${LISTED} found`, `${UNLISTED} found`, `${MISSING} missing`, `${UNSAVED} missing`],
    'what the campaigns are',
  );
  const whole = (kept: number) => ({ kept, unreadable: 0, complete: true });
  equal(
    report,
    {
      previousId: null,
      dropped: [UNSAVED],
      otherFolders: [],
      catalog: whole(3),
      notes: whole(2),
      archived: whole(1),
    },
    'the report',
  );
  return installationId;
}

/** Checks the recovered database at the next start, and that the catalog works again. */
export async function expectRecovered(
  world: RecoveryWorld,
  { previous, id }: { previous?: string; id?: string } = {},
): Promise<string> {
  const again = await recoverDevice(world.recovery, world.campaigns);
  equal(again, { status: 'not-damaged' }, 'recovering once more');
  const opened = await world.open();
  if (opened.status !== 'open') throw new Error(`could not open: ${opened.status}`);
  const { device, created } = opened;
  equal(created, false, 'whether it was created again');
  if (id !== undefined) equal(device.installationId, id, 'the new ID');
  equal(device.installationId === previous, false, 'it still has the old ID');
  equal(await device.takeNumber(), 1, 'the first number');
  const detailsOf = async (campaignId: string) => {
    const found = await world.campaigns.inspect(campaignId);
    if (found.status !== 'found') throw new Error(`a campaign is ${found.status}`);
    return found.details;
  };
  const listed = await detailsOf(LISTED);
  const unlisted = await detailsOf(UNLISTED);
  equal([listed.name, unlisted.name], ['Listed', 'Unlisted'], 'the campaigns');
  const entries = [
    { campaignId: LISTED, state: 'ready', details: listed },
    { campaignId: UNLISTED, state: 'ready', details: unlisted },
    { campaignId: MISSING, state: 'check', details: LOST },
  ];
  equal(await device.entries(), entries, 'the catalog');
  await new Catalog(device, world.campaigns).repair();
  equal(await device.entries(), entries, 'the catalog after a repair');
  const note = await device.lockEntry(LISTED, 0);
  equal(
    await note?.readNote(),
    { campaignId: LISTED, memberId: 'dm', lastOpened: null },
    'the note',
  );
  await note?.release();
  await device.close();
  return device.installationId;
}

/** Recovers, but stops for good while looking at the campaigns, before anything is built. */
export async function recoverAndStop(
  world: RecoveryWorld,
  stopped: () => unknown,
): Promise<void> {
  const campaigns: CampaignFinder = {
    find: () => world.campaigns.find(),
    inspect: async () => {
      await stopped();
      return new Promise(() => undefined);
    },
  };
  await recoverDevice(world.recovery, campaigns);
}
