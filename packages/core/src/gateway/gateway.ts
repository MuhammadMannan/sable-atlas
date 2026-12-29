import type { StoredChange } from '../storage/changes';
import { copyJson } from '../storage/json';
import { fail, ids, object, targetKey, text } from '../storage/parse';
import type { CurrentVersions, Inconsistent, StoragePort } from '../storage/port';
import type { StoredRecord } from '../storage/records';
import { accessOf, type Access, type Role, type Stamp } from './access';
import { commands, type Planned } from './commands';
import { byId, playerView, type PlayerRecord } from './view';

/**
 * Not allowed, not there, a command ID used for something else, or one whose content was
 * permanently deleted. The caller can't tell which, so all of them give this same answer.
 */
type Refused = { status: 'refused' };

export type Response =
  | { status: 'saved' }
  /** The same command was saved before. Nothing changed. */
  | { status: 'already-saved' }
  /** Nothing was saved. Lists the current revisions of each stale target. DM only. */
  | { status: 'conflict'; stale: CurrentVersions[] }
  | { status: 'storage-full' }
  /** Only for someone who may write. The campaign must be opened again before any other write. */
  | Inconsistent
  /** Players and spectators get only what they may see. A missing record is left out. */
  | { status: 'ok'; view: 'player'; records: PlayerRecord[] }
  | { status: 'ok'; view: 'dm'; records: StoredRecord[] }
  /** DM only. Oldest first. */
  | { status: 'ok'; view: 'dm'; history: StoredChange[] }
  | Refused
  /** The request itself is malformed. The reason never depends on stored data. */
  | { status: 'invalid'; reason: string }
  /** Something broke. The details go to `report`, never to the caller. */
  | { status: 'failed' };

/** One person's connection. It holds their identity, and requests can't name another. */
export type Session = {
  /**
   * Answers one request, which must be plain JSON data:
   *
   * - `{ type: 'command', commandId, name, payload }`, with a name from `commands`
   * - `{ type: 'read', name: 'records', payload: { ids } }`
   * - `{ type: 'read', name: 'list', payload: { type? } }`
   * - `{ type: 'read', name: 'history', payload: { recordId } }`
   */
  handle(request: unknown): Promise<Response>;
};

export type Gateway = {
  /**
   * Opens a session for a user whose identity trusted code has already established. Never
   * pass on an ID that a request claims. The ID gives no rights by itself: every request
   * reads the user's access from the campaign again.
   */
  openSession(userId: string): Session;
};

type Options = {
  store: StoragePort;
  campaignId: string;
  /** Called once for each attempt to save. The device saves the number first, so this may wait. */
  stamp: () => Stamp | Promise<Stamp>;
  /** Receives unexpected errors. They may contain campaign content. */
  report: (error: unknown) => void;
};

type Request =
  | { kind: 'command'; roles: readonly Role[]; commandId: string; planned: Planned }
  | { kind: 'records'; ids: string[] }
  | { kind: 'list'; type?: string }
  | { kind: 'history'; recordId: string };

const REFUSED: Refused = { status: 'refused' };

/**
 * The only way to a campaign's data for everything except trusted code (ADR 0004). Whoever
 * creates it must keep `store` and the gateway itself away from screens and connections, and
 * give them a session instead.
 */
