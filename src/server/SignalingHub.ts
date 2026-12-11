import { EventEmitter } from "../core/EventEmitter";

export interface SignalingIdentity {
  playerId: string;
}

export interface SignalingIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface SignalingSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (data: string) => void): () => void;
  onClose(listener: () => void): () => void;
}

export interface SignalingJoinContext {
  gameId: string;
  roomId: string;
  playerId: string;
}

export interface SignalingHubOptions {
  authenticate(token: string): Promise<SignalingIdentity> | SignalingIdentity;
  getIceServers?(context: SignalingJoinContext): Promise<SignalingIceServer[]> | SignalingIceServer[];
  maxMessageBytes?: number;
  maxRooms?: number;
  maxPlayersPerRoom?: number;
}

export interface SignalingHubEvents {
  join: SignalingJoinContext;
  leave: SignalingJoinContext;
  error: { error: Error; gameId?: string; roomId?: string; playerId?: string };
}

interface JoinedClient {
  socket: SignalingSocket;
  context: SignalingJoinContext;
  disposers: Array<() => void>;
}

interface SignalingRoom {
  clients: Map<string, JoinedClient>;
}

const SIGNAL_PROTOCOL = "gamelink-signaling";
const SIGNAL_VERSION = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128;
}

function roomKey(gameId: string, roomId: string): string {
  return JSON.stringify([gameId, roomId]);
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/**
 * Transport-neutral WebSocket signaling hub.
 *
 * The hosting application adapts its WebSocket implementation to SignalingSocket.
 * Player IDs come only from the authenticate callback, never from client payloads.
 * This service exchanges signaling data; it does not relay game DataChannel traffic.
 */
export class SignalingHub {
  readonly events = new EventEmitter<SignalingHubEvents>();
  private readonly rooms = new Map<string, SignalingRoom>();
  private readonly clients = new Set<JoinedClient>();
  private membershipQueue: Promise<void> = Promise.resolve();
  private readonly maxMessageBytes: number;
  private readonly maxRooms: number;
  private readonly maxPlayersPerRoom: number;
  private closed = false;

  constructor(private readonly options: SignalingHubOptions) {
    this.maxMessageBytes = options.maxMessageBytes ?? 64 * 1024;
    this.maxRooms = options.maxRooms ?? 1000;
    this.maxPlayersPerRoom = options.maxPlayersPerRoom ?? 8;
    for (const [name, value] of Object.entries({
      maxMessageBytes: this.maxMessageBytes,
      maxRooms: this.maxRooms,
      maxPlayersPerRoom: this.maxPlayersPerRoom
    })) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive safe integer.`);
      }
    }
  }

  on<K extends keyof SignalingHubEvents>(
    event: K,
    listener: (payload: SignalingHubEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  attach(socket: SignalingSocket): () => void {
    this.assertOpen();
    const client: JoinedClient = {
      socket,
      context: { gameId: "", roomId: "", playerId: "" },
      disposers: []
    };
    this.clients.add(client);

    let queue = Promise.resolve();
    client.disposers.push(socket.onMessage(data => {
      queue = queue.then(() => this.handleMessage(client, data)).catch(error => {
        this.report(error, client);
      });
    }));
    client.disposers.push(socket.onClose(() => this.detach(client)));
    return () => this.detach(client);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const client of [...this.clients]) {
      this.detach(client);
      try {
        client.socket.close(1001, "Signaling hub shutting down");
      } catch {
        // The socket may already have been closed by the transport.
      }
    }
    this.rooms.clear();
    this.events.removeAllListeners();
  }

  private async handleMessage(client: JoinedClient, raw: string): Promise<void> {
    if (this.closed || !this.clients.has(client)) return;
    if (typeof raw !== "string" || byteLength(raw) > this.maxMessageBytes) {
      this.reject(client, "Message exceeds the configured size limit.");
      return;
    }

    let input: unknown;
    try {
      input = JSON.parse(raw);
    } catch {
      this.reject(client, "Expected a JSON signaling message.");
      return;
    }
    if (!isRecord(input) || input.protocol !== SIGNAL_PROTOCOL || input.version !== SIGNAL_VERSION) {
      this.reject(client, "Invalid or unsupported signaling protocol.");
      return;
    }

    if (input.type === "join") {
      await this.join(client, input);
      return;
    }
    if (input.type === "leave") {
      this.detach(client);
      return;
    }
    if (input.type === "offer" || input.type === "answer" || input.type === "ice") {
      this.relay(client, input);
      return;
    }
    this.reject(client, "Unknown signaling message type.");
  }

  private join(client: JoinedClient, input: Record<string, unknown>): Promise<void> {
    const task = this.membershipQueue.then(() => this.joinSerial(client, input));
    this.membershipQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  private async joinSerial(client: JoinedClient, input: Record<string, unknown>): Promise<void> {
    if (this.closed || !this.clients.has(client)) return;
    if (client.context.playerId) {
      this.reject(client, "Socket has already joined a room.");
      return;
    }
    if (!isId(input.gameId) || !isId(input.roomId) || typeof input.token !== "string" || input.token.length === 0) {
      this.reject(client, "Join requires gameId, roomId and an authentication token.");
      return;
    }

    let identity: SignalingIdentity;
    try {
      identity = await this.options.authenticate(input.token);
    } catch {
      this.reject(client, "Authentication failed.", 1008);
      return;
    }
    if (this.closed || !this.clients.has(client)) return;
    if (!identity || !isId(identity.playerId)) {
      this.reject(client, "Authentication returned an invalid player identity.", 1008);
      return;
    }

    const context: SignalingJoinContext = {
      gameId: input.gameId,
      roomId: input.roomId,
      playerId: identity.playerId
    };
    const key = roomKey(context.gameId, context.roomId);
    let room = this.rooms.get(key);
    if (!room && this.rooms.size >= this.maxRooms) {
      this.reject(client, "Signaling server has reached its room limit.", 1013);
      return;
    }
    if (room?.clients.has(context.playerId)) {
      this.reject(client, "This player is already connected to the room.", 1008);
      return;
    }
    if (room && room.clients.size >= this.maxPlayersPerRoom) {
      this.reject(client, "Room is full.", 1008);
      return;
    }

    let iceServers: SignalingIceServer[] = [];
    try {
      iceServers = await this.options.getIceServers?.(context) ?? [];
    } catch (error) {
      this.report(error, client);
      this.reject(client, "Could not provision ICE server credentials.", 1011);
      return;
    }
    if (this.closed || !this.clients.has(client)) return;
    if (!Array.isArray(iceServers) || iceServers.some(server => !isRecord(server)
      || !(typeof server.urls === "string" || (Array.isArray(server.urls) && server.urls.every(url => typeof url === "string")))
      || (server.username !== undefined && typeof server.username !== "string")
      || (server.credential !== undefined && typeof server.credential !== "string"))) {
      this.reject(client, "ICE server provider returned an invalid result.", 1011);
      return;
    }

    room ??= { clients: new Map() };
    this.rooms.set(key, room);
    client.context = context;
    room.clients.set(context.playerId, client);

    this.send(client, {
      type: "joined",
      gameId: context.gameId,
      roomId: context.roomId,
      playerId: context.playerId,
      peers: [...room.clients.keys()].filter(playerId => playerId !== context.playerId),
      iceServers
    });
    this.broadcast(room, client, {
      type: "peer-joined",
      gameId: context.gameId,
      roomId: context.roomId,
      playerId: context.playerId
    });
    this.events.emit("join", context);
  }

  private relay(client: JoinedClient, input: Record<string, unknown>): void {
    const context = client.context;
    if (!context.playerId) {
      this.reject(client, "Join a room before sending signaling data.");
      return;
    }
    if (!isId(input.targetPlayerId)) {
      this.reject(client, "Signaling message requires targetPlayerId.");
      return;
    }
    if (input.type === "offer" || input.type === "answer") {
      if (typeof input.sdp !== "string" || input.sdp.length === 0) {
        this.reject(client, "Offer and answer messages require SDP.");
        return;
      }
    } else if (!isRecord(input.candidate)) {
      this.reject(client, "ICE messages require a candidate object.");
      return;
    }

    const room = this.rooms.get(roomKey(context.gameId, context.roomId));
    const target = room?.clients.get(input.targetPlayerId);
    if (!target) {
      this.send(client, { type: "error", error: "Target player is not in this room." });
      return;
    }
    const payload: Record<string, unknown> = {
      type: input.type,
      gameId: context.gameId,
      roomId: context.roomId,
      fromPlayerId: context.playerId
    };
    if (input.type === "ice") payload.candidate = input.candidate;
    else payload.sdp = input.sdp;
    this.send(target, payload);
  }

  private broadcast(room: SignalingRoom, except: JoinedClient, payload: unknown): void {
    for (const client of room.clients.values()) {
      if (client !== except) this.send(client, payload);
    }
  }

  private send(client: JoinedClient, payload: unknown): void {
    try {
      const encoded = JSON.stringify({ protocol: SIGNAL_PROTOCOL, version: SIGNAL_VERSION, ...payload as object });
      if (byteLength(encoded) > this.maxMessageBytes) {
        throw new RangeError("Outgoing signaling message exceeds the configured size limit.");
      }
      client.socket.send(encoded);
    } catch (error) {
      this.report(error, client);
      this.detach(client);
    }
  }

  private reject(client: JoinedClient, message: string, code = 1008): void {
    this.send(client, { type: "error", error: message });
    this.detach(client);
    try {
      client.socket.close(code, message);
    } catch {
      // Ignore transport close races.
    }
  }

  private detach(client: JoinedClient): void {
    if (!this.clients.delete(client)) return;
    for (const dispose of client.disposers.splice(0)) dispose();
    const context = client.context;
    if (!context.playerId) return;

    const key = roomKey(context.gameId, context.roomId);
    const room = this.rooms.get(key);
    if (!room || room.clients.get(context.playerId) !== client) return;
    room.clients.delete(context.playerId);
    this.broadcast(room, client, {
      type: "peer-left",
      gameId: context.gameId,
      roomId: context.roomId,
      playerId: context.playerId
    });
    if (room.clients.size === 0) this.rooms.delete(key);
    this.events.emit("leave", context);
    client.context = { gameId: "", roomId: "", playerId: "" };
  }

  private report(error: unknown, client: JoinedClient): void {
    this.events.emit("error", {
      error: error instanceof Error ? error : new Error(String(error)),
      ...(client.context.gameId ? { gameId: client.context.gameId } : {}),
      ...(client.context.roomId ? { roomId: client.context.roomId } : {}),
      ...(client.context.playerId ? { playerId: client.context.playerId } : {})
    });
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("SignalingHub has been closed.");
  }
}
