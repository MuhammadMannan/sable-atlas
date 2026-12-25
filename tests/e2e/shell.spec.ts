import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const pages = ['/', '/settings', '/design', '/spikes/rendering', '/nowhere'];
/** One width for each layout in ADR 0013, plus a phone. */
const widths = { full: 1280, rail: 900, drawer: 480, phone: 375 };

const title = (page: Page) => page.getByRole('heading', { level: 1 });
const link = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name });
const scrollOf = (page: Page) =>
  page.locator('#main').evaluate((element) => element.scrollTop);

/** Safari's Tab skips links unless Option is held. The desktop app's doesn't. */
const tabKey = (browserName: string) => (browserName === 'webkit' ? 'Alt+Tab' : 'Tab');

test('navigates with the keyboard and starts each page at its title', async ({
  page,
  browserName,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  const tab = tabKey(browserName);

  await page.goto('/');
  await expect(title(page)).toHaveText('Campaigns');
  await expect(page).toHaveTitle('Campaigns · Sable Atlas');
  await expect(link(page, 'Campaigns')).toHaveAttribute('aria-current', 'page');

  await page.keyboard.press(tab);
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await page.keyboard.press(tab);
  await expect(link(page, 'Campaigns')).toBeFocused();
  await page.keyboard.press(tab);
  await expect(link(page, 'Settings')).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(title(page)).toHaveText('Settings');
  await expect(title(page)).toBeFocused();
  await expect(page).toHaveTitle('Settings · Sable Atlas');
  await expect(link(page, 'Settings')).toHaveAttribute('aria-current', 'page');
  await expect(link(page, 'Campaigns')).not.toHaveAttribute('aria-current');
  await expect(page.getByTestId('platform')).toHaveText('Web app');

  // This page loads its code later. Focus still has to arrive.
  await page.getByRole('link', { name: 'Rendering check' }).press('Enter');
  await expect(title(page)).toHaveText('Rendering check');
  await expect(title(page)).toBeFocused();
  expect(errors).toEqual([]);
});

test('the skip link moves past the navigation', async ({ page, browserName }) => {
  await page.goto('/settings');
  await page.keyboard.press(tabKey(browserName));
  await page.keyboard.press('Enter');
  await page.keyboard.press(tabKey(browserName));
  await expect(page.getByRole('radio', { name: 'Dark' })).toBeFocused();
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

for (const [layout, width] of Object.entries(widths)) {
  test(`fits the ${layout} layout without horizontal scrolling`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    for (const path of pages) {
      await page.goto(path);
      await expect(title(page)).toBeVisible();
      const overflow = await page.evaluate(() =>
        [document.documentElement, document.getElementById('main')].map((element) =>
          element ? element.scrollWidth - element.clientWidth : NaN,
        ),
      );
      expect(overflow, path).toEqual([0, 0]);
    }
  });

  test(`has no detectable accessibility problems in the ${layout} layout`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 700 });
    for (const theme of ['dark', 'light']) {
      await page.goto('/');
      await page.evaluate((name) => {
        localStorage.setItem('sable.theme', name);
      }, theme);
      for (const path of pages) {
        await page.goto(path);
        await expect(title(page)).toBeVisible();
        const { violations } = await new AxeBuilder({ page }).analyze();
        const problems = violations.map(({ id, nodes }) => ({
          id,
          where: nodes.map((node) => node.target.join(' ')),
        }));
        expect(problems, `${path}, ${theme}`).toEqual([]);
      }
    }
  });
}

for (const [layout, width] of Object.entries({ full: 1280, rail: 900 })) {
  test(`keeps the ${layout} sidebar in reach on a long page`, async ({ page }) => {
    await page.setViewportSize({ width, height: 600 });
    await page.goto('/design');
    await expect(title(page)).toBeVisible();
    // Nothing has focus yet, as when the app has just opened.
    await page.keyboard.press('End');
    await expect.poll(() => scrollOf(page)).toBeGreaterThan(500);
    await expect(link(page, 'Campaigns')).toBeInViewport({ ratio: 1 });
    await link(page, 'Settings').click();
    await expect(title(page)).toHaveText('Settings');
    expect(await scrollOf(page)).toBe(0);
    await page.goBack();
    await expect(title(page)).toHaveText('Design system');
    await expect.poll(() => scrollOf(page)).toBeGreaterThan(500);
  });
}

