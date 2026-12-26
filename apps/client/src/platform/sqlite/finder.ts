import { inspectRecords } from '@sable/core';
import type { CampaignFinder, Inspection, StoredRecord } from '@sable/core';
import { invoke } from '@tauri-apps/api/core';

// These match the Rust types in apps/desktop/src-tauri/src/storage/inspect.rs.
type Found = Awaited<ReturnType<CampaignFinder['find']>>;
type Inspected =
  | { status: 'read'; records: string[]; isEmpty: boolean }
  | Exclude<Inspection, { status: 'found' | 'copy' }>;

/** Finds and reads the campaign folders on this computer, without opening them for use. */
export const sqliteCampaigns: CampaignFinder = {
  find: () => invoke<Found>('find_campaigns'),

  async inspect(campaignId) {
    const found = await invoke<Inspected>('inspect_campaign', { campaign: campaignId });
    if (found.status !== 'read') return found;
    let records: StoredRecord[];
    try {
      records = found.records.map((json) => JSON.parse(json) as StoredRecord);
    } catch {
      return { status: 'damaged' };
    }
    return inspectRecords(campaignId, records, found.isEmpty);
  },
};
