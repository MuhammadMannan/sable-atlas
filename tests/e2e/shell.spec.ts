import { expect, test } from '@playwright/test';

test('navigates with the keyboard and reports the web platform', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });

  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Your campaign.');
  await expect(page.getByTestId('platform')).toHaveText('Web');

  await page.getByRole('link', { name: 'Design system' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Design system');
  expect(errors).toEqual([]);
});

test('makes no requests to other origins', async ({ page, baseURL }) => {
  const external: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (url.startsWith('http') && !url.startsWith(baseURL ?? '')) external.push(url);
  });
  await page.goto('/', { waitUntil: 'networkidle' });
  expect(external).toEqual([]);
});

test('fits a phone without horizontal scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  for (const path of ['/', '/design', '/spikes/rendering']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow, path).toBeLessThanOrEqual(0);
  }
});

test('shows a recovery link for unknown pages', async ({ page }) => {
  await page.goto('/nowhere');
  await page.getByRole('link', { name: 'Go to overview' }).click();
  await expect(page).toHaveURL('/');
});
