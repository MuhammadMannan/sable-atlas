import { describe, expect, it } from 'vitest';
import { createCampaign } from '../gateway/access';
import { createGateway } from '../gateway/gateway';
import { MemoryStore } from '../storage/memory';
import { SessionAuthority } from './authority';
import { buildConflictResolutionPayload, type ServerMessage } from './protocol';

let seq = 0;
const stamp = () => ({
  changeId: `mp-${String(++seq)}`,
  replicaId: 'host',
  seq,
  at: '2026-12-29T00:00:00.000Z',
});

async function setup() {
  const campaignId = '11111111-1111-4111-8111-111111111111';
  const dmId = '22222222-2222-4222-8222-222222222222';
  const anaId = '33333333-3333-4333-8333-333333333333';
  const benId = '44444444-4444-4444-8444-444444444444';
  const strangerId = '55555555-5555-4555-8555-555555555555';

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
  for (const id of [anaId, benId]) {
    await dm.handle({
      type: 'command',
      commandId: `add-${id}`,
      name: 'set-access',
      payload: { memberId: id, role: 'player', revisions: [] },
    });
  }

  let clock = 1000;
  const sent = new Map<string, ServerMessage[]>();
  const authority = new SessionAuthority({
    gateway,
    epoch: 'epoch-1',
    now: () => clock,
    nextInt: (sides) => Math.min(sides, 14),
    emit: (peerId, msg) => {
      const list = sent.get(peerId) ?? [];
      list.push(msg);
      sent.set(peerId, list);
    },
  });

  await authority.connectPeer('p-dm', dmId);
  await authority.connectPeer('p-ana', anaId);
  await authority.connectPeer('p-ben', benId);

  return {
    campaignId,
    dmId,
    anaId,
    benId,
    strangerId,
    store,
    gateway,
    authority,
    sent,
    advanceClock: (ms: number) => {
      clock += ms;
    },
  };
}

