import { expect, it } from 'vitest';
import css from './theme.css?raw';

/** The colors in the block that starts with `opening`, by role. */
function colorsIn(opening: string): Record<string, string> {
  const start = css.indexOf(opening);
  if (start < 0) throw new Error(`theme.css has no "${opening}".`);
  const block = css.slice(start, css.indexOf('}', start));
  const found = block.matchAll(/--sable-([a-z-]+): (#[0-9a-f]{6});/g);
  return Object.fromEntries(
    Array.from(found, ([, role = '', hex = '']): [string, string] => [role, hex]),
  );
}

const themes = {
  dark: colorsIn(':root,'),
  light: colorsIn("[data-theme='light'] {"),
};

/** WCAG 2.2 relative luminance. */
function luminance(hex: string): number {
  const channel = (from: number) => {
    const value = parseInt(hex.slice(from, from + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (light + 0.05) / (dark + 0.05);
}

const surfaces = ['page', 'panel', 'raised'];
const on = (roles: string[], backgrounds: string[]) =>
  roles.flatMap((role) => backgrounds.map((background) => [role, background] as const));

/** Every pair the design system allows. A new color needs an entry here (ADR 0013). */
const text = [
  ...on(['text', 'quiet', 'action', 'shared-text', 'danger-text'], surfaces),
  ['on-action', 'action'] as const,
  ['on-danger', 'danger'] as const,
  // The "DM only" badge.
  ['page', 'text'] as const,
];
/** Control outlines. The focus ring uses the text color, which is checked above. */
const outlines = on(['outline', 'action', 'shared-text', 'danger-text'], surfaces);

it('measures contrast as WCAG does', () => {
  expect(contrast('#000000', '#ffffff')).toBeCloseTo(21);
  expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
});

it('keeps the approved palette', () => {
  expect(themes.dark).toMatchObject({
    page: '#17191d',
    panel: '#272b32',
    text: '#e9e1d1',
    action: '#d9894b',
    shared: '#629d98',
    danger: '#a64e50',
  });
});

it('gives every color a value in both themes', () => {
  expect(Object.keys(themes.light).sort()).toEqual(Object.keys(themes.dark).sort());
});

it('checks every color, except those that only decorate', () => {
  const checked = new Set([...text, ...outlines].flat());
  const unchecked = Object.keys(themes.dark).filter((role) => !checked.has(role));
  expect(unchecked.sort()).toEqual(['rule', 'shared']);
});

it.each(['dark', 'light'] as const)('is readable in the %s theme', (theme) => {
  const colors = themes[theme];
  const failures = [
    ...text.map((pair) => ({ pair, needed: 4.5 })),
    ...outlines.map((pair) => ({ pair, needed: 3 })),
  ].flatMap(({ pair: [front, back], needed }) => {
    const ratio = contrast(colors[front] ?? '', colors[back] ?? '');
    // Written this way so that a missing color, which gives NaN, fails too.
    return ratio >= needed ? [] : [`${front} on ${back}: ${ratio.toFixed(2)}`];
  });
  expect(failures).toEqual([]);
});
