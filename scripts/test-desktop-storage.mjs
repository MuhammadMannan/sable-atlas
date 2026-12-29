// Runs the storage tests inside the real desktop app, and kills it partway through saving,
// permanent deletion and migration. Build it first:
//   npm run build:storage-test -w @sable/desktop
// Usage: node scripts/test-desktop-storage.mjs [path to the app]
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as wait } from 'node:timers/promises';

const windows = process.platform === 'win32';
const app =
  process.argv[2] ??
  `apps/desktop/src-tauri/target/release/sable-atlas${windows ? '.exe' : ''}`;
const SECRET = 'the mayor is a vampire';
const CAMPAIGN = '00000000-0000-4000-8000-000000000000';
const SUITE_LIMIT = 180_000;
const LIMIT = 60_000;

let failures = 0;
let passes = 0;

async function check(name, action) {
  const folder = mkdtempSync(join(tmpdir(), 'sable-storage-test-'));
  try {
    await action(folder);
    passes += 1;
    console.log(`ok      ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAILED  ${name}\n        ${error.message}`);
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

function start(folder, mode, stopAt = '', reportName = 'report.json') {
  rmSync(join(folder, reportName), { force: true });
  const child = spawn(app, [], {
    env: {
      ...process.env,
      SABLE_TEST_DIR: folder,
      SABLE_TEST_MODE: mode,
      SABLE_TEST_STOP_AT: stopAt,
      SABLE_TEST_REPORT: reportName,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const ended = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', resolve);
  });
  return { child, ended };
}

/** Runs one mode to its end and returns its report. */
async function run(folder, mode, limit = LIMIT, reportName = 'report.json') {
  const { child, ended } = start(folder, mode, '', reportName);
  const timer = setTimeout(() => child.kill('SIGKILL'), limit);
  await ended;
  clearTimeout(timer);
  const path = join(folder, reportName);
  if (!existsSync(path)) throw new Error(`"${mode}" ended without a report`);
  const report = JSON.parse(readFileSync(path, 'utf8'));
  if (report.error) throw new Error(`"${mode}": ${report.error}`);
  return report;
}

/**
 * Runs a mode, kills the app once its log has enough lines, and returns the log. `during` can
 * do something else just before the kill.
 */
async function kill(folder, mode, lines, stopAt, during) {
  const { child, ended } = start(folder, mode, stopAt);
  const log = () => {
    const path = join(folder, 'log.txt');
    // A line without its end may still be on its way.
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').slice(0, -1) : [];
  };
  const deadline = Date.now() + LIMIT;
  while (log().length < lines && child.exitCode === null && Date.now() < deadline) {
    await wait(20);
  }
  const early = child.exitCode !== null;
  let failure;
  if (!early) await during?.().catch((error) => (failure = error));
  child.kill('SIGKILL');
  await ended;
  if (early || log().length < lines) throw new Error(`"${mode}" never got to the kill`);
  if (failure) throw failure;
  return log();
}

/** Stops a mode at one point, does something meanwhile, lets it go on and returns its report. */
async function pause(folder, mode, stopAt, during) {
  const { child, ended } = start(folder, mode, stopAt);
  const path = join(folder, 'log.txt');
  const deadline = Date.now() + LIMIT;
  const stopped = () =>
    existsSync(path) && readFileSync(path, 'utf8').includes(`stopped at ${stopAt}\n`);
  while (!stopped() && child.exitCode === null && Date.now() < deadline) await wait(20);
  try {
    if (!stopped()) throw new Error(`"${mode}" never got to ${stopAt}`);
    during();
    writeFileSync(join(folder, 'go-on'), '');
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
  const timer = setTimeout(() => child.kill('SIGKILL'), LIMIT);
  await ended;
  clearTimeout(timer);
  const report = join(folder, 'report.json');
  if (!existsSync(report)) throw new Error(`"${mode}" ended without a report`);
  return JSON.parse(readFileSync(report, 'utf8'));
}

/**
 * Stops one copy while it holds a lock and starts another. If that one stops too, both go on
 * together. Otherwise it must end while the first is still stopped. Returns both reports.
 */
async function race(folder, [one, oneAt], [other, otherAt]) {
  const copies = [];
  const begin = (mode, stopAt, reportName) => {
    const copy = start(folder, `race-${mode}`, stopAt, reportName);
    copies.push(copy);
    return { ...copy, stopAt, path: join(folder, reportName) };
  };
  const finish = async ({ child, ended, path }) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), LIMIT);
    await ended;
    clearTimeout(timer);
    const report = existsSync(path) && JSON.parse(readFileSync(path, 'utf8'));
    if (!report || report.error) throw new Error(report.error ?? 'there is no report');
    return report;
  };
  const stopped = async ({ child, stopAt }) => {
    const log = join(folder, 'log.txt');
    const deadline = Date.now() + LIMIT;
    const isStopped = () =>
      existsSync(log) && readFileSync(log, 'utf8').includes(`stopped at ${stopAt}\n`);
    while (!isStopped()) {
      if (child.exitCode !== null || Date.now() > deadline) {
        throw new Error(`it never got to ${stopAt}`);
      }
      await wait(20);
    }
  };
  try {
    const first = begin(one, oneAt, 'one.json');
    await stopped(first);
    const second = begin(other, otherAt, 'other.json');
    const early = otherAt ? await stopped(second) : await finish(second);
    writeFileSync(join(folder, 'go-on'), '');
    return [await finish(first), early ?? (await finish(second))];
  } finally {
    for (const { child } of copies) child.kill('SIGKILL');
    await Promise.all(copies.map(({ ended }) => ended));
  }
}

function filesWith(folder, text) {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(text));
}

