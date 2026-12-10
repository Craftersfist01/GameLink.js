import { EventEmitter } from "../core/EventEmitter";
import type { MessageEnvelope } from "./protocol";
import type { PeerConnection } from "./PeerConnection";

export type SyncOperation =
  | {
      operationId: string;
      actorId: string;
      sequence: number;
      clock: number;
      kind: "set";
      key: string;
      value: unknown;
    }
  | {
      operationId: string;
      actorId: string;
      sequence: number;
      clock: number;
      kind: "delete";
      key: string;
    };

export interface SyncRecord {
  key: string;
  deleted: boolean;
  actorId: string;
  clock: number;
  operationId: string;
  value?: unknown;
}

export interface SyncSnapshot {
  version: 1;
  gameId: string;
  roomId: string;
  clock: number;
  records: SyncRecord[];
  operations: SyncOperation[];
}

export interface StateSyncOptions {
  /** Maximum retained operation history. Defaults to 2000. */
  maxOperations?: number;
  /** Maximum distinct keys in the shared state. Defaults to 2000. */
  maxRecords?: number;
  /** Maximum JSON-encoded value size. Defaults to 16 KiB. */
  maxValueBytes?: number;
  /** Maximum encoded snapshot size. Defaults to 48 KiB. */
  maxSnapshotBytes?: number;
}

export interface StateSyncEvents {
  change: {
    key: string;
    deleted: boolean;
    source: "local" | "remote";
    value?: unknown;
    operation: SyncOperation;
  };
  synced: { recordCount: number; operationCount: number };
  error: { error: Error };
}

const OPERATION_MESSAGE = "__gamelink_sync_operation";
const SNAPSHOT_MESSAGE = "__gamelink_sync_snapshot";
const REQUEST_MESSAGE = "__gamelink_sync_request";

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function cloneJson<T>(value: T): T {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch (error) {
    throw new TypeError(`State value must be JSON serializable: ${toError(error).message}`);
  }
  if (encoded === undefined) throw new TypeError("State value must be JSON serializable.");
  return JSON.parse(encoded) as T;
}

