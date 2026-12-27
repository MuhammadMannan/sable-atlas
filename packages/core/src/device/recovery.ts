import { wasNeverSaved, type Checked } from './catalog';
import type { CampaignFinder, Inspection } from './inspection';
import type { CatalogDetails, CatalogEntry } from './port';

/** What this device remembers about a campaign. The member gives no rights. */
export type DeviceNote = {
  campaignId: string;
  memberId: string | null;
  lastOpened: string | null;
};

/** An empty member means everyone who uses this installation. */
export type ArchivedCampaign = {
  campaignId: string;
  memberId: string;
  archivedAt: string;
};

/** Everything in a device database, except its installation row. */
export type DeviceContents = {
  catalog: CatalogEntry[];
  notes: DeviceNote[];
  archived: ArchivedCampaign[];
};

/** What could still be read of one table. The rows are unchecked, because of the damage. */
export type SalvagedRows = {
  rows: unknown[];
  /** Rows that exist but can't be read. */
  unreadable: number;
  /** False if reading stopped early, so nobody knows how many more there were. */
  complete: boolean;
};

export type Salvaged = Record<keyof DeviceContents, SalvagedRows> & {
  /** Only for the report. It is never used again. */
  installationId: string | null;
  /** The last changes may be gone without a trace, so the report has to say so. */
  mayMissRecentChanges: boolean;
};

export type RecoveryRefused = {
  status:
    /** Nothing is wrong with the current database, or there is none yet. */
    | 'not-damaged'
    | 'newer-version'
    | 'needs-migration'
    /** Another tab or window is starting or recovering. */
    | 'busy'
    /** A tab or window, maybe this one, still has the database open. */
    | 'in-use';
};

/** One platform's part of recovery. Only `recoverDevice` knows the rules. */
export type DeviceRecovery = {
  /**
   * Takes the setup lock and the exclusive lifetime lock, and reads what it can without
   * changing the damaged database.
   */
  begin(): Promise<RecoveryRefused | { status: 'ready'; session: RecoverySession }>;
};

export type RecoverySession = {
  readonly salvaged: Salvaged;
  /**
   * Builds a new numbered database with a new ID, reads it back and compares it, and only
   * then marks it as finished, which makes it the current one. Returns the new ID.
   */
  finish(contents: DeviceContents): Promise<string>;
  /** Frees the locks. Without `finish`, the damaged database stays the current one. */
  end(): Promise<void>;
};

export type TableReport = { kept: number; unreadable: number; complete: boolean };

/** What the person must be told. Nothing here is guessed. */
export type RecoveryReport = {
  installationId: string;
  /** The ID that changes made until now carry, if it could be read. */
  previousId: string | null;
  /** Every campaign that exists or was listed, and what looking at it found. */
  campaigns: Checked[];
  /** Listed before, but never saved. These are no longer listed. */
  dropped: string[];
  otherFolders: string[];
  notes: TableReport;
  archived: TableReport;
  /** The old list. A campaign that was only listed there, and is missing, is lost from it. */
  catalog: TableReport;
  mayMissRecentChanges: boolean;
};

export type RecoveredDevice =
  RecoveryRefused | { status: 'recovered'; report: RecoveryReport };

/**
 * Replaces a damaged device database, and only runs when someone asks for it (ADR 0014).
 *
 * The damaged one is never changed or deleted. Until the new one is finished it also stays the
 * current one, so a failure or a crash at any point loses nothing, and this can be repeated.
 * The caller opens the new database afterwards, like at any other start.
 */