function equal(actual, expected, what) {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== b) throw new Error(`${what}: expected ${b} but got ${a}`);
}

await check('the suite runs to its end', async (folder) => {
  const { results } = await run(folder, 'suite', SUITE_LIMIT);
  for (const { name, error } of results) {
    console.log(error ? `FAILED  ${name}\n        ${error}` : `ok      ${name}`);
    if (error) failures += 1;
    else passes += 1;
  }
  if (results.length === 0) throw new Error('no tests ran');
});

await check(
  'killed while saving: every edit reported as saved is kept',
  async (folder) => {
    const reported = await kill(folder, 'write', 20);
    const { ids, body } = await run(folder, 'after-write');
    equal(ids.slice(0, reported.length), reported, 'saved edits');
    equal(body, `edit ${ids.length - 1}`, 'the section');
  },
);

await check('killed before a deletion is saved: nothing is erased', async (folder) => {
  await kill(folder, 'erase', 1, 'erase-uncommitted');
  const { body, changes } = await run(folder, 'after-erase');
  equal({ body, changes }, { body: SECRET, changes: 2 }, 'the content');
});

const erasing = ['erase-saved', 'erase-wal-cleared', 'erase-files-removed'];
for (const point of [...erasing, 'erase-task-removed']) {
  await check(
    `killed at ${point}: the deletion finishes after a restart`,
    async (folder) => {
      await kill(folder, 'erase', 1, point);
      const campaign = join(folder, 'campaigns', CAMPAIGN);
      if (point === 'erase-saved' && filesWith(campaign, SECRET).length === 0) {
        throw new Error('there was nothing left to clean up, so this proves nothing');
      }
      const report = await run(folder, 'after-erase');
      equal(
        report,
        { body: null, changes: 3, left: false, cleanup: 'finished' },
        'after the restart',
      );
      equal(filesWith(campaign, SECRET), [], 'files with the content');
    },
  );
}

const migrating = ['backed-up', 'copied', 'applied', 'accepted', 'switched'];
for (const point of migrating.map((step) => `migration-${step}`)) {
  await check(
    `killed at ${point}: the campaign opens and is migrated`,
    async (folder) => {
      await kill(folder, 'migrate', 1, point);
      const report = await run(folder, 'after-migrate');
      equal(report, { body: 'second', next: 'saved' }, 'after the restart');
      const backup = join(folder, 'campaigns', CAMPAIGN, 'backups', 'before-layout-2.db');
      equal(existsSync(backup), true, 'the backup exists');
    },
  );
}

// --- The device database ------------------------------------------------------------------

/** Its numbered copies, and whether each has its completion marker. */
const copiesIn = (folder) =>
  readdirSync(join(folder, 'device'))
    .filter((name) => name.startsWith('device-'))
    .sort()
    .map((name) => [name, existsSync(join(folder, 'device', name, 'complete'))]);