function createId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `sync_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

/**
 * Small peer-to-peer shared key/value state with an operation log and snapshots.
 *
 * Conflict policy: last-write-wins by (Lamport clock, actor ID, operation ID).
 * This is deterministic, but it is not a CRDT and does not provide authorization.
 * State and history live in memory; export snapshots if they must survive reloads.
 */
export class StateSync {
  readonly events = new EventEmitter<StateSyncEvents>();
  private readonly records = new Map<string, SyncRecord>();
  private readonly operations = new Map<string, SyncOperation>();
  private readonly unsubscribers: Array<() => void> = [];
  private clock = 0;
  private sequence = 0;
  private closed = false;

  constructor(
    private readonly peer: PeerConnection,
    private readonly options: StateSyncOptions = {}
  ) {
    for (const [name, value] of Object.entries({
      maxOperations: options.maxOperations,
      maxRecords: options.maxRecords,
      maxValueBytes: options.maxValueBytes,
      maxSnapshotBytes: options.maxSnapshotBytes
    })) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new RangeError(`${name} must be a positive safe integer.`);
      }
    }

    this.unsubscribers.push(
      peer.on("message", message => this.handleMessage(message)),
      peer.on("channelsready", () => this.handleReady()),
      peer.on("close", () => this.close())
    );

    if (peer.isReady) queueMicrotask(() => this.handleReady());
  }

  on<K extends keyof StateSyncEvents>(
    event: K,
    listener: (payload: StateSyncEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  /** Read a value. Deleted or unknown keys return undefined. */
  get<T = unknown>(key: string): T | undefined {
    const record = this.records.get(key);
    if (!record || record.deleted) return undefined;
    return cloneJson(record.value) as T;
  }

  /** Return a detached plain-object view of all non-deleted values. */
  getAll<T extends Record<string, unknown> = Record<string, unknown>>(): T {
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, record] of this.records) {
      if (!record.deleted) result[key] = cloneJson(record.value);
    }
    return result as T;
  }

  /** Create and broadcast a local set operation. */
  set<T>(key: string, value: T): SyncOperation {
    this.assertOpen();
    this.assertKey(key);
    const cloned = cloneJson(value);
    this.assertValueSize(cloned);
    const operation: SyncOperation = {
      operationId: createId(),
      actorId: this.peer.playerId,
      sequence: ++this.sequence,
      clock: this.nextClock(),
      kind: "set",
      key,
      value: cloned
    };
    this.applyOperation(operation, "local");
    this.send(OPERATION_MESSAGE, operation);
    return cloneJson(operation);
  }

  /** Create and broadcast a local tombstone operation. */
  delete(key: string): SyncOperation {
    this.assertOpen();
    this.assertKey(key);
    const operation: SyncOperation = {
      operationId: createId(),
      actorId: this.peer.playerId,
      sequence: ++this.sequence,
      clock: this.nextClock(),
      kind: "delete",
      key
    };
    this.applyOperation(operation, "local");
    this.send(OPERATION_MESSAGE, operation);
    return cloneJson(operation);
  }

  /** Export a bounded snapshot suitable for storage or transfer. */
  exportSnapshot(): SyncSnapshot {
    this.assertOpen();
    const snapshot: SyncSnapshot = {
      version: 1,
      gameId: this.peer.gameId,
      roomId: this.peer.roomId,
      clock: this.clock,
      records: [...this.records.values()].map(record => cloneJson(record)),
      operations: [...this.operations.values()].map(operation => cloneJson(operation))
    };
    this.assertSnapshotSize(snapshot);
    return snapshot;
  }

  /** Merge a snapshot. Older records never overwrite newer records. */
  applySnapshot(input: unknown): void {
    this.assertOpen();
    if (!isObject(input) || input.version !== 1
      || input.gameId !== this.peer.gameId || input.roomId !== this.peer.roomId
      || !Number.isSafeInteger(input.clock) || (input.clock as number) < 0
      || !Array.isArray(input.records) || !Array.isArray(input.operations)) {
      throw new TypeError("Invalid or out-of-scope GameLink sync snapshot.");
    }
    this.assertSnapshotSize(input);
    if (input.records.length > (this.options.maxRecords ?? 2000)
      || input.operations.length > (this.options.maxOperations ?? 2000)) {
      throw new RangeError("Sync snapshot exceeds configured record or operation limits.");
    }

    const incomingRecords = input.records.map(record => this.parseRecord(record));
    const incomingOperations = input.operations.map(operation => this.parseOperation(operation));
    this.clock = Math.max(this.clock, input.clock as number);

    for (const operation of incomingOperations) this.applyOperation(operation, "remote");
    for (const record of incomingRecords) this.mergeRecord(record);

    this.trimOperations();
    this.events.emit("synced", {
      recordCount: this.records.size,
      operationCount: this.operations.size
    });
  }

  /** Request a peer snapshot and send the local snapshot. */
  requestSync(): void {
    this.assertOpen();
    if (!this.peer.isReady) throw new Error("Peer data channels are not ready.");
    this.send(REQUEST_MESSAGE, { version: 1 });
    this.send(SNAPSHOT_MESSAGE, this.exportSnapshot());
  }

  /** Remove listeners. The underlying PeerConnection remains open. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    this.events.removeAllListeners();
  }

  private handleReady(): void {
    if (this.closed || !this.peer.isReady) return;
    try {
      this.requestSync();
    } catch (error) {
      this.emitError(error);
    }
  }

  private handleMessage(message: MessageEnvelope): void {
    if (this.closed || message.gameId !== this.peer.gameId || message.roomId !== this.peer.roomId) return;
    try {
      if (message.type === OPERATION_MESSAGE) {
        const operation = this.parseOperation(message.payload);
        if (operation.actorId !== message.senderId) {
          throw new Error("Sync operation actor does not match the transport sender.");
        }
        this.applyOperation(operation, "remote");
      } else if (message.type === SNAPSHOT_MESSAGE) {
        this.applySnapshot(message.payload);
      } else if (message.type === REQUEST_MESSAGE) {
        this.send(SNAPSHOT_MESSAGE, this.exportSnapshot());
      }
    } catch (error) {
      this.emitError(error);
    }
  }

  private applyOperation(
    operation: SyncOperation,
    source: "local" | "remote",
    remember = true
  ): void {
    if (remember && this.operations.has(operation.operationId)) return;
    this.clock = Math.max(this.clock, operation.clock);
    if (operation.actorId === this.peer.playerId) this.sequence = Math.max(this.sequence, operation.sequence);
    if (remember) {
      this.operations.set(operation.operationId, cloneJson(operation));
      this.trimOperations();
    }

    const incoming: SyncRecord = operation.kind === "set"
      ? {
          key: operation.key,
          deleted: false,
          actorId: operation.actorId,
          clock: operation.clock,
          operationId: operation.operationId,
          value: cloneJson(operation.value)
        }
      : {
          key: operation.key,
          deleted: true,
          actorId: operation.actorId,
          clock: operation.clock,
          operationId: operation.operationId
        };

    if (this.mergeRecord(incoming)) {
      const change: StateSyncEvents["change"] = operation.kind === "set"
        ? { key: operation.key, deleted: false, value: cloneJson(operation.value), source, operation }
        : { key: operation.key, deleted: true, source, operation };
      this.events.emit("change", change);
    }
  }

  private mergeRecord(incoming: SyncRecord): boolean {
    const current = this.records.get(incoming.key);
    if (current && this.compareVersion(incoming, current) <= 0) return false;
    this.records.set(incoming.key, cloneJson(incoming));
    if (this.records.size > (this.options.maxRecords ?? 2000)) {
      this.records.delete(incoming.key);
      throw new RangeError("Shared state exceeds the configured record limit.");
    }
    return true;
  }

  private compareVersion(a: SyncRecord, b: SyncRecord): number {
    if (a.clock !== b.clock) return a.clock - b.clock;
    const actor = a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0;
    if (actor !== 0) return actor;
    return a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0;
  }

  private parseOperation(input: unknown): SyncOperation {
    if (!isObject(input) || !isValidIdentity(input.operationId)
      || !isValidIdentity(input.actorId) || !Number.isSafeInteger(input.sequence)
      || (input.sequence as number) <= 0 || !Number.isSafeInteger(input.clock)
      || (input.clock as number) <= 0 || typeof input.key !== "string"
      || input.key.length === 0 || input.key.length > 256) {
      throw new TypeError("Invalid GameLink sync operation.");
    }
    if (input.kind === "delete") {
      return {
        operationId: input.operationId,
        actorId: input.actorId,
        sequence: input.sequence as number,
        clock: input.clock as number,
        kind: "delete",
        key: input.key
      };
    }
    if (input.kind === "set" && Object.prototype.hasOwnProperty.call(input, "value")) {
      const value = cloneJson(input.value);
      this.assertValueSize(value);
      return {
        operationId: input.operationId,
        actorId: input.actorId,
        sequence: input.sequence as number,
        clock: input.clock as number,
        kind: "set",
        key: input.key,
        value
      };
    }
    throw new TypeError("Invalid GameLink sync operation kind or value.");
  }

  private parseRecord(input: unknown): SyncRecord {
    if (!isObject(input) || typeof input.key !== "string"
      || input.key.length === 0 || input.key.length > 256
      || typeof input.deleted !== "boolean" || !isValidIdentity(input.actorId)
      || !isValidIdentity(input.operationId) || !Number.isSafeInteger(input.clock)
      || (input.clock as number) <= 0) {
      throw new TypeError("Invalid GameLink sync snapshot record.");
    }
    if (input.deleted) {
      return {
        key: input.key,
        deleted: true,
        actorId: input.actorId,
        operationId: input.operationId,
        clock: input.clock as number
      };
    }
    if (!Object.prototype.hasOwnProperty.call(input, "value")) {
      throw new TypeError("Sync snapshot record is missing its value.");
    }
    const value = cloneJson(input.value);
    this.assertValueSize(value);
    return {
      key: input.key,
      deleted: false,
      actorId: input.actorId,
      operationId: input.operationId,
      clock: input.clock as number,
      value
    };
  }

  private send(type: string, payload: unknown): void {
    if (!this.peer.isReady) return;
    try {
      this.peer.send(type, payload, "reliable");
    } catch (error) {
      this.emitError(error);
    }
  }

  private trimOperations(): void {
    const maximum = this.options.maxOperations ?? 2000;
    while (this.operations.size > maximum) {
      const oldest = this.operations.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.operations.delete(oldest);
    }
  }

  private assertKey(key: string): void {
    if (typeof key !== "string" || key.length === 0 || key.length > 256) {
      throw new TypeError("State key must contain between 1 and 256 characters.");
    }
  }

  private assertValueSize(value: unknown): void {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError("State value must be JSON serializable.");
    if (new TextEncoder().encode(encoded).byteLength > (this.options.maxValueBytes ?? 16 * 1024)) {
      throw new RangeError("State value exceeds the configured maximum size.");
    }
  }

  private assertSnapshotSize(snapshot: unknown): void {
    const encoded = JSON.stringify(snapshot);
    if (encoded === undefined) throw new TypeError("Sync snapshot is not JSON serializable.");
    if (new TextEncoder().encode(encoded).byteLength > (this.options.maxSnapshotBytes ?? 48 * 1024)) {
      throw new RangeError("Sync snapshot exceeds the configured maximum size.");
    }
  }

  private nextClock(): number {
    if (this.clock >= Number.MAX_SAFE_INTEGER - 1) throw new RangeError("Sync logical clock is exhausted.");
    this.clock += 1;
    return this.clock;
  }

  private emitError(value: unknown): void {
    this.events.emit("error", { error: toError(value) });
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("StateSync has been closed.");
  }
}
