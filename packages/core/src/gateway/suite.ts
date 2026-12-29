import type { ChangeSet, Operation } from '../storage/changes';
import { canonicalJson } from '../storage/json';
import type { StoragePort } from '../storage/port';
import type { Audience, StoredRecord } from '../storage/records';
import type { StorageTest, TestDatabase } from '../storage/suite';
import { accessRef, createCampaign, type Stamp } from './access';
import { commands } from './commands';
import { createGateway, type Response, type Session } from './gateway';

/**
 * The authorization tests (ADR 0004). Like the storage suite, they use no test framework, so
 * they run against every store: in Node, in each browser and in the desktop app.
 */
export const gatewayTests: StorageTest[] = [];

const CAMPAIGN = 'campaign';
const SECRET = 'the mayor is a vampire';
const DM: Audience = { kind: 'dm' };
const PARTY: Audience = { kind: 'party' };
const PUBLIC: Audience = { kind: 'public' };
const only = (...userIds: string[]): Audience => ({ kind: 'users', userIds });

const REFUSED: Response = { status: 'refused' };
const SAVED: Response = { status: 'saved' };
const REPEATED: Response = { status: 'already-saved' };

/** Everyone who may not write. `removed` was a member once, and `stranger` never was. */
const MAY_NOT_WRITE = ['ana', 'watcher', 'removed', 'stranger'];
const NO_ACCESS = ['removed', 'stranger'];

function test(name: string, body: (world: World) => Promise<void>): void {
  gatewayTests.push({
    name,
    run: async (open) => body(await World.create(await open(CAMPAIGN))),
  });
}

let counter = 0;
const next = () => (counter += 1);

function stamp(): Stamp {
  const seq = next();
  const at = '2026-12-25T00:00:00.000Z';
  return { changeId: `change-${String(seq)}`, replicaId: 'here', seq, at };
}

/** A campaign with a DM, two players, a spectator and a former player. */
class World {
  readonly reported: unknown[] = [];

  private constructor(
    readonly database: TestDatabase,
    readonly store: StoragePort,
  ) {}

  static async create(database: TestDatabase): Promise<World> {
    const world = new World(database, database.store);
    equal(await createCampaign(world.store, CAMPAIGN, 'dm', stamp()), 'created', 'setup');
    for (const [memberId, role] of [
      ['ana', 'player'],
      ['ben', 'player'],
      ['watcher', 'spectator'],
      ['removed', 'player'],
    ]) {
      await world.dm('set-access', { memberId, role, revisions: [] });
    }
    await world.setRole('removed', 'none');
    return world;
  }

  session(userId: string, store = this.store): Session {
    return createGateway({
      store,
      campaignId: CAMPAIGN,
      stamp,
      report: (error) => this.reported.push(error),
    }).openSession(userId);
  }

  command(userId: string, name: string, payload: unknown, commandId = newId()) {
    return this.session(userId).handle({ type: 'command', commandId, name, payload });
  }

  read(userId: string, name: string, payload: unknown) {
    return this.session(userId).handle({ type: 'read', name, payload });
  }

  /** A command by the DM that must be saved. */
  async dm(name: string, payload: unknown): Promise<void> {
    equal(await this.command('dm', name, payload), SAVED, name);
  }

  /** Every answer that one person can get about the campaign without writing. */
  async everythingFor(userId: string, ids: string[]): Promise<Response[]> {
    return [
      await this.read(userId, 'list', {}),
      await this.read(userId, 'list', { type: 'entry' }),
      await this.read(userId, 'records', { ids }),
      ...(await Promise.all(
        ids.map((recordId) => this.read(userId, 'history', { recordId })),
      )),
    ];
  }

  async setRole(memberId: string, role: string): Promise<void> {
    const revisions = [await this.revision(memberId, 'access')];
    await this.dm('set-access', { memberId, role, revisions });
  }

  async create(
    recordId: string,
    sections: Record<string, [Audience, unknown]>,
    { type = 'entry', status = 'published' } = {},
  ): Promise<void> {
    const list = Object.entries(sections).map(([key, [audience, data]]) => ({
      key,
      audience,
      data,
    }));
    await this.dm('create-record', { recordId, type, status, sections: list });
  }

  async save(recordId: string, key: string, audience: Audience, data: unknown) {
    const revisions = await this.revisions(recordId, key);
    await this.dm('save-section', { recordId, key, revisions, audience, data });
  }

  async stored(recordId: string): Promise<StoredRecord> {
    const [record] = await this.store.get([recordId]);
    if (!record) throw new Error(`${recordId} is missing`);
    return record;
  }

  /** The current revision of a section, or of the record itself. */
  async revision(recordId: string, key?: string): Promise<string> {
    const [revision] = await this.revisions(recordId, key);
    if (revision === undefined) throw new Error(`${recordId} has no ${String(key)}`);
    return revision;
  }

  private async revisions(recordId: string, key?: string): Promise<string[]> {
    const { header, parts } = await this.stored(recordId);
    const target = key === undefined ? header : parts.find((part) => part.key === key);
    return target ? [target.revision] : [];
  }

  async covers(recordId: string) {
    const { parts } = await this.stored(recordId);
    return parts.map(({ key, revision }) => ({ key, revision }));
  }

