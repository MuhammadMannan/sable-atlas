import { CAMPAIGN_TYPE, inspectRecords } from '@sable/core';
import type { CampaignFinder, Inspection, StoredRecord } from '@sable/core';
import { migrations } from './database';
import { done, openExisting } from './requests';
import { CAMPAIGN_PREFIX } from './store';

/** Finds and reads the campaigns in this browser, without opening them for use. */
export const indexedDbCampaigns: CampaignFinder = {
  async find() {
    const names = (await indexedDB.databases()).map(({ name = '' }) => name);
    const campaignIds = names
      .filter((name) => name.startsWith(CAMPAIGN_PREFIX))
      .map((name) => name.slice(CAMPAIGN_PREFIX.length));
    return { campaignIds, otherFolders: [] };
  },

  async inspect(campaignId) {
    // Opening it as it is neither creates nor migrates one.
    const database = await openExisting(`${CAMPAIGN_PREFIX}${campaignId}`);
    if (!database) return { status: 'missing' };
    try {
      return await read(database, campaignId);
    } finally {
      database.close();
    }
  },
};

async function read(database: IDBDatabase, campaignId: string): Promise<Inspection> {
  if (database.version > migrations.length) return { status: 'newer-version' };
  if (database.version < migrations.length) return { status: 'older-version' };
  if (!database.objectStoreNames.contains('records')) return { status: 'damaged' };
  const records = database.transaction('records').objectStore('records');
  if (!records.indexNames.contains('type')) return { status: 'damaged' };
  // All three are from the same moment.
  const [own, campaigns, count] = await Promise.all([
    done(records.get(campaignId)) as Promise<StoredRecord | undefined>,
    done(records.index('type').getAll(CAMPAIGN_TYPE)) as Promise<StoredRecord[]>,
    done(records.count()),
  ]);
  return inspectRecords(campaignId, own ? [own] : campaigns, count === 0);
}
