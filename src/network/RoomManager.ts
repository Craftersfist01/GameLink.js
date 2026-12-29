import { EventEmitter } from "../core/EventEmitter";
import type { PlatformTransportAdapter } from "../core/PlatformAdapter";
import { MeshCrdtSync } from "./MeshCrdtSync";
import type { MeshCrdtSyncOptions } from "./MeshCrdtSync";
import { PersistentMeshCrdtSync } from "./PersistentMeshCrdtSync";
import type { Database } from "../database/Database";
import { Lobby } from "./Lobby";
import type { LobbyOptions } from "./Lobby";
import { RoomSession } from "./RoomSession";
import type { RoomSessionOptions } from "./RoomSession";
import { TransportRoom } from "./TransportRoom";
import type { TransportRoomOptions } from "./TransportRoom";

export interface ManagedRoomOptions {
  readonly gameId: string;
  readonly roomId: string;
  readonly localPlayerId: string;
  readonly localPlayerName?: string;
  readonly transport: PlatformTransportAdapter;
  readonly maxPeers?: number;
  readonly reconnect?: TransportRoomOptions["reconnect"];
}

export interface JoinRoomOptions extends ManagedRoomOptions {
  /** Expected host ID. This is a peer assertion, not cryptographic authentication. */
  readonly hostPlayerId: string;
}

export interface ManagedRoomEvents {
  close: undefined;
}

export class ManagedRoom {
  readonly events = new EventEmitter<ManagedRoomEvents>();
  readonly transport: TransportRoom;
  readonly session: RoomSession;
  private lobbyInstance: Lobby | undefined;
  private closed = false;
  private syncInstance: MeshCrdtSync | PersistentMeshCrdtSync | undefined;
  private syncOpening = false;

  constructor(
    options: ManagedRoomOptions,
    readonly hostPlayerId: string,
    private readonly onClose: (room: ManagedRoom) => void
  ) {
    this.transport = new TransportRoom({
      gameId: options.gameId,
      roomId: options.roomId,
      localPlayerId: options.localPlayerId,
      transport: options.transport,
      ...(options.maxPeers === undefined ? {} : { maxPeers: options.maxPeers }),
      ...(options.reconnect === undefined ? {} : { reconnect: options.reconnect })
    });
    this.session = new RoomSession({
      room: this.transport,
      localPlayerId: options.localPlayerId,
      hostPlayerId,
      ...(options.localPlayerName === undefined ? {} : { localPlayerName: options.localPlayerName })
    });
    this.transport.on("close", () => this.finishClose());
  }

  get gameId(): string { return this.transport.options.gameId; }
  get roomId(): string { return this.transport.options.roomId; }
  get localPlayerId(): string { return this.transport.options.localPlayerId; }
  get isClosed(): boolean { return this.closed || this.transport.isClosed; }
  get lobby(): Lobby | undefined { return this.lobbyInstance; }

