/**
 * Server-authoritative multiplayer session controller (ADR 0004, 0005, 0011).
 *
 * Security invariants:
 * - Wraps a `Gateway` ONLY (never accepts `StoragePort` directly).
 * - Identity comes from authenticated peer binding, never from client messages.
 * - Forged identity fields (`role`, `userId`, `actorId`) in client messages are rejected.
 * - Each viewer has an independent monotonic `seq` counter and bounded resume buffer;
 *   hidden DM changes emit nothing and never create sequence gaps for players.
 * - Role revocation disconnects the peer immediately on the next authority check/broadcast.
 */

import { sha256Hex } from '../archive/crypto';
import { utf8Encode } from '../archive/utf8';
import type { Role } from '../gateway/access';
import type { Gateway, Response } from '../gateway/gateway';
import type { PlayerRecord } from '../gateway/view';
import { rollFormula } from '../rulesets/formula';
import { canonicalJson, copyJson } from '../storage/json';
import { audience as parseAudience, object } from '../storage/parse';
import type { Audience, StoredRecord } from '../storage/records';
import {
  PROTOCOL_VERSION,
  type ClientMessage,
  type IssuedCredential,
  type PairingInvite,
  type PendingPairing,
  type ResumeCursor,
  type ServerMessage,
  type ViewerInfo,
  type ViewerSnapshot,
} from './protocol';

type ViewerEvent = Extract<ServerMessage, { type: 'event' }>;

type PeerState = {
  peerId: string;
  userId: string;
  role: Role;
  credentialHash?: string;
  seq: number;
  events: ViewerEvent[];
  lastProjected: Map<string, string>; // recordId -> canonical JSON
  lastEphemeralMs: number;
};

/** Default maximum number of pairing credentials retained in memory per authority instance. */
export const DEFAULT_MAX_CREDENTIALS = 128;

export type SessionAuthorityOptions = {
  gateway: Gateway;
  epoch: string;
  now?: () => number;
  nextInt?: (sides: number) => number;
  randomCode?: () => string;
  maxResumeEvents?: number;
  maxSeenMessages?: number;
  maxDisconnectedPeers?: number;
  maxInvites?: number;
  maxPendingPairings?: number;
  /**
   * Maximum number of credentials retained in memory.
   * Active, non-revoked, non-expired credentials are never evicted silently; once full,
   * new approvals are refused unless revoked/expired entries can be pruned first.
   * Durable credential storage belongs to the future multiplayer host implementation.
   */
  maxCredentials?: number;
  /** Optional credential lifetime in ms. When omitted, credentials last until revoked. */
  credentialTtlMs?: number;
  pendingTtlMs?: number;
  minEphemeralIntervalMs?: number;
  emit?: (peerId: string, message: ServerMessage) => void;
};

const MAX_CHAT_LENGTH = 2000;
const MAX_EPHEMERAL_BYTES = 4096;

export class SessionAuthority {
  private readonly gateway: Gateway;
  private readonly epoch: string;
  private readonly now: () => number;
  private readonly nextInt: (sides: number) => number;
  private readonly randomCode: () => string;
  private readonly maxResumeEvents: number;
  private readonly maxSeenMessages: number;
  private readonly maxDisconnectedPeers: number;
  private readonly maxInvites: number;
  private readonly maxPendingPairings: number;
  private readonly maxCredentials: number;
  private readonly credentialTtlMs: number | undefined;
  private readonly pendingTtlMs: number;
  private readonly minEphemeralIntervalMs: number;
  private readonly emit: (peerId: string, message: ServerMessage) => void;

  private readonly peers = new Map<string, PeerState>();
  private readonly invites = new Map<string, PairingInvite>();
  private readonly pendingPairings = new Map<string, PendingPairing>();
  private readonly credentials = new Map<string, IssuedCredential>();
  private readonly peerHistory = new Map<
    string,
    { userId: string; role: Role; seq: number; events: ViewerEvent[] }
  >();
  private readonly seenMessages = new Set<string>(); // bounded FIFO `${userId}::${kind}::${commandId}`
  private counter = 0;