await check(
  'three copies of the app starting together share one ID and no number',
  async (folder) => {
    const reports = await Promise.all(
      [1, 2, 3].map((copy) =>
        run(folder, 'device-together', LIMIT, `report-${copy}.json`),
      ),
    );
    equal(new Set(reports.map((report) => report.installationId)).size, 1, 'IDs');
    equal(reports.filter((report) => report.created).length, 1, 'copies that created it');
    const numbers = reports.flatMap((report) => report.numbers).sort((a, b) => a - b);
    const expected = Array.from({ length: 60 }, (_, index) => index + 1);
    equal(numbers, expected, 'the numbers');
    equal(copiesIn(folder), [['device-1', true]], 'databases');
  },
);

for (const point of ['folder', 'uncommitted', 'committed', 'verified', 'marked']) {
  await check(
    `killed at device-${point}: no unfinished database is used`,
    async (folder) => {
      // It holds the setup lock when it is killed, so this also shows that the lock is freed.
      await kill(folder, 'device', 1, `device-${point}`);
      const finished = point === 'marked';
      const first = await run(folder, 'device');
      equal([first.created, first.numbers], [!finished, [1]], 'after the restart');
      const copies = finished
        ? [['device-1', true]]
        : [
            ['device-1', false],
            ['device-2', true],
          ];
      equal(copiesIn(folder), copies, 'databases');
      const second = await run(folder, 'device');
      equal(second, { ...first, created: false, numbers: [2] }, 'the next start');
    },
  );
}

await check('killed while taking numbers: none is given out twice', async (folder) => {
  const taken = await kill(folder, 'device-numbers', 20);
  const { created, numbers } = await run(folder, 'device');
  equal(created, false, 'a new database');
  const last = Number(taken.at(-1));
  equal(taken.length, last, 'numbers before the kill');
  // One more may have been saved without being logged in time.
  equal([last + 1, last + 2].includes(numbers[0]), true, `${numbers[0]} after ${last}`);
});

// --- The campaign catalog -----------------------------------------------------------------

await check(
  'three copies of the app create each campaign once, and every entry ends up right',
  async (folder) => {
    const reports = await Promise.all(
      [1, 2, 3].map((copy) =>
        run(folder, 'catalog-together', LIMIT, `report-${copy}.json`),
      ),
    );
    const created = reports.flatMap((report) => report.created).sort((a, b) => a - b);
    equal(created, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 'created campaigns');
    await run(folder, 'after-catalog-together');
  },
);

// --- Opening a campaign -------------------------------------------------------------------

const campaignFolder = (folder) => join(folder, 'campaigns', CAMPAIGN);
/** What is left of a campaign: its files, or nothing if there is no folder. */
const campaignFiles = (folder) =>
  existsSync(campaignFolder(folder)) ? readdirSync(campaignFolder(folder)).sort() : null;
const updateLocks = (folder) => {
  const locks = join(folder, 'device', 'campaign-locks');
  return existsSync(locks) ? readdirSync(locks) : [];
};

await check('opening an unknown campaign leaves nothing', async (folder) => {
  equal(await run(folder, 'open-campaign'), { status: 'missing' }, 'the result');
  equal([campaignFiles(folder), updateLocks(folder)], [null, []], 'files');
  await kill(folder, 'open-campaign', 1, 'open-looking');
  equal([campaignFiles(folder), updateLocks(folder)], [null, []], 'after a kill');
});

const disappearances = {
  folder: (folder) => {
    rmSync(campaignFolder(folder), { recursive: true });
    return null;
  },
  database: (folder) => {
    rmSync(join(campaignFolder(folder), 'campaign.db'));
    return campaignFiles(folder);
  },
};
for (const [what, remove] of Object.entries(disappearances)) {
  await check(
    `a ${what} that disappears during opening isn't made again`,
    async (folder) => {
      await run(folder, 'prepare-campaign');
      const { entries } = await run(folder, 'list-campaigns');
      equal(entries.length, 1, 'entries');
      // Creating it took the update lock. No opening may bring its file back.
      rmSync(join(folder, 'device', 'campaign-locks'), { recursive: true });
      let left;
      const report = await pause(folder, 'open-campaign', 'open-found', () => {
        left = remove(folder);
      });
      equal(report, { status: 'missing' }, 'the result');
      equal([campaignFiles(folder), updateLocks(folder)], [left, []], 'files');
      equal((await run(folder, 'list-campaigns')).entries, entries, 'the list');
    },
  );
}

