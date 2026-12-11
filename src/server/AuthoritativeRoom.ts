import { EventEmitter } from "../core/EventEmitter";

export interface AuthoritativeOperationIdentity {
  playerId: string;
  operationId: string;
}

export interface AuthoritativeRoomSnapshot<TState> {
  roomId: string;
  version: number;
  state: TState;
  updatedAt: number;
  recentOperations: AuthoritativeOperationIdentity[];
}

export interface AuthoritativeRoomStore<TState> {
  load(roomId: string): Promise<AuthoritativeRoomSnapshot<TState> | undefined>;
  /** Must persist the complete snapshot atomically before resolving. */
  save(snapshot: AuthoritativeRoomSnapshot<TState>): Promise<void>;
}

export interface AuthoritativeRoomContext {
  roomId: string;
  playerId: string;
  operationId: string;
  currentVersion: number;
}

export interface AuthoritativeRoomOptions<TState, TAction> {
  authorize(
    playerId: string,
    action: TAction,
    state: TState
  ): boolean | Promise<boolean>;
  reduce(state: TState, action: TAction, context: AuthoritativeRoomContext): TState | Promise<TState>;
  store?: AuthoritativeRoomStore<TState>;
  maxRememberedOperations?: number;
}

export interface AuthoritativeRoomEvents<TState> {
  change: AuthoritativeRoomSnapshot<TState>;
  operation: {
    playerId: string;
    operationId: string;
    version: number;
  };
}

export interface AuthoritativeApplyResult<TState> {
  accepted: true;
  duplicate: boolean;
  snapshot: AuthoritativeRoomSnapshot<TState>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validId(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 128) {
    throw new TypeError(`${name} must contain between 1 and 128 characters.`);
  }
}

