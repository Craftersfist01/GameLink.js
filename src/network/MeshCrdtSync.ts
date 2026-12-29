import { EventEmitter } from "../core/EventEmitter";
import { canonicalJson, GCounter, ORSet } from "./Crdt";
import type { GCounterState, ORSetState } from "./Crdt";
import type { Room, RoomEvents } from "./Room";
import type { TransportRoom } from "./TransportRoom";
import type { ReplicaStabilityTracker } from "./ReplicaStabilityTracker";
import type { SelfHealingEngine } from "./SelfHealingEngine";

export interface MeshCrdtSnapshot {
  version: 1;
  gameId: string;
  roomId: string;
  counters: Record<string, GCounterState>;
  sets: Record<string, ORSetState<unknown>>;
}

export interface MeshCrdtFrame {
  version: 1;
  id: string;
  originId: string;
  path: string[];
  state: MeshCrdtSnapshot;
  /** Missing means a full snapshot for backwards compatibility. */
  kind?: "snapshot" | "delta";
  signature?: string;
}

export interface MeshCrdtSyncOptions {
  /**
   * Stable, unique ID for this CRDT replica. Keep it across reloads while local
   * state is retained; use a new ID if that state is lost. Defaults to localPlayerId.
   */
  replicaId?: string;
  /** Maximum relay hops. Defaults to 8. */
  maxHops?: number;
  /** Maximum recently processed frame IDs. Defaults to 10000. */
  maxSeenFrames?: number;
  /** Maximum serialized frame and state size. Defaults to 48 KiB. */
  maxStateBytes?: number;
  /** Maximum named counters and sets combined. Defaults to 128. */
  maxStructures?: number;
  /** Maximum actors retained by each G-Counter. Defaults to 256. */
  maxCounterActors?: number;
  /** Maximum OR-Set elements and tags per named set. Defaults to 5000 and 20000. */
  maxSetEntries?: number;
  maxSetTags?: number;
  /** Allowlist for direct peers and original authors. Configure this in production. */
  authorizePeer?: (playerId: string) => boolean;
  /** Additional policy for the original author and the immediate relay peer. */
  authorizeOrigin?: (originId: string, relayPeerId: string) => boolean;
  /** Signatures cover immutable frame content, not the mutable relay path. */
  signPayload?: (canonicalPayload: string) => string | Promise<string>;
  verifyPayload?: (originId: string, canonicalPayload: string, signature: string) => boolean | Promise<boolean>;
  /** Reject unsigned or invalidly signed frames. Defaults to false for development compatibility. */
  requireSignatures?: boolean;
  /** Restore validated state before subscribing to network events. */
  initialSnapshot?: unknown;
  /** Persist a validated local snapshot before publishing or relaying it. */
  persistSnapshot?: (snapshot: MeshCrdtSnapshot) => void | Promise<void>;
  /** Optional event-driven coordinator for bounded CRDT snapshot resynchronization. */
  selfHealing?: SelfHealingEngine;
}

export interface MeshCrdtSyncEvents {
  change: {
    kind: "counter" | "set";
    name: string;
    value: number | unknown[];
    source: "local" | "remote";
  };
  error: { peerId?: string; error: Error };
  synced: { peerId: string; counters: number; sets: number };
}

const MESSAGE_TYPE = "__gamelink_mesh_crdt";

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function isObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function validName(value: string): void {
  if (typeof value !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(value)) {
    throw new TypeError("CRDT name must be 1-128 characters using letters, numbers, dot, underscore or hyphen.");
  }
}

function createId(): string {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.getRandomValues) throw new Error("A cryptographically secure random source is required for CRDT frame IDs.");
  if (typeof cryptoApi.randomUUID === "function") return cryptoApi.randomUUID();
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  return "mesh_" + Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
}

