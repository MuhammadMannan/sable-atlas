import type { StoragePort } from '../storage/port';
import { detailsOf, type CampaignFinder, type Inspection } from './inspection';
import type { CatalogDetails, CatalogEntry, DevicePort, LockedEntry } from './port';

/** How long a change waits for another tab or window that is changing the same campaign. */
const WAIT_MS = 5000;

type Reader = Pick<StoragePort, 'get'>;

export type Busy = { status: 'busy' };

/** `unreadable` means that looking failed, so nothing is known about the campaign. */
export type Checked = {
  campaignId: string;
  status: Inspection['status'] | 'unreadable' | 'busy';
};

export type ListedCampaign = CatalogEntry & {
  /** Worked out each time. `unknown` if the campaigns can't be listed right now. */
  presence: 'present' | 'missing' | 'unknown';
};

/**
 * The list of campaigns on this device: an index that can be rebuilt (ADR 0014).
 *
 * No transaction covers both a campaign and its entry. Therefore a mark is saved in the entry
 * before the campaign changes, and cleared only once the new details are copied. The
 * campaign's update lock is held all that time, because a mark alone could be cleared by
 * another tab too early. After a crash the lock is free and the mark is still there.
 *
 * Only trusted code may hold this. It reads names without asking the permission gateway.
 */
export class Catalog {
  constructor(
    private readonly device: DevicePort,
    private readonly campaigns: CampaignFinder,
    private readonly waitMs = WAIT_MS,
  ) {}

  async list(): Promise<ListedCampaign[]> {
    // In this order, a campaign that was just created is never called missing.
    const entries = await this.device.entries();
    const found = await this.campaigns.find().then(
      ({ campaignIds }) => new Set(campaignIds),
      () => undefined,
    );
    return entries.map((entry) => ({
      ...entry,
      presence: !found ? 'unknown' : found.has(entry.campaignId) ? 'present' : 'missing',
    }));
  }

  /**
   * Runs `create`, which must save the whole campaign in one commit and return its store. If
   * it fails or the app stops, `repair` finds out whether the campaign exists.
   */
  create<Store extends Reader>(
    campaignId: string,
    create: () => Promise<Store>,
  ): Promise<{ status: 'created'; store: Store } | { status: 'exists' } | Busy> {
    return this.withLock(campaignId, async (entry) => {
      if (await entry.read()) return { status: 'exists' };
      const { status } = await this.campaigns.inspect(campaignId);
      if (status !== 'missing') return { status: 'exists' };
      await entry.save({ state: 'creating' });
      const store = await create();
      await copyDetails(campaignId, entry, store);
      return { status: 'created', store };
    });
  }

  /**
   * Runs `save`, which may change the campaign's name or cover. If the mark can't be saved,
   * `save` never runs. Its result or error is passed on, whatever happens to the catalog.
   */
  change<Result>(
    campaignId: string,
    store: Reader,
    save: () => Promise<Result>,
  ): Promise<{ status: 'done'; result: Result } | Busy> {
    return this.withLock(campaignId, async (entry) => {
      const before = await entry.read();
      await entry.save({ ...before, state: 'check' });
      try {
        return { status: 'done', result: await save() };
      } finally {
        await copyDetails(campaignId, entry, store);
      }
    });
  }

  /**
   * Runs `open`, then corrects the entry if the campaign has changed. `open` returns nothing
   * if the campaign can't be used. Holding the lock keeps `repair` in another window from
   * reading the campaign at the same moment, which would make it look in use.
   */
  open<Store extends Reader>(
    campaignId: string,
    open: () => Promise<Store | undefined>,
  ): Promise<{ status: 'done'; store: Store | undefined } | Busy> {
    return this.withLock(campaignId, async (entry) => {
      const store = await open();
      if (store) await copyDetails(campaignId, entry, store);
      return { status: 'done', store };
    });
  }

  /**
   * Finishes what a crash interrupted, by reading each marked campaign again. Safe to repeat
   * and to stop at any point. Campaigns that someone is changing right now are skipped.
   */
  async repair(): Promise<Checked[]> {
    const checked: Checked[] = [];
    for (const { campaignId, state } of await this.device.entries()) {
      if (state === 'ready') continue;
      const entry = await this.device.lockEntry(campaignId, 0);
      if (!entry) {
        checked.push({ campaignId, status: 'busy' });
        continue;
      }
      try {
        const status = await this.repairEntry(campaignId, entry);
        if (status) checked.push({ campaignId, status });
      } finally {
        await release(entry);
      }
    }
    return checked;
  }

  /**
   * Makes the catalog match the campaigns that exist. If it is stopped, the marks stay and
   * `repair` continues. Entries of missing campaigns stay too.
   */
  async rebuild(): Promise<{ campaigns: Checked[]; otherFolders: string[] }> {
    const { campaignIds, otherFolders } = await this.campaigns.find();
    await this.device.markForCheck(campaignIds);
    return { campaigns: await this.repair(), otherFolders };
  }

  private async repairEntry(
    campaignId: string,
    entry: LockedEntry,
  ): Promise<Checked['status'] | undefined> {
    // Someone may have finished it since the list was read.
    const current = await entry.read();
    if (!current || current.state === 'ready') return undefined;
    let found: Inspection;
    try {
      found = await this.campaigns.inspect(campaignId);
    } catch {
      return 'unreadable';
    }
    if (found.status === 'found') {
      await entry.save({ state: 'ready', details: found.details });
    } else if (wasNeverSaved(current.details, found.status)) {
      await entry.remove();
    }
    // Otherwise the entry stays marked, and is looked at again next time.
    return found.status;
  }

  private async withLock<Result>(
    campaignId: string,
    action: (entry: LockedEntry) => Promise<Result>,
  ): Promise<Result | Busy> {
    const entry = await this.device.lockEntry(campaignId, this.waitMs);
    if (!entry) return { status: 'busy' };
    try {
      return await action(entry);
    } finally {
      await release(entry);
    }
  }
}

/** An entry that never had details, and has no campaign, stands for one that was never saved. */
export const wasNeverSaved = (
  details: CatalogDetails | undefined,
  status: Checked['status'],
) => !details && ['missing', 'empty', 'copy'].includes(status);

/**
 * Copies what the campaign says now, whatever was just saved. The campaign is already right,
 * so a failure here isn't reported: the mark stays, and `repair` tries again.
 */
async function copyDetails(
  campaignId: string,
  entry: LockedEntry,
  store: Reader,
): Promise<void> {
  try {
    const [record] = await store.get([campaignId]);
    if (!record) return;
    const details = detailsOf(record);
    const current = await entry.read();
    if (current?.state === 'ready' && isSame(current.details, details)) return;
    await entry.save({ state: 'ready', details });
  } catch {
    // See above.
  }
}

const isSame = (a: CatalogDetails | undefined, b: CatalogDetails) =>
  a?.revisions === b.revisions && a.name === b.name && a.cover === b.cover;

/** The lock is also freed when the device closes, so a failure must not hide the result. */
async function release(entry: LockedEntry): Promise<void> {
  try {
    await entry.release();
  } catch {
    // See above.
  }
}
