export type ReplicaAckVector = Record<string, number>;

export interface ReplicaStabilityMember {
  replicaId: string;
  sessionId: string;
  expiresAt: number;
  synchronized: boolean;
  acknowledged: ReplicaAckVector;
}

export interface ReplicaStabilitySnapshot {
  version: 1;
  gameId: string;
  roomId: string;
  epoch: number;
  members: ReplicaStabilityMember[];
}

export interface ReplicaStabilityOptions {
  /** Lease duration in milliseconds. Defaults to 45 seconds. */
  leaseMs?: number;
  /** Maximum active replicas in this room. Defaults to 128. */
  maxReplicas?: number;
  /** Maximum distinct CRDT actors in each acknowledgement vector. Defaults to 256. */
  maxActors?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

function validIdentifier(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 128) {
    throw new TypeError(name + " must contain between 1 and 128 characters.");
  }
}

function readVector(value: unknown, maxActors: number): ReplicaAckVector {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Acknowledgement vector must be a plain object.");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Acknowledgement vector must be a plain object.");
  }
  const entries = Object.entries(value);
  if (entries.length > maxActors) throw new RangeError("Acknowledgement vector exceeds the configured actor limit.");
  const result: ReplicaAckVector = Object.create(null) as ReplicaAckVector;
  for (const [actor, sequence] of entries) {
    validIdentifier(actor, "Actor ID");
    if (!Number.isSafeInteger(sequence) || (sequence as number) < 0) {
      throw new TypeError("Acknowledgement vector values must be non-negative safe integers.");
    }
    result[actor] = sequence as number;
  }
  return result;
}

/**
 * Tracks leased CRDT replicas and computes a tombstone-aware stable vector.
 *
 * Persist exportSnapshot() atomically in a trusted, shared store when used by
 * multiple processes. A newly registered replica is excluded from compaction
 * until markSynchronized() confirms it loaded the current authoritative state.
 */
export class ReplicaStabilityTracker {
  private readonly members = new Map<string, ReplicaStabilityMember>();
  private readonly leaseMs: number;
  private readonly maxReplicas: number;
  private readonly maxActors: number;
  private readonly now: () => number;
  private epoch: number;

  constructor(
    readonly gameId: string,
    readonly roomId: string,
    options: ReplicaStabilityOptions = {}
  ) {
    validIdentifier(gameId, "gameId");
    validIdentifier(roomId, "roomId");
    this.leaseMs = options.leaseMs ?? 45_000;
    this.maxReplicas = options.maxReplicas ?? 128;
    this.maxActors = options.maxActors ?? 256;
    this.now = options.now ?? Date.now;
    this.epoch = 0;
    if (!Number.isSafeInteger(this.leaseMs) || this.leaseMs <= 0) {
      throw new RangeError("leaseMs must be a positive safe integer.");
    }
    if (!Number.isSafeInteger(this.maxReplicas) || this.maxReplicas <= 0) {
      throw new RangeError("maxReplicas must be a positive safe integer.");
    }
    if (!Number.isSafeInteger(this.maxActors) || this.maxActors <= 0) {
      throw new RangeError("maxActors must be a positive safe integer.");
    }
  }

  /**
   * Register a new process session. Every new session must load a current full
   * snapshot before it can acknowledge progress or participate in compaction.
   * sessionId must be an unguessable, unique bearer value issued by trusted code.
   */
  register(replicaId: string, sessionId: string): { epoch: number; requiresSnapshot: true } {
    validIdentifier(replicaId, "replicaId");
    if (typeof sessionId !== "string" || sessionId.length < 16 || sessionId.length > 256) {
      throw new TypeError("sessionId must contain between 16 and 256 characters.");
    }
    this.expire();
    if (this.members.has(replicaId)) throw new Error("Replica already has an active session.");
    if ([...this.members.values()].some(member => member.sessionId === sessionId)) {
      throw new Error("Session ID is already in use.");
    }
    if (this.members.size >= this.maxReplicas) throw new RangeError("Replica membership limit reached.");
    if (this.epoch >= Number.MAX_SAFE_INTEGER) throw new RangeError("Replica membership epoch is exhausted.");
    this.epoch += 1;
    this.members.set(replicaId, {
      replicaId,
      sessionId,
      expiresAt: this.now() + this.leaseMs,
      synchronized: false,
      acknowledged: Object.create(null) as ReplicaAckVector
    });
    return { epoch: this.epoch, requiresSnapshot: true };
  }

  /** Remove a replica on an authenticated room leave; stale sessions are fenced. */
  unregister(replicaId: string, sessionId: string): boolean {
    validIdentifier(replicaId, "replicaId");
    this.expire();
    const member = this.members.get(replicaId);
    if (!member) return false;
    if (member.sessionId !== sessionId) throw new Error("Replica session is missing, expired or fenced.");
    if (this.epoch >= Number.MAX_SAFE_INTEGER) throw new RangeError("Replica membership epoch is exhausted.");
    this.members.delete(replicaId);
    this.epoch += 1;
    return true;
  }

  /** Remove every installation belonging to one authenticated player on room leave. */
  unregisterOwner(replicaIdPrefix: string): number {
    if (typeof replicaIdPrefix !== "string" || !/^[a-f0-9]{32}:$/.test(replicaIdPrefix)) {
      throw new TypeError("replicaIdPrefix must be a server-derived owner namespace.");
    }
    const matches = [...this.members.keys()].filter(replicaId => replicaId.startsWith(replicaIdPrefix));
    if (matches.length === 0) return 0;
    if (this.epoch >= Number.MAX_SAFE_INTEGER) throw new RangeError("Replica membership epoch is exhausted.");
    for (const replicaId of matches) this.members.delete(replicaId);
    this.epoch += 1;
    return matches.length;
  }

