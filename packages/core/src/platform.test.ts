import { describe, expect, it } from 'vitest';
import { parseDesktopInfo } from './platform';

describe('parseDesktopInfo', () => {
  it('accepts a complete reply and drops unknown fields', () => {
    expect(
      parseDesktopInfo({ os: 'macos', arch: 'aarch64', version: '0.0.0', home: '/x' }),
    ).toEqual({ kind: 'desktop', os: 'macos', arch: 'aarch64', version: '0.0.0' });
  });

  it.each([null, undefined, 'macos', {}, { os: 'macos', arch: 1, version: '0' }])(
    'rejects %j',
    (value) => {
      expect(() => parseDesktopInfo(value)).toThrow(/invalid platform/);
    },
  );
});
