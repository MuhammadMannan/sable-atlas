import { CAMPAIGN_TYPE } from '../gateway/access';
import { PROFILE_KEY } from '../gateway/creation';
import type { StoredRecord } from '../storage/records';
import type { CatalogDetails } from './port';

/** What looking at a campaign found. Looking never creates, migrates or changes one. */
export type Inspection =
  | { status: 'found'; details: CatalogDetails }
  /** There is no database. */
  | { status: 'missing' }
  /** There is a database, but no campaign was ever saved in it: no records and no history. */
  | { status: 'empty' }
  /** It holds another campaign, so someone copied it. */
  | { status: 'copy' }
  | { status: 'damaged' }
  /**
   * Its own record doesn't match its history, or is missing although it has one. Only the
   * browser looks for this. Opening it finds out whether that can be repaired.
   */
  | { status: 'inconsistent' }
  | { status: 'newer-version' }
  /** Opening it would migrate it first. */
  | { status: 'older-version' }
  /** Another copy of the app has it open. */
  | { status: 'in-use' };

/** Finds and reads campaigns without opening them for use. Only trusted code may hold it. */
export type CampaignFinder = {
  /** Every campaign that exists. Rejects if that can't be told, instead of missing some. */
  find(): Promise<{
    campaignIds: string[];
    /** Folders that hold a campaign but aren't named after one, such as a copy. */
    otherFolders: string[];
  }>;
  /** Rejects if the campaign can't be read. That never means that it is missing. */
  inspect(campaignId: string): Promise<Inspection>;
};

/**
 * Decides what a campaign database is. `records` holds the record with the campaign's ID and
 * every record of the campaign type; `isEmpty` says whether there are no records and no history.
 */
export function inspectRecords(
  campaignId: string,
  records: StoredRecord[],
  isEmpty: boolean,
): Inspection {
  const own = records.find(({ header }) => header.id === campaignId);
  if (own) return { status: 'found', details: detailsOf(own) };
  if (isEmpty) return { status: 'empty' };
  const other = records.some(
    ({ header }) => 'type' in header && header.type === CAMPAIGN_TYPE,
  );
  return { status: other ? 'copy' : 'damaged' };
}

/** What the catalog copies from the campaign's own record. */
export function detailsOf({ header, parts }: StoredRecord): CatalogDetails {
  const profile = parts.find(({ key }) => key === PROFILE_KEY);
  const isShown = profile && 'data' in profile && !('deletedAt' in profile);
  const data = (isShown ? profile.data : null) as {
    name?: unknown;
    cover?: unknown;
  } | null;
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  return {
    name: text(data?.name),
    cover: text(data?.cover),
    revisions: JSON.stringify({
      header: header.revision,
      profile: profile?.revision ?? null,
    }),
  };
}
