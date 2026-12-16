import { Database } from "../database/Database";
import type { Collection } from "../database/Collection";
import type { PeerConnection } from "./PeerConnection";
import type { SelfHealingEngine } from "./SelfHealingEngine";

export interface ReliableOutboxOptions {
  /** Logical game scope for entries stored in this outbox. */
  gameId: string;
  /** Logical room scope for entries stored in this outbox. */
  roomId: string;
  /** Collection used in the supplied database. Defaults to "gamelink_outbox". */
  collectionName?: string;
  /** Maximum number of persisted entries for this game/room. Defaults to 1000. */
  maxEntries?: number;
  /** Maximum JSON-encoded type/payload size per entry. Defaults to 64 KiB. */
  maxEntryBytes?: number;
  /** Maximum messages submitted to one peer while awaiting ACK. Defaults to 64. */
  maxInFlight?: number;
  /** Receives asynchronous storage errors from event handlers. */
  onStorageError?: (error: Error) => void;
  /** Optional coordinator for guarded at-least-once retries after delivery failure. */
  selfHealing?: SelfHealingEngine;
}

export interface ReliableOutboxEntry<T = unknown> {
  id: string;
  gameId: string;
  roomId: string;
  type: string;
  payload: T;
  createdAt: number;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function createId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `outbox_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

/**
 * Persistent at-least-once queue for reliable GameLink messages.
 *
 * Entries are stored before transmission and removed only after a transport ACK.
 * Replayed entries retain their outbox ID, but each PeerConnection transmission
 * receives a new transport message ID. Applications should make handlers
 * idempotent when duplicate processing would be harmful.
 */
export class ReliableOutbox {
  private readonly entries: Collection<ReliableOutboxEntry>;
  private readonly collectionName: string;
  private peer: PeerConnection | undefined;
  private unsubscribeAck: (() => void) | undefined;
  private unsubscribeFailed: (() => void) | undefined;
  private unsubscribeReady: (() => void) | undefined;
  private readonly inFlight = new Map<string, string>();
  private flushPromise: Promise<number> | undefined;
  private closed = false;
  private unregisterSelfHealingRepair: (() => void) | undefined;
  private readonly selfHealingRepairId: string;

  constructor(
    private readonly database: Database,
    private readonly options: ReliableOutboxOptions
  ) {
    if (!options.gameId.trim()) throw new TypeError("gameId must not be empty.");
    if (!options.roomId.trim()) throw new TypeError("roomId must not be empty.");
    for (const [name, value] of Object.entries({
      maxEntries: options.maxEntries,
      maxEntryBytes: options.maxEntryBytes,
      maxInFlight: options.maxInFlight
    })) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new RangeError(`${name} must be a positive safe integer.`);
      }
    }
    this.collectionName = options.collectionName ?? "gamelink_outbox";
    this.entries = database.collection<ReliableOutboxEntry>(this.collectionName);
    this.selfHealingRepairId = `outbox-flush:${options.gameId}:${options.roomId}`;
    if (options.selfHealing?.enabled) {
      this.unregisterSelfHealingRepair = options.selfHealing.registerRepair(this.selfHealingRepairId, async ({ data }) => {
        if (this.closed) return false;
        const failedEntryId = typeof data === "object" && data !== null
          && "entryId" in data && typeof data.entryId === "string" ? data.entryId : undefined;
        if (await this.count() === 0) return true;
        if (!this.peer?.isReady) return false;
        const sent = await this.flush();
        if (sent > 0) return true;
        if (failedEntryId !== undefined && [...this.inFlight.values()].includes(failedEntryId)) return true;
        return (await this.count()) === 0;
      }, "guarded", { maxAttempts: 1 });
    }
  }

  /** Number of persisted entries belonging to this game and room. */
  async count(): Promise<number> {
    return (await this.readEntries()).length;
  }

  /** Persist a reliable message before attempting to transmit it. */
  async enqueue<T>(type: string, payload: T): Promise<string> {
    this.assertOpen();
    if (!type.trim()) throw new TypeError("Message type must not be empty.");
    if (payload === undefined) throw new TypeError("Message payload must not be undefined.");

    let encoded: string;
    try {
      encoded = JSON.stringify({ type, payload });
    } catch (error) {
      throw new TypeError(`Outbox payload is not JSON serializable: ${toError(error).message}`);
    }
    if (encoded === undefined) throw new TypeError("Outbox payload is not JSON serializable.");
    if (new TextEncoder().encode(encoded).byteLength > (this.options.maxEntryBytes ?? 64 * 1024)) {
      throw new RangeError("Outbox entry exceeds the configured maximum size.");
    }
    const id = createId();
    const entry: ReliableOutboxEntry<T> = {
      id,
      gameId: this.options.gameId,
      roomId: this.options.roomId,
      type,
      payload,
      createdAt: Date.now()
    };
    await this.database.transaction([this.collectionName], async transaction => {
      const existing = (await transaction.getAll<ReliableOutboxEntry>(this.collectionName))
        .filter(item => item.gameId === this.options.gameId && item.roomId === this.options.roomId);
      if (existing.length >= (this.options.maxEntries ?? 1000)) {
        throw new Error("Reliable outbox is full.");
      }
      await transaction.set(this.collectionName, this.storageKey(id), entry);
    });
    await this.flush();
    return id;
  }

  /**
   * Attach to a newly negotiated peer. Unacknowledged persisted entries are
   * replayed when its data channels become ready.
   */
  async attach(peer: PeerConnection): Promise<number> {
    this.assertOpen();
    if (peer.gameId !== this.options.gameId || peer.roomId !== this.options.roomId) {
      throw new Error("PeerConnection belongs to a different game or room.");
    }
    this.detach();
    this.peer = peer;
    this.unsubscribeAck = peer.on("messageacknowledged", ({ messageId }) => {
      void this.handleAcknowledgement(messageId).catch(this.reportStorageError);
    });
    this.unsubscribeFailed = peer.on("messagedeliveryfailed", ({ messageId }) => {
      const entryId = this.inFlight.get(messageId);
      this.inFlight.delete(messageId);
      if (peer.isReady && entryId !== undefined && this.options.selfHealing?.enabled) {
        void this.options.selfHealing.report({
          id: this.selfHealingRepairId,
          reason: "A reliable outbox message exhausted its transport delivery attempts.",
          data: { entryId }
        }).catch(() => undefined);
      }
    });
    this.unsubscribeReady = peer.on("channelsready", () => {
      void this.flush().catch(this.reportStorageError);
    });
    return peer.isReady ? this.flush() : 0;
  }

  /** Retry persisted entries on the currently attached, ready peer. */
  flush(): Promise<number> {
    this.assertOpen();
    if (this.flushPromise) return this.flushPromise;
    this.flushPromise = this.flushPending().finally(() => {
      this.flushPromise = undefined;
    });
    return this.flushPromise;
  }

  /** Detach the peer without deleting persisted messages. */
  detach(): void {
    this.unsubscribeAck?.();
    this.unsubscribeFailed?.();
    this.unsubscribeReady?.();
    this.unsubscribeAck = undefined;
    this.unsubscribeFailed = undefined;
    this.unsubscribeReady = undefined;
    this.peer = undefined;
    this.inFlight.clear();
  }

  /** Release listeners. Persisted entries are deliberately retained. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    this.unregisterSelfHealingRepair?.();
    this.unregisterSelfHealingRepair = undefined;
  }

  private async flushPending(): Promise<number> {
    const peer = this.peer;
    if (!peer || !peer.isReady) return 0;
    const queued = (await this.readEntries()).sort((a, b) => a.createdAt - b.createdAt);
    let sent = 0;
    for (const entry of queued) {
      if (this.peer !== peer) break;
      if (this.inFlight.size >= (this.options.maxInFlight ?? 64)) break;
      if ([...this.inFlight.values()].includes(entry.id)) continue;
      try {
        const messageId = peer.send(entry.type, entry.payload, "reliable");
        this.inFlight.set(messageId, entry.id);
        sent += 1;
      } catch {
        // Keep the durable entry. A later channelsready event or explicit flush retries it.
        break;
      }
    }
    return sent;
  }

  private async handleAcknowledgement(messageId: string): Promise<void> {
    const entryId = this.inFlight.get(messageId);
    if (!entryId) return;
    this.inFlight.delete(messageId);
    await this.entries.delete(this.storageKey(entryId));
    await this.flush();
  }

  private async readEntries(): Promise<ReliableOutboxEntry[]> {
    const entries = await this.entries.getAll();
    return entries.filter(entry =>
      entry.gameId === this.options.gameId && entry.roomId === this.options.roomId
    );
  }

  private storageKey(id: string): string {
    return `${this.options.gameId}:${this.options.roomId}:${id}`;
  }

  private reportStorageError = (error: unknown): void => {
    this.options.onStorageError?.(toError(error));
  };

  private assertOpen(): void {
    if (this.closed) throw new Error("ReliableOutbox has been closed.");
  }
}
