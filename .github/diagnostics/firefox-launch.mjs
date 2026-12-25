// Temporary diagnosis, never merged. Starts one Firefox and tries WebGL once, with no retry.
/* global console, document, performance, process */
import { firefox } from '@playwright/test';

const started = performance.now();
const result = { launchMs: null, version: null, webgl: null, webgl2: null, errors: [] };
try {
  const browser = await firefox.launch({
    env: { ...process.env, MOZ_GFX_DEBUG: '1' },
    firefoxUserPrefs: { 'gfx.logging.level': 5 },
  });
  result.launchMs = Math.round(performance.now() - started);
  result.version = browser.version();
  const page = await browser.newPage();
  page.on('console', (message) => result.errors.push(message.text()));
  Object.assign(
    result,
    await page.evaluate(() => {
      const renderer = (kind) => {
        const gl = document.createElement('canvas').getContext(kind);
        return gl ? String(gl.getParameter(gl.RENDERER)) : null;
      };
      return { webgl: renderer('webgl'), webgl2: renderer('webgl2') };
    }),
  );
  await browser.close();
} catch (error) {
  result.errors.push(`launch or page error: ${error}`);
}
console.log(JSON.stringify(result));
