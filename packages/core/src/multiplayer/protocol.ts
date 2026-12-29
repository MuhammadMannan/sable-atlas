/**
 * Transport-neutral multiplayer session authority and sync contracts (ADR 0005 & 0011).
 * No WebSocket, HTTP, BroadcastChannel, or hosting code lives in packages/core.
 */

import type { Response } from '../gateway/gateway';
import type { PlayerRecord } from '../gateway/view';
import type { DieRoll } from '../rulesets/formula';
import type { ChangeSet } from '../storage/changes';
import type { ReceiveResult } from '../storage/port';
import type { Audience, StoredRecord, TargetRef } from '../storage/records';

export const PROTOCOL_VERSION = 1;

export type ResumeCursor = {
  epoch: string;
  lastSeq: number;
};

export type ClientMessage =
  | {
      type: 'hello';
      protocol: number;
      credential: string;
      resume?: ResumeCursor;
    }
  | {
      type: 'command';
      commandId: string;
      name: string;
      payload: unknown;
    }
  | {
      type: 'roll';
      commandId: string;
      formula: string;
      audience: Audience;
      label?: string;
    }
  | {
      type: 'chat';
      commandId: string;
      text: string;
      audience: Audience;
    }
  | {
      type: 'ephemeral';
      name: string;
      payload: unknown;
    };

export type ViewerInfo = {
  userId: string;
  role: 'dm' | 'player' | 'spectator';
};

export type ViewerSnapshot =
  { view: 'dm'; records: StoredRecord[] } | { view: 'player'; records: PlayerRecord[] };

export type ServerMessage =
  | {
      type: 'welcome';
      epoch: string;
      viewer: ViewerInfo;
      state: ViewerSnapshot | 'resumed';
      lastSeq: number;
    }
  | {
      type: 'event';
      seq: number;
      name: 'record-updated' | 'record-removed' | 'chat' | 'roll';
      payload: unknown;
    }
  | {
      type: 'result';
      commandId: string;
      outcome: Response | { status: 'rolled'; total: number; rolls: DieRoll[] };
    }
  | {
      type: 'ephemeral';
      fromUserId: string;
      name: string;
      payload: unknown;
    }
  | {
      type: 'closed';
      reason:
        | 'refused'
        | 'access-revoked'
        | 'invalid-protocol'
        | 'credential-revoked'
        | 'host-closed';
    };

export type PairingInvite = {
  code: string;
  expiresAtMs: number;
  used: boolean;
};

export type PendingPairing = {
  requestId: string;
  deviceLabel: string;
  requestedAtMs: number;
};

/**
 * Session-scoped pairing credential record held by `SessionAuthority`.
 * Durable credential persistence belongs to the future multiplayer host implementation.
 */
export type IssuedCredential = {
  memberId: string;
  /** Hash stored by host; raw credential returned only once upon approval (ADR 0005). */
  credentialHash: string;
  revoked: boolean;
  /** Optional expiration timestamp in ms since epoch (`null` = valid until revoked). */
  expiresAtMs: number | null;
};

/** Transport boundary implemented outside packages/core (LAN HTTP/WS, relay, or BroadcastChannel). */
export interface MultiplayerTransport {
  send(peerId: string, message: ServerMessage): void;
  close(peerId: string, reason: string): void;
}

// --- Offline Synchronization & Conflict Resolution Contracts (ADR 0005 & 0011) ------------

export type SyncCursor = {
  replicaId: string;
  lastSeq: number;
};

export type SyncBatch = {
  changes: ChangeSet[];
  cursor: SyncCursor;
};

export type ConflictSummary = {
  recordId: string;
  target: TargetRef;
  currentRevisions: string[];
};

export interface SyncAdapter {
  readonly id: string;
  push(batch: SyncBatch): Promise<{ accepted: number; rejected: number }>;
  pull(since: SyncCursor): Promise<{
    changes: ChangeSet[];
    cursor: SyncCursor;
    applyResult?: ReceiveResult[];
  }>;
}

/**
 * Builds a gateway `save-section` payload that resolves a conflict by explicitly naming
 * EVERY current version in `revisions` (ADR 0011 resolution invariant).
 */
export function buildConflictResolutionPayload(input: {
  recordId: string;
  key: string;
  currentRevisions: readonly string[];
  audience: Audience;
  data: unknown;
}): Record<string, unknown> {
  if (input.currentRevisions.length < 2) {
    throw new Error('Conflict resolution requires at least two current revisions.');
  }
  const unique = [...new Set(input.currentRevisions)];
  if (unique.length !== input.currentRevisions.length) {
    throw new Error('Conflict resolution revisions must be unique.');
  }
  return {
    recordId: input.recordId,
    key: input.key,
    revisions: unique,
    audience: input.audience,
    data: input.data,
  };
}