/**
 * Mesh gossip for state-based CRDTs over an already-connected Room.
 * Each node merges CRDT state with a join operation and forwards unseen frames
 * to peers not already present in the relay path. It does not create connections,
 * discover peers or provide a trusted server.
 */
export class MeshCrdtSync {
  readonly events = new EventEmitter<MeshCrdtSyncEvents>();
  private readonly counters = new Map<string, GCounter>();
  private readonly sets = new Map<string, ORSet<unknown>>();
  private readonly seen = new Map<string, true>();
  private readonly unsubscribers: Array<() => void> = [];
  private lastPublishedSnapshot?: MeshCrdtSnapshot;
  private publishTail: Promise<void> = Promise.resolve();
  private closed = false;
  private sendFailureCount = 0;
  private unregisterSelfHealingRepair: (() => void) | undefined;
  private readonly selfHealingRepairId: string;
  private readonly replicaId: string;
  private readonly maxHops: number;
  private readonly maxSeenFrames: number;
  private readonly maxStateBytes: number;
  private readonly maxStructures: number;
  private readonly maxCounterActors: number;
  private readonly maxSetEntries: number;
  private readonly maxSetTags: number;

  constructor(
    private readonly room: Room | TransportRoom,
    private readonly options: MeshCrdtSyncOptions = {}
  ) {
    this.replicaId = options.replicaId ?? room.options.localPlayerId;
    this.selfHealingRepairId = `crdt-resync:${room.options.gameId}:${room.options.roomId}:${this.replicaId}`;
    if (!validId(this.replicaId)) throw new TypeError("replicaId must contain between 1 and 128 characters.");
    this.maxHops = options.maxHops ?? 8;
    this.maxSeenFrames = options.maxSeenFrames ?? 10000;
    this.maxStateBytes = options.maxStateBytes ?? 48 * 1024;
    this.maxStructures = options.maxStructures ?? 128;
    this.maxCounterActors = options.maxCounterActors ?? 256;
    this.maxSetEntries = options.maxSetEntries ?? 5000;
    this.maxSetTags = options.maxSetTags ?? 20000;

    for (const [name, value] of Object.entries({
      maxHops: this.maxHops,
      maxSeenFrames: this.maxSeenFrames,
      maxStateBytes: this.maxStateBytes,
      maxStructures: this.maxStructures,
      maxCounterActors: this.maxCounterActors,
      maxSetEntries: this.maxSetEntries,
      maxSetTags: this.maxSetTags
    })) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive safe integer.`);
      }
    }
    if (options.requireSignatures && (!options.signPayload || !options.verifyPayload)) {
      throw new TypeError("requireSignatures needs both signPayload and verifyPayload callbacks.");
    }
    if (!!options.signPayload !== !!options.verifyPayload) {
      throw new TypeError("signPayload and verifyPayload must be configured together.");
    }

    if (options.initialSnapshot !== undefined) {
      this.mergeSnapshot(this.validateSnapshot(options.initialSnapshot), "remote");
    }

    if (options.selfHealing?.enabled) {
      this.unregisterSelfHealingRepair = options.selfHealing.registerRepair(this.selfHealingRepairId, async () => {
        if (this.closed) return false;
        const failuresBefore = this.sendFailureCount;
        await this.syncNow();
        return this.sendFailureCount === failuresBefore;
      }, "safe", { maxAttempts: 2 });
    }

    const onMessage = (event: RoomEvents["message"]) => { void this.handleMessage(event.playerId, event.message); };
    const onReady = (event: RoomEvents["peerready"]) => this.sendSnapshotTo(event.playerId);
    if ("readyPlayerIds" in room) {
      this.unsubscribers.push(room.on("message", onMessage), room.on("peerready", onReady), room.on("close", () => this.close()));
    } else {
      this.unsubscribers.push(room.on("message", onMessage), room.on("peerready", onReady), room.on("close", () => this.close()));
    }
    if ("readyPlayerIds" in room) {
      for (const peerId of room.readyPlayerIds) this.sendSnapshotTo(peerId);
    }
  }

  on<K extends keyof MeshCrdtSyncEvents>(
    event: K,
    listener: (payload: MeshCrdtSyncEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  /** Get or create a grow-only counter replicated to every mesh peer. */
  counter(name: string): GCounter {
    this.assertOpen();
    validName(name);
    let counter = this.counters.get(name);
    if (!counter) {
      this.assertStructureCapacity(this.counters.size + this.sets.size + 1);
      counter = new GCounter(this.replicaId, () => {
        this.events.emit("change", { kind: "counter", name, value: counter!.value, source: "local" });
        void this.publishDeltaAsync().catch(error => this.emitError(undefined, error));
      }, this.maxCounterActors);
      this.counters.set(name, counter);
    }
    return counter;
  }

  /** Get or create an observed-remove set replicated to every mesh peer. */
  set<T = unknown>(name: string): ORSet<T> {
    this.assertOpen();
    validName(name);
    let set = this.sets.get(name);
    if (!set) {
      this.assertStructureCapacity(this.counters.size + this.sets.size + 1);
      set = new ORSet<unknown>(this.replicaId, () => {
        this.events.emit("change", { kind: "set", name, value: set!.values(), source: "local" });
        void this.publishDeltaAsync().catch(error => this.emitError(undefined, error));
      }, this.maxSetEntries, this.maxSetTags);
      this.sets.set(name, set);
    }
    return set as ORSet<T>;
  }

  /** Export a bounded state-based CRDT snapshot for application-managed storage. */
  exportSnapshot(): MeshCrdtSnapshot {
    this.assertOpen();
    const snapshot = this.buildSnapshot();
    this.assertStateSize(snapshot);
    return snapshot;
  }

  /** Merge a snapshot locally. The CRDT join is safe to repeat and order-independent. */
  applySnapshot(input: unknown): void {
    this.assertOpen();
    const parsed = this.validateSnapshot(input);
    this.mergeSnapshot(parsed, "remote");
    void this.publishDeltaAsync().catch(error => this.emitError(undefined, error));
    this.events.emit("synced", {
      peerId: "snapshot",
      counters: Object.keys(parsed.counters).length,
      sets: Object.keys(parsed.sets).length
    });
  }

  /**
   * Compact OR-Set tombstones using the minimum acknowledgement from every
   * live synchronized replica in the supplied room-scoped tracker.
   */
  compactStableSets(tracker: ReplicaStabilityTracker): number {
    this.assertOpen();
    if (tracker.gameId !== this.room.options.gameId || tracker.roomId !== this.room.options.roomId) {
      throw new TypeError("Replica stability tracker belongs to a different game or room.");
    }
    const stableVector = tracker.getStableVector();
    let compacted = 0;
    for (const set of this.sets.values()) compacted += set.compact(stableVector);
    return compacted;
  }

  /** Broadcast current state; await completion of any configured signing operation. */
  async syncNow(): Promise<void> {
    this.assertOpen();
    const failuresBefore = this.sendFailureCount;
    await this.publishSnapshotAsync();
    if (this.sendFailureCount > failuresBefore) {
      throw new Error("CRDT snapshot resynchronization could not reach every currently attached peer.");
    }
  }

  /** Remove listeners; the Room and its PeerConnections remain open. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    this.unregisterSelfHealingRepair?.();
    this.unregisterSelfHealingRepair = undefined;
    this.events.removeAllListeners();
  }

  private get readyPlayerIds(): string[] {
    return "readyPlayerIds" in this.room ? this.room.readyPlayerIds : this.room.playerIds;
  }

  private buildSnapshot(): MeshCrdtSnapshot {
    const counters: Record<string, GCounterState> = Object.create(null) as Record<string, GCounterState>;
    const sets: Record<string, ORSetState<unknown>> = Object.create(null) as Record<string, ORSetState<unknown>>;
    for (const [name, counter] of this.counters) counters[name] = counter.exportState();
    for (const [name, set] of this.sets) sets[name] = set.exportState();
    return {
      version: 1,
      gameId: this.room.options.gameId,
      roomId: this.room.options.roomId,
      counters,
      sets
    };
  }

  private validateSnapshot(input: unknown): MeshCrdtSnapshot {
    if (!isObject(input) || input.version !== 1
      || input.gameId !== this.room.options.gameId
      || input.roomId !== this.room.options.roomId
      || !isObject(input.counters) || !isObject(input.sets)) {
      throw new TypeError("Invalid or out-of-scope mesh CRDT snapshot.");
    }
    const counterEntries = Object.entries(input.counters);
    const setEntries = Object.entries(input.sets);
    this.assertStructureCapacity(counterEntries.length + setEntries.length);
    const counters: Record<string, GCounterState> = Object.create(null) as Record<string, GCounterState>;
    const sets: Record<string, ORSetState<unknown>> = Object.create(null) as Record<string, ORSetState<unknown>>;

    for (const [name, state] of counterEntries) {
      validName(name);
      const validator = new GCounter(this.replicaId, () => {}, this.maxCounterActors);
      validator.merge(state);
      counters[name] = validator.exportState();
    }
    for (const [name, state] of setEntries) {
      validName(name);
      const validator = new ORSet<unknown>(
        this.replicaId, () => {}, this.maxSetEntries, this.maxSetTags
      );
      validator.merge(state);
      sets[name] = validator.exportState();
    }
    const snapshot: MeshCrdtSnapshot = {
      version: 1,
      gameId: input.gameId as string,
      roomId: input.roomId as string,
      counters,
      sets
    };
    this.assertStateSize(snapshot);
    return snapshot;
  }

  private mergeSnapshot(snapshot: MeshCrdtSnapshot, source: "local" | "remote"): void {
    // Validate the combined state before mutating any live structure.
    const combined = this.buildSnapshot();
    for (const [name, state] of Object.entries(snapshot.counters)) {
      const validator = new GCounter(this.replicaId, () => {}, this.maxCounterActors);
      if (combined.counters[name]) validator.merge(combined.counters[name]);
      validator.merge(state);
      combined.counters[name] = validator.exportState();
    }
    for (const [name, state] of Object.entries(snapshot.sets)) {
      const validator = new ORSet<unknown>(this.replicaId, () => {}, this.maxSetEntries, this.maxSetTags);
      if (combined.sets[name]) validator.merge(combined.sets[name]);
      validator.merge(state);
      combined.sets[name] = validator.exportState();
    }
    this.assertStructureCapacity(Object.keys(combined.counters).length + Object.keys(combined.sets).length);
    this.assertStateSize(combined);
    for (const [name, state] of Object.entries(snapshot.counters)) {
      const counter = this.counter(name);
      if (counter.merge(state)) {
        this.events.emit("change", { kind: "counter", name, value: counter.value, source });
      }
    }
    for (const [name, state] of Object.entries(snapshot.sets)) {
      const set = this.set(name);
      if (set.merge(state)) {
        this.events.emit("change", { kind: "set", name, value: set.values(), source });
      }
    }
  }

  private persistenceTail: Promise<void> = Promise.resolve();

  private persistSnapshot(snapshot: MeshCrdtSnapshot): Promise<void> {
    const task = this.persistenceTail.catch(() => undefined).then(async () => {
      await this.options.persistSnapshot?.(snapshot);
    });
    this.persistenceTail = task;
    return task;
  }

  private pendingDelta: { peers: Set<string>; task: Promise<void> } | undefined;

  private publishDeltaAsync(): Promise<void> {
    if (this.pendingDelta) {
      for (const peer of this.readyPlayerIds) this.pendingDelta.peers.add(peer);
      return this.pendingDelta.task;
    }
    const peers = new Set(this.readyPlayerIds);
    const task = this.publishTail.catch(() => undefined).then(() => {
      if (this.pendingDelta?.task === task) this.pendingDelta = undefined;
      return this.publishDeltaNow(peers);
    });
    this.pendingDelta = { peers, task };
    this.publishTail = task;
    return task;
  }

  private publishSnapshotAsync(): Promise<void> {
    this.pendingDelta = undefined;
    const task = this.publishTail.catch(() => undefined).then(() => this.publishSnapshotNow());
    this.publishTail = task;
    return task;
  }

  private async publishDeltaNow(peers: ReadonlySet<string>): Promise<void> {
    if (this.closed) return;
    try {
      const current = this.buildSnapshot();
      this.assertStateSize(current);
      if (this.options.persistSnapshot) await this.persistSnapshot(current);
      if (peers.size === 0) return;
      const previous = this.lastPublishedSnapshot ?? { version: 1 as const, gameId: current.gameId, roomId: current.roomId, counters: {}, sets: {} };
      const delta = this.createDelta(current, previous);
      if (Object.keys(delta.counters).length === 0 && Object.keys(delta.sets).length === 0) return;
      const frame: MeshCrdtFrame = { version: 1, id: createId(), originId: this.room.options.localPlayerId, path: [this.room.options.localPlayerId], state: delta, kind: "delta" };
      if (this.options.signPayload) await this.signFrame(frame);
      this.remember(frame.originId, frame.id);
      if (this.closed) return;
      this.forward(frame, undefined, peers);
      this.lastPublishedSnapshot = current;
    } catch (error) {
      this.emitError(undefined, error);
      throw toError(error);
    }
  }

  private async publishSnapshotNow(): Promise<void> {
    if (this.closed) return;
    try {
      const state = this.buildSnapshot();
      this.assertStateSize(state);
      if (this.options.persistSnapshot) await this.persistSnapshot(state);
      if (this.readyPlayerIds.length === 0) return;
      const frame: MeshCrdtFrame = { version: 1, id: createId(), originId: this.room.options.localPlayerId, path: [this.room.options.localPlayerId], state };
      if (this.options.signPayload) await this.signFrame(frame);
      this.remember(frame.originId, frame.id);
      if (this.closed) return;
      this.forward(frame, undefined);
      this.lastPublishedSnapshot = state;
    } catch (error) {
      this.emitError(undefined, error);
      throw toError(error);
    }
  }

  private createDelta(current: MeshCrdtSnapshot, previous: MeshCrdtSnapshot): MeshCrdtSnapshot {
    const counters: Record<string, GCounterState> = Object.create(null) as Record<string, GCounterState>;
    const sets: Record<string, ORSetState<unknown>> = Object.create(null) as Record<string, ORSetState<unknown>>;
    for (const [name, state] of Object.entries(current.counters)) {
      const previousComponents = previous.counters[name]?.components ?? {};
      const components: Record<string, number> = Object.create(null) as Record<string, number>;
      for (const [actor, value] of Object.entries(state.components)) if (value > (previousComponents[actor] ?? 0)) components[actor] = value;
      if (Object.keys(components).length > 0) counters[name] = { components };
    }
    for (const [name, state] of Object.entries(current.sets)) {
      const previousState = previous.sets[name];
      const previousTags = new Map<string, Set<string>>();
      for (const entry of previousState?.entries ?? []) previousTags.set(canonicalJson(entry.value), new Set(entry.tags));
      const entries = state.entries.map(entry => ({ value: entry.value, tags: entry.tags.filter(tag => !previousTags.get(canonicalJson(entry.value))?.has(tag)) })).filter(entry => entry.tags.length > 0);
      const previousRemoved = new Set(previousState?.removed ?? []);
      const removed = state.removed.filter(tag => !previousRemoved.has(tag));
      const rangesChanged = canonicalJson(state.removedRanges ?? {}) !== canonicalJson(previousState?.removedRanges ?? {});
      const removedRanges = rangesChanged ? (state.removedRanges ?? {}) : {};
      if (entries.length > 0 || removed.length > 0 || Object.keys(removedRanges).length > 0) sets[name] = { entries, removed, removedRanges };
    }
    return { version: 1, gameId: current.gameId, roomId: current.roomId, counters, sets };
  }

  private async signFrame(frame: MeshCrdtFrame): Promise<void> {
    if (!this.options.signPayload) return;
    frame.signature = await this.options.signPayload(this.signedContent(frame));
    if (typeof frame.signature !== "string" || frame.signature.length === 0 || frame.signature.length > 2048) throw new TypeError("signPayload must return a signature between 1 and 2048 characters.");
  }
  private sendSnapshotTo(peerId: string): void {
    this.pendingDelta = undefined;
    const task = this.publishTail.catch(() => undefined).then(() => this.sendSnapshotToAsync(peerId));
    this.publishTail = task;
    void task.catch(error => this.emitError(peerId, error));
  }

  private async sendSnapshotToAsync(peerId: string): Promise<void> {
    if (this.closed || !this.isPeerAuthorized(peerId)) return;
    const state = this.buildSnapshot();
    this.assertStateSize(state);
    if (this.options.persistSnapshot) await this.persistSnapshot(state);
    const frame: MeshCrdtFrame = {
      version: 1,
      id: createId(),
      originId: this.room.options.localPlayerId,
      path: [this.room.options.localPlayerId],
      state
    };
    await this.signFrame(frame);
    if (this.closed || !this.readyPlayerIds.includes(peerId)) return;
    this.remember(frame.originId, frame.id);
    this.sendTo(peerId, frame);
  }

  private async handleMessage(
    senderId: string,
    message: { type: string; payload: unknown; gameId: string; roomId: string }
  ): Promise<void> {
    if (this.closed || message.type !== MESSAGE_TYPE) return;
    try {
      if (message.gameId !== this.room.options.gameId || message.roomId !== this.room.options.roomId) {
        throw new Error("Mesh CRDT frame belongs to a different game or room.");
      }
      if (!this.isPeerAuthorized(senderId)) throw new Error("Relay peer is not authorized.");
      const frame = this.parseFrame(message.payload, senderId);
      if (frame.originId === this.room.options.localPlayerId) return;
      if (!this.isPeerAuthorized(frame.originId)
        || (this.options.authorizeOrigin && !this.options.authorizeOrigin(frame.originId, senderId))) {
        throw new Error("CRDT origin is not authorized.");
      }

      const signatureRequired = this.options.requireSignatures || !!this.options.verifyPayload;
      if (signatureRequired) {
        if (!frame.signature || !this.options.verifyPayload
          || !(await this.options.verifyPayload(frame.originId, this.signedContent(frame), frame.signature))) {
          throw new Error("CRDT frame signature is missing or invalid.");
        }
      }

      if (this.closed) return;
      const key = `${frame.originId}:${frame.id}`;
      if (this.seen.has(key)) return;
      const snapshot = this.validateSnapshot(frame.state);
      this.mergeSnapshot(snapshot, "remote");
      this.remember(frame.originId, frame.id);
      try {
        if (this.options.persistSnapshot) await this.persistSnapshot(this.buildSnapshot());
      } catch (error) {
        this.seen.delete(key);
        throw error;
      }
      if (this.closed) return;
      this.forward(frame, senderId);
      this.events.emit("synced", {
        peerId: senderId,
        counters: Object.keys(snapshot.counters).length,
        sets: Object.keys(snapshot.sets).length
      });
    } catch (error) {
      this.emitError(senderId, error);
    }
  }

  private parseFrame(input: unknown, senderId: string): MeshCrdtFrame {
    if (!isObject(input) || input.version !== 1 || !validId(input.id)
      || !validId(input.originId) || (input.kind !== undefined && input.kind !== "snapshot" && input.kind !== "delta") || !Array.isArray(input.path)
      || input.path.length === 0 || input.path.length > this.maxHops + 1
      || input.path.some(item => !validId(item))
      || new Set(input.path).size !== input.path.length
      || input.path[0] !== input.originId
      || input.path[input.path.length - 1] !== senderId
      || input.path.includes(this.room.options.localPlayerId)
      || input.path.some(item => !this.isPeerAuthorized(item))
      || (input.signature !== undefined && (typeof input.signature !== "string" || input.signature.length > 2048))) {
      throw new TypeError("Invalid mesh CRDT frame or relay path.");
    }
    const frame = input as unknown as MeshCrdtFrame;
    if (new TextEncoder().encode(canonicalJson(frame)).byteLength > this.maxStateBytes) {
      throw new RangeError("Mesh CRDT frame exceeds the configured maximum size.");
    }
    return frame;
  }

  private forward(frame: MeshCrdtFrame, senderId: string | undefined, recipients?: ReadonlySet<string>): void {
    if (this.closed) return;
    const path = senderId === undefined ? frame.path : [...frame.path, this.room.options.localPlayerId];
    if (path.length > this.maxHops + 1) return;
    const relayed: MeshCrdtFrame = { ...frame, path };
    for (const peerId of this.readyPlayerIds) {
      if ((recipients && !recipients.has(peerId)) || peerId === senderId || path.includes(peerId) || !this.isPeerAuthorized(peerId)) continue;
      this.sendTo(peerId, relayed);
    }
  }

  private sendTo(peerId: string, frame: MeshCrdtFrame): void {
    try {
      const encoded = canonicalJson(frame);
      if (new TextEncoder().encode(encoded).byteLength > this.maxStateBytes) {
        throw new RangeError("Mesh CRDT frame exceeds the configured maximum size.");
      }
      this.room.sendTo(peerId, MESSAGE_TYPE, frame, "reliable");
    } catch (error) {
      if (this.sendFailureCount < Number.MAX_SAFE_INTEGER) this.sendFailureCount += 1;
      this.emitError(peerId, error);
      if (this.options.selfHealing?.enabled
        && !(error instanceof TypeError) && !(error instanceof RangeError)) {
        void this.options.selfHealing.report({
          id: this.selfHealingRepairId,
          reason: "A CRDT frame could not be sent to an attached peer.",
          data: { peerId }
        }).catch(() => undefined);
      }
    }
  }

  private signedContent(frame: MeshCrdtFrame): string {
    return canonicalJson({
      version: frame.version,
      id: frame.id,
      originId: frame.originId,
      gameId: this.room.options.gameId,
      roomId: this.room.options.roomId,
      state: frame.state,
      ...(frame.kind === "delta" ? { kind: "delta" } : {})
    });
  }

  private remember(originId: string, id: string): void {
    const key = `${originId}:${id}`;
    this.seen.set(key, true);
    while (this.seen.size > this.maxSeenFrames) {
      const oldest = this.seen.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  private isPeerAuthorized(playerId: string): boolean {
    return !this.options.authorizePeer || this.options.authorizePeer(playerId);
  }

  private assertStructureCapacity(count: number): void {
    if (count > this.maxStructures) throw new RangeError("Mesh CRDT exceeds the configured structure limit.");
  }

  private assertStateSize(snapshot: MeshCrdtSnapshot): void {
    if (new TextEncoder().encode(canonicalJson(snapshot)).byteLength > this.maxStateBytes) {
      throw new RangeError("Mesh CRDT state exceeds the configured maximum size.");
    }
  }

  private emitError(peerId: string | undefined, value: unknown): void {
    if (peerId === undefined) this.events.emit("error", { error: toError(value) });
    else this.events.emit("error", { peerId, error: toError(value) });
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("MeshCrdtSync has been closed.");
  }
}
