/* global document, performance, setTimeout */
// Usage: node scripts/warm-up-firefox.mjs
// Starts Firefox once, before the browser tests in CI, and closes it. On a new Linux machine
// its graphics probe can miss Firefox's 4 second limit, and that browser then has no WebGL
// (docs/adr/0006). This is not a test. It exits with an error if WebGL didn't start.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { firefox } from '@playwright/test';

if (process.argv[2] === 'browser') await runBrowser();
else await warmUp();

async function runBrowser() {
  const browser = await firefox.launch({ env: { ...process.env, MOZ_GFX_DEBUG: '1' } });
  const page = await browser.newPage();
  const messages = [];
  page.on('console', (message) => messages.push(message.text()));
  const renderer = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    return gl && String(gl.getParameter(gl.RENDERER));
  });
  // Firefox's console message with the reason arrives just after the failure.
  if (!renderer) await page.waitForTimeout(1000);
  console.log(JSON.stringify({ version: browser.version(), renderer, messages }));
  // Stay open until told to close, so a slow probe can finish loading its files.
  for await (const chunk of process.stdin) void chunk;
  await browser.close();
}

async function warmUp() {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'browser'], {
    env: { ...process.env, DEBUG: 'pw:browser' },
  });
  let output = '';
  let log = '';
  let probeStarted;
  let probeMs;
  child.stdout.on('data', (data) => (output += data));
  child.stderr.on('data', (data) => {
    log += data;
    if (log.includes('glxtest start')) probeStarted ??= performance.now();
    if (log.includes('glxtest finished')) probeMs ??= performance.now() - probeStarted;
  });
  const closed = new Promise((resolve) => child.on('close', resolve));

  const deadline = performance.now() + 60_000;
  const ready = () => output.includes('\n') && probeMs !== undefined;
  while (!ready() && child.exitCode === null && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.stdin.end();
  setTimeout(() => child.kill(), 15_000).unref();
  await closed;

  const result = output ? JSON.parse(output) : { messages: ['Firefox did not start.'] };
  const probeErrors = log
    .split('\n')
    .filter((line) => line.includes('ManageChildProcess'));
  console.log(`Firefox: ${result.version ?? 'unknown'}`);
  console.log(`WebGL renderer: ${result.renderer ?? 'none'}`);
  console.log(
    `Graphics probe: ${probeMs === undefined ? 'did not finish' : `${Math.round(probeMs)} ms`}`,
  );
  console.log(`Probe timed out: ${probeErrors.length > 0 ? 'yes' : 'no'}`);
  if (result.renderer) return;
  console.log([...probeErrors, ...result.messages].join('\n'));
  if (!result.version) console.log(log);
  console.log(
    '::warning::Firefox warm-up: WebGL did not start. The tests run separately.',
  );
  process.exitCode = 1;
}
