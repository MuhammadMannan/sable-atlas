import { platform } from './platform';

/*
 * How the app looks on this device. It isn't campaign data, so it stays out of every
 * campaign, and it's read before the first paint, which a database can't promise.
 */

export const themes = ['dark', 'light', 'system'] as const;
export type Theme = (typeof themes)[number];

/** Some browsers block storage. The app then works with its defaults. */
function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Returns false if the choice will be forgotten when the app closes. */
function save(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

const systemIsLight = matchMedia('(prefers-color-scheme: light)');
let theme: Theme = themes.find((name) => name === read('sable.theme')) ?? 'dark';

export const currentTheme = () => theme;

function applyTheme() {
  const shown = theme === 'system' ? (systemIsLight.matches ? 'light' : 'dark') : theme;
  const root = document.documentElement;
  root.dataset['theme'] = shown;
  // The browser's own bars, where it colors them.
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', getComputedStyle(root).getPropertyValue('--sable-page'));
}

/** Matches the desktop window's title bar. Only its look depends on this. */
function applyWindowTheme() {
  platform.setWindowTheme(theme).catch(() => undefined);
}

export function startTheme() {
  applyTheme();
  applyWindowTheme();
  systemIsLight.addEventListener('change', applyTheme);
}

export function chooseTheme(next: Theme): boolean {
  theme = next;
  applyTheme();
  applyWindowTheme();
  return save('sable.theme', next);
}

export const sidebarStartsCollapsed = () => read('sable.sidebar') === 'collapsed';

export function rememberSidebar(collapsed: boolean) {
  save('sable.sidebar', collapsed ? 'collapsed' : 'full');
}
