import { EventEmitter } from "../core/EventEmitter";

export interface ReplicaRegistration {
  replicaId: string;
  sessionId: string;
  epoch: number;
  requiresSnapshot: true;
}

export interface ReplicaStabilityClientEvents {
  error: { error: Error };
}

export interface ReplicaStabilityClientOptions {
  baseUrl: string;
  gameId: string;
  roomId: string;
  replicaId: string;
  getToken(): string | Promise<string>;
  /** Must be shorter than the backend lease duration. Defaults to 15 seconds. */
  heartbeatIntervalMs?: number;
  fetcher?: typeof fetch;
}

export class ReplicaStabilityClientError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ReplicaStabilityClientError";
  }
}

/**
 * Player-authenticated lease lifecycle for one local replica.
 *
 * This class never accepts or stores the server-only replica registry secret.
 * Keep the returned sessionId private and pass it only to trusted application
 * backend code when that backend marks durable synchronization progress.
 */
export class ReplicaStabilityClient {
  readonly events = new EventEmitter<ReplicaStabilityClientEvents>();
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly heartbeatIntervalMs: number;
  private registration: ReplicaRegistration | undefined;
  private startPromise: Promise<ReplicaRegistration> | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private heartbeatInFlight = false;
  private stopped = false;

  constructor(private readonly options: ReplicaStabilityClientOptions) {
    if (!options.baseUrl || !options.gameId || !options.roomId || !options.replicaId
      || typeof options.getToken !== "function") {
      throw new TypeError("ReplicaStabilityClient requires baseUrl, gameId, roomId, replicaId and getToken.");
    }
    const parsed = new URL(options.baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new TypeError("Replica stability baseUrl must use HTTP or HTTPS.");
    }
    if (!/^[a-zA-Z0-9._-]{1,95}$/.test(options.replicaId)) {
      throw new TypeError("replicaId must be 1-95 characters using letters, numbers, dot, underscore or hyphen.");
    }
    this.baseUrl = parsed.toString().replace(/\/$/, "");
    this.fetcher = options.fetcher ?? fetch;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    if (!Number.isSafeInteger(this.heartbeatIntervalMs) || this.heartbeatIntervalMs <= 0) {
      throw new RangeError("heartbeatIntervalMs must be a positive safe integer.");
    }
  }

  on<K extends keyof ReplicaStabilityClientEvents>(
    event: K,
    listener: (payload: ReplicaStabilityClientEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  get isRegistered(): boolean {
    return this.registration !== undefined;
  }

  /** The session ID is a bearer secret; never log it or expose it to peers. */
  get session(): ReplicaRegistration | undefined {
    return this.registration ? { ...this.registration } : undefined;
  }

  /** Register after joining the signaling room and automatically renew the lease. */
  async start(): Promise<ReplicaRegistration> {
    if (this.stopped) throw new Error("ReplicaStabilityClient has been stopped.");
    if (this.registration) return this.session!;
    if (this.startPromise) return this.startPromise;
    const pending = this.registerAndStart();
    this.startPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.startPromise === pending) this.startPromise = undefined;
    }
  }

  private async registerAndStart(): Promise<ReplicaRegistration> {
    const value = await this.request("register", "POST", { replicaId: this.options.replicaId });
    if (!isRecord(value) || value.replicaId !== this.options.replicaId
      || typeof value.sessionId !== "string" || value.sessionId.length < 16
      || typeof value.epoch !== "number" || !Number.isSafeInteger(value.epoch) || value.requiresSnapshot !== true) {
      throw new TypeError("Replica registry returned an invalid registration.");
    }
    this.registration = {
      replicaId: value.replicaId,
      sessionId: value.sessionId,
      epoch: value.epoch,
      requiresSnapshot: true
    };
    this.heartbeatTimer = setInterval(() => {
      if (this.heartbeatInFlight || !this.registration) return;
      this.heartbeatInFlight = true;
      void this.heartbeat().catch(error => {
        this.events.emit("error", { error: toError(error) });
      }).finally(() => {
        this.heartbeatInFlight = false;
      });
    }, this.heartbeatIntervalMs);
    return this.session!;
  }

  /** Renew the current lease. The backend rejects calls after room leave or fencing. */
  async heartbeat(): Promise<number> {
    const registration = this.requireRegistration();
    const value = await this.request("heartbeat", "POST", {
      replicaId: registration.replicaId,
      sessionId: registration.sessionId
    });
    if (!isRecord(value) || typeof value.expiresAt !== "number" || !Number.isSafeInteger(value.expiresAt)) {
      throw new TypeError("Replica registry returned an invalid heartbeat response.");
    }
    return value.expiresAt as number;
  }

  /** Stop renewals and explicitly release the lease when leaving the room. */
  async stop(): Promise<boolean> {
    this.stopped = true;
    if (this.startPromise) {
      try { await this.startPromise; } catch { /* No lease was established. */ }
    }
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    const registration = this.registration;
    this.registration = undefined;
    if (!registration) return false;
    const value = await this.request("unregister", "POST", {
      replicaId: registration.replicaId,
      sessionId: registration.sessionId
    });
    if (!isRecord(value) || value.accepted !== true || typeof value.removed !== "boolean") {
      throw new TypeError("Replica registry returned an invalid unregister response.");
    }
    this.events.removeAllListeners();
    return value.removed as boolean;
  }

  private requireRegistration(): ReplicaRegistration {
    if (!this.registration) throw new Error("Replica must be registered before renewing its lease.");
    return this.registration;
  }

  private async request(action: "register" | "heartbeat" | "unregister", method: "POST", body: unknown): Promise<unknown> {
    const token = await this.options.getToken();
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new Error("getToken() must return a non-empty bearer token.");
    }
    const url = this.baseUrl + "/api/games/" + encodeURIComponent(this.options.gameId)
      + "/rooms/" + encodeURIComponent(this.options.roomId) + "/replicas/" + action;
    const response = await this.fetcher(url, {
      method,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw new ReplicaStabilityClientError("Replica registry returned invalid JSON.", response.status); }
    if (!response.ok) {
      const message = isRecord(payload) && typeof payload.error === "string"
        ? payload.error : "Replica registry request failed.";
      throw new ReplicaStabilityClientError(message, response.status);
    }
    return payload;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