  /** What the store holds beyond what the gateway accepts, such as a newer app's data. */
  async plant(ops: Operation[]): Promise<ChangeSet> {
    const change = { ...stamp(), commandId: newId(), actorId: 'dm', checks: [], ops };
    equal(await this.store.commit(change), { status: 'saved' }, 'a planted change');
    return change;
  }

  /** An edit made offline on another device, so that this one gets a second version. */
  async diverge(op: Operation): Promise<void> {
    const change = {
      ...stamp(),
      commandId: newId(),
      actorId: 'dm',
      checks: [],
      ops: [op],
    };
    equal(await this.store.receive(change), { status: 'saved' }, 'an offline edit');
  }

  async changesNothing(action: () => Promise<void>): Promise<void> {
    const before = await this.database.raw();
    await action();
    equal(await this.database.raw(), before, 'the stored data');
  }

  /** Whether one person sees a section. Also checks that both ways to read agree. */
  async sees(userId: string, recordId: string, key: string): Promise<boolean> {
    const answers = await Promise.all([
      this.read(userId, 'records', { ids: [recordId] }),
      this.read(userId, 'list', {}),
    ]);
    const [one, other] = answers.map((answer) => {
      if (!('view' in answer) || answer.view !== 'player') return false;
      const record = answer.records.find(({ id }) => id === recordId);
      return record?.sections.some((section) => section.key === key) ?? false;
    });
    equal(one, other, `${userId} reading ${recordId} in both ways`);
    return one ?? false;
  }
}

const newId = () => `id-${String(next())}`;

function putPart(
  recordId: string,
  key: string,
  parents: string[],
  audience: Audience,
  data: unknown,
): Operation {
  const target = { kind: 'part' as const, recordId, key };
  return { target, parents, action: 'put', value: { audience, data } };
}

function putHeader(recordId: string, parents: string[], fields = {}): Operation {
  const target = { kind: 'header' as const, recordId };
  const value = {
    campaignId: CAMPAIGN,
    type: 'entry',
    schemaVersion: 1,
    status: 'published' as const,
    createdBy: 'dm',
    ...fields,
  };
  return { target, parents, action: 'put', value };
}

function equal(actual: unknown, expected: unknown, what: string): void {
  const [a, b] = [canonicalJson(actual), canonicalJson(expected)];
  if (a !== b) throw new Error(`${what}: expected ${b} but got ${a}`);
}

/** The same store with some methods replaced, to act at an exact moment. */
function altered(store: StoragePort, changes: Partial<StoragePort>): StoragePort {
  return {
    get: (ids) => store.get(ids),
    query: (query) => store.query(query),
    history: (recordId) => store.history(recordId),
    commit: (change) => store.commit(change),
    receive: (change) => store.receive(change),
    subscribe: (scope, listener) => store.subscribe(scope, listener),
    ...changes,
  };
}

/**
 * A valid payload for every command, about the record `town` or the member `ben`. A command
 * without one fails the tests, so nobody can add a command without testing who may use it.
 */
async function payloads(world: World): Promise<Record<string, unknown>> {
  const recordId = 'town';
  const header = [await world.revision(recordId)];
  const body = [await world.revision(recordId, 'body')];
  const covers = await world.covers(recordId);
  const section = { recordId, key: 'body', revisions: body };
  return {
    'create-record': { recordId: newId(), type: 'entry', status: 'draft', sections: [] },
    'save-section': { ...section, audience: PUBLIC, data: 'changed' },
    'set-record-status': { recordId, revisions: header, status: 'draft' },
    'delete-section': section,
    'delete-record': { recordId, revisions: header, covers },
    'erase-section': section,
    'erase-record': { recordId, revisions: header, covers },
    'set-access': {
      memberId: 'ben',
      revisions: [await world.revision('ben', 'access')],
      role: 'dm',
    },
  };
}

const createTown = (world: World) =>
  world.create('town', { name: [PUBLIC, 'Duskwall'], body: [DM, SECRET] });

// --- What is allowed ----------------------------------------------------------------------

test('the DM can use every command and read everything', async (world) => {
  await createTown(world);
  const order = Object.keys(await payloads(world)).filter(
    (name) => name !== 'erase-record',
  );
  for (const name of [...order, 'erase-record']) {
    // Each command leaves the town in a state that the next one accepts.
    const { [name]: payload } = await payloads(world);
    await world.dm(name, payload);
    if (name === 'delete-record') {
      const revisions = [await world.revision('town')];
      await world.dm('set-record-status', {
        recordId: 'town',
        revisions,
        status: 'published',
      });
      equal(await world.sees('ana', 'town', 'name'), true, 'the restored record');
    }
  }
  const answer = await world.read('dm', 'records', { ids: ['dm'] });
  equal('view' in answer && answer.view, 'dm', 'the view');
  const history = await world.read('dm', 'history', { recordId: 'town' });
  equal('history' in history && history.history.length, 8, 'changes to the town');
  equal(JSON.stringify(history).includes(SECRET), false, 'the erased content');
});

