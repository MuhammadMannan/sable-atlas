import { describe, expect, it } from 'vitest';
import type { CampaignFinder, Inspection } from './inspection';
import {
  recoverDevice,
  type DeviceContents,
  type RecoverySession,
  type Salvaged,
} from './recovery';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const details = (name: string) => ({ name, cover: null, revisions: '{}' });
const table = (rows: unknown[] = [], unreadable = 0, complete = true) => ({
  rows,
  unreadable,
  complete,
});

function prepare(salvaged: Partial<Salvaged> = {}, campaigns: Inspection[] = []) {
  const done: string[] = [];
  let saved: DeviceContents | undefined;
  const session: RecoverySession = {
    salvaged: {
      installationId: 'old',
      mayMissRecentChanges: false,
      catalog: table(),
      notes: table(),
      archived: table(),
      ...salvaged,
    },
    finish: (contents) => {
      saved = contents;
      done.push('finished');
      return Promise.resolve('new');
    },
    end: () => {
      done.push('ended');
      return Promise.resolve();
    },
  };
  const finder: CampaignFinder = {
    find: () =>
      Promise.resolve({
        campaignIds: campaigns.flatMap(({ status }, n) =>
          status === 'missing' ? [] : [id(n)],
        ),
        otherFolders: ['a copy'],
      }),
    inspect: (campaignId) =>
      Promise.resolve(
        campaigns.find((_, n) => id(n) === campaignId) ?? { status: 'missing' },
      ),
  };
  const recovery = {
    begin: () => Promise.resolve({ status: 'ready' as const, session }),
  };
  return {
    done,
    finder,
    session,
    recovery,
    saved: () => saved,
    async report(using = finder) {
      const result = await recoverDevice(recovery, using);
      if (result.status !== 'recovered') throw new Error(result.status);
      return result.report;
    },
  };
}

describe('Recovering the device database', () => {
  it('passes on why nothing can be recovered', async () => {
    const { finder } = prepare();
    const begin = () => Promise.resolve({ status: 'in-use' as const });
    expect(await recoverDevice({ begin }, finder)).toEqual({ status: 'in-use' });
  });

  it('takes the names from the campaigns, not from the old list', async () => {
    const statuses: Inspection[] = [
      { status: 'found', details: details('Now') },
      { status: 'found', details: details('Unlisted') },
      { status: 'damaged' },
      { status: 'missing' },
      { status: 'missing' },
      { status: 'copy' },
      { status: 'in-use' },
    ];
    const old = [0, 2, 3].map((n) => ({
      campaignId: id(n),
      state: 'ready',
      details: details('Before'),
    }));
    const never = { campaignId: id(4), state: 'creating' };
    const test = prepare({ catalog: table([...old, never]) }, statuses);
    const report = await test.report();
    const marked = { state: 'check', details: details('Before') };
    expect(test.saved()?.catalog).toEqual([
      { campaignId: id(0), state: 'ready', details: details('Now') },
      { campaignId: id(1), state: 'ready', details: details('Unlisted') },
      { campaignId: id(2), ...marked },
      { campaignId: id(6), state: 'check' },
      { campaignId: id(3), ...marked },
    ]);
    expect(report.dropped).toEqual([id(4)]);
    expect(report.otherFolders).toEqual(['a copy']);
    expect(
      Object.fromEntries(report.campaigns.map((c) => [c.campaignId, c.status])),
    ).toEqual(Object.fromEntries(statuses.map(({ status }, n) => [id(n), status])));
  });

  it('keeps an entry whose campaign cannot be looked at', async () => {
    const test = prepare({}, [{ status: 'damaged' }]);
    const inspect = () => Promise.reject(new Error('no access'));
    const report = await test.report({ ...test.finder, inspect });
    expect(report.campaigns).toEqual([{ campaignId: id(0), status: 'unreadable' }]);
    expect(test.saved()?.catalog).toEqual([{ campaignId: id(0), state: 'check' }]);
  });

  it('keeps good rows, and counts the others instead of repairing them', async () => {
    const note = { campaignId: id(1), memberId: 'dm', lastOpened: null };
    const row = { campaignId: id(1), memberId: '', archivedAt: 'today' };
    const test = prepare({
      notes: table(
        [
          { ...note, extra: true },
          { ...note, memberId: 'someone else' },
          { ...note, campaignId: '../escape' },
          { ...note, campaignId: id(2), memberId: 5 },
          { campaignId: id(3) },
          null,
        ],
        2,
        false,
      ),
      archived: table([row, { ...row, memberId: 'dm' }, { ...row, archivedAt: null }]),
      catalog: table([
        { campaignId: id(1), state: 'odd' },
        { campaignId: id(2), state: 'ready', details: { name: 1 } },
        { campaignId: 'x', state: 'ready' },
      ]),
      mayMissRecentChanges: true,
    });
    const report = await test.report();
    expect(test.saved()).toEqual({
      catalog: [],
      notes: [note],
      archived: [row, { ...row, memberId: 'dm' }],
    });
    expect(report).toMatchObject({
      installationId: 'new',
      previousId: 'old',
      notes: { kept: 1, unreadable: 7, complete: false },
      archived: { kept: 2, unreadable: 1, complete: true },
      catalog: { kept: 0, unreadable: 3, complete: true },
      mayMissRecentChanges: true,
    });
  });

  it('builds nothing if the campaigns cannot be listed, and frees the locks', async () => {
    const test = prepare();
    const find = () => Promise.reject(new Error('no access'));
    await expect(recoverDevice(test.recovery, { ...test.finder, find })).rejects.toThrow(
      'no access',
    );
    expect(test.done).toEqual(['ended']);
  });

  it('frees the locks after success and after a failure', async () => {
    const test = prepare();
    await test.report();
    expect(test.done).toEqual(['finished', 'ended']);
    test.session.finish = () => Promise.reject(new Error('full'));
    await expect(recoverDevice(test.recovery, test.finder)).rejects.toThrow('full');
    expect(test.done).toEqual(['finished', 'ended', 'ended']);
  });
});