describe('multiplayer SessionAuthority (ADR 0005 & 0011)', () => {
  it('refuses unauthorized commands, forged identities, and strangers without bumping seq', async () => {
    const ctx = await setup();
    const refused = await ctx.authority.connectPeer('p-stranger', ctx.strangerId);
    expect(refused).toEqual({ type: 'closed', reason: 'refused' });

    const anaBefore = ctx.authority.peerSeq('p-ana');
    const dmBefore = ctx.authority.peerSeq('p-dm');

    // Forged role/userId rejected as malformed.
    const forged = await ctx.authority.handleClientMessage('p-ana', {
      type: 'command',
      commandId: 'c-forged',
      name: 'create-record',
      role: 'dm',
      payload: {},
    });
    expect(forged).toMatchObject({ type: 'result', outcome: { status: 'invalid' } });

    // Valid shape, unauthorized player command refused by gateway.
    const unauth = await ctx.authority.handleClientMessage('p-ana', {
      type: 'command',
      commandId: 'c-unauth',
      name: 'create-record',
      payload: {
        recordId: '66666666-6666-4666-8666-666666666666',
        type: 'entry',
        status: 'published',
        sections: [
          { key: 'meta', audience: { kind: 'party' }, data: { title: 'Cheat' } },
        ],
      },
    });
    expect(unauth).toEqual({
      type: 'result',
      commandId: 'c-unauth',
      outcome: { status: 'refused' },
    });
    expect(ctx.authority.peerSeq('p-ana')).toBe(anaBefore);
    expect(ctx.authority.peerSeq('p-dm')).toBe(dmBefore);
  });

  it('handles duplicate commands idempotently, stale revisions, and per-viewer seq isolation', async () => {
    const ctx = await setup();
    const dmSecretId = '66666666-6666-4666-8666-666666666666';
    const sharedId = '77777777-7777-4777-8777-777777777777';

    // DM creates a DM-only record -> DM seq increments, players get NO event and NO seq gap.
    const res1 = await ctx.authority.handleClientMessage('p-dm', {
      type: 'command',
      commandId: 'cmd-secret',
      name: 'create-record',
      payload: {
        recordId: dmSecretId,
        type: 'entry',
        status: 'published',
        sections: [{ key: 'meta', audience: { kind: 'dm' }, data: { title: 'Hidden' } }],
      },
    });
    expect(res1).toEqual({
      type: 'result',
      commandId: 'cmd-secret',
      outcome: { status: 'saved' },
    });
    expect(ctx.authority.peerSeq('p-dm')).toBe(1);
    expect(ctx.authority.peerSeq('p-ana')).toBe(0);

    // Duplicate command returns already-saved without emitting another event.
    const dup = await ctx.authority.handleClientMessage('p-dm', {
      type: 'command',
      commandId: 'cmd-secret',
      name: 'create-record',
      payload: {
        recordId: dmSecretId,
        type: 'entry',
        status: 'published',
        sections: [{ key: 'meta', audience: { kind: 'dm' }, data: { title: 'Hidden' } }],
      },
    });
    expect(dup).toEqual({
      type: 'result',
      commandId: 'cmd-secret',
      outcome: { status: 'already-saved' },
    });
    expect(ctx.authority.peerSeq('p-dm')).toBe(1);

    // Shared record -> both DM and players receive record-updated.
    await ctx.authority.handleClientMessage('p-dm', {
      type: 'command',
      commandId: 'cmd-shared',
      name: 'create-record',
      payload: {
        recordId: sharedId,
        type: 'entry',
        status: 'published',
        sections: [{ key: 'meta', audience: { kind: 'party' }, data: { title: 'Town' } }],
      },
    });
    expect(ctx.authority.peerSeq('p-ana')).toBe(1);

    // Stale revision produces conflict without mutating state.
    const stale = await ctx.authority.handleClientMessage('p-dm', {
      type: 'command',
      commandId: 'cmd-stale',
      name: 'save-section',
      payload: {
        recordId: sharedId,
        key: 'meta',
        revisions: ['old-rev'],
        audience: { kind: 'party' },
        data: { title: 'Overwritten' },
      },
    });
    expect(stale).toMatchObject({ type: 'result', outcome: { status: 'conflict' } });
    expect(ctx.authority.peerSeq('p-ana')).toBe(1);

    // Build conflict resolution payload requires >= 2 unique revisions.
    expect(() =>
      buildConflictResolutionPayload({
        recordId: sharedId,
        key: 'meta',
        currentRevisions: ['only-one'],
        audience: { kind: 'party' },
        data: {},
      }),
    ).toThrow();
    expect(
      buildConflictResolutionPayload({
        recordId: sharedId,
        key: 'meta',
        currentRevisions: ['rev-a', 'rev-b'],
        audience: { kind: 'party' },
        data: { title: 'Merged' },
      }),
    ).toMatchObject({ revisions: ['rev-a', 'rev-b'] });
  });

  it('disconnects players immediately when role is revoked and supports audience-isolated whispers, rolls, and resume', async () => {
    const ctx = await setup();

    // Whisper from DM to Ana never reaches Ben and never bumps Ben's seq.
    await ctx.authority.handleClientMessage('p-dm', {
      type: 'chat',
      commandId: 'whisper-1',
      text: 'You spot a tripwire.',
      audience: { kind: 'users', userIds: [ctx.anaId] },
    });
    expect(ctx.authority.peerSeq('p-ana')).toBe(1);
    expect(ctx.authority.peerSeq('p-ben')).toBe(0);

    // Authoritative roll computes result server-side.
    const rollRes = await ctx.authority.handleClientMessage('p-ana', {
      type: 'roll',
      commandId: 'roll-1',
      formula: '1d20+3',
      audience: { kind: 'party' },
      label: 'Perception',
    });
    expect(rollRes).toMatchObject({
      type: 'result',
      commandId: 'roll-1',
      outcome: { status: 'rolled', total: 17 },
    });

    // Disconnect and resume Ana from seq 1 -> replays only seq 2 (the roll).
    ctx.authority.disconnectPeer('p-ana');
    ctx.sent.set('p-ana', []);
    const resumed = await ctx.authority.connectPeer('p-ana', ctx.anaId, {
      epoch: 'epoch-1',
      lastSeq: 1,
    });
    expect(resumed).toMatchObject({ type: 'welcome', state: 'resumed', lastSeq: 2 });
    const replayed = (ctx.sent.get('p-ana') ?? []).filter((m) => m.type === 'event');
    expect(replayed).toHaveLength(1);
    expect(replayed[0]).toMatchObject({ seq: 2, name: 'roll' });

    // Unknown epoch sends fresh snapshot instead of resumed.
    const fresh = await ctx.authority.connectPeer('p-ana', ctx.anaId, {
      epoch: 'other-epoch',
      lastSeq: 1,
    });
    expect(fresh).toMatchObject({ type: 'welcome', state: { view: 'player' } });

    // Revoke Ben's role -> Ben is closed immediately with access-revoked.
    const [benMember] = await ctx.store.get([ctx.benId]);
    const benAccess = benMember?.parts.find((p) => p.key === 'access');
    if (!benAccess) throw new Error('missing ben access');
    ctx.sent.set('p-ben', []);
    await ctx.authority.handleClientMessage('p-dm', {
      type: 'command',
      commandId: 'revoke-ben',
      name: 'set-access',
      payload: { memberId: ctx.benId, role: 'none', revisions: [benAccess.revision] },
    });
    expect(ctx.sent.get('p-ben')?.at(-1)).toEqual({
      type: 'closed',
      reason: 'access-revoked',
    });
  });

  it('enforces single-use expiring pairing invites, DM approval, and ephemeral rate limits', async () => {
    const ctx = await setup();
    const invite = ctx.authority.createInvite(5000);
    const req = ctx.authority.requestPairing(invite.code, 'Tablet');
    expect(req).not.toBeNull();
    // Single-use invite rejected on second attempt.
    expect(ctx.authority.requestPairing(invite.code, 'Phone')).toBeNull();

    // Expired invite rejected.
    const expired = ctx.authority.createInvite(1000);
    ctx.advanceClock(2000);
    expect(ctx.authority.requestPairing(expired.code, 'Late')).toBeNull();

    // Player cannot approve pairing; DM can.
    if (!req) return;
    expect(
      await ctx.authority.approvePairing('p-ana', req.requestId, ctx.anaId),
    ).toBeNull();
    const issued = await ctx.authority.approvePairing('p-dm', req.requestId, ctx.anaId);
    expect(issued).not.toBeNull();
    if (!issued) return;
    expect(ctx.authority.resolveCredential(issued.credential)).toBe(ctx.anaId);
    expect(await ctx.authority.revokeCredential('p-dm', issued.credentialHash)).toBe(
      true,
    );
    expect(ctx.authority.resolveCredential(issued.credential)).toBeNull();

    // Ephemeral rate limit drops rapid second update.
    ctx.sent.set('p-ben', []);
    await ctx.authority.handleClientMessage('p-ana', {
      type: 'ephemeral',
      name: 'cursor',
      payload: { x: 1, y: 2 },
    });
    await ctx.authority.handleClientMessage('p-ana', {
      type: 'ephemeral',
      name: 'cursor',
      payload: { x: 3, y: 4 },
    });
    expect(
      (ctx.sent.get('p-ben') ?? []).filter((m) => m.type === 'ephemeral'),
    ).toHaveLength(1);
  });

  it('isolates spectators from party chat/rolls, reacts to role changes, and revokes live credentials', async () => {
    const ctx = await setup();
    const specId = '77777777-7777-4777-8777-777777777777';
    const dm = ctx.gateway.openSession(ctx.dmId);
    await dm.handle({
      type: 'command',
      commandId: 'add-spec',
      name: 'set-access',
      payload: { memberId: specId, role: 'spectator', revisions: [] },
    });

    const welcome = await ctx.authority.connectPeer('p-spec', specId);
    expect(welcome).toMatchObject({
      type: 'welcome',
      viewer: { userId: specId, role: 'spectator' },
    });

    // Party chat & party roll must NEVER reach spectator or bump spectator seq.
    await ctx.authority.handleClientMessage('p-ana', {
      type: 'chat',
      commandId: 'party-chat-1',
      text: 'Secret party plan.',
      audience: { kind: 'party' },
    });
    await ctx.authority.handleClientMessage('p-ana', {
      type: 'roll',
      commandId: 'party-roll-1',
      formula: '1d20',
      audience: { kind: 'party' },
    });
    expect(ctx.authority.peerSeq('p-spec')).toBe(0);
    expect(ctx.authority.peerSeq('p-ben')).toBe(2);

    // Public chat DOES reach spectator.
    await ctx.authority.handleClientMessage('p-dm', {
      type: 'chat',
      commandId: 'pub-chat-1',
      text: 'Welcome all.',
      audience: { kind: 'public' },
    });
    expect(ctx.authority.peerSeq('p-spec')).toBe(1);

    // Promote spectator -> player mid-session: immediately receives party chat.
    const [specRec] = await ctx.store.get([specId]);
    const specRev = specRec?.parts.find((p) => p.key === 'access')?.revision;
    if (!specRev) throw new Error('missing spec rev');
    await dm.handle({
      type: 'command',
      commandId: 'promote-spec',
      name: 'set-access',
      payload: { memberId: specId, role: 'player', revisions: [specRev] },
    });
    await ctx.authority.handleClientMessage('p-ana', {
      type: 'chat',
      commandId: 'party-chat-2',
      text: 'Now you can hear this.',
      audience: { kind: 'party' },
    });
    expect(ctx.authority.peerSeq('p-spec')).toBe(2);

    // Disconnect while player, demote back to spectator, reconnect -> cannot resume old role stream.
    ctx.authority.disconnectPeer('p-spec');
    const [specRec2] = await ctx.store.get([specId]);
    const specRev2 = specRec2?.parts.find((p) => p.key === 'access')?.revision;
    if (!specRev2) throw new Error('missing spec rev 2');
    await dm.handle({
      type: 'command',
      commandId: 'demote-spec',
      name: 'set-access',
      payload: { memberId: specId, role: 'spectator', revisions: [specRev2] },
    });
    const reconnected = await ctx.authority.connectPeer('p-spec', specId, {
      epoch: 'epoch-1',
      lastSeq: 1,
    });
    expect(reconnected).toMatchObject({
      type: 'welcome',
      viewer: { role: 'spectator' },
      state: { view: 'player' },
      lastSeq: 0,
    });

    // Live credential revocation immediately closes active peer.
    const invite = ctx.authority.createInvite(5000);
    const req = ctx.authority.requestPairing(invite.code, 'Laptop');
    if (!req) throw new Error('missing req');
    const issued = await ctx.authority.approvePairing('p-dm', req.requestId, ctx.anaId);
    if (!issued) throw new Error('missing issued');
    ctx.sent.set('p-cred', []);
    const credWelcome = await ctx.authority.connectWithCredential(
      'p-cred',
      issued.credential,
    );
    expect(credWelcome.type).toBe('welcome');
    expect(await ctx.authority.revokeCredential('p-dm', issued.credentialHash)).toBe(
      true,
    );
    expect(ctx.sent.get('p-cred')?.at(-1)).toEqual({
      type: 'closed',
      reason: 'credential-revoked',
    });
  });

  it('rejects empty commandId and bounds in-memory caches for long-running sessions', async () => {
    const campaignId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const dmId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const store = new MemoryStore(campaignId);
    const { createCampaign } = await import('../gateway/access');
    const { createGateway } = await import('../gateway/gateway');
    await createCampaign(store, campaignId, dmId, stamp());
    const gateway = createGateway({
      store,
      campaignId,
      stamp,
      report: (err) => {
        throw err;
      },
    });
    const bounded = new SessionAuthority({
      gateway,
      epoch: 'ep-bounded',
      maxSeenMessages: 3,
      maxDisconnectedPeers: 2,
      maxInvites: 2,
      maxPendingPairings: 2,
    });
    await bounded.connectPeer('p-dm', dmId);

    // Empty commandId rejected as invalid.
    const badCmd = await bounded.handleClientMessage('p-dm', {
      type: 'command',
      commandId: '   ',
      name: 'create-record',
      payload: {},
    });
    expect(badCmd).toMatchObject({ type: 'result', outcome: { status: 'invalid' } });

    for (let i = 0; i < 6; i += 1) {
      await bounded.handleClientMessage('p-dm', {
        type: 'chat',
        commandId: `chat-${String(i)}`,
        text: `Message ${String(i)}`,
        audience: { kind: 'public' },
      });
      const inv = bounded.createInvite(60_000);
      if (i < 4) bounded.requestPairing(inv.code, `Dev ${String(i)}`);
    }
    for (let i = 0; i < 4; i += 1) {
      await bounded.connectPeer(`temp-${String(i)}`, dmId);
      bounded.disconnectPeer(`temp-${String(i)}`);
    }

    const stats = bounded.stats();
    expect(stats.seenMessages).toBeLessThanOrEqual(3);
    expect(stats.peerHistory).toBeLessThanOrEqual(2);
    expect(stats.invites).toBeLessThanOrEqual(2);
    expect(stats.pendingPairings).toBeLessThanOrEqual(2);
  });

  it('bounds credentials without silently evicting active ones and never reactivates revoked/expired entries', async () => {
    const campaignId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const dmId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const anaId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const store = new MemoryStore(campaignId);
    const { createCampaign } = await import('../gateway/access');
    const { createGateway } = await import('../gateway/gateway');
    await createCampaign(store, campaignId, dmId, stamp());
    const gateway = createGateway({
      store,
      campaignId,
      stamp,
      report: (err) => {
        throw err;
      },
    });
    await gateway.openSession(dmId).handle({
      type: 'command',
      commandId: 'add-ana',
      name: 'set-access',
      payload: { memberId: anaId, role: 'player', revisions: [] },
    });

    let clock = 1000;
    const sent = new Map<string, ServerMessage[]>();
    const auth = new SessionAuthority({
      gateway,
      epoch: 'ep-creds',
      now: () => clock,
      maxCredentials: 2,
      credentialTtlMs: 5000,
      emit: (peerId, msg) => {
        const list = sent.get(peerId) ?? [];
        list.push(msg);
        sent.set(peerId, list);
      },
    });
    await auth.connectPeer('p-dm', dmId);

    const issue = async (label: string) => {
      const inv = auth.createInvite(10_000);
      const req = auth.requestPairing(inv.code, label);
      if (!req) throw new Error('missing pairing request');
      return { req, issued: await auth.approvePairing('p-dm', req.requestId, anaId) };
    };

    const c1 = await issue('dev-1');
    const c2 = await issue('dev-2');
    if (!c1.issued || !c2.issued) throw new Error('expected 2 active credentials');
    expect(auth.stats()).toMatchObject({ credentials: 2, activeCredentials: 2 });

    // Connect peer with c1.
    expect((await auth.connectWithCredential('p-c1', c1.issued.credential)).type).toBe(
      'welcome',
    );

    // At capacity with 2 active credentials -> 3rd approval is refused; active ones stay valid!
    const c3 = await issue('dev-3');
    expect(c3.issued).toBeNull();
    expect(auth.resolveCredential(c1.issued.credential)).toBe(anaId);
    expect(auth.resolveCredential(c2.issued.credential)).toBe(anaId);

    // Revoke c1 -> active peer disconnected immediately; pending c3 can now be approved after pruning.
    expect(await auth.revokeCredential('p-dm', c1.issued.credentialHash)).toBe(true);
    expect(sent.get('p-c1')?.at(-1)).toEqual({
      type: 'closed',
      reason: 'credential-revoked',
    });
    const c3Retry = await auth.approvePairing('p-dm', c3.req.requestId, anaId);
    expect(c3Retry).not.toBeNull();
    expect(auth.stats()).toMatchObject({ credentials: 2, activeCredentials: 2 });
    // Pruned revoked c1 stays permanently invalid.
    expect(auth.resolveCredential(c1.issued.credential)).toBeNull();
    expect(await auth.connectWithCredential('p-c1-again', c1.issued.credential)).toEqual({
      type: 'closed',
      reason: 'credential-revoked',
    });

    // Advance clock past TTL -> expired entries fail closed and can be pruned for new approvals.
    clock += 6000;
    expect(auth.resolveCredential(c2.issued.credential)).toBeNull();
    const c4 = await issue('dev-4');
    expect(c4.issued).not.toBeNull();
    if (c3Retry) {
      expect(auth.resolveCredential(c3Retry.credential)).toBeNull();
    }
    expect(auth.stats().credentials).toBeLessThanOrEqual(2);
  });
});