function cloneJson<T>(value: T): T {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch (error) {
    throw new TypeError(`Authoritative state must be JSON serializable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (encoded === undefined) throw new TypeError("Authoritative state must be JSON serializable.");
  return JSON.parse(encoded) as T;
}

function operationKey(identity: AuthoritativeOperationIdentity): string {
  return JSON.stringify([identity.playerId, identity.operationId]);
}

/**
 * Serialized, server-side room state with authorization, optimistic version
 * checks, bounded idempotency and optional atomic snapshot persistence.
 *
 * The application supplies the authentication boundary, authorization rules
 * and reducer. Never expose this object directly to an untrusted browser.
 */
export class AuthoritativeRoom<TState, TAction> {
  readonly events = new EventEmitter<AuthoritativeRoomEvents<TState>>();
  private state: TState;
  private version: number;
  private updatedAt: number;
  private readonly recentOperations = new Map<string, AuthoritativeOperationIdentity>();
  private readonly maxRememberedOperations: number;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(
    readonly roomId: string,
    initial: AuthoritativeRoomSnapshot<TState>,
    private readonly options: AuthoritativeRoomOptions<TState, TAction>
  ) {
    this.state = cloneJson(initial.state);
    this.version = initial.version;
    this.updatedAt = initial.updatedAt;
    this.maxRememberedOperations = options.maxRememberedOperations ?? 4096;
    if (!Number.isSafeInteger(this.maxRememberedOperations) || this.maxRememberedOperations <= 0) {
      throw new RangeError("maxRememberedOperations must be a positive safe integer.");
    }
    for (const identity of initial.recentOperations) {
      validId(identity.playerId, "playerId");
      validId(identity.operationId, "operationId");
      this.recentOperations.set(operationKey(identity), identity);
    }
    while (this.recentOperations.size > this.maxRememberedOperations) {
      const oldest = this.recentOperations.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.recentOperations.delete(oldest);
    }
  }

  static async open<TState, TAction>(
    roomId: string,
    initialState: TState,
    options: AuthoritativeRoomOptions<TState, TAction>
  ): Promise<AuthoritativeRoom<TState, TAction>> {
    validId(roomId, "roomId");
    if (typeof options.authorize !== "function" || typeof options.reduce !== "function") {
      throw new TypeError("AuthoritativeRoom requires authorize and reduce functions.");
    }
    const stored = await options.store?.load(roomId);
    if (stored) {
      if (!isRecord(stored) || stored.roomId !== roomId
        || !Number.isSafeInteger(stored.version) || stored.version < 0
        || !Number.isSafeInteger(stored.updatedAt) || stored.updatedAt < 0
        || !Array.isArray(stored.recentOperations)) {
        throw new TypeError("Stored authoritative room snapshot is invalid.");
      }
      return new AuthoritativeRoom(roomId, cloneJson(stored), options);
    }
    const initial: AuthoritativeRoomSnapshot<TState> = {
      roomId,
      version: 0,
      state: cloneJson(initialState),
      updatedAt: Date.now(),
      recentOperations: []
    };
    return new AuthoritativeRoom(roomId, initial, options);
  }

  on<K extends keyof AuthoritativeRoomEvents<TState>>(
    event: K,
    listener: (payload: AuthoritativeRoomEvents<TState>[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  getSnapshot(): AuthoritativeRoomSnapshot<TState> {
    this.assertOpen();
    return this.snapshot();
  }

  apply(
    playerId: string,
    operationId: string,
    action: TAction,
    expectedVersion?: number
  ): Promise<AuthoritativeApplyResult<TState>> {
    this.assertOpen();
    validId(playerId, "playerId");
    validId(operationId, "operationId");
    if (expectedVersion !== undefined
      && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0)) {
      throw new RangeError("expectedVersion must be a non-negative safe integer.");
    }

    const safeAction = cloneJson(action);
    const task = this.queue.then(() => this.applySerial(playerId, operationId, safeAction, expectedVersion));
    this.queue = task.then(() => undefined, () => undefined);
    return task;
  }

  async flush(): Promise<void> {
    await this.queue;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.events.removeAllListeners();
    this.recentOperations.clear();
  }

  private async applySerial(
    playerId: string,
    operationId: string,
    action: TAction,
    expectedVersion: number | undefined
  ): Promise<AuthoritativeApplyResult<TState>> {
    this.assertOpen();
    const identity = { playerId, operationId };
    const key = operationKey(identity);
    if (this.recentOperations.has(key)) {
      return { accepted: true, duplicate: true, snapshot: this.snapshot() };
    }
    if (expectedVersion !== undefined && expectedVersion !== this.version) {
      throw new Error(`Version conflict: expected ${expectedVersion}, current version is ${this.version}.`);
    }

    const safeAction = cloneJson(action);
    const safeState = cloneJson(this.state);
    const allowed = await this.options.authorize(playerId, cloneJson(safeAction), cloneJson(safeState));
    if (!allowed) throw new Error("Action is not authorized for this player.");

    const nextState = cloneJson(await this.options.reduce(safeState, safeAction, {
      roomId: this.roomId,
      playerId,
      operationId,
      currentVersion: this.version
    }));
    if (this.version >= Number.MAX_SAFE_INTEGER) throw new RangeError("Authoritative room version is exhausted.");

    const nextOperations = [...this.recentOperations.values(), identity];
    if (nextOperations.length > this.maxRememberedOperations) nextOperations.splice(0, nextOperations.length - this.maxRememberedOperations);
    const nextSnapshot: AuthoritativeRoomSnapshot<TState> = {
      roomId: this.roomId,
      version: this.version + 1,
      state: nextState,
      updatedAt: Date.now(),
      recentOperations: nextOperations
    };

    // Commit durable storage first: a failed save must not publish unpersisted state.
    await this.options.store?.save(cloneJson(nextSnapshot));
    this.state = nextState;
    this.version = nextSnapshot.version;
    this.updatedAt = nextSnapshot.updatedAt;
    this.recentOperations.set(key, identity);
    while (this.recentOperations.size > this.maxRememberedOperations) {
      const oldest = this.recentOperations.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.recentOperations.delete(oldest);
    }

    const snapshot = this.snapshot();
    this.events.emit("operation", { playerId, operationId, version: this.version });
    this.events.emit("change", snapshot);
    return { accepted: true, duplicate: false, snapshot };
  }

  private snapshot(): AuthoritativeRoomSnapshot<TState> {
    return {
      roomId: this.roomId,
      version: this.version,
      state: cloneJson(this.state),
      updatedAt: this.updatedAt,
      recentOperations: [...this.recentOperations.values()].map(item => ({ ...item }))
    };
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("AuthoritativeRoom has been closed.");
  }
}
