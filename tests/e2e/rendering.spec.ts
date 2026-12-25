import { expect, test, type Page } from '@playwright/test';

type Report = {
  gpu: string;
  checks: { name: string; passed: boolean; detail: string }[];
};

const CHECKS = [
  'Vector fill',
  'Texture upload',
  'Mask shows inside',
  'Mask hides outside',
  'Additive light',
  'Blur filter',
  'No WebGL errors',
];

function neverDraw(page: Page) {
  return page.addInitScript(() => {
    window.requestAnimationFrame = () => 0;
  });
}

async function expectCorrectDrawing(page: Page) {
  const output = page.getByTestId('spike-report');
  const failure = page.getByRole('alert');
  await output.or(failure).first().waitFor({ state: 'attached' });
  // Report the page's own error now. Waiting for a report that can't come hides it.
  if ((await output.count()) === 0) {
    throw new Error(
      (await failure.textContent()) ?? 'The check failed without a message.',
    );
  }
  const report = JSON.parse((await output.textContent()) ?? '') as Report;
  expect(report.checks.map((check) => check.name)).toEqual(CHECKS);
  expect(report.checks.filter((check) => !check.passed)).toEqual([]);
  return report;
}

test('PixiJS draws correctly under the production content policy', async ({
  page,
}, testInfo) => {
  await page.goto('/spikes/rendering?autorun=1');
  const report = await expectCorrectDrawing(page);
  await expect(page.getByRole('alert')).toHaveCount(0);
  console.log(`[${testInfo.project.name}] WebGL renderer: ${report.gpu}`);
  await testInfo.attach('rendering-report', {
    body: JSON.stringify(report, null, 2),
    contentType: 'application/json',
  });
});

test('drawing checks do not depend on animation frames', async ({ page }) => {
  await neverDraw(page);
  await page.goto('/spikes/rendering?autorun=1');
  await expectCorrectDrawing(page);
});

test('the frame rate diagnostic reports a window that is never drawn', async ({
  page,
}) => {
  await neverDraw(page);
  await page.goto('/spikes/rendering');
  await page.getByRole('button', { name: 'Run check' }).click();
  const failure = page.getByRole('alert');
  await failure.waitFor({ timeout: 25_000 });
  // Read once: any other error is final, so there is nothing to wait for.
  expect(await failure.textContent()).toContain('Rendering surface unavailable');
  await expectCorrectDrawing(page);
});

test('missing WebGL is reported at once with the reason', async ({ page }) => {
  await page.addInitScript(() => {
    const proto = HTMLCanvasElement.prototype;
    const original = Reflect.get(proto, 'getContext') as (...args: unknown[]) => unknown;
    Reflect.set(
      proto,
      'getContext',
      function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
        if (!kind.includes('webgl')) return original.call(this, kind, ...rest);
        this.dispatchEvent(
          new WebGLContextEvent('webglcontextcreationerror', {
            statusMessage: 'no driver',
          }),
        );
        return null;
      },
    );
  });
  await page.goto('/spikes/rendering?autorun=1');
  await expect(expectCorrectDrawing(page)).rejects.toThrow(
    'WebGL is unavailable: no driver',
  );
});