  constructor(options: SessionAuthorityOptions) {
    this.gateway = options.gateway;
    this.epoch = options.epoch;
    this.now = options.now ?? (() => Date.now());
    this.nextInt = options.nextInt ?? (() => 1);
    this.randomCode =
      options.randomCode ?? (() => `SABLE-${String(++this.counter).padStart(4, '0')}`);
    this.maxResumeEvents = options.maxResumeEvents ?? 200;
    this.maxSeenMessages = options.maxSeenMessages ?? 1000;
    this.maxDisconnectedPeers = options.maxDisconnectedPeers ?? 100;
    this.maxInvites = options.maxInvites ?? 100;
    this.maxPendingPairings = options.maxPendingPairings ?? 100;
    this.maxCredentials = Math.max(1, options.maxCredentials ?? DEFAULT_MAX_CREDENTIALS);
    this.credentialTtlMs =
      options.credentialTtlMs !== undefined
        ? Math.max(1, options.credentialTtlMs)
        : undefined;
    this.pendingTtlMs = options.pendingTtlMs ?? 10 * 60 * 1000;
    this.minEphemeralIntervalMs = options.minEphemeralIntervalMs ?? 50;
    this.emit = options.emit ?? (() => undefined);
  }

  /** Connects an authenticated peer after verifying their current access through the gateway. */
  async connectPeer(
    peerId: string,
    authenticatedUserId: string,
    resume?: ResumeCursor,
    credentialHash?: string,
  ): Promise<ServerMessage> {
    const snapshot = await this.readViewerSnapshot(authenticatedUserId);
    if (!snapshot) {
      const closed: ServerMessage = { type: 'closed', reason: 'refused' };
      this.emit(peerId, closed);
      return closed;
    }

    const prior = this.peerHistory.get(peerId);
    const canResume =
      resume !== undefined &&
      resume.epoch === this.epoch &&
      prior !== undefined &&
      prior.userId === authenticatedUserId &&
      prior.role === snapshot.role &&
      resume.lastSeq <= prior.seq &&
      (prior.events.length === 0 || resume.lastSeq >= (prior.events[0]?.seq ?? 0) - 1);

    const lastProjected = indexSnapshot(snapshot.state);
    const state: PeerState = {
      peerId,
      userId: authenticatedUserId,
      role: snapshot.role,
      ...(credentialHash !== undefined ? { credentialHash } : {}),
      seq: canResume ? prior.seq : 0,
      events: canResume ? [...prior.events] : [],
      lastProjected,
      lastEphemeralMs: -Infinity,
    };
    this.peers.set(peerId, state);

    const viewer: ViewerInfo = { userId: state.userId, role: state.role };
    const welcome: ServerMessage = {
      type: 'welcome',
      epoch: this.epoch,
      viewer,
      state: canResume ? 'resumed' : snapshot.state,
      lastSeq: state.seq,
    };
    this.emit(peerId, welcome);

    if (canResume) {
      for (const evt of state.events) {
        if (evt.seq > resume.lastSeq) {
          this.emit(peerId, evt);
        }
      }
    }
    return welcome;
  }

  /** Connects a peer using a previously issued, non-revoked, non-expired credential. */
  async connectWithCredential(
    peerId: string,
    credential: string,
    resume?: ResumeCursor,
  ): Promise<ServerMessage> {
    const hash = sha256Hex(utf8Encode(credential));
    const entry = this.credentials.get(hash);
    if (!entry || entry.revoked) {
      const closed: ServerMessage = { type: 'closed', reason: 'credential-revoked' };
      this.emit(peerId, closed);
      return closed;
    }
    if (entry.expiresAtMs !== null && this.now() > entry.expiresAtMs) {
      this.credentials.delete(hash);
      const closed: ServerMessage = { type: 'closed', reason: 'credential-revoked' };
      this.emit(peerId, closed);
      return closed;
    }
    return this.connectPeer(peerId, entry.memberId, resume, hash);
  }

  disconnectPeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (peer) {
      this.peerHistory.delete(peerId);
      this.peerHistory.set(peerId, {
        userId: peer.userId,
        role: peer.role,
        seq: peer.seq,
        events: [...peer.events],
      });
      while (this.peerHistory.size > this.maxDisconnectedPeers) {
        const oldest = this.peerHistory.keys().next().value;
        if (oldest === undefined) break;
        this.peerHistory.delete(oldest);
      }
      this.peers.delete(peerId);
    }
  }

  /** Returns the current independent sequence number for a connected peer. */
  peerSeq(peerId: string): number | undefined {
    return this.peers.get(peerId)?.seq;
  }

  listConnectedPeers(): ViewerInfo[] {
    return [...this.peers.values()].map((p) => ({ userId: p.userId, role: p.role }));
  }

  /** Validates and executes one untrusted client message strictly through the gateway. */
  async handleClientMessage(peerId: string, rawMessage: unknown): Promise<ServerMessage> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      const closed: ServerMessage = { type: 'closed', reason: 'refused' };
      this.emit(peerId, closed);
      return closed;
    }

    let message: ClientMessage;
    try {
      message = parseClientMessage(rawMessage);
    } catch (error) {
      const invalid: Response = {
        status: 'invalid',
        reason: error instanceof Error ? error.message : 'malformed message',
      };
      const out: ServerMessage = { type: 'result', commandId: '', outcome: invalid };
      this.emit(peerId, out);
      return out;
    }

    switch (message.type) {
      case 'hello': {
        if (message.protocol !== PROTOCOL_VERSION) {
          const closed: ServerMessage = { type: 'closed', reason: 'invalid-protocol' };
          this.emit(peerId, closed);
          return closed;
        }
        return this.connectPeer(peerId, peer.userId, message.resume);
      }

      case 'command': {
        const outcome = await this.gateway.openSession(peer.userId).handle({
          type: 'command',
          commandId: message.commandId,
          name: message.name,
          payload: message.payload,
        });
        const reply: ServerMessage = {
          type: 'result',
          commandId: message.commandId,
          outcome,
        };
        this.emit(peerId, reply);
        if (outcome.status === 'saved') {
          await this.broadcastDiffs();
        }
        return reply;
      }

      case 'roll': {
        const dedupeKey = `${peer.userId}::roll::${message.commandId}`;
        if (this.seenMessages.has(dedupeKey)) {
          const dup: ServerMessage = {
            type: 'result',
            commandId: message.commandId,
            outcome: { status: 'already-saved' },
          };
          this.emit(peerId, dup);
          return dup;
        }
        // Verify sender still has active access before rolling.
        const check = await this.readAuthoritativeRole(peer.userId);
        if (!check) {
          return this.revokePeer(peerId);
        }
        peer.role = check;
        const rolled = rollFormula(message.formula, {}, this.nextInt);
        if (!rolled.ok) {
          const errMsg: ServerMessage = {
            type: 'result',
            commandId: message.commandId,
            outcome: { status: 'invalid', reason: rolled.message },
          };
          this.emit(peerId, errMsg);
          return errMsg;
        }
        this.rememberMessage(dedupeKey);
        await this.broadcastAudienceEvent('roll', message.audience, {
          fromUserId: peer.userId,
          label: message.label ?? null,
          formula: message.formula,
          total: rolled.total,
          rolls: rolled.rolls,
        });
        const okMsg: ServerMessage = {
          type: 'result',
          commandId: message.commandId,
          outcome: { status: 'rolled', total: rolled.total, rolls: rolled.rolls },
        };
        this.emit(peerId, okMsg);
        return okMsg;
      }

      case 'chat': {
        const dedupeKey = `${peer.userId}::chat::${message.commandId}`;
        if (this.seenMessages.has(dedupeKey)) {
          const dup: ServerMessage = {
            type: 'result',
            commandId: message.commandId,
            outcome: { status: 'already-saved' },
          };
          this.emit(peerId, dup);
          return dup;
        }
        const check = await this.readAuthoritativeRole(peer.userId);
        if (!check) {
          return this.revokePeer(peerId);
        }
        peer.role = check;
        const trimmed = message.text.trim();
        if (!trimmed || trimmed.length > MAX_CHAT_LENGTH) {
          const bad: ServerMessage = {
            type: 'result',
            commandId: message.commandId,
            outcome: {
              status: 'invalid',
              reason: `Chat message must be 1-${String(MAX_CHAT_LENGTH)} characters.`,
            },
          };
          this.emit(peerId, bad);
          return bad;
        }
        this.rememberMessage(dedupeKey);
        await this.broadcastAudienceEvent('chat', message.audience, {
          fromUserId: peer.userId,
          text: trimmed,
          audience: message.audience,
        });
        const saved: ServerMessage = {
          type: 'result',
          commandId: message.commandId,
          outcome: { status: 'saved' },
        };
        this.emit(peerId, saved);
        return saved;
      }

      case 'ephemeral': {
        const ts = this.now();
        if (ts - peer.lastEphemeralMs < this.minEphemeralIntervalMs) {
          return {
            type: 'result',
            commandId: '',
            outcome: { status: 'saved' },
          };
        }
        const serialized = canonicalJson(message.payload);
        if (serialized.length > MAX_EPHEMERAL_BYTES) {
          const bad: ServerMessage = {
            type: 'result',
            commandId: '',
            outcome: { status: 'invalid', reason: 'Ephemeral payload too large.' },
          };
          this.emit(peerId, bad);
          return bad;
        }
        peer.lastEphemeralMs = ts;
        const msg: ServerMessage = {
          type: 'ephemeral',
          fromUserId: peer.userId,
          name: message.name,
          payload: message.payload,
        };
        for (const other of this.peers.values()) {
          if (other.peerId !== peerId) {
            this.emit(other.peerId, msg);
          }
        }
        return msg;
      }
    }
  }

  // --- Pairing & Credential Lifecycle (ADR 0005) -------------------------------------------

  createInvite(ttlMs: number): PairingInvite {
    this.pruneInvites();
    while (this.invites.size >= this.maxInvites) {
      const oldest = this.invites.keys().next().value;
      if (oldest === undefined) break;
      this.invites.delete(oldest);
    }
    const invite: PairingInvite = {
      code: this.randomCode(),
      expiresAtMs: this.now() + Math.max(1000, ttlMs),
      used: false,
    };
    this.invites.set(invite.code, invite);
    return { ...invite };
  }

  requestPairing(code: string, deviceLabel: string): PendingPairing | null {
    this.pruneInvites();
    this.prunePendingPairings();
    const invite = this.invites.get(code);
    if (!invite || invite.used || this.now() > invite.expiresAtMs) return null;
    invite.used = true;
    this.invites.delete(code);
    while (this.pendingPairings.size >= this.maxPendingPairings) {
      const oldest = this.pendingPairings.keys().next().value;
      if (oldest === undefined) break;
      this.pendingPairings.delete(oldest);
    }
    const req: PendingPairing = {
      requestId: `pair-${String(++this.counter)}`,
      deviceLabel: deviceLabel.slice(0, 80),
      requestedAtMs: this.now(),
    };
    this.pendingPairings.set(req.requestId, req);
    return { ...req };
  }

  async approvePairing(
    dmPeerId: string,
    requestId: string,
    memberId: string,
  ): Promise<{ credential: string; credentialHash: string } | null> {
    this.prunePendingPairings();
    const dmPeer = this.peers.get(dmPeerId);
    if (!dmPeer) return null;
    const role = await this.readAuthoritativeRole(dmPeer.userId);
    if (role !== 'dm') return null;

    const req = this.pendingPairings.get(requestId);
    if (!req) return null;

    // Never evict active, non-revoked, non-expired credentials silently.
    // Only prune revoked or expired entries to make room; otherwise refuse safely.
    if (this.credentials.size >= this.maxCredentials) {
      this.pruneCredentials();
    }
    if (this.credentials.size >= this.maxCredentials) {
      return null;
    }

    const credential = `${this.randomCode()}-${String(++this.counter)}`;
    const credentialHash = sha256Hex(utf8Encode(credential));
    // Reject any accidental collision with an existing entry so revoked hashes cannot be overwritten.
    if (this.credentials.has(credentialHash)) {
      return null;
    }

    this.pendingPairings.delete(requestId);
    const expiresAtMs =
      this.credentialTtlMs !== undefined ? this.now() + this.credentialTtlMs : null;
    this.credentials.set(credentialHash, {
      memberId,
      credentialHash,
      revoked: false,
      expiresAtMs,
    });
    return { credential, credentialHash };
  }

  resolveCredential(credential: string): string | null {
    const hash = sha256Hex(utf8Encode(credential));
    const entry = this.credentials.get(hash);
    if (!entry || entry.revoked) return null;
    if (entry.expiresAtMs !== null && this.now() > entry.expiresAtMs) {
      // Fail-closed: deleting an expired entry denies future use and never reactivates it.
      this.credentials.delete(hash);
      return null;
    }
    return entry.memberId;
  }

  async revokeCredential(dmPeerId: string, credentialHash: string): Promise<boolean> {
    const dmPeer = this.peers.get(dmPeerId);
    if (!dmPeer) return false;
    const role = await this.readAuthoritativeRole(dmPeer.userId);
    if (role !== 'dm') return false;

    const entry = this.credentials.get(credentialHash);
    if (!entry) return false;
    entry.revoked = true;

    // Immediately disconnect any active peer authenticated with this credential.
    for (const peer of [...this.peers.values()]) {
      if (peer.credentialHash === credentialHash) {
        this.peers.delete(peer.peerId);
        this.emit(peer.peerId, { type: 'closed', reason: 'credential-revoked' });
      }
    }
    return true;
  }

  /** Memory diagnostics helper for tests and host monitoring. */
  stats() {
    const now = this.now();
    let activeCredentials = 0;
    for (const entry of this.credentials.values()) {
      if (!entry.revoked && (entry.expiresAtMs === null || now <= entry.expiresAtMs)) {
        activeCredentials += 1;
      }
    }
    return {
      peers: this.peers.size,
      peerHistory: this.peerHistory.size,
      seenMessages: this.seenMessages.size,
      invites: this.invites.size,
      pendingPairings: this.pendingPairings.size,
      credentials: this.credentials.size,
      activeCredentials,
    };
  }

  // --- Internal projection & event delivery ------------------------------------------------

  private pruneCredentials(): void {
    const now = this.now();
    for (const [hash, entry] of this.credentials) {
      if (entry.revoked || (entry.expiresAtMs !== null && now > entry.expiresAtMs)) {
        // Removing a revoked or expired entry is fail-closed because lookups reject missing hashes.
        this.credentials.delete(hash);
      }
    }
  }

  private rememberMessage(key: string): void {
    this.seenMessages.add(key);
    while (this.seenMessages.size > this.maxSeenMessages) {
      const oldest = this.seenMessages.values().next().value;
      if (oldest === undefined) break;
      this.seenMessages.delete(oldest);
    }
  }

  private pruneInvites(): void {
    const now = this.now();
    for (const [code, invite] of this.invites) {
      if (invite.used || now > invite.expiresAtMs) this.invites.delete(code);
    }
  }

  private prunePendingPairings(): void {
    const now = this.now();
    for (const [id, req] of this.pendingPairings) {
      if (now - req.requestedAtMs > this.pendingTtlMs) this.pendingPairings.delete(id);
    }
  }

  private revokePeer(peerId: string): ServerMessage {
    this.peers.delete(peerId);
    const closed: ServerMessage = { type: 'closed', reason: 'access-revoked' };
    this.emit(peerId, closed);
    return closed;
  }

  private async readAuthoritativeRole(userId: string): Promise<Role | null> {
    const res = await this.gateway
      .openSession(userId)
      .handle({ type: 'read', name: 'self-access', payload: {} });
    if (res.status !== 'ok' || res.view !== 'self') return null;
    return res.role;
  }

  private async readViewerSnapshot(
    userId: string,
  ): Promise<{ role: Role; state: ViewerSnapshot } | null> {
    const role = await this.readAuthoritativeRole(userId);
    if (!role) return null;
    const res = await this.gateway
      .openSession(userId)
      .handle({ type: 'read', name: 'list', payload: {} });
    if (res.status !== 'ok' || !('records' in res)) return null;
    const roleAfter = await this.readAuthoritativeRole(userId);
    if (roleAfter !== role) return null;
    if (role === 'dm') {
      if (res.view !== 'dm') return null;
      return { role, state: { view: 'dm', records: res.records } };
    }
    if (res.view !== 'player') return null;
    return { role, state: { view: 'player', records: res.records } };
  }

  private pushViewerEvent(
    peer: PeerState,
    name: ViewerEvent['name'],
    payload: unknown,
  ): void {
    peer.seq += 1;
    const evt: ViewerEvent = { type: 'event', seq: peer.seq, name, payload };
    peer.events.push(evt);
    if (peer.events.length > this.maxResumeEvents) {
      peer.events.splice(0, peer.events.length - this.maxResumeEvents);
    }
    this.emit(peer.peerId, evt);
  }

  private async broadcastDiffs(): Promise<void> {
    for (const peer of [...this.peers.values()]) {
      const latest = await this.readViewerSnapshot(peer.userId);
      if (!latest) {
        this.revokePeer(peer.peerId);
        continue;
      }
      peer.role = latest.role;
      const nextMap = indexSnapshot(latest.state);
      const recordsById = new Map<string, StoredRecord | PlayerRecord>();
      if (latest.state.view === 'dm') {
        for (const r of latest.state.records) recordsById.set(r.header.id, r);
      } else {
        for (const r of latest.state.records) recordsById.set(r.id, r);
      }

      // Added or updated visible records.
      for (const [recordId, serialized] of nextMap) {
        if (peer.lastProjected.get(recordId) !== serialized) {
          const rec = recordsById.get(recordId);
          this.pushViewerEvent(peer, 'record-updated', rec);
        }
      }
      // Records that became hidden or deleted emit removal with known ID only (ADR 0004).
      for (const recordId of peer.lastProjected.keys()) {
        if (!nextMap.has(recordId)) {
          this.pushViewerEvent(peer, 'record-removed', { id: recordId });
        }
      }
      peer.lastProjected = nextMap;
    }
  }

  private async broadcastAudienceEvent(
    name: 'chat' | 'roll',
    audience: Audience,
    payload: unknown,
  ): Promise<void> {
    for (const peer of [...this.peers.values()]) {
      const role = await this.readAuthoritativeRole(peer.userId);
      if (!role) {
        this.revokePeer(peer.peerId);
        continue;
      }
      peer.role = role;
      if (maySeeAudience(peer.userId, role, audience)) {
        this.pushViewerEvent(peer, name, payload);
      }
    }
  }
}

