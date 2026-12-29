import type { ChangeSet, Operation } from '../storage/changes';
import { canonicalJson } from '../storage/json';
import { fail, object, text, type Fields } from '../storage/parse';
import type { StoragePort } from '../storage/port';
import {
  accessRef,
  CAMPAIGN_TYPE,
  MEMBER_TYPE,
  SCHEMA_VERSION,
  type Stamp,
} from './access';

/*
 * What a new campaign consists of (ADR 0014). Changing this also changes which half-saved
 * campaigns can be finished, because only a complete creation is.
 */

/** The sections of the campaign's own record. */
export const PROFILE_KEY = 'profile';
const DESCRIPTION_KEY = 'description';
const RULESET_KEY = 'ruleset';

export const NAME_LIMIT = 100;

export type CampaignContents = {
  /** Up to `NAME_LIMIT` characters, without spaces around it. */
  name: string;
  /** The ID of a built-in picture. */
  cover: string;
  /** May be empty. */
  description: string;
  /** What the campaign is played with, in the user's words. Nothing uses it yet. */
  ruleset: string | null;
};

/** Everything a new campaign saves, all of it for the DM only. Throws if a value is wrong. */
function creation(
  campaignId: string,
  dmId: string,
  { name, cover, description, ruleset }: CampaignContents,
): Operation[] {
  if (text(name, 'name') !== name.trim()) fail('name has spaces around it');
  if (Array.from(name).length > NAME_LIMIT) fail('name is too long');
  text(cover, 'cover');
  if (typeof description !== 'string') fail('description is missing');
  if (ruleset !== null) text(ruleset, 'ruleset');

  const header = (recordId: string, type: string): Operation => ({
    target: { kind: 'header', recordId },
    parents: [],
    action: 'put',
    value: {
      campaignId,
      type,
      schemaVersion: SCHEMA_VERSION,
      status: 'published',
      createdBy: dmId,
    },
  });
  const section = (recordId: string, key: string, data: unknown): Operation => ({
    target: { kind: 'part', recordId, key },
    parents: [],
    action: 'put',
    value: { audience: { kind: 'dm' }, data },
  });
  return [
    header(campaignId, CAMPAIGN_TYPE),
    section(campaignId, PROFILE_KEY, { name, cover }),
    section(campaignId, DESCRIPTION_KEY, { text: description }),
    section(campaignId, RULESET_KEY, { label: ruleset }),
    header(dmId, MEMBER_TYPE),
    section(dmId, accessRef(dmId).key, { role: 'dm' }),
  ];
}

/**
 * Creates a campaign and makes one user its DM. For the app itself, never for a request: it is
 * the only write that nobody's stored access allows. It works once, because the campaign's own
 * record can only be created once.
 */
export async function createCampaign(
  store: StoragePort,
  campaignId: string,
  dmId: string,
  contents: CampaignContents,
  stamp: Stamp,
): Promise<'created' | 'exists'> {
  const result = await store.commit({
    ...stamp,
    commandId: stamp.changeId,
    actorId: dmId,
    checks: [],
    ops: creation(campaignId, dmId, contents),
  });
  if (result.status === 'saved') return 'created';
  if (result.status === 'conflict' || result.status === 'already-saved') return 'exists';
  throw new Error(`The campaign was not created: ${result.status}.`);
}

/**
 * Whether a change is a whole creation of this campaign: exactly what `createCampaign` saves
 * for the contents it holds, and nothing more.
 */
export function isWholeCreation(change: ChangeSet, campaignId: string): boolean {
  const { changeId, commandId, actorId, checks, ops } = change;
  if (commandId !== changeId || checks.length > 0) return false;
  const data = (key: string, fields: string[]): Fields => {
    const op = ops.find(
      ({ target }) =>
        target.kind === 'part' && target.recordId === campaignId && target.key === key,
    );
    const value = op && 'value' in op && 'data' in op.value ? op.value.data : undefined;
    return object(value, key, fields);
  };
  try {
    const { name, cover } = data(PROFILE_KEY, ['name', 'cover']);
    const { text: description } = data(DESCRIPTION_KEY, ['text']);
    const { label: ruleset } = data(RULESET_KEY, ['label']);
    // `creation` checks each value again.
    const contents = { name, cover, description, ruleset } as CampaignContents;
    return canonicalJson(creation(campaignId, actorId, contents)) === canonicalJson(ops);
  } catch {
    return false;
  }
}