test('each role sees exactly the sections shared with it', async (world) => {
  await world.create('town', {
    dm: [DM, SECRET],
    party: [PARTY, 'for players'],
    public: [PUBLIC, 'for everyone'],
    ana: [only('ana'), 'for Ana'],
    both: [only('ben', 'watcher'), 'for Ben and the spectator'],
  });
  const expected: Record<string, string[]> = {
    ana: ['ana', 'party', 'public'],
    ben: ['both', 'party', 'public'],
    watcher: ['both', 'public'],
  };
  for (const [userId, keys] of Object.entries(expected)) {
    const answer = await world.read(userId, 'records', { ids: ['town'] });
    const [record] =
      'records' in answer && answer.view === 'player' ? answer.records : [];
    equal(
      record?.sections.map(({ key }) => key),
      keys,
      `sections for ${userId}`,
    );
    equal(Object.keys(record ?? {}).sort(), ['id', 'sections', 'type'], 'fields');
  }
});

test('a new or edited section is shared only when someone says so', async (world) => {
  const sections = [{ key: 'body', data: SECRET }];
  const fields = { recordId: 'town', type: 'entry', status: 'published', sections };
  await world.dm('create-record', fields);
  await world.dm('save-section', { recordId: 'town', key: 'b', revisions: [], data: 1 });
  equal(await world.sees('ana', 'town', 'body'), false, 'a new record');
  equal(await world.sees('ana', 'town', 'b'), false, 'a new section');
  const revisions = [await world.revision('town', 'body')];
  const edit = { recordId: 'town', key: 'body', revisions, data: 'edited' };
  const answer = await world.command('dm', 'save-section', edit);
  equal(answer.status, 'invalid', 'an edit that leaves out the audience');
});

// --- What is refused ----------------------------------------------------------------------

test('nobody but the DM can use any command', async (world) => {
  await createTown(world);
  const valid = await payloads(world);
  equal(Object.keys(valid).sort(), Object.keys(commands).sort(), 'tested commands');
  await world.changesNothing(async () => {
    for (const userId of MAY_NOT_WRITE) {
      for (const [name, payload] of Object.entries(valid)) {
        const missing = { ...(payload as object), recordId: 'nowhere' };
        const answers = [await world.command(userId, name, payload)];
        if (name !== 'set-access')
          answers.push(await world.command(userId, name, missing));
        for (const answer of answers) equal(answer, REFUSED, `${userId}: ${name}`);
      }
    }
  });
});

test('people without access cannot read anything', async (world) => {
  await createTown(world);
  for (const userId of [...NO_ACCESS, '', 'town', CAMPAIGN]) {
    for (const answer of await world.everythingFor(userId, ['town', 'nowhere'])) {
      equal(answer, REFUSED, `an answer to "${userId}"`);
    }
  }
});

test('players and spectators cannot read history or versions', async (world) => {
  await createTown(world);
  await world.save('town', 'name', PUBLIC, 'Doskvol');
  for (const userId of ['ana', 'watcher']) {
    for (const recordId of ['town', 'nowhere', userId]) {
      const answer = await world.read(userId, 'history', { recordId });
      equal(answer, REFUSED, `${userId} reading the history of ${recordId}`);
    }
    const text = JSON.stringify(await world.everythingFor(userId, ['town']));
    for (const hidden of [SECRET, 'Duskwall', 'change-', 'dm', 'body', '2026']) {
      equal(text.includes(hidden), false, `"${hidden}" in what ${userId} receives`);
    }
  }
});

test('a request cannot claim an identity, a role or a permission', async (world) => {
  await createTown(world);
  const valid = await payloads(world);
  const claims = [
    'userId',
    'actorId',
    'role',
    'viewer',
    'createdBy',
    'checks',
    'audiences',
  ];
  await world.changesNothing(async () => {
    for (const claim of claims) {
      for (const [name, payload] of Object.entries(valid)) {
        const request = { type: 'command', commandId: newId(), name, payload };
        const forged = [
          { ...request, [claim]: 'dm' },
          { ...request, payload: { ...(payload as object), [claim]: 'dm' } },
        ];
        for (const item of name === 'set-access' && claim === 'role' ? [] : forged) {
          const { status } = await world.session('ana').handle(item);
          equal(status, 'invalid', `${name} claiming ${claim}`);
        }
      }
      const reading = { type: 'read', name: 'list', payload: {}, [claim]: 'dm' };
      const { status } = await world.session('ana').handle(reading);
      equal(status, 'invalid', `a read claiming ${claim}`);
    }
  });
});