test('starts at the top after leaving a page that is still scrolling', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  // Follows a link in the first frame in which a key press has moved the page.
  const leaveWhileScrolling = async (key: string, place: string) => {
    const left = page.evaluate(
      (name) =>
        new Promise<void>((resolve) => {
          const main = document.querySelector('#main');
          const start = main?.scrollTop;
          const check = () => {
            if (main?.scrollTop === start) {
              requestAnimationFrame(check);
              return;
            }
            document.querySelector<HTMLElement>(`a[aria-label="${name}"]`)?.click();
            resolve();
          };
          check();
        }),
      place,
    );
    await page.keyboard.press(key);
    await left;
    await expect(title(page)).toHaveText(place);
  };
  // A leftover animation moves the page after it opens, so one look isn't enough.
  const highest = () =>
    page.evaluate(async () => {
      let top = 0;
      const end = performance.now() + 700;
      while (performance.now() < end) {
        top = Math.max(top, document.querySelector('#main')?.scrollTop ?? NaN);
        await new Promise(requestAnimationFrame);
      }
      return top;
    });

  await page.goto('/design');
  await expect(title(page)).toBeVisible();
  await leaveWhileScrolling('End', 'Settings');
  expect(await highest()).toBe(0);
  // The new page still scrolls.
  await page.keyboard.press('End');
  await expect.poll(() => scrollOf(page)).toBeGreaterThan(0);
});

test('collapses the sidebar, keeps focus and remembers it', async ({ page }) => {
  await page.goto('/');
  const sidebar = page.getByRole('banner');
  const width = async () => (await sidebar.boundingBox())?.width;
  expect(await width()).toBe(240);
  await page.getByRole('button', { name: 'Collapse sidebar' }).press('Enter');
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeFocused();
  expect(await width()).toBe(64);
  await page.reload();
  expect(await width()).toBe(64);

  // The icons keep their names, and show them on focus and hover.
  const settings = link(page, 'Settings');
  const shown = settings.getByText('Settings');
  await expect(shown).toBeHidden();
  await settings.hover();
  await expect(shown).toBeVisible();
});

test('opens the drawer, keeps focus inside and gives it back', async ({
  page,
  browserName,
}) => {
  await page.setViewportSize({ width: 480, height: 480 });
  await page.goto('/design');
  const opener = page.getByRole('button', { name: 'Open menu' });
  const drawer = page.getByRole('dialog', { name: 'Menu' });
  await opener.click();
  await expect(drawer).toBeVisible();
  for (let presses = 0; presses < 8; presses += 1) {
    await page.keyboard.press(tabKey(browserName));
    const outside = await page.evaluate(() => {
      const active = document.activeElement;
      return active !== document.body && !active?.closest('dialog');
    });
    expect(outside).toBe(false);
  }
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(opener).toBeFocused();

  await opener.press('Enter');
  await page.mouse.click(470, 300);
  await expect(drawer).toBeHidden();

  await opener.press('Enter');
  await link(page, 'Settings').press('Enter');
  await expect(drawer).toBeHidden();
  await expect(title(page)).toHaveText('Settings');
  await expect(title(page)).toBeFocused();
});

test('changes the theme, remembers it and can follow the device', async ({ page }) => {
  const background = () =>
    page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
  const [dark, light] = ['rgb(23, 25, 29)', 'rgb(244, 239, 229)'];
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/settings');
  await expect(page.getByRole('radio', { name: 'Dark' })).toBeChecked();
  await page.getByRole('radio', { name: 'Dark' }).press('ArrowDown');
  await expect(page.getByRole('radio', { name: 'Light' })).toBeChecked();
  expect(await background()).toBe(light);
  await page.reload();
  expect(await background()).toBe(light);

  await page.getByRole('radio', { name: 'Match this device' }).check();
  expect(await background()).toBe(dark);
  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(background).toBe(light);
});

test('works, and says so, when the browser blocks storage', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get: () => {
        throw new DOMException('Blocked', 'SecurityError');
      },
    });
  });
  await page.goto('/settings');
  await page.getByRole('radio', { name: 'Light' }).check();
  await expect(page.getByRole('alert')).toContainText('theme will reset');
});

test('a busy action keeps keyboard focus', async ({ page }) => {
  // Never drawing keeps the check running until its own time limit.
  await page.addInitScript(() => {
    window.requestAnimationFrame = () => 0;
  });
  await page.goto('/spikes/rendering');
  const button = page.getByRole('button', { name: /Run check|Checking…/ });
  await button.focus();
  await page.keyboard.press('Space');
  await expect(button).toHaveText('Checking…');
  await expect(button).toBeFocused();
  await expect(button).toHaveText('Run check', { timeout: 25_000 });
  await expect(button).toBeFocused();
});

test('shows a recovery link for unknown pages', async ({ page }) => {
  await page.goto('/nowhere');
  await page.getByRole('link', { name: 'Go to campaigns' }).click();
  await expect(page).toHaveURL('/');
});
