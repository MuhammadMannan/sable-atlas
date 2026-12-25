import type { PlatformPort } from '@sable/core';

export const webPlatform: PlatformPort = {
  info: () => Promise.resolve({ kind: 'web' }),
  setWindowTheme: () => Promise.resolve(),
};
