export type PlatformInfo =
  { kind: 'web' } | { kind: 'desktop'; os: string; arch: string; version: string };

/** What the host environment offers. Implemented once for web and once for desktop. */
export interface PlatformPort {
  info(): Promise<PlatformInfo>;
  /** Makes the window's own title bar match the app. The web has none. */
  setWindowTheme(theme: 'dark' | 'light' | 'system'): Promise<void>;
}

/** Validates the native shell's reply; types alone do not check data crossing IPC. */
export function parseDesktopInfo(value: unknown): PlatformInfo {
  if (typeof value === 'object' && value !== null) {
    const { os, arch, version } = value as Record<string, unknown>;
    if (
      typeof os === 'string' &&
      typeof arch === 'string' &&
      typeof version === 'string'
    ) {
      return { kind: 'desktop', os, arch, version };
    }
  }
  throw new Error('The desktop shell returned invalid platform information.');
}