  on<K extends keyof ManagedRoomEvents>(
    event: K,
    listener: (payload: ManagedRoomEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  /** Connects a peer using the injected adapter; signaling remains adapter-owned. */
  connectPeer(playerId: string): Promise<void> {
    this.assertOpen();
    return this.transport.connectPeer(playerId);
  }

  removePeer(playerId: string): boolean {
    this.assertOpen();
    return this.transport.removePeer(playerId);
  }

  /** Open one room-scoped CRDT session, optionally backed by a database. */
  async createSync(options: MeshCrdtSyncOptions & { database?: Database } = {}): Promise<MeshCrdtSync | PersistentMeshCrdtSync> {
    this.assertOpen();
    if (this.syncInstance || this.syncOpening) throw new Error("A sync session already exists for this room.");
    this.syncOpening = true;
    try {
      const { database, ...syncOptions } = options;
      const sync = database
        ? await PersistentMeshCrdtSync.open(this.transport, database, syncOptions)
        : new MeshCrdtSync(this.transport, syncOptions);
      if (this.isClosed) {
        await sync.close();
        throw new Error("ManagedRoom closed while opening synchronization.");
      }
      this.syncInstance = sync;
      return sync;
    } finally {
      this.syncOpening = false;
    }
  }

  /** Flush durable state before leaving the room. */
  async leaveAsync(): Promise<void> {
    try {
      await this.syncInstance?.close();
    } finally {
      this.leave();
    }
  }

  createLobby(options: Omit<LobbyOptions, "session" | "hostPlayerId"> = {}): Lobby {
    this.assertOpen();
    if (this.lobbyInstance) throw new Error("A lobby already exists for this room.");
    if (!this.session.getPlayer(this.hostPlayerId)) {
      throw new Error("The configured host must be connected before the lobby is created.");
    }
    this.lobbyInstance = new Lobby({
      ...options,
      session: this.session,
      hostPlayerId: this.hostPlayerId
    });
    this.lobbyInstance.on("close", () => { this.lobbyInstance = undefined; });
    return this.lobbyInstance;
  }

  leave(): void {
    if (this.closed) return;
    const sync = this.syncInstance;
    this.syncInstance = undefined;
    if (sync) void Promise.resolve(sync.close()).catch(() => undefined);
    this.lobbyInstance?.close();
    this.lobbyInstance = undefined;
    this.session.close();
    this.transport.close();
    this.finishClose();
  }

  private finishClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.lobbyInstance?.close();
    this.lobbyInstance = undefined;
    this.session.close();
    this.onClose(this);
    this.events.emit("close", undefined);
    this.events.removeAllListeners();
  }

  private assertOpen(): void {
    if (this.isClosed) throw new Error("ManagedRoom has been closed.");
  }
}

export interface RoomManagerEvents {
  roomcreate: { room: ManagedRoom };
  roomjoin: { room: ManagedRoom };
  roomleave: { gameId: string; roomId: string };
  error: { gameId: string; roomId: string; error: Error };
}

/**
 * Owns multiple local room sessions. It does not start a server or perform
 * signaling itself: callers inject a transport adapter (manual QR, WebRTC or
 * optional signaling-backed adapter) and authenticate peers before connecting.
 */
export class RoomManager {
  readonly events = new EventEmitter<RoomManagerEvents>();
  private readonly rooms = new Map<string, ManagedRoom>();
  private destroyed = false;

  on<K extends keyof RoomManagerEvents>(
    event: K,
    listener: (payload: RoomManagerEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  get roomCount(): number { return this.rooms.size; }

  getRooms(): ManagedRoom[] {
    return [...this.rooms.values()];
  }

  getRoom(gameId: string, roomId: string): ManagedRoom | undefined {
    return this.rooms.get(this.key(gameId, roomId));
  }

  createRoom(options: ManagedRoomOptions): ManagedRoom {
    this.assertActive();
    const room = this.open(options, options.localPlayerId);
    this.events.emit("roomcreate", { room });
    return room;
  }

  joinRoom(options: JoinRoomOptions): ManagedRoom {
    this.assertActive();
    if (typeof options.hostPlayerId !== "string" || !options.hostPlayerId.trim()
      || options.hostPlayerId === options.localPlayerId) {
      throw new TypeError("joinRoom requires a hostPlayerId different from the local player.");
    }
    const room = this.open(options, options.hostPlayerId);
    this.events.emit("roomjoin", { room });
    return room;
  }

  leaveRoom(gameId: string, roomId: string): boolean {
    const room = this.rooms.get(this.key(gameId, roomId));
    if (!room) return false;
    room.leave();
    return true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const room of [...this.rooms.values()]) room.leave();
    this.rooms.clear();
    this.events.removeAllListeners();
  }

  private open(options: ManagedRoomOptions, hostPlayerId: string): ManagedRoom {
    if (!options || typeof options !== "object") throw new TypeError("Room options are required.");
    for (const [name, value] of Object.entries({
      gameId: options.gameId,
      roomId: options.roomId,
      localPlayerId: options.localPlayerId
    })) {
      if (typeof value !== "string" || !value.trim() || value.length > 128) {
        throw new TypeError(`${name} must contain 1 to 128 characters.`);
      }
    }
    const key = this.key(options.gameId, options.roomId);
    if (this.rooms.has(key)) throw new Error(`Room "${options.roomId}" is already managed for game "${options.gameId}".`);
    const room = new ManagedRoom(options, hostPlayerId, closed => {
      if (this.rooms.get(key) !== closed) return;
      this.rooms.delete(key);
      this.events.emit("roomleave", { gameId: closed.gameId, roomId: closed.roomId });
    });
    this.rooms.set(key, room);
    room.on("close", () => {
      // The manager's callback removes the room before this event is emitted.
    });
    return room;
  }

  private key(gameId: string, roomId: string): string {
    if (typeof gameId !== "string" || !gameId.trim()
      || typeof roomId !== "string" || !roomId.trim()) {
      throw new TypeError("gameId and roomId must not be empty.");
    }
    return `${gameId.length}:${gameId}${roomId}`;
  }

  private assertActive(): void {
    if (this.destroyed) throw new Error("RoomManager has been destroyed.");
  }
}