await check('only one of two copies of the app can open a campaign', async (folder) => {
  await run(folder, 'prepare-campaign');
  await kill(folder, 'hold-campaign', 1, '', async () => {
    const other = await run(folder, 'open-campaign', LIMIT, 'other.json');
    equal(other, { status: 'in-use' }, 'the other copy');
  });
  equal(await run(folder, 'open-campaign'), { status: 'open' }, 'afterwards');
});

// Every lock order that two copies of the app can meet in. If each waited for what the other
// holds, the one that waits for the update lock would end as `busy`, so the exact results show
// that this never happens.
const held = 'campaign-held';
const both = 'both-held';
const races = [
  // [what exists first, one copy and where it stops, another copy, the results, the name]
  ['a campaign', 'open', held, 'repair', 'update-held', ['open', 'in-use'], 'Here'],
  ['a campaign', 'rename', held, 'repair', 'update-held', ['done', 'in-use'], 'Renamed'],
  ['nothing', 'create', held, 'repair', 'update-held', ['created', 'in-use'], 'Created'],
  ['a campaign', 'open', held, 'create', '', ['open', 'exists'], 'Here'],
  ['a campaign', 'open', both, 'rename', '', ['open', 'in-use'], 'Here'],
  ['a campaign', 'open', both, 'repair', '', ['open', 'busy'], 'Here'],
  ['a campaign', 'rename', both, 'open', '', ['done', 'in-use'], 'Renamed'],
  ['nothing', 'create', held, 'open', '', ['created', 'in-use'], 'Created'],
  ['nothing', 'create', both, 'open', '', ['created', 'in-use'], 'Created'],
  ['nothing', 'create', held, 'create', '', ['created', 'in-use'], 'Created'],
  ['nothing', 'create', both, 'create', '', ['created', 'exists'], 'Created'],
  ['nothing', 'create', both, 'repair', '', ['created', 'busy'], 'Created'],
];
for (const [first, one, oneAt, other, otherAt, results, name] of races) {
  const where = otherAt ? ` at ${otherAt}` : '';
  await check(
    `two copies, with ${first}: ${one} at ${oneAt}, ${other}${where}`,
    async (folder) => {
      if (first === 'a campaign') await run(folder, 'prepare-campaign');
      const reports = await race(folder, [one, oneAt], [other, otherAt]);
      equal(
        reports.map(({ status }) => status),
        results,
        'the results',
      );
      equal(await run(folder, 'expect-listed'), { status: 'open', name }, 'afterwards');
    },
  );
}

const catalogStages = [
  'creating, made',
  'creating, marked',
  'creating, saved',
  'renaming, marked',
  'renaming, saved',
  'rebuilding, marked',
  'rebuilding, one done',
];
for (const stage of catalogStages) {
  await check(
    `killed while ${stage}: others wait, and a repair corrects it`,
    async (folder) => {
      await kill(folder, `catalog ${stage}`, 1, '', () =>
        run(folder, `catalog-locked ${stage}`, LIMIT, 'locked.json'),
      );
      await run(folder, `after-catalog ${stage}`);
    },
  );
}

// --- Recovering a damaged device database --------------------------------------------------

/** Every file of the damaged database, except what SQLite rebuilds just by reading it. */
const damagedFiles = (folder) => {
  const damaged = join(folder, 'device', 'device-1');
  return readdirSync(damaged)
    .sort()
    .map((name) => [name, readFileSync(join(damaged, name)).toString('base64')])
    .filter(
      ([name, content]) => !name.endsWith('-shm') && !(name.endsWith('-wal') && !content),
    );
};

const recovered = (number) => [
  ['device-1', true],
  ...Array.from({ length: number - 2 }, (_, index) => [`device-${index + 2}`, false]),
  [`device-${number}`, true],
];

