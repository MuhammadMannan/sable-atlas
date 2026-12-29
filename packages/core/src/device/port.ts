/**
 * What this installation keeps for itself, apart from every campaign (ADR 0014). Only trusted
 * code may hold it. The installation ID says where a change was made and gives no access.
 */
export type DevicePort = {
  readonly installationId: string;
  /**
   * The next `seq` of a change. No tab or window gets the same one twice, and it is saved
   * before this resolves. For information only: changes are identified by their change ID.
   */
  takeNumber(): Promise<number>;

  /** The whole catalog. Only `Catalog` knows how to keep it right. */
  entries(): Promise<CatalogEntry[]>;
  /**
   * Marks every finished entry as `check` and adds one for each unlisted campaign, all in one
   * step. This needs no lock: a mark only causes one more look at the campaign.
   */
  markForCheck(campaignIds: string[]): Promise<void>;
  /**
   * Takes a campaign's update lock, which no other tab or window can then have. Undefined if
   * someone else keeps it longer than `waitMs`. It is freed if the tab or app dies.
   */
  lockEntry(campaignId: string, waitMs: number): Promise<LockedEntry | undefined>;

  /** Also frees every lock taken through it. */
  close(): Promise<void>;
};

/** What the catalog copied from a campaign. The campaign itself is the truth. */
export type CatalogDetails = {
  name: string | null;
  cover: string | null;
  /** Says which versions these were copied from. Only compared, never read. */
  revisions: string;
};

export type CatalogEntry = {
  campaignId: string;
  /**
   * - `creating`: the campaign may not have been saved yet.
   * - `check`: the details may be old, so the campaign must be read again.
   */
  state: 'creating' | 'check' | 'ready';
  /** None until they were copied for the first time. */
  details?: CatalogDetails;
};

/** What this device remembers about a campaign. The member gives no rights. */
export type DeviceNote = {
  campaignId: string;
  memberId: string | null;
  lastOpened: string | null;
};

/** One campaign's entry and note, for whoever holds its lock. Nothing else may write them. */
export type LockedEntry = {
  read(): Promise<CatalogEntry | undefined>;
  /** Replaces the entry. It is saved before this resolves. */
  save(entry: Omit<CatalogEntry, 'campaignId'>): Promise<void>;
  /** Leaves the note, which can't be worked out again. */
  remove(): Promise<void>;
  readNote(): Promise<DeviceNote | undefined>;
  /** Replaces the note. It is saved before this resolves. */
  saveNote(note: Omit<DeviceNote, 'campaignId'>): Promise<void>;
  release(): Promise<void>;
};

export type OpenedDevice =
  /** `created` means there was none, so this is a new installation ID. */
  | { status: 'open'; device: DevicePort; created: boolean }
  /** Damaged or partly missing. It wasn't changed, and no older copy is used instead. */
  | { status: 'damaged' }
  /** A newer version of the app wrote it. It wasn't changed. */
  | { status: 'newer-version' }
  /** It has an older layout and wasn't migrated. */
  | { status: 'needs-migration'; cause?: unknown }
  /**
   * Another tab or window is starting or recovering and didn't finish in time, or still has
   * an older layout open that must be migrated.
   */
  | { status: 'busy' }
  | { status: 'being-recovered' };
