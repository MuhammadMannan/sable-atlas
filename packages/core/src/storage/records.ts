/** Who may see a part (ADR 0004). New content is DM only until someone shares it. */
export type Audience =
  | { kind: 'public' }
  | { kind: 'party' }
  | { kind: 'dm' }
  | { kind: 'users'; userIds: string[] };

export type RecordStatus = 'draft' | 'published';

export type HeaderRef = { kind: 'header'; recordId: string };
/** `key` survives permanent deletion, so it must never contain text a person typed. */
export type PartRef = { kind: 'part'; recordId: string; key: string };
export type TargetRef = HeaderRef | PartRef;

/** What a change writes to a header. */
export type HeaderValue = {
  campaignId: string;
  type: string;
  schemaVersion: number;
  status: RecordStatus;
  createdBy: string;
};

/** What a change writes to a part. `data` is plain JSON, checked by record type elsewhere. */
export type PartValue = { audience: Audience; data: unknown };

/**
 * Present only while something is deleted but can be restored. `restorable` names every
 * version the deletion ended, by change ID. The record shows the first one. If there are
 * more, the person must choose what to restore: the others are in the change history.
 */
export type Deletion = { deletedAt: string; restorable: string[] };

/** `revision` is the change ID of the main version. */
export type RecordHeader = HeaderValue & {
  id: string;
  revision: string;
} & Partial<Deletion>;

export type RecordPart = PartValue & {
  recordId: string;
  key: string;
  revision: string;
} & Partial<Deletion>;

/** What is left after permanent deletion. */
export type ErasedHeader = {
  id: string;
  campaignId: string;
  revision: string;
  erased: true;
};
export type ErasedPart = {
  recordId: string;
  key: string;
  revision: string;
  erased: true;
};

/**
 * One more current version of a target, besides its `revision`. A header entry can also name
 * a part change that a deletion didn't cover. The content is in the change history.
 */
export type ConflictEntry = { target: TargetRef; changeId: string };

export type StoredRecord = {
  header: RecordHeader | ErasedHeader;
  parts: (RecordPart | ErasedPart)[];
  /** Empty unless offline devices diverged. */
  conflicts: ConflictEntry[];
};