  heartbeat(replicaId: string, sessionId: string): number {
    const member = this.requireMember(replicaId, sessionId);
    member.expiresAt = this.now() + this.leaseMs;
    return member.expiresAt;
  }

  /** Call only after this replica has loaded and merged the current full snapshot. */
  markSynchronized(replicaId: string, sessionId: string, acknowledged: ReplicaAckVector): void {
    const member = this.requireMember(replicaId, sessionId);
    member.acknowledged = readVector(acknowledged, this.maxActors);
    member.synchronized = true;
    member.expiresAt = this.now() + this.leaseMs;
  }

  /** Record monotonically increasing tombstone-aware actor watermarks. */
  acknowledge(replicaId: string, sessionId: string, acknowledged: ReplicaAckVector): void {
    const member = this.requireMember(replicaId, sessionId);
    if (!member.synchronized) throw new Error("Replica must complete full snapshot synchronization first.");
    const incoming = readVector(acknowledged, this.maxActors);
    for (const [actor, sequence] of Object.entries(incoming)) {
      member.acknowledged[actor] = Math.max(member.acknowledged[actor] ?? 0, sequence);
    }
    member.expiresAt = this.now() + this.leaseMs;
  }

  /**
   * Return the minimum acknowledgement across every live synchronized replica.
   * An unsynchronized member blocks compaction. Expired members are removed;
   * if they return, register() forces a full snapshot before rejoining.
   */
  getStableVector(): ReplicaAckVector {
    this.expire();
    const members = [...this.members.values()];
    if (members.length === 0 || members.some(member => !member.synchronized)) {
      return Object.create(null) as ReplicaAckVector;
    }
    const actors = new Set(members.flatMap(member => Object.keys(member.acknowledged)));
    const stable: ReplicaAckVector = Object.create(null) as ReplicaAckVector;
    for (const actor of actors) {
      let minimum = Number.MAX_SAFE_INTEGER;
      for (const member of members) minimum = Math.min(minimum, member.acknowledged[actor] ?? 0);
      if (minimum > 0) stable[actor] = minimum;
    }
    return stable;
  }

  /** Remove expired leases and return their replica IDs. */
  expire(now = this.now()): string[] {
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("now must be a non-negative safe integer.");
    const expired = [...this.members.values()]
      .filter(member => member.expiresAt <= now)
      .map(member => member.replicaId);
    if (expired.length > 0) {
      if (this.epoch >= Number.MAX_SAFE_INTEGER) throw new RangeError("Replica membership epoch is exhausted.");
      for (const replicaId of expired) this.members.delete(replicaId);
      this.epoch += 1;
    }
    return expired;
  }

  exportSnapshot(): ReplicaStabilitySnapshot {
    return {
      version: 1,
      gameId: this.gameId,
      roomId: this.roomId,
      epoch: this.epoch,
      members: [...this.members.values()].map(member => ({
        ...member,
        acknowledged: { ...member.acknowledged }
      }))
    };
  }

  /** Restore a trusted persisted registry snapshot. */
  restore(snapshot: unknown): void {
    if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) {
      throw new TypeError("Invalid replica stability snapshot.");
    }
    const value = snapshot as Partial<ReplicaStabilitySnapshot>;
    if (value.version !== 1 || value.gameId !== this.gameId || value.roomId !== this.roomId
      || !Number.isSafeInteger(value.epoch) || (value.epoch as number) < 0 || !Array.isArray(value.members)
      || value.members.length > this.maxReplicas) {
      throw new TypeError("Invalid or out-of-scope replica stability snapshot.");
    }
    if (this.members.size > 0 || this.epoch > 0) throw new Error("Restore is only allowed on a new tracker instance.");
    const restored = new Map<string, ReplicaStabilityMember>();
    const sessions = new Set<string>();
    for (const raw of value.members) {
      if (typeof raw !== "object" || raw === null) throw new TypeError("Invalid replica membership record.");
      const member = raw as ReplicaStabilityMember;
      validIdentifier(member.replicaId, "replicaId");
      if (typeof member.sessionId !== "string" || member.sessionId.length < 16 || member.sessionId.length > 256
        || !Number.isSafeInteger(member.expiresAt) || member.expiresAt < 0
        || typeof member.synchronized !== "boolean" || restored.has(member.replicaId)
        || sessions.has(member.sessionId)) {
        throw new TypeError("Invalid replica membership record.");
      }
      sessions.add(member.sessionId);
      restored.set(member.replicaId, {
        replicaId: member.replicaId,
        sessionId: member.sessionId,
        expiresAt: member.expiresAt,
        synchronized: member.synchronized,
        acknowledged: readVector(member.acknowledged, this.maxActors)
      });
    }
    this.members.clear();
    for (const [id, member] of restored) this.members.set(id, member);
    this.epoch = value.epoch as number;
  }

  private requireMember(replicaId: string, sessionId: string): ReplicaStabilityMember {
    validIdentifier(replicaId, "replicaId");
    this.expire();
    const member = this.members.get(replicaId);
    if (!member || member.sessionId !== sessionId) throw new Error("Replica session is missing, expired or fenced.");
    return member;
  }
}
