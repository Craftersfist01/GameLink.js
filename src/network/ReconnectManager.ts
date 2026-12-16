import { EventEmitter } from "../core/EventEmitter";
import type { PeerConnection } from "./PeerConnection";
import type { ReliableOutbox } from "./ReliableOutbox";
import type { SelfHealingEngine } from "./SelfHealingEngine";

export type ReconnectStatus =
  | "idle"
  | "connected"
  | "waiting"
  | "connecting"
  | "exhausted"
  | "closed";

export interface ReconnectContext {
  /** One-based attempt number. */
  attempt: number;
  /** Peer that most recently lost connectivity. */
  previousPeer: PeerConnection;
}

export interface ReconnectManagerOptions {
  /**
   * Establish a replacement peer, including signaling and data-channel setup.
   * Resolve only after the returned peer is connected and both channels are open.
   */
  connect: (context: ReconnectContext) => Promise<PeerConnection>;
  /** Optional durable queue to attach to each replacement peer. */
  outbox?: ReliableOutbox;
  /** Optional event-driven recovery coordinator for one bounded retry cycle after exhaustion. */
  selfHealing?: SelfHealingEngine;
  /** Maximum automatic attempts before entering "exhausted". Defaults to 5. */
  maxAttempts?: number;
  /** Base delay before the first retry. Defaults to 500 ms. */
  initialDelayMs?: number;
  /** Maximum exponential backoff delay. Defaults to 15000 ms. */
  maxDelayMs?: number;
  /** Random delay fraction from 0 to 1. Defaults to 0.2. Set to 0 for deterministic timing. */
  jitterRatio?: number;
}

export interface ReconnectManagerEvents {
  statechange: { status: ReconnectStatus; attempt: number; delayMs?: number };
  peerchange: { peer: PeerConnection };
  reconnectfailed: { attempt: number; error: Error };
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Re-establishes a peer by delegating signaling and negotiation to the application.
 *
 * WebRTC cannot reconnect a peer by itself: the connect callback must use the
 * application's signaling transport (or manual exchange) to negotiate a new peer.
 */
export class ReconnectManager {
  readonly events = new EventEmitter<ReconnectManagerEvents>();
  private peer: PeerConnection;
  private unsubscribeState: (() => void) | undefined;
  private unsubscribeClose: (() => void) | undefined;
  private unsubscribeChannelsReady: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private connectPromise: Promise<boolean> | undefined;
  private attempts = 0;
  private closed = false;
  private currentStatus: ReconnectStatus;
  private unsubscribeSelfHealingState: (() => void) | undefined;
  private unregisterSelfHealingRepair: (() => void) | undefined;
  private selfHealingRecoveryUsed = false;