test('malformed requests are refused without touching the store', async (world) => {
  const untouchable = new Proxy(world.store, {
    get: () => {
      throw new Error('the store was used');
    },
  });
  const cyclic: Record<string, unknown> = { type: 'read' };
  cyclic['payload'] = cyclic;
  const command = { type: 'command', commandId: 'x', payload: {} };
  const section = { key: 'body', data: SECRET };
  const record = { recordId: 'new', type: 'entry', status: 'published', sections: [] };
  const create = (fields: object) => ({
    ...command,
    name: 'create-record',
    payload: { ...record, ...fields },
  });
  const requests = [
    undefined,
    null,
    'list',
    [],
    {},
    cyclic,
    { type: 'subscribe', name: 'list', payload: {} },
    { type: 'read', name: 'everything', payload: {} },
    { type: 'read', name: 'records', payload: { ids: 'town' } },
    { type: 'read', name: 'list', payload: () => undefined },
    { ...command, name: 'commit' },
    { ...command, name: 'constructor' },
    { ...command, name: '__proto__' },
    { ...command, name: 'toString' },
    { ...command, name: 'delete-record', commandId: '' },
    ...Object.keys(commands).map((name) => ({ ...command, name })),
    ...['member', 'campaign', 'curse'].map((type) => create({ type })),
    create({ sections: [section, section] }),
    create({ status: 'secret' }),
    create({ sections: [{ ...section, audience: { kind: 'everyone' } }] }),
  ];
  for (const [index, request] of requests.entries()) {
    const { status } = await world.session('dm', untouchable).handle(request);
    equal(status, 'invalid', `request ${String(index)}`);
  }
  equal(world.reported, [], 'reported errors');
});

test('changing a request after sending it has no effect', async (world) => {
  await createTown(world);
  const payload = { ids: ['town'] };
  const request = { type: 'read', name: 'history', payload: { recordId: 'town' } };
  const refused = world.session('ana').handle(request);
  request.name = 'records';
  Object.assign(request, { payload });
  equal(await refused, REFUSED, 'the first request');

  const data = { text: 'as sent' };
  const edit = { recordId: 'town', key: 'new', revisions: [], audience: PUBLIC, data };
  const saved = world.command('dm', 'save-section', edit);
  data.text = 'changed';
  edit.recordId = 'nowhere';
  equal(await saved, SAVED, 'the command');
  const text = JSON.stringify(await world.stored('town'));
  equal(text.includes('as sent') && !text.includes('changed'), true, 'what was saved');
});

// --- Hidden and missing look the same -----------------------------------------------------

test('a hidden record looks exactly like a missing one', async (world) => {
  const shared: [Audience, unknown] = [PUBLIC, SECRET];
  await world.create('secret', { body: [DM, SECRET] });
  await world.create('empty', {});
  await world.create('draft', { body: shared }, { status: 'draft' });
  for (const recordId of ['deleted', 'erased']) {
    await world.create(recordId, { body: shared });
    await world.dm(recordId === 'erased' ? 'erase-record' : 'delete-record', {
      recordId,
      revisions: [await world.revision(recordId)],
      covers: await world.covers(recordId),
    });
  }
  await world.create('no section', { body: shared });
  await world.dm('delete-section', {
    recordId: 'no section',
    key: 'body',
    revisions: [await world.revision('no section', 'body')],
  });
  await world.plant([
    putHeader('new type', [], { type: 'curse' }),
    putPart('new type', 'body', [], PUBLIC, SECRET),
  ]);
  await world.plant([
    putHeader('new version', [], { schemaVersion: 2 }),
    putPart('new version', 'body', [], PUBLIC, SECRET),
  ]);

  const hidden = ['secret', 'empty', 'draft', 'deleted', 'erased'];
  hidden.push('no section', 'new type', 'new version', CAMPAIGN, 'dm', 'ana');
  for (const userId of ['ana', 'watcher']) {
    const missing = await world.read(userId, 'records', { ids: ['nowhere'] });
    for (const id of hidden) {
      const answer = await world.read(userId, 'records', { ids: [id] });
      equal(answer, missing, `${userId} reading "${id}"`);
    }
    for (const payload of [{}, { type: 'curse' }, { type: 'member' }]) {
      equal(await world.read(userId, 'list', payload), missing, 'a list');
    }
  }
});

test('secrets change nothing that players and spectators receive', async (world) => {
  const ids = ['town', 'npc', 'map', 'nowhere'];
  const everyone = ['ana', 'ben', 'watcher'];
  const answers = async () =>
    JSON.stringify(await Promise.all(everyone.map((id) => world.everythingFor(id, ids))));

  await world.create('town', { name: [PUBLIC, 'Duskwall'], rumor: [PARTY, 'a rumor'] });
  await world.create('map', { name: [PARTY, 'the harbor'] }, { type: 'map' });
  const before = await answers();

  await world.create('npc', { name: [DM, SECRET] });
  await world.create('a first', { name: [PUBLIC, SECRET] }, { status: 'draft' });
  await world.save('town', 'a hidden section', DM, SECRET);
  // Shared and hidden again, with the same visible text at the end.
  await world.save('town', 'name', DM, SECRET);
  await world.save('town', 'name', PUBLIC, 'Duskwall');
  await world.diverge(putPart('npc', 'name', [], PUBLIC, SECRET));
  await world.dm('set-access', { memberId: 'new', role: 'player', revisions: [] });
  equal(await answers(), before, 'what they receive');
});