function indexSnapshot(snapshot: ViewerSnapshot): Map<string, string> {
  const map = new Map<string, string>();
  if (snapshot.view === 'dm') {
    for (const rec of snapshot.records) {
      map.set(rec.header.id, canonicalJson(rec));
    }
  } else {
    for (const rec of snapshot.records) {
      map.set(rec.id, canonicalJson(rec));
    }
  }
  return map;
}

function maySeeAudience(
  userId: string,
  role: 'dm' | 'player' | 'spectator',
  audience: Audience,
): boolean {
  if (role === 'dm') return true;
  switch (audience.kind) {
    case 'public':
      return true;
    case 'party':
      return role === 'player';
    case 'users':
      return audience.userIds.includes(userId);
    case 'dm':
      return false;
  }
}

function parseClientMessage(input: unknown): ClientMessage {
  const msg = object(copyJson(input), 'message', [
    'type',
    'protocol',
    'credential',
    'resume',
    'commandId',
    'name',
    'payload',
    'formula',
    'audience',
    'label',
    'text',
  ]);
  const type = msg['type'];
  switch (type) {
    case 'hello': {
      const protocol = msg['protocol'];
      const credential = msg['credential'];
      if (typeof protocol !== 'number' || typeof credential !== 'string') {
        throw new Error('Invalid hello message.');
      }
      let resume: ResumeCursor | undefined;
      if ('resume' in msg && msg['resume'] !== undefined) {
        const r = object(msg['resume'], 'resume', ['epoch', 'lastSeq']);
        if (typeof r['epoch'] !== 'string' || typeof r['lastSeq'] !== 'number') {
          throw new Error('Invalid resume cursor.');
        }
        resume = { epoch: r['epoch'], lastSeq: r['lastSeq'] };
      }
      return { type: 'hello', protocol, credential, ...(resume ? { resume } : {}) };
    }
    case 'command': {
      if (
        typeof msg['commandId'] !== 'string' ||
        !msg['commandId'].trim() ||
        typeof msg['name'] !== 'string' ||
        !msg['name'].trim()
      ) {
        throw new Error('Invalid command message.');
      }
      return {
        type: 'command',
        commandId: msg['commandId'],
        name: msg['name'],
        payload: msg['payload'],
      };
    }
    case 'roll': {
      if (
        typeof msg['commandId'] !== 'string' ||
        !msg['commandId'].trim() ||
        typeof msg['formula'] !== 'string'
      ) {
        throw new Error('Invalid roll message.');
      }
      const aud = parseAudience(msg['audience']);
      return {
        type: 'roll',
        commandId: msg['commandId'],
        formula: msg['formula'],
        audience: aud,
        ...(typeof msg['label'] === 'string' ? { label: msg['label'] } : {}),
      };
    }
    case 'chat': {
      if (
        typeof msg['commandId'] !== 'string' ||
        !msg['commandId'].trim() ||
        typeof msg['text'] !== 'string'
      ) {
        throw new Error('Invalid chat message.');
      }
      return {
        type: 'chat',
        commandId: msg['commandId'],
        text: msg['text'],
        audience: parseAudience(msg['audience']),
      };
    }
    case 'ephemeral': {
      if (typeof msg['name'] !== 'string' || !msg['name'].trim()) {
        throw new Error('Invalid ephemeral message.');
      }
      return { type: 'ephemeral', name: msg['name'], payload: msg['payload'] };
    }
    default:
      throw new Error('Unknown client message type.');
  }
}
