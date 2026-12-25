import { expect, test } from '@playwright/test';

test('shows both themes in their own colors', async ({ page }) => {
  await page.goto('/design');
  const looks = async (name: string) =>
    page.getByRole('article', { name }).evaluate((element) => {
      const { backgroundColor, color, colorScheme } = getComputedStyle(element);
      const panel = element.querySelector('section');
      return {
        page: backgroundColor,
        text: color,
        colorScheme,
        panel: panel && getComputedStyle(panel).backgroundColor,
      };
    });

  // Each sample keeps its own colors, whichever theme the page around it uses.
  for (const around of ['dark', 'light']) {
    await page.evaluate((theme) => {
      document.documentElement.dataset['theme'] = theme;
    }, around);
    expect(await looks('Dark theme'), around).toEqual({
      page: 'rgb(23, 25, 29)',
      text: 'rgb(233, 225, 209)',
      colorScheme: 'dark',
      panel: 'rgb(39, 43, 50)',
    });
    expect(await looks('Light theme'), around).toEqual({
      page: 'rgb(244, 239, 229)',
      text: 'rgb(23, 25, 29)',
      colorScheme: 'light',
      panel: 'rgb(251, 248, 242)',
    });
  }
});

test('starts in the dark theme, whatever the system prefers', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const background = await page.evaluate(
    () => getComputedStyle(document.documentElement).backgroundColor,
  );
  expect(background).toBe('rgb(23, 25, 29)');
});
