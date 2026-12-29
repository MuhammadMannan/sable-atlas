import { describe, expect, it } from 'vitest';
import { createCampaign } from '../gateway/access';
import { createGateway } from '../gateway/gateway';
import { MemoryStore } from '../storage/memory';
import {
  answerFromContext,
  createOracleProposal,
  retrieveOracleContext,
  reviewOracleProposal,
  verifyOracleCitations,
} from './oracle';

let seq = 0;
const stamp = () => ({
  changeId: `ora-${String(++seq)}`,
  replicaId: 'here',
  seq,
  at: '2026-12-29T00:00:00.000Z',
});

async function setup() {
  const campaignId = '11111111-1111-4111-8111-111111111111';
  const dmId = '22222222-2222-4222-8222-222222222222';
  const anaId = '33333333-3333-4333-8333-333333333333';
  const townId = '44444444-4444-4444-8444-444444444444';
  const secretRecId = '55555555-5555-4555-8555-555555555555';
  const draftId = '66666666-6666-4666-8666-666666666666';

  const store = new MemoryStore(campaignId);
  await createCampaign(store, campaignId, dmId, stamp());
  const gateway = createGateway({
    store,
    campaignId,
    stamp,
    report: (err) => {
      throw err;
    },
  });
  const dm = gateway.openSession(dmId);
  const ana = gateway.openSession(anaId);

  await dm.handle({
    type: 'command',
    commandId: 'add-ana',
    name: 'set-access',
    payload: { memberId: anaId, role: 'player', revisions: [] },
  });
  await dm.handle({
    type: 'command',
    commandId: 'town',
    name: 'create-record',
    payload: {
      recordId: townId,
      type: 'entry',
      status: 'published',
      sections: [
        { key: 'meta', audience: { kind: 'party' }, data: { title: 'Oakridge' } },
        {
          key: 'overview',
          audience: { kind: 'party' },
          data: {
            markdown: `A harbor town. Rumor mentions [](sable:record/${secretRecId}).`,
          },
        },
        {
          key: 'secrets',
          audience: { kind: 'dm' },
          data: { markdown: 'SECRET_SECTION_CULT_CELL' },
        },
      ],
    },
  });
  await dm.handle({
    type: 'command',
    commandId: 'secret-rec',
    name: 'create-record',
    payload: {
      recordId: secretRecId,
      type: 'entry',
      status: 'published',
      sections: [
        { key: 'meta', audience: { kind: 'dm' }, data: { title: 'SECRET_RECORD_LICH' } },
        {
          key: 'note',
          audience: { kind: 'dm' },
          data: { markdown: `Links back to [](sable:record/${townId})` },
        },
      ],
    },
  });
  await dm.handle({
    type: 'command',
    commandId: 'draft-rec',
    name: 'create-record',
    payload: {
      recordId: draftId,
      type: 'entry',
      status: 'draft',
      sections: [
        {
          key: 'meta',
          audience: { kind: 'party' },
          data: { title: 'SECRET_DRAFT_TWIST' },
        },
      ],
    },
  });

  return { campaignId, dmId, anaId, townId, secretRecId, draftId, dm, ana, store };
}

