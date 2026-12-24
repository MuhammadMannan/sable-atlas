import { expect, test, type Page } from '@playwright/test';

type Report = { checks: { name: string; passed: boolean; detail: string }[] };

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
  await expect(page.getByRole('alert')).toContainText('Rendering surface unavailable', {
    timeout: 25_000,
  });
  await expectCorrectDrawing(page);
});
