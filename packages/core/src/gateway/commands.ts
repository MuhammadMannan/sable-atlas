import { validateValueLinks } from '../links/links';
import type { Operation } from '../storage/changes';
import {
  audience,
  covers,
  fail,
  ids,
  list,
  object,
  status,
  text,
  unique,
  type Fields,
} from '../storage/parse';
import type { HeaderRef, PartRef, RecordStatus, StoredRecord } from '../storage/records';
import {
  ACCESS_KEY,
  accessRef,
  CAMPAIGN_TYPE,
  MEMBER_TYPE,
  ROLES,
  SCHEMA_VERSION,
  type Role,
} from './access';
import { CONTENT_TYPES } from './view';

/** What a command may use besides its own payload. */
export type Context = {
  campaignId: string;
  /** From the session. */
  userId: string;
  /** The record that the command is about, as stored now. */
  record: StoredRecord | undefined;
};

/** A checked command. `operations` gives nothing if the command isn't allowed there. */
export type Planned = {
  recordId: string;
  operations(context: Context): Operation[] | undefined;
};

/**
 * A command can't be defined without saying who may use it. `read` looks only at the
 * payload, so its errors say nothing about the campaign.
 *
 * The same payload must always give the same operations, or a retry wouldn't be recognized.
 * That is why the caller names the revisions it saw, and why no command fills them in.
 */
type Command = { roles: readonly Role[]; read(payload: unknown): Planned };

/** In Phase 1 only the DM writes (ADR 0004). */
const DM: readonly Role[] = ['dm'];

export const commands: Readonly<Record<string, Command>> = {
  'create-record': {
    roles: DM,
    read(payload) {
      const fields = object(payload, 'payload', [
        'recordId',
        'type',
        'status',
        'sections',
      ]);
      const recordId = text(fields['recordId'], 'recordId');
      const type = text(fields['type'], 'type');
      if (!CONTENT_TYPES.includes(type)) fail('unknown record type');
      const recordStatus = status(fields['status']);
      const sections = list(fields['sections'], 'sections').map((item) => {
        const section = object(item, 'section', ['key', 'audience', 'data']);
        return { key: text(section['key'], 'key'), value: newValue(section) };
      });
      unique(
        sections.map(({ key }) => key),
        'section keys',
      );
      return {
        recordId,
        operations: ({ campaignId, userId }) => [
          put(headerRef(recordId), [], {
            campaignId,
            type,
            schemaVersion: SCHEMA_VERSION,
            status: recordStatus,
            createdBy: userId,
          }),
          ...sections.map(({ key, value }) => putPart(recordId, key, [], value)),
        ],
      };
    },
  },

  /** Adds, edits or restores a section, or resolves a conflict in it. */
  'save-section': {
    roles: DM,
    read(payload) {
      const fields = object(payload, 'payload', [
        'recordId',
        'key',
        'revisions',
        'audience',
        'data',
      ]);
      const { recordId, key, revisions } = section(fields);
      // Leaving it out must not hide or share a section that already exists.
      if (revisions.length > 0 && !('audience' in fields)) fail('audience is missing');
      const value = newValue(fields);
      return {
        recordId,
        operations: ({ record }) =>
          mayWrite(record, key) ? [putPart(recordId, key, revisions, value)] : undefined,
      };
    },
  },

  /** Publishes a record or makes it a draft. Also restores a deleted one. */
  'set-record-status': {
    roles: DM,
    read(payload) {
      const fields = object(payload, 'payload', ['recordId', 'revisions', 'status']);
      const recordId = text(fields['recordId'], 'recordId');
      const revisions = someIds(fields['revisions']);
      const next = status(fields['status']);
      return {
        recordId,
        operations: ({ record }) => {
          if (!record || !mayWrite(record) || 'erased' in record.header) return;
          const { campaignId, type, schemaVersion, createdBy } = record.header;
          const value = { campaignId, type, schemaVersion, status: next, createdBy };
          return [put(headerRef(recordId), revisions, value)];
        },
      };
    },
  },

  'delete-section': { roles: DM, read: (payload) => removeSection(payload, 'tombstone') },
  'delete-record': { roles: DM, read: (payload) => removeRecord(payload, 'tombstone') },
  'erase-section': { roles: DM, read: (payload) => removeSection(payload, 'erase') },
  'erase-record': { roles: DM, read: (payload) => removeRecord(payload, 'erase') },

  /** Adds a member, or changes or ends their access. */
  'set-access': {
    roles: DM,
    read(payload) {
      const fields = object(payload, 'payload', ['memberId', 'revisions', 'role']);
      const recordId = text(fields['memberId'], 'memberId');
      const revisions = ids(fields['revisions'], 'revisions');
      const role = [...ROLES, 'none' as const].find((known) => known === fields['role']);
      if (!role) return fail('unknown role');
      const target = accessRef(recordId);
      const access = put(target, revisions, {
        audience: { kind: 'dm' as const },
        data: { role },
      });
      return {
        recordId,
        operations: ({ campaignId, userId, record }) => {
          // Together with the check on the DM's own access, this always leaves a DM.
          if (recordId === userId) return;
          if (revisions.length > 0) {
            return typeOf(record) === MEMBER_TYPE ? [access] : undefined;
          }
          const value = {
            campaignId,
            type: MEMBER_TYPE,
            schemaVersion: SCHEMA_VERSION,
            status: 'published' as RecordStatus,
            createdBy: userId,
          };
          return [put(headerRef(recordId), [], value), access];
        },
      };
    },
  },
};

