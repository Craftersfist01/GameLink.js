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
}

export interface TransportRoomEvents {
  peerjoin: { playerId: string };
  peerready: { playerId: string };
  peerleave: { playerId: string };
  message: { playerId: string; message: MessageEnvelope };
  statechange: { playerId: string; state: PlatformTransportConnection["state"] };
  error: { playerId: string; error: Error };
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

    const entry: TransportPeerEntry = { connection, disposers: [], ready: false };
    this.peers.set(remotePlayerId, entry);
    entry.disposers.push(connection.onMessage(message => {
      if (this.peers.get(remotePlayerId) !== entry) return;
      if (message.senderId !== remotePlayerId) {
        this.events.emit("error", {
          playerId: remotePlayerId,
          error: new Error("Transport senderId does not match the connected player ID.")
        });
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(message.data));
      } catch {
        this.events.emit("error", { playerId: remotePlayerId, error: new Error("Received an invalid transport message frame.") });
        return;
      }
      if (!isMessageEnvelope(parsed)) {
        this.events.emit("error", { playerId: remotePlayerId, error: new Error("Received an invalid GameLink message envelope.") });
        return;
      }
      if (parsed.gameId !== this.options.gameId || parsed.roomId !== this.options.roomId) {
        this.events.emit("error", { playerId: remotePlayerId, error: new Error("Received a message for a different game or room.") });
        return;
      }
      if (parsed.senderId !== remotePlayerId || parsed.delivery !== message.delivery) {
        this.events.emit("error", { playerId: remotePlayerId, error: new Error("Transport message identity or delivery mode does not match its envelope.") });
        return;
      }
      this.events.emit("message", { playerId: remotePlayerId, message: parsed });
    }));

    let installingStateListener = true;
    let initialState: PlatformTransportConnection["state"] = connection.state;
    const unsubscribeState = connection.onStateChange(state => {
      initialState = state;
      if (!installingStateListener) this.handlePeerState(remotePlayerId, entry, state);
    });
    entry.disposers.push(unsubscribeState);
    this.events.emit("peerjoin", { playerId: remotePlayerId });
    installingStateListener = false;
    this.handlePeerState(remotePlayerId, entry, initialState);
  }

  removePeer(remotePlayerId: string, closeConnection = true): boolean {
    const entry = this.peers.get(remotePlayerId);
    if (!entry) return false;
    this.peers.delete(remotePlayerId);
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
    if (state === "open" && !entry.ready) {
      entry.ready = true;
      this.events.emit("peerready", { playerId });
    } else if (state !== "open") {
      entry.ready = false;
    }
    if (state === "closed" || state === "failed") this.removePeer(playerId, false);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("TransportRoom has been closed.");
  }
}
