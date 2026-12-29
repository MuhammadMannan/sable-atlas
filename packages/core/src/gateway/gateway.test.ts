import { describe, expect, it } from 'vitest';
import { openMemoryDatabase } from '../storage/memory.testing';
import { createCampaign } from './access';
import { createGateway } from './gateway';
import { gatewayTests } from './suite';

describe('the gateway over MemoryStore', () => {
  it.each(gatewayTests)('$name', async (test) => {
    await test.run(openMemoryDatabase);
  });

  it('defaults campaign profile and description to DM-only and validates links', async () => {
    const campaignId = '00000000-0000-4000-8000-000000000001';
    const dmId = '00000000-0000-4000-8000-000000000002';
    const playerId = '00000000-0000-4000-8000-000000000003';
    const db = await openMemoryDatabase(campaignId);
    let seq = 0;
    const stamp = () => ({
      changeId: `chg-${String(++seq)}`,
      replicaId: 'here',
      seq,
      at: '2026-12-29T00:00:00.000Z',
    });

    await expect(
      createCampaign(db.store, campaignId, dmId, stamp(), {
        name: 'Bad Campaign',
        description: '[Bad](sable:record/UPPERCASE)',
      }),
    ).rejects.toThrow();

    const created = await createCampaign(db.store, campaignId, dmId, stamp(), {
      name: 'Sable Reach',
      cover: 'obsidian-citadel',
      ruleset: 'dnd5e-2024',
      description: 'A secret DM chronicle.',
    });
    expect(created).toBe('created');

    const gateway = createGateway({
      store: db.store,
      campaignId,
      stamp,
      report: (error) => {
        throw error;
      },
    });
    const dmSession = gateway.openSession(dmId);
    const addPlayer = await dmSession.handle({
      type: 'command',
      commandId: 'add-player',
      name: 'set-access',
      payload: { memberId: playerId, role: 'player', revisions: [] },
    });
    expect(addPlayer).toEqual({ status: 'saved' });

    const dmRead = await dmSession.handle({
      type: 'read',
      name: 'records',
      payload: { ids: [campaignId] },
    });
    expect(dmRead.status).toBe('ok');
    if (dmRead.status !== 'ok' || dmRead.view !== 'dm' || !('records' in dmRead)) {
      throw new Error('expected dm records');
    }
    const campaignRecord = dmRead.records[0];
    expect(campaignRecord?.parts.find((p) => p.key === 'profile')).toMatchObject({
      audience: { kind: 'dm' },
      data: { name: 'Sable Reach', cover: 'obsidian-citadel', ruleset: 'dnd5e-2024' },
    });
    expect(campaignRecord?.parts.find((p) => p.key === 'description')).toMatchObject({
      audience: { kind: 'dm' },
      data: { markdown: 'A secret DM chronicle.' },
    });

    const playerRead = await gateway.openSession(playerId).handle({
      type: 'read',
      name: 'records',
      payload: { ids: [campaignId] },
    });
    expect(playerRead).toEqual({ status: 'ok', view: 'player', records: [] });
  });
});