describe('permission-aware AI Oracle (ADR 0010)', () => {
  it('never leaks DM secrets, hidden links, hidden backlinks, or revisions to a player prompt', async () => {
    const ctx = await setup();

    const dmContext = await retrieveOracleContext(ctx.dm, 'Oakridge');
    if ('status' in dmContext) throw new Error('dm retrieval failed');
    expect(dmContext.view).toBe('dm');
    const dmTownChunk = dmContext.chunks.find(
      (c) => c.citation.recordId === ctx.townId && c.citation.sectionKey === 'overview',
    );
    expect(dmTownChunk?.backlinkCount).toBe(1);
    expect(dmTownChunk?.citation.revision).toBeDefined();

    const playerContext = await retrieveOracleContext(ctx.ana, 'Oakridge');
    if ('status' in playerContext) throw new Error('player retrieval failed');
    const playerAnswer = answerFromContext(playerContext, 'SECRET');
    const serialized = JSON.stringify({ playerContext, playerAnswer });

    for (const secret of [
      'SECRET_SECTION_CULT_CELL',
      'SECRET_RECORD_LICH',
      'SECRET_DRAFT_TWIST',
      ctx.secretRecId,
      ctx.draftId,
    ]) {
      expect(serialized).not.toContain(secret);
    }
    const playerTownChunk = playerContext.chunks.find(
      (c) => c.citation.recordId === ctx.townId && c.citation.sectionKey === 'overview',
    );
    expect(playerTownChunk?.backlinkCount).toBe(0);
    expect(playerTownChunk?.citation.revision).toBeUndefined();
    expect(playerAnswer.unverifiedCitations).toEqual([]);
  });

  it('verifies citations against supplied context chunks', async () => {
    const ctx = await setup();
    const dmContext = await retrieveOracleContext(ctx.dm, 'Oakridge');
    if ('status' in dmContext) throw new Error('dm retrieval failed');
    const real = dmContext.chunks[0]?.citation;
    if (!real) throw new Error('expected chunk');

    const fabricated = {
      recordId: '99999999-9999-4999-8999-999999999999',
      recordType: 'entry',
      sectionKey: 'fake',
      title: 'Hallucinated',
    };
    const checked = verifyOracleCitations([real, fabricated], dmContext.chunks);
    expect(checked.verified).toEqual([real]);
    expect(checked.unverified).toEqual([fabricated]);
  });

  it('requires explicit approval, defaults DM-derived proposals to DM-only, and enforces gateway auth', async () => {
    const ctx = await setup();
    const newQuestId = '77777777-7777-4777-8777-777777777777';

    // Invalid internal link rejected during proposal creation.
    expect(() =>
      createOracleProposal({
        id: 'bad',
        summary: 'Bad link',
        rationale: 'Test',
        derivedFromDmContent: true,
        citations: [],
        command: {
          name: 'create-record',
          payload: {
            recordId: newQuestId,
            type: 'quest',
            status: 'published',
            sections: [
              {
                key: 'meta',
                audience: { kind: 'party' },
                data: { title: '[x](sable:record/BAD)' },
              },
            ],
          },
        },
      }),
    ).toThrow();

    const proposal = createOracleProposal({
      id: 'prop-1',
      summary: 'Draft quest from cult rumor',
      rationale: 'Follow-up hook',
      derivedFromDmContent: true,
      citations: [],
      command: {
        name: 'create-record',
        payload: {
          recordId: newQuestId,
          type: 'quest',
          status: 'published',
          sections: [
            {
              key: 'meta',
              audience: { kind: 'public' }, // must be forced to dm because derivedFromDmContent = true
              data: { title: 'Investigate the Cell' },
            },
          ],
        },
      },
    });

    // Rejecting writes nothing.
    expect(
      await reviewOracleProposal(ctx.dm, proposal, {
        approved: false,
        commandId: 'rej-1',
      }),
    ).toEqual({ status: 'rejected' });
    expect(await ctx.store.get([newQuestId])).toEqual([]);

    // Player attempting to approve is refused by gateway.
    const playerAttempt = await reviewOracleProposal(ctx.ana, proposal, {
      approved: true,
      commandId: 'ana-prop-1',
    });
    expect(playerAttempt).toEqual({ status: 'applied', response: { status: 'refused' } });
    expect(await ctx.store.get([newQuestId])).toEqual([]);

    // DM approval saves through gateway as DM-only.
    const dmAttempt = await reviewOracleProposal(ctx.dm, proposal, {
      approved: true,
      commandId: 'dm-prop-1',
    });
    expect(dmAttempt).toEqual({ status: 'applied', response: { status: 'saved' } });
    const [saved] = await ctx.store.get([newQuestId]);
    const meta = saved?.parts.find((p) => p.key === 'meta');
    expect(meta && 'audience' in meta ? meta.audience : undefined).toEqual({
      kind: 'dm',
    });

    // Tampered command name (set-access) and malformed audienceOverride are rejected.
    const tampered = {
      ...proposal,
      command: { name: 'set-access' as 'create-record', payload: {} },
    };
    expect(
      await reviewOracleProposal(ctx.dm, tampered, {
        approved: true,
        commandId: 'bad-cmd',
      }),
    ).toMatchObject({ status: 'invalid' });
    expect(
      await reviewOracleProposal(ctx.dm, proposal, {
        approved: true,
        commandId: 'bad-aud',
        audienceOverride: { kind: 'bogus' as 'dm' },
      }),
    ).toMatchObject({ status: 'invalid' });

    // Role change between proposal creation and approval is refused by the gateway.
    const secondDmId = '88888888-8888-4888-8888-888888888888';
    await ctx.dm.handle({
      type: 'command',
      commandId: 'promote-second',
      name: 'set-access',
      payload: { memberId: secondDmId, role: 'dm', revisions: [] },
    });
    const gateway = createGateway({
      store: ctx.store,
      campaignId: ctx.campaignId,
      stamp,
      report: (err) => {
        throw err;
      },
    });
    const secondDm = gateway.openSession(secondDmId);
    const [secondMember] = await ctx.store.get([secondDmId]);
    const accessRev = secondMember?.parts.find((p) => p.key === 'access')?.revision;
    if (!accessRev) throw new Error('missing access rev');
    await ctx.dm.handle({
      type: 'command',
      commandId: 'demote-second',
      name: 'set-access',
      payload: { memberId: secondDmId, role: 'player', revisions: [accessRev] },
    });
    expect(
      await reviewOracleProposal(secondDm, proposal, {
        approved: true,
        commandId: 'demoted-apply',
      }),
    ).toEqual({ status: 'applied', response: { status: 'refused' } });
  });

  it('excludes member access metadata from DM lore retrieval and catches wrong revisions', async () => {
    const ctx = await setup();
    const dmContext = await retrieveOracleContext(ctx.dm, 'player dm');
    if ('status' in dmContext) throw new Error('dm retrieval failed');
    expect(
      dmContext.chunks.some(
        (c) => c.citation.recordType === 'member' && c.citation.sectionKey === 'access',
      ),
    ).toBe(false);

    const townContext = await retrieveOracleContext(ctx.dm, 'Oakridge');
    if ('status' in townContext) throw new Error('dm retrieval failed');
    const real = townContext.chunks[0]?.citation;
    if (!real) throw new Error('missing chunk');
    const wrongRev = { ...real, revision: 'wrong-revision-id' };
    expect(verifyOracleCitations([wrongRev], townContext.chunks).unverified).toEqual([
      wrongRev,
    ]);
  });
});