test('a conflict is hidden unless every version may be seen', async (world) => {
  await world.create('town', { body: [PUBLIC, 'old'], other: [PUBLIC, 'other'] });
  const first = await world.revision('town', 'body');
  await world.save('town', 'body', PUBLIC, 'shared');
  equal(await world.sees('ana', 'town', 'body'), true, 'before the conflict');

  await world.diverge(putPart('town', 'body', [first], DM, SECRET));
  equal(await world.sees('ana', 'town', 'body'), false, 'one version is DM only');
  equal(await world.sees('ana', 'town', 'other'), true, 'another section');

  const { conflicts } = await world.stored('town');
  const current = [
    await world.revision('town', 'body'),
    ...conflicts.map(({ changeId }) => changeId),
  ];
  const section = { recordId: 'town', key: 'body', audience: PARTY, data: 'agreed' };
  const partial = await world.command('dm', 'save-section', {
    ...section,
    revisions: current.slice(0, 1),
  });
  equal(partial.status, 'conflict', 'a resolution that misses a version');
  await world.dm('save-section', { ...section, revisions: current });
  equal(await world.sees('ana', 'town', 'body'), true, 'the resolution');
  equal(await world.sees('watcher', 'town', 'body'), false, 'for the spectator');

  const agreed = await world.revision('town', 'body');
  await world.save('town', 'body', PARTY, 'one');
  await world.diverge(putPart('town', 'body', [agreed], PUBLIC, 'two'));
  equal(await world.sees('ana', 'town', 'body'), true, 'both versions may be seen');
  equal(await world.sees('watcher', 'town', 'body'), false, 'only one may be seen');

  const header = await world.revision('town');
  await world.dm('set-record-status', {
    recordId: 'town',
    revisions: [header],
    status: 'published',
  });
  await world.diverge(putHeader('town', [header], { status: 'draft' }));
  equal(await world.sees('ana', 'town', 'other'), false, 'the record is a draft in one');
});

// --- Retries ------------------------------------------------------------------------------

test('a retry is authorized again, and carries no content', async (world) => {
  await world.setRole('ben', 'dm');
  const sections = [{ key: 'body', data: SECRET }];
  const payload = { recordId: 'town', type: 'entry', status: 'published', sections };
  const retry = () => world.command('ben', 'create-record', payload, 'mine');
  equal(await retry(), SAVED, 'the command');
  equal(await retry(), REPEATED, 'a retry');

  for (const role of ['player', 'spectator', 'none']) {
    await world.setRole('ben', role);
    await world.changesNothing(async () => {
      equal(await retry(), REFUSED, `a retry as ${role}`);
      const unused = await world.command('ben', 'create-record', payload, 'unused');
      equal(unused, REFUSED, `a command never sent before, as ${role}`);
    });
    const text = JSON.stringify(await world.everythingFor('ben', ['town']));
    equal(text.includes(SECRET), false, `the content is readable as ${role}`);
  }
  await world.setRole('ben', 'dm');
  equal(await retry(), REPEATED, 'a retry with access again');
});

test('reused and erased command IDs give the same answer', async (world) => {
  await createTown(world);
  const save = (
    key: string,
    data: string,
    commandId: string,
    revisions: string[] = [],
  ) => {
    const payload = { recordId: 'town', key, revisions, audience: PUBLIC, data };
    return world.command('dm', 'save-section', payload, commandId);
  };
  equal(await save('kept', 'text', 'reused'), SAVED, 'a command');
  equal(await save('gone', SECRET, 'erased'), SAVED, 'a command to erase');
  await world.dm('erase-section', {
    recordId: 'town',
    key: 'gone',
    revisions: [await world.revision('town', 'gone')],
  });
  await world.changesNothing(async () => {
    const answers = {
      'erased, original content': await save('gone', SECRET, 'erased'),
      'erased, other content': await save('gone', 'other', 'erased'),
      'erased, another section': await save('new', 'other', 'erased'),
      'reused, other content': await save('kept', 'other', 'reused'),
      'reused, another section': await save('new', 'other', 'reused'),
      'reused, stale revision': await save('kept', 'x', 'reused', ['nothing']),
      'erased, stale revision': await save('gone', 'x', 'erased', ['nothing']),
    };
    for (const [what, answer] of Object.entries(answers)) equal(answer, REFUSED, what);
  });
  equal(world.reported, [], 'reported errors');

  // Another person's use of an ID can't be noticed.
  await world.setRole('ben', 'dm');
  for (const commandId of ['reused', 'erased']) {
    const payload = { recordId: 'town', key: commandId, revisions: [], data: 'x' };
    const answer = await world.command('ben', 'save-section', payload, commandId);
    equal(answer, SAVED, `another person using "${commandId}"`);
  }
});

// --- Access itself ------------------------------------------------------------------------

test('losing access takes effect at once in an open session', async (world) => {
  await createTown(world);
  const session = world.session('ana');
  const request = { type: 'read', name: 'records', payload: { ids: ['town'] } };
  equal((await session.handle(request)).status, 'ok', 'before');
  await world.setRole('ana', 'none');
  equal(await session.handle(request), REFUSED, 'after');
});

