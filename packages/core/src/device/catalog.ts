import type { StoragePort } from '../storage/port';
import { detailsOf, type CampaignFinder, type Inspection } from './inspection';
import type { CatalogDetails, CatalogEntry, DevicePort, LockedEntry } from './port';

/** How long a change waits for another tab or window that is changing the same campaign. */
const WAIT_MS = 5000;

type Reader = Pick<StoragePort, 'get'>;
type Closable = { close(): void | Promise<void> };

export type Busy = { status: 'busy' };

/** A campaign that is open, but whose content nobody has looked at yet. */
export type UncheckedCampaign<Store> = {
  /**
   * Finishes a change that was only partly saved, if that is certain, and gives out the store.
   * Only for whoever holds the campaign's update lock. **What it compares depends on the
   * platform** (ADR 0003). Unless the answer is `open`, it also closes the campaign.
   */
  check(): Promise<CheckedCampaign<Store>>;
  /** Ends only this opening. One that was there before keeps working. */
  close(): Promise<void>;
};

export type CheckedCampaign<Store> =
  /** `repaired` means that the last change was only partly saved, and was finished now. */
  | { status: 'open'; store: Store; repaired: boolean }
  /** Records differ from their history, and it isn't certain why. Nothing was changed. */
  | { status: 'inconsistent' }
  /** No campaign was ever saved in it. Nothing was changed. */
  | { status: 'empty' };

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
   * Creates a campaign. `make` creates its empty database and leaves it open, or returns a
   * reason if there is one already. `save` must then save the whole campaign in one commit. If
   * that fails or the app stops, `repair` finds out whether the campaign exists.
   *
   * The campaign is opened first and the update lock taken second, as everywhere (ADR 0014).
   * If the app stops between the two, an empty database stays that nothing lists.
   */
  async create<Store extends Reader & Closable, Refused extends { status: string }>(
    campaignId: string,
    {
      make,
      save,
    }: {
      make: () => Promise<{ status: 'created'; store: Store } | Refused>;
      save: (store: Store) => Promise<unknown>;
    },
  ): Promise<
    { status: 'created'; store: Store } | { status: 'exists' } | Refused | Busy
  > {
    // A listed campaign may be missing for now. An empty one must never take its place.
    const entries = await this.device.entries();
    if (entries.some((entry) => entry.campaignId === campaignId)) {
      return { status: 'exists' };
    }
    const made = await make();
    if (!('store' in made)) return made;
    const { store } = made;
    try {
      const result = await this.withLock(campaignId, async (entry) => {
        // Only a rebuild that just saw the new database can have listed it. Replacing that is
        // right, because nobody else can have made this database.
        await entry.save({ state: 'creating' });
        await save(store);
        await copyDetails(campaignId, entry, store);
        return made;
      });
      if (result.status === 'busy') await store.close();
      return result;
    } catch (error) {
      await store.close();
      throw error;
    }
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
   * Opens an existing campaign, checks it and corrects its entry. `open` must create nothing,
   * and returns a reason if there is nothing to open.
   *
   * The update lock comes second, as everywhere (ADR 0014). On desktop it leaves a file, so
   * taken first it would leave one for a campaign that doesn't exist.
   */
  async open<Store extends Reader, Refused extends { status: string }>(
    campaignId: string,
    open: () => Promise<
      { status: 'unchecked'; campaign: UncheckedCampaign<Store> } | Refused
    >,
  ): Promise<CheckedCampaign<Store> | Refused | Busy> {
    const opened = await open();
    if (!('campaign' in opened)) return opened;
    const { campaign } = opened;
    try {
      const result = await this.withLock(campaignId, async (entry) => {
        const checked = await campaign.check();
        if (checked.status === 'open') {
          await copyDetails(campaignId, entry, checked.store);
        }
        return checked;
      });
      if (result.status === 'busy') await campaign.close();
      return result;
    } catch (error) {
      await campaign.close();
      throw error;
    }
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
