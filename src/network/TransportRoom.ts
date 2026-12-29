import { EventEmitter } from "../core/EventEmitter";
import type {
  PlatformDeliveryMode,
  PlatformTransportAdapter,
  PlatformTransportConnection,
  PlatformTransportOptions
} from "../core/PlatformAdapter";
import {
  GAME_LINK_PROTOCOL,
  GAME_LINK_PROTOCOL_VERSION,
  isMessageEnvelope
} from "./protocol";
import type { MessageEnvelope } from "./protocol";

export interface TransportRoomOptions {
  gameId: string;
  roomId: string;
  localPlayerId: string;
  transport: PlatformTransportAdapter;
  maxPeers?: number;
  /** Optional automatic transport reconnect. Disabled unless explicitly enabled. */
  reconnect?: { enabled?: boolean; maxAttempts?: number; initialDelayMs?: number; maxDelayMs?: number };
}

export interface TransportRoomEvents {
  peerjoin: { playerId: string };
  peerready: { playerId: string };
  peerleave: { playerId: string };
  message: { playerId: string; message: MessageEnvelope };
  statechange: { playerId: string; state: PlatformTransportConnection["state"] };
  error: { playerId: string; error: Error };
  peerreconnecting: { playerId: string; attempt: number; delayMs: number };
  peerreconnected: { playerId: string; attempt: number };
  reconnectfailed: { playerId: string; attempt: number; error: Error };
  close: undefined;
}

export interface TransportRoomBroadcastResult {
  sent: Array<{ playerId: string; messageId: string }>;
  failed: Array<{ playerId: string; error: Error }>;
}

interface TransportPeerEntry {
  connection: PlatformTransportConnection;
  disposers: Array<() => void>;
  ready: boolean;
  connectOptions: Omit<PlatformTransportOptions, "peerId">;
  reconnectAttempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  reconnecting: boolean;
  pendingReconnectAttempt: number | undefined;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * A transport-first room lifecycle. The application supplies a transport adapter
 * (and therefore owns signaling/peer discovery); this class owns peer membership,
 * message framing, presence events and deterministic cleanup.
 */
export class TransportRoom {
  readonly events = new EventEmitter<TransportRoomEvents>();
  private readonly peers = new Map<string, TransportPeerEntry>();
  private closed = false;
  private sequence = 0;
  readonly maxPeers: number;