export async function recoverDevice(
  recovery: DeviceRecovery,
  campaigns: CampaignFinder,
): Promise<RecoveredDevice> {
  const begun = await recovery.begin();
  if (begun.status !== 'ready') return begun;
  const { session } = begun;
  const { salvaged } = session;
  try {
    const listed = readable(salvaged.catalog, asEntry, ({ campaignId }) => campaignId);
    const notes = readable(salvaged.notes, asNote, ({ campaignId }) => campaignId);
    const archived = readable(salvaged.archived, asArchived, (row) =>
      JSON.stringify([row.campaignId, row.memberId]),
    );
    // If the campaigns can't be listed this fails, because the new list would miss some.
    const found = await campaigns.find();
    const old = new Map(listed.rows.map((entry) => [entry.campaignId, entry.details]));
    const checked: Checked[] = [];
    const catalog: CatalogEntry[] = [];
    const dropped: string[] = [];
    for (const campaignId of new Set([...found.campaignIds, ...old.keys()])) {
      const details = old.get(campaignId);
      const inspection = await look(campaigns, campaignId);
      checked.push({ campaignId, status: inspection.status });
      if (inspection.status === 'found') {
        catalog.push({ campaignId, state: 'ready', details: inspection.details });
      } else if (!wasNeverSaved(details, inspection.status)) {
        // Marked, so the next repair looks at it again.
        catalog.push({ campaignId, state: 'check', ...(details && { details }) });
      } else if (old.has(campaignId)) dropped.push(campaignId);
    }
    const installationId = await session.finish({
      catalog,
      notes: notes.rows,
      archived: archived.rows,
    });
    return {
      status: 'recovered',
      report: {
        installationId,
        previousId: salvaged.installationId,
        campaigns: checked,
        dropped,
        otherFolders: found.otherFolders,
        catalog: listed.report,
        notes: notes.report,
        archived: archived.report,
        mayMissRecentChanges: salvaged.mayMissRecentChanges,
      },
    };
  } finally {
    await session.end();
  }
}

async function look(
  campaigns: CampaignFinder,
  campaignId: string,
): Promise<Inspection | { status: 'unreadable' }> {
  try {
    return await campaigns.inspect(campaignId);
  } catch {
    return { status: 'unreadable' };
  }
}

/** Keeps the rows that make sense, one for each key, and counts the others as unreadable. */
function readable<Row>(
  { rows, unreadable, complete }: SalvagedRows,
  read: (row: Fields) => Row | undefined,
  keyOf: (row: Row) => string,
): { rows: Row[]; report: TableReport } {
  const kept = new Map<string, Row>();
  for (const row of rows) {
    const value = typeof row === 'object' && row ? read(row as Fields) : undefined;
    // Two rows with one key contradict each other. The first one read is kept.
    if (value && !kept.has(keyOf(value))) kept.set(keyOf(value), value);
  }
  const lost = unreadable + rows.length - kept.size;
  return {
    rows: [...kept.values()],
    report: { kept: kept.size, unreadable: lost, complete },
  };
}

type Fields = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isTextOrNull = (value: unknown): value is string | null =>
  value === null || isText(value);

// Each returns only the known fields, so nothing else gets into the new database.

function asEntry({ campaignId, state, details }: Fields): CatalogEntry | undefined {
  if (!isId(campaignId)) return undefined;
  if (state !== 'creating' && state !== 'check' && state !== 'ready') return undefined;
  if (details === undefined) return { campaignId, state };
  const known = asDetails(details);
  return known && { campaignId, state, details: known };
}

function asDetails(value: unknown): CatalogDetails | undefined {
  if (typeof value !== 'object' || !value) return undefined;
  const { name, cover, revisions } = value as Fields;
  if (!isTextOrNull(name) || !isTextOrNull(cover) || !isText(revisions)) return undefined;
  return { name, cover, revisions };
}

function asNote({ campaignId, memberId, lastOpened }: Fields): DeviceNote | undefined {
  if (!isId(campaignId) || !isTextOrNull(memberId) || !isTextOrNull(lastOpened)) {
    return undefined;
  }
  return { campaignId, memberId, lastOpened };
}

function asArchived(row: Fields): ArchivedCampaign | undefined {
  const { campaignId, memberId, archivedAt } = row;
  if (!isId(campaignId) || !isText(memberId) || !isText(archivedAt)) return undefined;
  return { campaignId, memberId, archivedAt };
}