test('access lost during a request is not used', async (world) => {
  await createTown(world);
  await world.setRole('ben', 'dm');
  const valid = await payloads(world);
  delete valid['set-access'];
  for (const [name, payload] of Object.entries(valid)) {
    let before = '';
    const store = altered(world.store, {
      commit: async (change) => {
        if (before === '') {
          await world.setRole('ben', 'player');
          before = await world.database.raw();
        }
        return world.store.commit(change);
      },
    });
    const request = { type: 'command', commandId: newId(), name, payload };
    equal(await world.session('ben', store).handle(request), REFUSED, name);
    equal(await world.database.raw(), before, `the stored data after ${name}`);
    await world.setRole('ben', 'dm');
  }
  const sent = {
    type: 'command',
    commandId: 'sent before',
    name: 'save-section',
    payload: { recordId: 'town', key: 'note', revisions: [], data: SECRET },
  };
  equal(await world.session('ben').handle(sent), SAVED, 'a command to retry');
  const losing = altered(world.store, {
    commit: async (change) => {
      await world.setRole('ben', 'player');
      return world.store.commit(change);
    },
  });
  equal(await world.session('ben', losing).handle(sent), REFUSED, 'a retry');
  await world.setRole('ben', 'dm');

  const store = altered(world.store, {
    history: async (recordId) => {
      const history = await world.store.history(recordId);
      await world.setRole('ben', 'player');
      return history;
    },
  });
  const request = { type: 'read', name: 'history', payload: { recordId: 'town' } };
  equal(await world.session('ben', store).handle(request), REFUSED, 'reading history');
});

test('an unrelated change to access does not refuse a command', async (world) => {
  await createTown(world);
  await world.setRole('ben', 'dm');
  const { 'save-section': payload } = await payloads(world);
  let changed = false;
  const store = altered(world.store, {
    commit: async (change) => {
      // Saved again with the same role, so there is a new revision to check against.
      if (!changed) await world.setRole('ben', 'dm');
      changed = true;
      return world.store.commit(change);
    },
  });
  const request = { type: 'command', commandId: newId(), name: 'save-section', payload };
  equal(await world.session('ben', store).handle(request), SAVED, 'the command');
});

test('unclear access means no access', async (world) => {
  await createTown(world);
  const role = (data: unknown, parents: string[]) =>
    putPart('ben', 'access', parents, DM, data);
  for (const data of [null, 'dm', { role: 'owner' }, { role: ['dm'] }, {}]) {
    await world.plant([role(data, [await world.revision('ben', 'access')])]);
    equal(await world.read('ben', 'list', {}), REFUSED, JSON.stringify(data));
  }
  // Two devices disagree, so neither role counts.
  const before = await world.revision('ben', 'access');
  await world.plant([role({ role: 'player' }, [before])]);
  equal((await world.read('ben', 'list', {})).status, 'ok', 'a clear role');
  await world.diverge(role({ role: 'dm' }, [before]));
  equal(await world.read('ben', 'list', {}), REFUSED, 'a conflict');

  const access = await world.revision('watcher', 'access');
  const target = accessRef('watcher');
  await world.plant([{ target, parents: [access], action: 'tombstone' }]);
  equal(await world.read('watcher', 'list', {}), REFUSED, 'a deleted role');

  // Nobody can use the gateway to do this to a member, but another device might.
  const member = await world.revision('ana');
  const fields = { type: 'member' };
  await world.plant([putHeader('ana', [member], { ...fields, status: 'draft' })]);
  equal(await world.read('ana', 'list', {}), REFUSED, 'a draft member');
  await world.plant([putHeader('ana', [await world.revision('ana')], fields)]);
  equal((await world.read('ana', 'list', {})).status, 'ok', 'a published member');
  await world.plant([
    {
      target: { kind: 'header', recordId: 'ana' },
      parents: [await world.revision('ana')],
      action: 'tombstone',
      covers: await world.covers('ana'),
    },
  ]);
  equal(await world.read('ana', 'list', {}), REFUSED, 'a deleted member');

  // An entry can hold any section, but only a member record gives access.
  await world.plant([
    putHeader('impostor', []),
    putPart('impostor', 'access', [], DM, { role: 'dm' }),
  ]);
  equal(await world.read('impostor', 'list', {}), REFUSED, 'an entry as a member');
});

test('only set-access changes access, and there is always a DM', async (world) => {
  await createTown(world);
  await world.changesNothing(async () => {
    for (const recordId of ['ben', 'dm', CAMPAIGN]) {
      const revisions = [await world.revision(recordId)];
      const covers = await world.covers(recordId);
      const whole = { recordId, revisions, covers };
      equal(await world.command('dm', 'delete-record', whole), REFUSED, recordId);
      equal(await world.command('dm', 'erase-record', whole), REFUSED, recordId);
      const status = { recordId, revisions, status: 'draft' };
      equal(await world.command('dm', 'set-record-status', status), REFUSED, recordId);
    }
    const revisions = [await world.revision('ben', 'access')];
    const section = { recordId: 'ben', key: 'access', revisions };
    const edited = { ...section, audience: DM, data: { role: 'dm' } };
    equal(await world.command('dm', 'save-section', edited), REFUSED, 'an edit');
    equal(await world.command('dm', 'delete-section', section), REFUSED, 'a deletion');
    equal(await world.command('dm', 'erase-section', section), REFUSED, 'an erasure');
    const own = [await world.revision('dm', 'access')];
    const leave = { memberId: 'dm', revisions: own, role: 'none' };
    equal(await world.command('dm', 'set-access', leave), REFUSED, 'the DM leaving');
    const town = { memberId: 'town', revisions: own, role: 'dm' };
    equal(await world.command('dm', 'set-access', town), REFUSED, 'a town as a member');
  });

  // Two DMs remove each other at the same time.
  await world.setRole('ben', 'dm');
  const remove = async (userId: string, memberId: string) => {
    const revisions = [await world.revision(memberId, 'access')];
    return world.command(userId, 'set-access', { memberId, revisions, role: 'none' });
  };
  const answers = await Promise.all([remove('dm', 'ben'), remove('ben', 'dm')]);
  equal(answers.map(({ status }) => status).sort(), ['refused', 'saved'], 'the answers');
});