export function createGateway({ store, campaignId, stamp, report }: Options): Gateway {
  /** Records and the user's access from the same moment. */
  async function load(userId: string, wanted: string[]) {
    const found = await store.get([...new Set([userId, ...wanted])]);
    const byRecordId = new Map(found.map((record) => [record.header.id, record]));
    return { access: accessOf(userId, byRecordId.get(userId)), records: byRecordId };
  }

  async function answer(userId: string, request: Request): Promise<Response> {
    switch (request.kind) {
      case 'command':
        return run(userId, request);
      case 'records': {
        const { access, records } = await load(userId, request.ids);
        const found = request.ids.flatMap((id) => records.get(id) ?? []);
        return access ? show(access, found) : REFUSED;
      }
      case 'list': {
        // Reads everything, so the user's access is from the same moment as the records.
        const all = await store.query({ by: 'all' });
        const member = all.find(({ header }) => header.id === userId);
        const access = accessOf(userId, member);
        if (!access) return REFUSED;
        const { type } = request;
        const found = all.filter(
          ({ header }) =>
            type === undefined || ('type' in header && header.type === type),
        );
        return show(access, found);
      }
      case 'history': {
        const history = await store.history(request.recordId);
        // Checked after reading, so nobody who has just lost access receives it.
        const { access } = await load(userId, []);
        return access?.role === 'dm' ? { status: 'ok', view: 'dm', history } : REFUSED;
      }
    }
  }

  async function show(access: Access, records: StoredRecord[]): Promise<Response> {
    if (access.role === 'dm') {
      records.sort((a, b) => byId(a.header, b.header));
      return { status: 'ok', view: 'dm', records };
    }
    const views = await Promise.all(
      records.map(async (record) => {
        // A saved version never changes, except that erasing removes it, which hides it.
        const history =
          record.conflicts.length > 0 ? await store.history(record.header.id) : [];
        return playerView(access, record, history);
      }),
    );
    const visible = views.filter((view) => view !== undefined).sort(byId);
    return { status: 'ok', view: 'player', records: visible };
  }

  async function run(
    userId: string,
    { roles, commandId, planned }: Request & { kind: 'command' },
  ): Promise<Response> {
    for (;;) {
      // Permission comes first, before anything could reveal an earlier command.
      const { access, records } = await load(userId, [planned.recordId]);
      if (!access || !roles.includes(access.role)) return REFUSED;
      const record = records.get(planned.recordId);
      const ops = planned.operations({ campaignId, userId, record });
      if (!ops) return REFUSED;

      const { checks } = access;
      const change = { ...(await stamp()), commandId, actorId: userId, checks, ops };
      const result = await store.commit(change);
      switch (result.status) {
        case 'saved':
        case 'storage-full':
        case 'inconsistent':
          return { status: result.status };
        case 'already-saved': {
          // The store compares `checks` only when it saves, so look at the access again.
          const { access: now } = await load(userId, []);
          return now && roles.includes(now.role) ? { status: result.status } : REFUSED;
        }
        case 'conflict': {
          const relied = new Set(checks.map(({ target }) => targetKey(target)));
          // The user's own access changed since it was read, so decide everything again.
          if (result.stale.some(({ target }) => relied.has(targetKey(target)))) continue;
          return access.role === 'dm' ? result : REFUSED;
        }
        case 'command-id-used':
          return REFUSED;
        case 'invalid':
          // A mistake in this app: commands are checked before they get here.
          throw new Error(`The store refused "${commandId}": ${result.reason}`);
      }
    }
  }

  return {
    openSession: (userId) => ({
      async handle(input) {
        let request: Request;
        try {
          request = readRequest(input);
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'unreadable';
          return { status: 'invalid', reason };
        }
        try {
          return await answer(userId, request);
        } catch (error) {
          report(error);
          return { status: 'failed' };
        }
      },
    }),
  };
}

/** Copies and checks a request. Unknown fields, such as a role or an author, are errors. */
function readRequest(input: unknown): Request {
  const request = object(copyJson(input), 'request', [
    'type',
    'commandId',
    'name',
    'payload',
  ]);
  const name = text(request['name'], 'name');
  const { payload } = request;
  if (request['type'] === 'command') {
    const commandId = text(request['commandId'], 'commandId');
    const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
    if (!command) return fail('unknown command');
    const { roles } = command;
    return { kind: 'command', roles, commandId, planned: command.read(payload) };
  }
  if (request['type'] !== 'read' || 'commandId' in request) fail('unknown request');
  switch (name) {
    case 'records':
      return { kind: name, ids: ids(object(payload, 'payload', ['ids'])['ids'], 'ids') };
    case 'list': {
      const fields = object(payload, 'payload', ['type']);
      return 'type' in fields
        ? { kind: name, type: text(fields['type'], 'type') }
        : { kind: name };
    }
    case 'history': {
      const fields = object(payload, 'payload', ['recordId']);
      return { kind: name, recordId: text(fields['recordId'], 'recordId') };
    }
    default:
      return fail('unknown read');
  }
}
