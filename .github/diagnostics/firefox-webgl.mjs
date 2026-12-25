// Temporary diagnosis, never merged. Every launch is recorded once. Nothing is retried.
/* global console, process */
import { execSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { existsSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { firefox } from '@playwright/test';

const [mode, countText = '12'] = process.argv.slice(2);
const count = Number(countText);
const out = 'diagnosis';
mkdirSync(out, { recursive: true });
let launches = 0;
let failures = 0;

function pressure(kind) {
  const file = `/proc/pressure/${kind}`;
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n')[0] : null;
}

// Makes the next launch read its files from disk, as on a new machine.
function dropCaches() {
  if (!process.env.CI) return;
  execSync(
    'rm -rf ~/.cache/mesa_shader_cache*; sync; echo 3 | sudo tee /proc/sys/vm/drop_caches',
  );
}

function launch(phase, iteration, slot) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['.github/diagnostics/firefox-launch.mjs'], {
      env: { ...process.env, DEBUG: 'pw:browser' },
    });
    let stdout = '';
    let log = '';
    const begun = Date.now();
    child.stdout.on('data', (data) => (stdout += data));
    child.stderr.on('data', (data) => (log += data));
    child.on('close', () => {
      let result;
      try {
        result = JSON.parse(stdout);
      } catch {
        result = { errors: [`no result: ${stdout}`] };
      }
      const passed = Boolean(result.webgl && result.webgl2);
      launches += 1;
      if (!passed) failures += 1;
      const graphics = log
        .split('\n')
        .filter((line) => /GFX|glxtest|ManageChild|timeout/i.test(line));
      const row = {
        mode,
        phase,
        iteration,
        slot,
        passed,
        totalMs: Date.now() - begun,
        ...result,
      };
      Object.assign(row, { graphics, io: pressure('io'), cpu: pressure('cpu') });
      appendFileSync(join(out, 'launches.jsonl'), `${JSON.stringify(row)}\n`);
      writeFileSync(
        join(out, `${phase}-${iteration}-${slot}-${passed ? 'pass' : 'FAIL'}.log`),
        log,
      );
      console.log(
        `${passed ? 'pass' : 'FAIL'} ${phase} ${iteration}.${slot} launch=${result.launchMs}ms`,
      );
      resolve();
    });
  });
}

// Both modes make two launches per round, so the totals are comparable.
async function round(phase, iteration) {
  if (mode === 'concurrent') {
    await Promise.all([launch(phase, iteration, 1), launch(phase, iteration, 2)]);
  } else {
    await launch(phase, iteration, 1);
    if (phase === 'cold') dropCaches();
    await launch(phase, iteration, 2);
  }
}

if (mode === 'delayed') {
  // Control: slow Firefox's own graphics probe and see whether that alone causes the failure.
  const folder = dirname(firefox.executablePath());
  const probe = ['glxtest', 'gfxprobe', 'gfxtest']
    .map((name) => join(folder, name))
    .find(existsSync);
  if (!probe)
    throw new Error(`No graphics probe in ${folder}: ${execSync(`ls ${folder}`)}`);
  console.log(`probe: ${probe}`);
  renameSync(probe, `${probe}.real`);
  for (const seconds of [0, 2, 3, 5, 6]) {
    writeFileSync(probe, `#!/bin/sh\nsleep ${seconds}\nexec "${probe}.real" "$@"\n`);
    chmodSync(probe, 0o755);
    for (let i = 1; i <= 4; i += 1) await launch(`delay${seconds}s`, i, 1);
  }
} else {
  await round('fresh', 1);
  for (let i = 1; i <= count; i += 1) {
    dropCaches();
    await round('cold', i);
  }
  for (let i = 1; i <= count; i += 1) await round('warm', i);
}
console.log(`${mode}: ${failures} of ${launches} launches had no WebGL`);
if (mode !== 'delayed' && failures > 0) process.exitCode = 1;