  constructor(readonly options: TransportRoomOptions) {
    if (!options.gameId.trim()) throw new TypeError("gameId must not be empty.");
    if (!options.roomId.trim()) throw new TypeError("roomId must not be empty.");
    if (!options.localPlayerId.trim()) throw new TypeError("localPlayerId must not be empty.");
    if (!options.transport || typeof options.transport.connect !== "function") {
      throw new TypeError("A platform transport adapter is required.");
    }
    this.maxPeers = options.maxPeers ?? 8;
    if (!Number.isSafeInteger(this.maxPeers) || this.maxPeers <= 0) {
      throw new RangeError("maxPeers must be a positive safe integer.");
    }
    const reconnect = options.reconnect;
    for (const [name, value] of Object.entries({
      maxAttempts: reconnect?.maxAttempts,
      initialDelayMs: reconnect?.initialDelayMs,
      maxDelayMs: reconnect?.maxDelayMs
    })) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new RangeError(`reconnect.${name} must be a positive safe integer.`);
      }
    }
    if ((reconnect?.maxDelayMs ?? 15_000) < (reconnect?.initialDelayMs ?? 500)) {
      throw new RangeError("reconnect.maxDelayMs must be >= reconnect.initialDelayMs.");
    }
  }

  on<K extends keyof TransportRoomEvents>(
    event: K,
    listener: (payload: TransportRoomEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  get peerCount(): number {
    return this.peers.size;
  }

  get playerIds(): string[] {
    return [...this.peers.keys()];
  }

  /** Peers whose current transport can send messages. */
  get readyPlayerIds(): string[] {
    return [...this.peers].filter(([, entry]) => entry.ready && entry.connection.state === "open").map(([id]) => id);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async connectPeer(
    remotePlayerId: string,
    options: Omit<PlatformTransportOptions, "peerId"> = {}
  ): Promise<void> {
    this.assertOpen();
    if (!remotePlayerId.trim()) throw new TypeError("remotePlayerId must not be empty.");
    if (remotePlayerId === this.options.localPlayerId) {
      throw new Error("A room cannot connect the local player as a remote peer.");
    }
    if (this.peers.has(remotePlayerId)) {
      throw new Error(`Player "${remotePlayerId}" is already connected to this room.`);
    }
    if (this.peers.size >= this.maxPeers) throw new Error("Room has reached its maximum peer count.");

    const connection = await this.options.transport.connect({ ...options, peerId: remotePlayerId });
    if (this.closed || this.peers.has(remotePlayerId) || this.peers.size >= this.maxPeers) {
      await connection.close();
      if (this.closed) throw new Error("Room was closed while the peer was connecting.");
      throw new Error(`Player "${remotePlayerId}" could not join because room membership changed.`);
    }
    if (connection.state === "closed" || connection.state === "failed") {
      await connection.close();
      throw new Error(`Transport connection is already ${connection.state}.`);
    }

    const entry: TransportPeerEntry = {
      connection, disposers: [], ready: false, connectOptions: { ...options },
      reconnectAttempts: 0, reconnecting: false, reconnectTimer: undefined, pendingReconnectAttempt: undefined
    };
    this.peers.set(remotePlayerId, entry);
    this.events.emit("peerjoin", { playerId: remotePlayerId });
    this.bindConnection(remotePlayerId, entry, connection);
  }

  removePeer(remotePlayerId: string, closeConnection = true): boolean {
    const entry = this.peers.get(remotePlayerId);
    if (!entry) return false;
    this.peers.delete(remotePlayerId);
    if (entry.reconnectTimer !== undefined) clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = undefined;
    entry.reconnecting = false;
    for (const dispose of entry.disposers.splice(0)) dispose();
    if (closeConnection) {
      void Promise.resolve(entry.connection.close()).catch(error => {
        this.events.emit("error", { playerId: remotePlayerId, error: toError(error) });
      });
    }
    this.events.emit("peerleave", { playerId: remotePlayerId });
    return true;
  }

  sendTo<T>(remotePlayerId: string, type: string, payload: T, delivery: PlatformDeliveryMode = "reliable"): string {
    this.assertOpen();
    const entry = this.peers.get(remotePlayerId);
    if (!entry) throw new Error(`Player "${remotePlayerId}" is not connected to this room.`);
    return this.send(entry.connection, type, payload, delivery);
  }

  broadcast<T>(
    type: string,
    payload: T,
    delivery: PlatformDeliveryMode = "reliable"
  ): TransportRoomBroadcastResult {
    this.assertOpen();
    const result: TransportRoomBroadcastResult = { sent: [], failed: [] };
    for (const [playerId, entry] of this.peers) {
      try {
        result.sent.push({ playerId, messageId: this.send(entry.connection, type, payload, delivery) });
      } catch (error) {
        result.failed.push({ playerId, error: toError(error) });
      }
    }
    return result;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const playerId of [...this.peers.keys()]) this.removePeer(playerId);
    this.events.emit("close", undefined);
    this.events.removeAllListeners();
  }

  private send<T>(
    connection: PlatformTransportConnection,
    type: string,
    payload: T,
    delivery: PlatformDeliveryMode
  ): string {
    if (!type.trim()) throw new TypeError("Message type must not be empty.");
    if (payload === undefined) throw new TypeError("Message payload must not be undefined.");
    if (connection.state !== "open") throw new Error("Transport connection is not open.");
    const sequence = ++this.sequence;
    const messageId = `${this.options.localPlayerId}:${sequence}`;
    const envelope: MessageEnvelope<T> = {
      protocol: GAME_LINK_PROTOCOL,
      protocolVersion: GAME_LINK_PROTOCOL_VERSION,
      gameId: this.options.gameId,
      roomId: this.options.roomId,
      messageId,
      senderId: this.options.localPlayerId,
      sequence,
      sentAt: Date.now(),
      type,
      delivery,
      payload
    };
    let encoded: string;
    try {
      encoded = JSON.stringify(envelope);
    } catch (error) {
      throw new TypeError(`Message payload is not JSON serializable: ${toError(error).message}`);
    }
    if (encoded === undefined) throw new TypeError("Message payload is not JSON serializable.");
    connection.send(new TextEncoder().encode(encoded), delivery);
    return messageId;
  }

  private handlePeerState(
    playerId: string,
    entry: TransportPeerEntry,
    state: PlatformTransportConnection["state"]
  ): void {
    if (this.peers.get(playerId) !== entry) return;
    this.events.emit("statechange", { playerId, state });
    if (state === "open") {
      if (entry.reconnectTimer !== undefined) {
        clearTimeout(entry.reconnectTimer);
        entry.reconnectTimer = undefined;
      }
      if (!entry.ready) {
        entry.ready = true;
        this.events.emit("peerready", { playerId });
      }
      if (entry.pendingReconnectAttempt !== undefined) {
        const attempt = entry.pendingReconnectAttempt;
        entry.pendingReconnectAttempt = undefined;
        entry.reconnectAttempts = 0;
        this.events.emit("peerreconnected", { playerId, attempt });
      }
    } else {
      entry.ready = false;
    }
    if (state === "closed" || state === "failed") {
      if (this.options.reconnect?.enabled) this.scheduleReconnect(playerId, entry);
      else this.removePeer(playerId, false);
    }
  }

  private bindConnection(playerId: string, entry: TransportPeerEntry, connection: PlatformTransportConnection): void {
    entry.connection = connection;
    entry.ready = false;
    for (const dispose of entry.disposers.splice(0)) dispose();
    entry.disposers.push(connection.onMessage(message => {
      if (this.peers.get(playerId) !== entry || entry.connection !== connection) return;
      if (message.senderId !== playerId) {
        this.events.emit("error", { playerId, error: new Error("Transport senderId does not match the connected player ID.") });
        return;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(new TextDecoder().decode(message.data)); }
      catch {
        this.events.emit("error", { playerId, error: new Error("Received an invalid transport message frame.") });
        return;
      }
      if (!isMessageEnvelope(parsed)) {
        this.events.emit("error", { playerId, error: new Error("Received an invalid GameLink message envelope.") });
        return;
      }
      if (parsed.gameId !== this.options.gameId || parsed.roomId !== this.options.roomId) {
        this.events.emit("error", { playerId, error: new Error("Received a message for a different game or room.") });
        return;
      }
      if (parsed.senderId !== playerId || parsed.delivery !== message.delivery) {
        this.events.emit("error", { playerId, error: new Error("Transport message identity or delivery mode does not match its envelope.") });
        return;
      }
      this.events.emit("message", { playerId, message: parsed });
    }));
    let installingStateListener = true;
    let initialState: PlatformTransportConnection["state"] = connection.state;
    entry.disposers.push(connection.onStateChange(state => {
      initialState = state;
      if (!installingStateListener && entry.connection === connection) this.handlePeerState(playerId, entry, state);
    }));
    installingStateListener = false;
    this.handlePeerState(playerId, entry, initialState);
  }

  private scheduleReconnect(playerId: string, entry: TransportPeerEntry): void {
    if (this.closed || this.peers.get(playerId) !== entry || entry.reconnectTimer !== undefined || entry.reconnecting) return;
    const config = this.options.reconnect;
    if (!config?.enabled) return;
    const maxAttempts = config.maxAttempts ?? 5;
    if (entry.reconnectAttempts >= maxAttempts) {
      this.removePeer(playerId, false);
      return;
    }
    const attempt = entry.reconnectAttempts + 1;
    const delayMs = Math.min((config.initialDelayMs ?? 500) * 2 ** (attempt - 1), config.maxDelayMs ?? 15_000);
    this.events.emit("peerreconnecting", { playerId, attempt, delayMs });
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = undefined;
      void this.reconnectPeer(playerId, entry);
    }, delayMs);
  }

  private async reconnectPeer(playerId: string, entry: TransportPeerEntry): Promise<void> {
    if (this.closed || this.peers.get(playerId) !== entry || entry.reconnecting) return;
    entry.reconnecting = true;
    const attempt = ++entry.reconnectAttempts;
    let retry = false;
    try {
      const replacement = await this.options.transport.connect({ ...entry.connectOptions, peerId: playerId });
      if (this.closed || this.peers.get(playerId) !== entry) {
        await replacement.close();
        return;
      }
      if (replacement.state === "closed" || replacement.state === "failed") {
        await replacement.close();
        throw new Error(`Replacement transport connection is already ${replacement.state}.`);
      }
      const previous = entry.connection;
      entry.pendingReconnectAttempt = attempt;
      this.bindConnection(playerId, entry, replacement);
      if (previous !== replacement) {
        void Promise.resolve(previous.close()).catch(error => {
          this.events.emit("error", { playerId, error: toError(error) });
        });
      }
    } catch (error) {
      const normalized = toError(error);
      this.events.emit("reconnectfailed", { playerId, attempt, error: normalized });
      this.events.emit("error", { playerId, error: normalized });
      retry = true;
    } finally {
      entry.reconnecting = false;
      if (retry && this.peers.get(playerId) === entry) {
        if (entry.reconnectAttempts >= (this.options.reconnect?.maxAttempts ?? 5)) {
          this.removePeer(playerId, false);
        } else {
          this.scheduleReconnect(playerId, entry);
        }
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("TransportRoom has been closed.");
  }
}
