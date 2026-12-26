/**
 * What this installation keeps for itself, apart from every campaign (ADR 0014). Only trusted
 * code may hold it. The installation ID says where a change was made and gives no access.
 */
export type DevicePort = {
  readonly installationId: string;
  /**
   * The next `seq` of a change. No tab or window gets the same one twice, and it is saved
   * before this resolves. For information only: changes are identified by their change ID.
   */
  takeNumber(): Promise<number>;
  close(): Promise<void>;
};

export type OpenedDevice =
  /** `created` means there was none, so this is a new installation ID. */
  | { status: 'open'; device: DevicePort; created: boolean }
  /** Damaged or partly missing. It wasn't changed, and no older copy is used instead. */
  | { status: 'damaged' }
  /** A newer version of the app wrote it. It wasn't changed. */
  | { status: 'newer-version' }
  /** It has an older layout and wasn't migrated. */
  | { status: 'needs-migration'; cause?: unknown }
  /**
   * Another tab or window is starting or recovering and didn't finish in time, or still has
   * an older layout open that must be migrated.
   */
  | { status: 'busy' }
  | { status: 'being-recovered' };