  constructor(initialPeer: PeerConnection, private readonly options: ReconnectManagerOptions) {
    for (const [name, value] of Object.entries({
      maxAttempts: options.maxAttempts,
      initialDelayMs: options.initialDelayMs,
      maxDelayMs: options.maxDelayMs
    })) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new RangeError(`${name} must be a positive safe integer.`);
      }
    }
    if ((options.maxDelayMs ?? 15000) < (options.initialDelayMs ?? 500)) {
      throw new RangeError("maxDelayMs must be greater than or equal to initialDelayMs.");
    }
    const jitter = options.jitterRatio ?? 0.2;
    if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1) {
      throw new RangeError("jitterRatio must be between 0 and 1.");
    }

    this.peer = initialPeer;
    this.currentStatus = initialPeer.connectionState === "connected" && initialPeer.isReady
      ? "connected"
      : "idle";
    this.registerSelfHealing(initialPeer);
    this.subscribe(initialPeer);

    if (initialPeer.connectionState === "failed" || initialPeer.connectionState === "disconnected") {
      this.scheduleReconnect();
    }
  }

  on<K extends keyof ReconnectManagerEvents>(
    event: K,
    listener: (payload: ReconnectManagerEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  get currentPeer(): PeerConnection {
    return this.peer;
  }

  get status(): ReconnectStatus {
    return this.currentStatus;
  }

  get attemptCount(): number {
    return this.attempts;
  }

  /** Cancel any scheduled retry and immediately request a replacement peer. */
  reconnectNow(): Promise<boolean> {
    if (this.closed) return Promise.reject(new Error("ReconnectManager has been closed."));
    this.clearTimer();
    if (this.currentStatus === "exhausted") this.attempts = 0;
    return this.performReconnect();
  }

  /** Stop retrying, detach the durable outbox and close the current peer. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    this.unsubscribeState?.();
    this.unsubscribeClose?.();
    this.unsubscribeState = undefined;
    this.unsubscribeClose = undefined;
    this.unsubscribeChannelsReady?.();
    this.unsubscribeChannelsReady = undefined;
    this.disposeSelfHealing();
    this.options.outbox?.detach();
    this.peer.close();
    this.setStatus("closed");
    this.events.removeAllListeners();
  }

  private registerSelfHealing(initialPeer: PeerConnection): void {
    const engine = this.options.selfHealing;
    if (!engine?.enabled) return;
    const id = `reconnect:${initialPeer.gameId}:${initialPeer.roomId}:${initialPeer.playerId}`;
    this.unregisterSelfHealingRepair = engine.registerRepair(id, async () => {
      if (this.closed) return false;
      if (this.currentStatus === "connected") return true;
      let recovered = await this.reconnectNow();
      // Exhaustion can be emitted just before the failed attempt's promise settles.
      // Once it settles, a second call starts the single recovery cycle.
      if (!recovered && this.currentStatus === "exhausted") recovered = await this.reconnectNow();
      return recovered;
    }, "safe", { maxAttempts: 1 });
    this.unsubscribeSelfHealingState = this.on("statechange", ({ status }) => {
      if (status === "connected") {
        this.selfHealingRecoveryUsed = false;
        return;
      }
      if (status !== "exhausted" || this.selfHealingRecoveryUsed || this.closed) return;
      this.selfHealingRecoveryUsed = true;
      void engine.report({
        id,
        reason: "The bounded automatic reconnect attempts were exhausted."
      }).catch(() => undefined);
    });
  }

  private disposeSelfHealing(): void {
    this.unsubscribeSelfHealingState?.();
    this.unsubscribeSelfHealingState = undefined;
    this.unregisterSelfHealingRepair?.();
    this.unregisterSelfHealingRepair = undefined;
  }

  private subscribe(peer: PeerConnection): void {
    this.unsubscribeState = peer.on("statechange", state => this.handlePeerState(state));
    this.unsubscribeClose = peer.on("close", () => this.handlePeerClosed());
    this.unsubscribeChannelsReady = peer.on("channelsready", () => {
      if (peer === this.peer && peer.connectionState === "connected") {
        this.attempts = 0;
        this.clearTimer();
        this.setStatus("connected");
      }
    });
  }

  private readonly handlePeerState = (state: RTCPeerConnectionState): void => {
    if (this.closed) return;
    if (state === "connected") {
      if (this.peer.isReady) {
        this.attempts = 0;
        this.clearTimer();
        this.setStatus("connected");
      }
      return;
    }
    if (state === "failed" || state === "disconnected") {
      this.scheduleReconnect();
      return;
    }
    if (state === "closed") this.handlePeerClosed();
  };

  private readonly handlePeerClosed = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    this.unsubscribeState?.();
    this.unsubscribeClose?.();
    this.unsubscribeChannelsReady?.();
    this.disposeSelfHealing();
    this.options.outbox?.detach();
    this.setStatus("closed");
    this.events.removeAllListeners();
  };

  private scheduleReconnect(): void {
    if (this.closed || this.timer !== undefined || this.connectPromise) return;
    const maxAttempts = this.options.maxAttempts ?? 5;
    if (this.attempts >= maxAttempts) {
      this.setStatus("exhausted");
      return;
    }

    const nextAttempt = this.attempts + 1;
    const base = Math.min(
      (this.options.initialDelayMs ?? 500) * 2 ** (nextAttempt - 1),
      this.options.maxDelayMs ?? 15000
    );
    const delayMs = Math.round(base * (1 + Math.random() * (this.options.jitterRatio ?? 0.2)));
    this.setStatus("waiting", delayMs);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.performReconnect();
    }, delayMs);
  }

  private performReconnect(): Promise<boolean> {
    if (this.connectPromise) return this.connectPromise;
    if (this.closed) return Promise.resolve(false);
    if (this.attempts >= (this.options.maxAttempts ?? 5)) {
      this.setStatus("exhausted");
      return Promise.resolve(false);
    }

    const attempt = ++this.attempts;
    const previousPeer = this.peer;
    this.setStatus("connecting");
    let retryAfterFailure = false;
    this.connectPromise = this.options.connect({ attempt, previousPeer }).then(async nextPeer => {
      if (this.closed) {
        nextPeer.close();
        return false;
      }
      if (
        nextPeer.gameId !== previousPeer.gameId ||
        nextPeer.roomId !== previousPeer.roomId ||
        nextPeer.playerId !== previousPeer.playerId
      ) {
        nextPeer.close();
        throw new Error("Replacement peer must use the same game, room and local player identifiers.");
      }
      if (nextPeer.connectionState !== "connected" || !nextPeer.isReady) {
        nextPeer.close();
        throw new Error("Reconnect callback must return a connected peer with both data channels ready.");
      }

      if (this.options.outbox) {
        try {
          await this.options.outbox.attach(nextPeer);
        } catch (error) {
          nextPeer.close();
          throw error;
        }
      }
      if (this.closed) {
        nextPeer.close();
        return false;
      }
      this.unsubscribeState?.();
      this.unsubscribeClose?.();
      this.unsubscribeChannelsReady?.();
      this.peer = nextPeer;
      this.subscribe(nextPeer);
      previousPeer.close();
      this.events.emit("peerchange", { peer: nextPeer });
      this.attempts = 0;
      this.setStatus("connected");
      return true;
    }).catch(error => {
      if (this.closed) return false;
      const normalized = toError(error);
      this.events.emit("reconnectfailed", { attempt, error: normalized });
      if (this.attempts >= (this.options.maxAttempts ?? 5)) {
        this.setStatus("exhausted");
      } else {
        retryAfterFailure = true;
      }
      return false;
    }).finally(() => {
      this.connectPromise = undefined;
      if (retryAfterFailure) this.scheduleReconnect();
    });
    return this.connectPromise;
  }

  private setStatus(status: ReconnectStatus, delayMs?: number): void {
    this.currentStatus = status;
    this.events.emit("statechange", {
      status,
      attempt: this.attempts,
      ...(delayMs === undefined ? {} : { delayMs })
    });
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

}