test('a campaign gets its first DM only once', async (world) => {
  await world.changesNothing(async () => {
    for (const userId of ['stranger', 'ana', 'dm']) {
      const again = await createCampaign(world.store, CAMPAIGN, userId, stamp());
      equal(again, 'exists', `creating it again for ${userId}`);
    }
  });
  equal(await world.read('stranger', 'list', {}), REFUSED, 'the stranger');
});

// --- Failures -----------------------------------------------------------------------------

test('an interrupted command saves nothing and explains nothing', async (world) => {
  await createTown(world);
  const sections = ['a', 'b', 'c'].map((key) => ({ key, data: SECRET }));
  const payload = { recordId: 'npc', type: 'entry', status: 'published', sections };
  let failures = 0;
  for (let step = 1; ; step += 1) {
    const before = await world.database.raw();
    world.database.interruptBefore(step);
    const answer = await world.command('dm', 'create-record', payload, 'interrupted');
    if (answer.status === 'saved') break;
    equal(answer, { status: 'failed' }, `stopped before step ${String(step)}`);
    equal(await world.database.raw(), before, `the data after step ${String(step)}`);
    failures += 1;
    if (failures > 20) throw new Error('the command never succeeds');
  }
  equal(failures > 1, true, 'the command was interrupted');
  equal(world.reported.length, failures, 'reported errors');
});

test('an error in the store never reaches the caller', async (world) => {
  const broken = () => Promise.reject(new Error(SECRET));
  const store = altered(world.store, { get: broken, query: broken, history: broken });
  for (const userId of ['dm', 'ana', 'stranger']) {
    for (const [name, payload] of [
      ['records', { ids: ['town'] }],
      ['list', {}],
      ['history', { recordId: 'town' }],
    ] as const) {
      const answer = await world
        .session(userId, store)
        .handle({ type: 'read', name, payload });
      equal(answer, { status: 'failed' }, `${userId} reading ${name}`);
    }
  }
  equal(world.reported.length, 9, 'reported errors');
});

// --- Links and snapshot consistency (ADR 0004 & 0012) -------------------------------------

test('refuses malformed sable: links in create-record and save-section', async (world) => {
  await createTown(world);
  const validId = '3f2b8c1e-5d07-4b8e-9a51-0c6d2e7f1a34';
  const badValues = [
    `[Bad](sable:record/${validId.toUpperCase()})`,
    `[Bad](sable:record/${validId}%20)`,
    `[Bad](sable:record/${validId}/extra)`,
    `[Bad](sable:other/${validId})`,
    `[Bad](sable:record/not-a-uuid)`,
    { nested: { list: [`[](sable:record/${validId.toUpperCase()})`] } },
  ];
  await world.changesNothing(async () => {
    for (const [index, bad] of badValues.entries()) {
      const data = typeof bad === 'string' ? { markdown: bad } : bad;
      const created = await world.command('dm', 'create-record', {
        recordId: `bad-${String(index)}`,
        type: 'entry',
        status: 'published',
        sections: [{ key: 'body', audience: PARTY, data }],
      });
      equal(created.status, 'invalid', `create-record ${String(index)}`);

      const saved = await world.command('dm', 'save-section', {
        recordId: 'town',
        key: `bad-${String(index)}`,
        revisions: [],
        audience: PARTY,
        data,
      });
      equal(saved.status, 'invalid', `save-section ${String(index)}`);
    }
  });
});

