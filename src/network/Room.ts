import { EventEmitter } from "../core/EventEmitter";
import type { PeerConnection, PeerConnectionEvents } from "./PeerConnection";
import type { DeliveryMode, MessageEnvelope } from "./protocol";

export interface RoomOptions {
  gameId: string;
  roomId: string;
  localPlayerId: string;
  maxPeers?: number;
}

export interface RoomBroadcastResult {
  sent: Array<{ playerId: string; messageId: string }>;
  failed: Array<{ playerId: string; error: Error }>;
}

export interface RoomEvents {
  peerjoin: { playerId: string };
  peerready: { playerId: string };
  peerleave: { playerId: string };
  message: { playerId: string; message: MessageEnvelope };
  statechange: { playerId: string; state: RTCPeerConnectionState };
  error: { playerId: string; error: Error };
  close: undefined;
}

interface PeerEntry {
  connection: PeerConnection;
  disposers: Array<() => void>;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * A small host-side container for already-negotiated WebRTC peer connections.
 *
 * Room does not discover peers, exchange signaling data, authenticate identities,
 * or provide persistence/reconnection. The caller supplies the expected remote
 * player ID when attaching each connection.
 */
export class Room {
  readonly events = new EventEmitter<RoomEvents>();
  private readonly peers = new Map<string, PeerEntry>();
  private closed = false;
  readonly maxPeers: number;

  constructor(readonly options: RoomOptions) {
    if (!options.gameId.trim()) throw new TypeError("gameId must not be empty.");
    if (!options.roomId.trim()) throw new TypeError("roomId must not be empty.");
    if (!options.localPlayerId.trim()) throw new TypeError("localPlayerId must not be empty.");

    this.maxPeers = options.maxPeers ?? 8;
    if (!Number.isSafeInteger(this.maxPeers) || this.maxPeers <= 0) {
      throw new RangeError("maxPeers must be a positive safe integer.");
    }
  }

  on<K extends keyof RoomEvents>(event: K, listener: (payload: RoomEvents[K]) => void): () => void {
    return this.events.on(event, listener);
  }

  get peerCount(): number {
    return this.peers.size;
  }

  get playerIds(): string[] {
    return [...this.peers.keys()];
  }

  attachPeer(remotePlayerId: string, connection: PeerConnection): void {
    this.assertOpen();
    if (!remotePlayerId.trim()) throw new TypeError("remotePlayerId must not be empty.");
    if (remotePlayerId === this.options.localPlayerId) {
      throw new Error("A room cannot attach the local player as a remote peer.");
    }
    if (connection.gameId !== this.options.gameId || connection.roomId !== this.options.roomId) {
      throw new Error("PeerConnection belongs to a different game or room.");
    }
    if (connection.playerId !== this.options.localPlayerId) {
      throw new Error("PeerConnection playerId must match the room's localPlayerId.");
    }
    if (connection.connectionState === "closed") {
      throw new Error("Cannot attach a closed PeerConnection.");
    }
    if (this.peers.has(remotePlayerId)) {
      throw new Error(`Player "${remotePlayerId}" is already attached to this room.`);
    }
    if (this.peers.size >= this.maxPeers) {
      throw new Error("Room has reached its maximum peer count.");
    }

    const disposers: Array<() => void> = [];
    const entry: PeerEntry = { connection, disposers };
    this.peers.set(remotePlayerId, entry);

    disposers.push(connection.on("message", message => {
      if (message.senderId !== remotePlayerId) {
        this.events.emit("error", {
          playerId: remotePlayerId,
          error: new Error("Peer message senderId does not match the attached player ID.")
        });
        return;
      }
      this.events.emit("message", { playerId: remotePlayerId, message });
    }));
    disposers.push(connection.on("channelsready", () => {\n      this.events.emit("peerready", { playerId: remotePlayerId });\n    }));\n    disposers.push(connection.on("statechange", state => {
      this.events.emit("statechange", { playerId: remotePlayerId, state });
      if (state === "closed") this.removePeer(remotePlayerId, false);
    }));
    disposers.push(connection.on("error", ({ error }) => {
      this.events.emit("error", { playerId: remotePlayerId, error });
    }));
    disposers.push(connection.on("close", () => this.removePeer(remotePlayerId, false)));

    this.events.emit("peerjoin", { playerId: remotePlayerId });\n    if (connection.isReady) this.events.emit("peerready", { playerId: remotePlayerId });
  }

  removePeer(remotePlayerId: string, closeConnection = true): boolean {
    const entry = this.peers.get(remotePlayerId);
    if (!entry) return false;

    this.peers.delete(remotePlayerId);
    for (const dispose of entry.disposers) dispose();
    if (closeConnection) entry.connection.close();
    this.events.emit("peerleave", { playerId: remotePlayerId });
    return true;
  }

  sendTo<T>(remotePlayerId: string, type: string, payload: T, delivery: DeliveryMode = "reliable"): string {
    this.assertOpen();
    const entry = this.peers.get(remotePlayerId);
    if (!entry) throw new Error(`Player "${remotePlayerId}" is not attached to this room.`);
    return entry.connection.send(type, payload, delivery);
  }

  broadcast<T>(type: string, payload: T, delivery: DeliveryMode = "reliable"): RoomBroadcastResult {
    this.assertOpen();
    const result: RoomBroadcastResult = { sent: [], failed: [] };

    for (const [playerId, entry] of this.peers) {
      try {
        result.sent.push({
          playerId,
          messageId: entry.connection.send(type, payload, delivery)
        });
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

  private assertOpen(): void {
    if (this.closed) throw new Error("Room has been closed.");
  }
}
