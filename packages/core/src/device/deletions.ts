import { SCHEMA_VERSION } from '../gateway/access';
import { PROFILE_KEY } from '../gateway/creation';
import type { Operation } from '../storage/changes';
import type { StoragePort } from '../storage/port';
import type { HeaderRef, PartRef, StoredRecord, TargetRef } from '../storage/records';
import { storedVersions } from '../storage/versions';

/*
 * Every way content can be deleted on purpose. A deleted record stays as a marked row, so none
 * of these may look like damage when the campaign is opened again.
 */

const TOWN = 'town';
const header: HeaderRef = { kind: 'header', recordId: TOWN };
const body: PartRef = { kind: 'part', recordId: TOWN, key: 'body' };

export type Deletion = {
  /** The record it deletes from. */
  recordId: string;
  run(steps: Steps, campaignId: string): Promise<void>;
};

const inTown = (run: Deletion['run']): Deletion => ({ recordId: TOWN, run });

export const deletions: Record<string, Deletion> = {
  'a section, deleted': inTown((steps) => steps.remove(body)),
  'a section, deleted and restored': inTown(async (steps) => {
    await steps.remove(body);
    await steps.write('restored');
  }),
  'a record, deleted': inTown((steps) => steps.remove(header)),
  'a record, deleted and restored': inTown(async (steps) => {
    await steps.remove(header);
    await steps.restoreRecord();
  }),
  'a section, erased': inTown((steps) => steps.remove(body, 'erase')),
  'a record, erased': inTown((steps) => steps.remove(header, 'erase')),
  'a record, deleted and then erased': inTown(async (steps) => {
    await steps.remove(header);
    await steps.remove(header, 'erase');
  }),
  'two conflicting versions, deleted together': inTown(async (steps) => {
    const parents = await steps.versions(body);
    await steps.write('here');
    await steps.receive(parents);
    await steps.remove(body);
  }),
  'deleted here, edited offline elsewhere': inTown(async (steps) => {
    const parents = await steps.versions(body);
    await steps.remove(body);
    await steps.receive(parents);
  }),
  'erased here, edited offline elsewhere': inTown(async (steps) => {
    const parents = await steps.versions(body);
    await steps.remove(body, 'erase');
    await steps.receive(parents);
  }),
  "the campaign's own name, deleted": {
    recordId: 'the campaign',
    run: (steps, campaignId) =>
      steps.remove({ kind: 'part', recordId: campaignId, key: PROFILE_KEY }),
  },
};

let counter = 0;

/** Saves changes the way the app would, always based on what is stored now. */
export class Steps {
  constructor(
    private readonly store: StoragePort,
    private readonly campaignId: string,
  ) {}

  /** A town to delete things from. */
  async prepare(): Promise<void> {
    await this.save([this.newHeader(header, []), this.text(body, [], 'first')]);
    await this.write('second');
  }

  async write(text: string): Promise<void> {
    await this.save([this.text(body, await this.versions(body), text)]);
  }

  async remove(target: TargetRef, action: 'tombstone' | 'erase' = 'tombstone') {
    const parents = await this.versions(target);
    if (target.kind === 'part') return this.save([{ target, parents, action }]);
    const { parts = [] } = (await this.record(target.recordId)) ?? {};
    const covers = parts.map(({ key, revision }) => ({ key, revision }));
    return this.save([{ target, parents, action, covers }]);
  }

  async restoreRecord(): Promise<void> {
    await this.save([this.newHeader(header, await this.versions(header))]);
  }

  /** An edit that another device made without knowing what happened here. */
  async receive(parents: string[]): Promise<void> {
    const change = this.change([this.text(body, parents, 'elsewhere')]);
    const { status } = await this.store.receive(change);
    if (status !== 'saved') throw new Error(`the offline edit is ${status}`);
  }

  /** All current versions, so more than one if there is a conflict. */
  async versions(target: TargetRef): Promise<string[]> {
    return storedVersions(await this.record(target.recordId), target);
  }

  /** Whatever was deleted, the campaign must still take new content. */
  async goOn(): Promise<void> {
    const town = await this.record(TOWN);
    if (town && 'erased' in town.header) {
      const village: HeaderRef = { kind: 'header', recordId: 'village' };
      await this.save([this.newHeader(village, [])]);
      return;
    }
    if (town && 'deletedAt' in town.header) await this.restoreRecord();
    await this.write('afterwards');
  }

  private async record(id: string): Promise<StoredRecord | undefined> {
    return (await this.store.get([id]))[0];
  }

  private newHeader(target: HeaderRef, parents: string[]): Operation {
    const { campaignId } = this;
    return {
      target,
      parents,
      action: 'put',
      value: {
        campaignId,
        type: 'entry',
        schemaVersion: SCHEMA_VERSION,
        status: 'published',
        createdBy: 'dm',
      },
    };
  }

  private text(target: PartRef, parents: string[], data: string): Operation {
    const value = { audience: { kind: 'dm' as const }, data };
    return { target, parents, action: 'put', value };
  }

  private change(ops: Operation[]) {
    counter += 1;
    const id = `deletion-${String(counter)}`;
    return {
      changeId: id,
      commandId: id,
      actorId: 'dm',
      replicaId: 'here',
      seq: counter,
      at: '2026-12-28T00:00:00.000Z',
      checks: [],
      ops,
    };
  }

  private async save(ops: Operation[]): Promise<void> {
    const { status } = await this.store.commit(this.change(ops));
    if (status !== 'saved') throw new Error(`a step is ${status}`);
  }
}
