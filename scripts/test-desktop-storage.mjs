// Runs the storage tests inside the real desktop app, and kills it partway through saving,
// permanent deletion and migration. Build it first:
//   npm run build:storage-test -w @sable/desktop
// Usage: node scripts/test-desktop-storage.mjs [path to the app]
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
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

const catalogStages = [
  'creating, marked',
  'creating, empty',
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

console.log(`${passes} passed, ${failures} failed.`);
process.exitCode = failures > 0 ? 1 : 0;