function removeSection(payload: unknown, action: 'tombstone' | 'erase'): Planned {
  const fields = object(payload, 'payload', ['recordId', 'key', 'revisions']);
  const { recordId, key } = section(fields);
  const parents = someIds(fields['revisions']);
  const target: PartRef = { kind: 'part', recordId, key };
  return {
    recordId,
    operations: ({ record }) =>
      mayWrite(record, key) ? [{ target, parents, action }] : undefined,
  };
}

function removeRecord(payload: unknown, action: 'tombstone' | 'erase'): Planned {
  const fields = object(payload, 'payload', ['recordId', 'revisions', 'covers']);
  const recordId = text(fields['recordId'], 'recordId');
  const parents = someIds(fields['revisions']);
  const covered = covers(fields['covers']);
  return {
    recordId,
    operations: ({ record }) =>
      mayWrite(record)
        ? [{ target: headerRef(recordId), parents, action, covers: covered }]
        : undefined,
  };
}

/**
 * General commands can't touch what decides access: a member's role, or a member's or the
 * campaign's record as a whole. Without this, deleting a record could lock everyone out.
 */
function mayWrite(record: StoredRecord | undefined, key?: string): boolean {
  if (!record) return false;
  const type = typeOf(record);
  if (key === undefined) return type !== MEMBER_TYPE && type !== CAMPAIGN_TYPE;
  return type !== MEMBER_TYPE || key !== ACCESS_KEY;
}

/** Nothing if it was permanently deleted, which can't happen to a member or campaign. */
function typeOf(record: StoredRecord | undefined): string | undefined {
  return record && 'type' in record.header ? record.header.type : undefined;
}

function section(fields: Fields) {
  return {
    recordId: text(fields['recordId'], 'recordId'),
    key: text(fields['key'], 'key'),
    revisions: ids(fields['revisions'], 'revisions'),
  };
}

function someIds(input: unknown): string[] {
  const revisions = ids(input, 'revisions');
  return revisions.length > 0 ? revisions : fail('revisions are missing');
}

/** New content is DM only until someone shares it. */
function newValue(fields: Fields) {
  if (!('data' in fields)) fail('data is missing');
  const linkCheck = validateValueLinks(fields['data']);
  if (!linkCheck.valid) fail(linkCheck.reason);
  const shared = 'audience' in fields ? audience(fields['audience']) : undefined;
  return { audience: shared ?? { kind: 'dm' as const }, data: fields['data'] };
}

const headerRef = (recordId: string): HeaderRef => ({ kind: 'header', recordId });

function put<Ref extends HeaderRef | PartRef, Value>(
  target: Ref,
  parents: string[],
  value: Value,
) {
  return { target, parents, action: 'put' as const, value };
}

function putPart(
  recordId: string,
  key: string,
  parents: string[],
  value: ReturnType<typeof newValue>,
) {
  const target: PartRef = { kind: 'part', recordId, key };
  return put(target, parents, value);
}
