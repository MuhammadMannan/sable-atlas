import { CAMPAIGN_TYPE, inspectRecords, matchesHistory } from '@sable/core';
import type { CampaignFinder, Inspection, StoredRecord } from '@sable/core';
import { migrations } from './database';
import type { ChangeRow } from './database';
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
  const stores = ['records', 'changes'];
  if (stores.some((name) => !database.objectStoreNames.contains(name))) {
    return { status: 'damaged' };
  }
  const transaction = database.transaction(stores);
  const [records, changes] = [
    transaction.objectStore('records'),
    transaction.objectStore('changes'),
  ];
  const indexes = [...records.indexNames, ...changes.indexNames];
  if (!indexes.includes('type') || !indexes.includes('recordIds')) {
    return { status: 'damaged' };
  }
  // All of them are from the same moment.
  const [own, history, campaigns, ...counts] = await Promise.all([
    done(records.get(campaignId)) as Promise<StoredRecord | undefined>,
    done(changes.index('recordIds').getAll(campaignId)) as Promise<ChangeRow[]>,
    done(records.index('type').getAll(CAMPAIGN_TYPE)) as Promise<StoredRecord[]>,
    done(records.count()),
    done(changes.count()),
  ]);
  // Its name may be wrong or not saved yet, so opening it has to find out.
  const isWhole = matchesHistory(
    own,
    history.map(({ change }) => change),
  );
  if (!isWhole) return { status: 'inconsistent' };
  const isEmpty = counts.every((count) => count === 0);
  return inspectRecords(campaignId, own ? [own] : campaigns, isEmpty);
}