await check(
  'recovery keeps the damaged database and makes a new one current',
  async (folder) => {
    const { id: previous } = await run(folder, 'damage');
    const before = damagedFiles(folder);
    const { id } = await run(folder, 'recover');
    equal(id === previous, false, 'the old ID was used again');
    equal(await run(folder, 'after-recovery'), { id }, 'the next start');
    equal(damagedFiles(folder), before, 'the damaged files');
    equal(copiesIn(folder), recovered(2), 'databases');
  },
);

const whileRecovering = { using: 'busy', recovering: 'busy' };
const recovering = [
  ...['recovery-folder', 'recovery-copied', 'recovery-read'],
  'campaigns',
  ...['device-uncommitted', 'device-committed', 'device-verified', 'device-marked'],
];
for (const point of recovering) {
  await check(
    `killed while recovering, at ${point}: nothing is lost, and it can be repeated`,
    async (folder) => {
      const { id: previous } = await run(folder, 'damage');
      const before = damagedFiles(folder);
      const [mode, stopAt] =
        point === 'campaigns' ? ['recover-until-campaigns', ''] : ['recover', point];
      // `damage` logs nothing, so the first line is the stop.
      await kill(folder, mode, 1, stopAt, async () => {
        if (point !== 'campaigns' && point !== 'device-verified') return;
        const other = await run(folder, 'use-and-recover', LIMIT, 'other.json');
        equal(other, whileRecovering, 'another copy of the app meanwhile');
      });
      equal(damagedFiles(folder), before, 'the damaged files after the kill');
      if (point === 'device-marked') {
        equal(copiesIn(folder), recovered(2), 'databases');
      } else {
        await run(folder, 'expect-damaged');
        await run(folder, 'recover');
        equal(copiesIn(folder), recovered(3), 'databases');
      }
      const { id } = await run(folder, 'after-recovery');
      equal(id === previous, false, 'the old ID was used again');
      equal(damagedFiles(folder), before, 'the damaged files in the end');
    },
  );
}

await check('recovery never runs while another copy has it open', async (folder) => {
  await kill(folder, 'hold-device', 1, '', async () => {
    const other = await run(folder, 'use-and-recover', LIMIT, 'other.json');
    equal(other, { using: 'open', recovering: 'in-use' }, 'meanwhile');
  });
  equal(copiesIn(folder), [['device-1', true]], 'databases');
  const { status } = await run(folder, 'recover-any');
  equal(status, 'not-damaged', 'afterwards');
});

await check('three copies recovering together do it once', async (folder) => {
  await run(folder, 'damage');
  const reports = await Promise.all(
    [1, 2, 3].map((copy) =>
      run(folder, 'recover-together', LIMIT, `report-${copy}.json`),
    ),
  );
  const statuses = reports.map(({ status }) => status).sort();
  equal(statuses, ['not-damaged', 'not-damaged', 'recovered'], 'results');
  equal(copiesIn(folder), recovered(2), 'databases');
  await run(folder, 'after-recovery');
});

await check('an abandoned recovery ends when the page starts again', async (folder) => {
  await run(folder, 'damage');
  const { id } = await run(folder, 'recover-abandoned');
  equal(await run(folder, 'after-recovery'), { id }, 'the next start');
});

await check(
  'an unreadable file is kept, and everything lost is reported',
  async (folder) => {
    await run(folder, 'damage');
    const path = join(folder, 'device', 'device-1', 'device.db');
    writeFileSync(path, 'not a database'.repeat(1000));
    const before = damagedFiles(folder);
    const { status, report } = await run(folder, 'recover-any');
    equal(status, 'recovered', 'the result');
    const nothing = { kept: 0, unreadable: 0, complete: false };
    const { catalog, notes, archived, campaigns } = report;
    equal([catalog, notes, archived], [nothing, nothing, nothing], 'the tables');
    equal(
      campaigns.map((campaign) => campaign.status),
      ['found', 'found'],
      'the campaigns',
    );
    equal(damagedFiles(folder), before, 'the damaged files');
    equal((await run(folder, 'device')).created, false, 'the next start');
  },
);

console.log(`${passes} passed, ${failures} failed.`);
process.exitCode = failures > 0 ? 1 : 0;