test('filters internal links by viewer name visibility in records and list reads', async (world) => {
  const oakridge = '11111111-1111-4111-8111-111111111111';
  const hiddenName = '22222222-2222-4222-8222-222222222222';
  const dmOnly = '33333333-3333-4333-8333-333333333333';
  const draft = '44444444-4444-4444-8444-444444444444';
  const anaOnly = '55555555-5555-4555-8555-555555555555';
  const noteId = '66666666-6666-4666-8666-666666666666';
  const controlId = '77777777-7777-4777-8777-777777777777';

  await world.create(oakridge, { meta: [PARTY, { title: 'Oakridge' }] });
  // Target has a shared rumor section, but its name section is DM-only (ADR 0012).
  await world.create(hiddenName, {
    meta: [DM, { title: 'Vex the Traitor' }],
    rumor: [PARTY, { markdown: 'A shadowy figure lingers near the dock.' }],
  });
  await world.create(dmOnly, { meta: [DM, { title: 'Secret Vault' }] });
  await world.create(
    draft,
    { meta: [PARTY, { title: 'Draft Prophecy' }] },
    { status: 'draft' },
  );
  await world.create(anaOnly, { meta: [only('ana'), { title: 'Ana Contact' }] });

  const body = {
    markdown: [
      `Go to [](sable:record/${oakridge}).`,
      `Whisper to [](sable:record/${hiddenName}).`,
      `Beware [the traitor](sable:record/${hiddenName}).`,
      `Avoid [](sable:record/${dmOnly}) and [](sable:record/${draft}).`,
      `Meet [](sable:record/${anaOnly}).`,
      `\`\`\`\nsable:record/${dmOnly}\nsable:record/${hiddenName}\n\`\`\``,
    ].join('\n'),
    nested: [`[vault door](sable:record/${dmOnly})`, `[](sable:record/${draft})`],
  };
  await world.create(noteId, {
    meta: [PARTY, { title: 'Field Note' }],
    body: [PARTY, body],
  });

  // Control record omits every hidden link reference (empty links vanish identically).
  await world.create(controlId, {
    meta: [PARTY, { title: 'Control' }],
    body: [PARTY, { markdown: `See [](sable:record/${oakridge}).` }],
  });

  // DM receives every link untouched.
  const dmRes = await world.read('dm', 'records', { ids: [noteId] });
  if (dmRes.status !== 'ok' || dmRes.view !== 'dm' || !('records' in dmRes)) {
    throw new Error('DM read failed');
  }
  const dmJson = JSON.stringify(dmRes.records);
  for (const id of [oakridge, hiddenName, dmOnly, draft, anaOnly]) {
    equal(dmJson.includes(id), true, `DM keeps ${id}`);
  }

  for (const userId of ['ana', 'ben'] as const) {
    for (const [label, res] of [
      ['records', await world.read(userId, 'records', { ids: [noteId] })],
      ['list', await world.read(userId, 'list', { type: 'entry' })],
    ] as const) {
      if (res.status !== 'ok' || res.view !== 'player') {
        throw new Error(`${userId} ${label} failed`);
      }
      const note = res.records.find((r) => r.id === noteId);
      const section = note?.sections.find((s) => s.key === 'body');
      const serialized = JSON.stringify(section?.data);
      equal(serialized.includes(oakridge), true, `${userId} ${label} keeps oakridge`);
      equal(
        serialized.includes(anaOnly),
        userId === 'ana',
        `${userId} ${label} anaOnly visibility`,
      );
      for (const hidden of [hiddenName, dmOnly, draft]) {
        equal(serialized.includes(hidden), false, `${userId} ${label} hides ${hidden}`);
      }
      equal(
        serialized.includes('Vex the Traitor'),
        false,
        `${userId} ${label} hides name`,
      );
      equal(
        serialized.includes('the traitor'),
        true,
        `${userId} ${label} preserves custom label text`,
      );
      equal(
        serialized.includes('vault door'),
        true,
        `${userId} ${label} preserves nested custom label`,
      );
      equal(
        serialized.includes('Whisper to .'),
        true,
        `${userId} ${label} drops empty hidden link without placeholder`,
      );
    }
  }
});

test('re-checks access inside the consistent snapshot when reading linked records', async (world) => {
  const target = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const noteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await world.create(target, { meta: [PARTY, { title: 'Keep' }] });
  await world.create(noteId, {
    meta: [PARTY, { title: 'Directions' }],
    body: [PARTY, { markdown: `Head to [](sable:record/${target}).` }],
  });

  const store = altered(world.store, {
    query: async (q) => {
      await world.setRole('ben', 'none');
      return world.store.query(q);
    },
  });
  const res = await world
    .session('ben', store)
    .handle({ type: 'read', name: 'records', payload: { ids: [noteId] } });
  equal(res, REFUSED, 'revoked before consistent snapshot');
});

test('self-access returns only caller role, fails closed, and tracks live role changes', async (world) => {
  equal(
    await world.read('dm', 'self-access', {}),
    { status: 'ok', view: 'self', role: 'dm' },
    'dm',
  );
  equal(
    await world.read('ana', 'self-access', {}),
    { status: 'ok', view: 'self', role: 'player' },
    'ana',
  );
  equal(
    await world.read('watcher', 'self-access', {}),
    { status: 'ok', view: 'self', role: 'spectator' },
    'watcher',
  );
  equal(await world.read('removed', 'self-access', {}), REFUSED, 'removed');
  equal(await world.read('stranger', 'self-access', {}), REFUSED, 'stranger');

  // Client-supplied identity/role fields are rejected strictly as invalid.
  equal(
    (await world.read('ana', 'self-access', { userId: 'dm' })).status,
    'invalid',
    'reject userId field',
  );
  equal(
    (await world.read('ana', 'self-access', { role: 'dm' })).status,
    'invalid',
    'reject role field',
  );

  // Stale session reflects role changes immediately.
  const staleSession = world.session('ben');
  equal(
    await staleSession.handle({ type: 'read', name: 'self-access', payload: {} }),
    { status: 'ok', view: 'self', role: 'player' },
    'before change',
  );
  await world.setRole('ben', 'spectator');
  equal(
    await staleSession.handle({ type: 'read', name: 'self-access', payload: {} }),
    { status: 'ok', view: 'self', role: 'spectator' },
    'after demotion to spectator',
  );
  await world.setRole('ben', 'none');
  equal(
    await staleSession.handle({ type: 'read', name: 'self-access', payload: {} }),
    REFUSED,
    'after revocation',
  );
});
