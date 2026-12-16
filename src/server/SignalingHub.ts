import { EventEmitter } from "../core/EventEmitter";
import type { SignalingRoomSummary } from "../network/RoomDiscovery";

export interface SignalingIdentity { playerId: string; }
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
export interface SignalingRoomMetadata {
  discoverable: boolean;
  name?: string;
  inviteOnly: boolean;
  roomSecretHash?: string;
  inviteExpiresAt?: number;
  inviteId?: string;
  oneTime?: boolean;
}
export type SignalingClusterDelivery =
  | { kind: "relay"; context: SignalingJoinContext; targetPlayerId: string; payload: Record<string, unknown> }
  | { kind: "presence"; event: "peer-joined" | "peer-left"; context: SignalingJoinContext }
  | { kind: "snapshot"; gameId: string; roomId: string; snapshot: unknown }
  | { kind: "key-manifest"; playerId: string; envelope: unknown };
/**
 * Optional cross-process room directory and signaling router.
 * Implementations must atomically enforce room capacity, player uniqueness and all supplied admission metadata (invite mode, secret hash and expiry).
 */
export interface SignalingClusterAdapter {
  readonly serverId: string;
  join(context: SignalingJoinContext, maxPlayers: number, metadata?: SignalingRoomMetadata): Promise<string[]>;
  listRooms?(gameId: string, limit: number): Promise<SignalingRoomSummary[]>;
  leave(context: SignalingJoinContext): Promise<void>;
  send(context: SignalingJoinContext, targetPlayerId: string, payload: Record<string, unknown>): Promise<boolean>;
  publishPresence(context: SignalingJoinContext, event: "peer-joined" | "peer-left"): Promise<void>;
  subscribe(listener: (delivery: SignalingClusterDelivery) => void): () => void;
  consumeRateLimit?(key: string, limit: number, windowMs: number): Promise<boolean>;
  revokeInvite?(context: SignalingJoinContext, inviteId: string): Promise<boolean>;
  rotateInvite?(context: SignalingJoinContext, metadata: SignalingRoomMetadata): Promise<boolean>;
  close?(): Promise<void>;
}
export interface SignalingHubOptions {
  authenticate(token: string): Promise<SignalingIdentity> | SignalingIdentity;
  getIceServers?(context: SignalingJoinContext): Promise<SignalingIceServer[]> | SignalingIceServer[];
  cluster?: SignalingClusterAdapter;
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
  discoverable: boolean;
  name?: string;
  inviteOnly: boolean;
  roomSecretHash?: string;
  inviteExpiresAt?: number;
  inviteId?: string;
  oneTime: boolean;
  inviteConsumed: boolean;
  inviteRevoked: boolean;
  hostPlayerId: string;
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
async function hashRoomSecret(secret: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Secure room invite verification requires Web Crypto.");
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
}
const MAX_ROOM_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Authenticated signaling hub with optional Redis-backed cross-instance routing. */
export class SignalingHub {
  readonly events = new EventEmitter<SignalingHubEvents>();
  private readonly rooms = new Map<string, SignalingRoom>();
  private readonly clients = new Set<JoinedClient>();
  private readonly clusterTasks = new Set<Promise<void>>();
  private readonly unsubscribeCluster?: () => void;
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
      if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer.`);
    }
    if (options.cluster) {
      this.unsubscribeCluster = options.cluster.subscribe(delivery => this.handleClusterDelivery(delivery));
    }
  }

  on<K extends keyof SignalingHubEvents>(event: K, listener: (payload: SignalingHubEvents[K]) => void): () => void {
    return this.events.on(event, listener);
  }
  get roomCount(): number { return this.rooms.size; }
  get clientCount(): number { return this.clients.size; }

  /** Lists only rooms explicitly marked discoverable by their first joining player. */
  async listRooms(gameId: string, limit = 50): Promise<SignalingRoomSummary[]> {
    this.assertOpen();
    if (!isId(gameId)) throw new TypeError("gameId must contain 1 to 128 characters.");
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 100) {
      throw new RangeError("limit must be an integer from 1 to 100.");
    }
    if (this.options.cluster?.listRooms) return this.options.cluster.listRooms(gameId, limit);
    return [...this.rooms.entries()]
      .filter(([, room]) => room.discoverable && room.clients.size > 0)
      .map(([key, room]) => {
        const [roomGameId, roomId] = JSON.parse(key) as [string, string];
        return {
          gameId: roomGameId, roomId, playerCount: room.clients.size,
          maxPlayers: this.maxPlayersPerRoom, ...(room.name ? { name: room.name } : {})
        };
      })
      .filter(room => room.gameId === gameId)
      .sort((a, b) => a.roomId.localeCompare(b.roomId))
      .slice(0, limit);
  }

  attach(socket: SignalingSocket): () => void {
    this.assertOpen();
    const client: JoinedClient = { socket, context: { gameId: "", roomId: "", playerId: "" }, disposers: [] };
    this.clients.add(client);
    let queue = Promise.resolve();
    client.disposers.push(socket.onMessage(data => {
      queue = queue.then(() => this.handleMessage(client, data)).catch(error => this.report(error, client));
    }));
    client.disposers.push(socket.onClose(() => this.detach(client)));
    return () => this.detach(client);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const client of [...this.clients]) {
      this.detach(client);
      try { client.socket.close(1001, "Signaling hub shutting down"); } catch { /* transport already closed */ }
    }
    this.rooms.clear();
    await this.membershipQueue;
    this.unsubscribeCluster?.();
    await Promise.all([...this.clusterTasks]);
    await this.options.cluster?.close?.();
    this.events.removeAllListeners();
  }

  private trackCluster(task: Promise<void>): void {
    this.clusterTasks.add(task);
    void task.finally(() => this.clusterTasks.delete(task));
  }

  private async handleMessage(client: JoinedClient, raw: string): Promise<void> {
    if (this.closed || !this.clients.has(client)) return;
    if (typeof raw !== "string" || byteLength(raw) > this.maxMessageBytes) {
      this.reject(client, "Message exceeds the configured size limit."); return;
    }
    let input: unknown;
    try { input = JSON.parse(raw); } catch { this.reject(client, "Expected a JSON signaling message."); return; }
    if (!isRecord(input) || input.protocol !== SIGNAL_PROTOCOL || input.version !== SIGNAL_VERSION) {
      this.reject(client, "Invalid or unsupported signaling protocol."); return;
    }
    if (input.type === "join") { await this.join(client, input); return; }
    if (input.type === "leave") { this.detach(client); return; }
    if (input.type === "invite-revoke" || input.type === "invite-rotate") { await this.manageInvite(client, input); return; }
    if (input.type === "offer" || input.type === "answer" || input.type === "ice") {
      await this.relay(client, input); return;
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
    if (client.context.playerId) { this.reject(client, "Socket has already joined a room."); return; }
    for (const [storedKey, storedRoom] of this.rooms) {
      if (storedRoom.clients.size === 0 && storedRoom.inviteOnly
        && (storedRoom.inviteExpiresAt === undefined || storedRoom.inviteExpiresAt <= Date.now())) {
        this.rooms.delete(storedKey);
      }
    }
    if (!isId(input.gameId) || !isId(input.roomId) || typeof input.token !== "string" || input.token.length === 0) {
      this.reject(client, "Join requires gameId, roomId and an authentication token."); return;
    }
    let identity: SignalingIdentity;
    try { identity = await this.options.authenticate(input.token); }
    catch { this.reject(client, "Authentication failed.", 1008); return; }
    if (this.closed || !this.clients.has(client)) return;
    if (!identity || !isId(identity.playerId)) {
      this.reject(client, "Authentication returned an invalid player identity.", 1008); return;
    }

    if (input.discoverable !== undefined && typeof input.discoverable !== "boolean") {
      this.reject(client, "discoverable must be a boolean.");
      return;
    }
    if (input.roomName !== undefined && (typeof input.roomName !== "string"
      || input.roomName.trim().length === 0 || input.roomName.trim().length > 80)) {
      this.reject(client, "roomName must contain 1 to 80 characters.");
      return;
    }
    if (input.inviteOnly !== undefined && typeof input.inviteOnly !== "boolean") {
      this.reject(client, "inviteOnly must be a boolean.");
      return;
    }
    const inviteOnly = input.inviteOnly === true;
    let roomSecretHash: string | undefined;
    let inviteExpiresAt: number | undefined;
    let inviteId: string | undefined;
    let oneTime = false;
    if (inviteOnly) {
      if (input.discoverable === true) {
        this.reject(client, "Invite-only rooms cannot be publicly discoverable.");
        return;
      }
      if (typeof input.roomSecret !== "string" || !/^[a-f0-9]{64}$/.test(input.roomSecret)) {
        this.reject(client, "Invite-only rooms require a 256-bit roomSecret.");
        return;
      }
      if (!Number.isSafeInteger(input.inviteExpiresAt)
        || (input.inviteExpiresAt as number) <= Date.now()
        || (input.inviteExpiresAt as number) > Date.now() + MAX_ROOM_INVITE_TTL_MS) {
        this.reject(client, "Room invite must expire within the next 7 days.");
        return;
      }
      try { roomSecretHash = await hashRoomSecret(input.roomSecret); }
      catch (error) {
        this.report(error, client);
        this.reject(client, "Secure room invite verification is unavailable.", 1011);
        return;
      }
      inviteExpiresAt = input.inviteExpiresAt as number;
      if (typeof input.inviteId !== "string" || !/^[a-f0-9]{32}$/.test(input.inviteId)) {
        this.reject(client, "Invite-only rooms require a 128-bit hexadecimal inviteId."); return;
      }
      if (input.inviteOneTime !== undefined && typeof input.inviteOneTime !== "boolean") {
        this.reject(client, "inviteOneTime must be a boolean."); return;
      }
      inviteId = input.inviteId as string | undefined;
      oneTime = input.inviteOneTime === true;
      if (oneTime && !inviteId) { this.reject(client, "One-time invites require inviteId."); return; }
    } else if (input.roomSecret !== undefined || input.inviteExpiresAt !== undefined
      || input.inviteId !== undefined || input.inviteOneTime !== undefined) {
      this.reject(client, "Invite credentials require inviteOnly: true.");
      return;
    }
    const metadata: SignalingRoomMetadata = {
      discoverable: input.discoverable === true,
      ...(typeof input.roomName === "string" ? { name: input.roomName.trim() } : {}),
      inviteOnly,
      ...(roomSecretHash ? { roomSecretHash } : {}),
      ...(inviteExpiresAt !== undefined ? { inviteExpiresAt } : {}),
      ...(inviteId !== undefined ? { inviteId } : {}),
      oneTime
    };
    const context: SignalingJoinContext = { gameId: input.gameId, roomId: input.roomId, playerId: identity.playerId };
    const key = roomKey(context.gameId, context.roomId);
    let room = this.rooms.get(key);
    if (!room && this.rooms.size >= this.maxRooms) {
      this.reject(client, "Signaling server has reached its room limit.", 1013); return;
    }
    if (room?.clients.has(context.playerId)) {
      this.reject(client, "This player is already connected to the room.", 1008); return;
    }
    if (room && room.inviteOnly !== metadata.inviteOnly) {
      this.reject(client, "Room invite mode does not match the room's admission policy.", 1008); return;
    }
    if (!this.options.cluster && room?.inviteOnly && (room.inviteExpiresAt === undefined || room.inviteExpiresAt <= Date.now()
      || room.inviteExpiresAt !== metadata.inviteExpiresAt
      || room.roomSecretHash !== metadata.roomSecretHash
      || room.inviteId !== metadata.inviteId
      || room.oneTime !== metadata.oneTime
      || (room.inviteRevoked && context.playerId !== room.hostPlayerId)
      || (room.oneTime && room.inviteConsumed && context.playerId !== room.hostPlayerId))) {
      this.reject(client, "Room invite is invalid, revoked, expired or already used.", 1008); return;
    }
    if (!this.options.cluster && room && room.clients.size >= this.maxPlayersPerRoom) {
      this.reject(client, "Room is full.", 1008); return;
    }

    let iceServers: SignalingIceServer[] = [];
    try { iceServers = await this.options.getIceServers?.(context) ?? []; }
    catch (error) {
      this.report(error, client);
      this.reject(client, "Could not provision ICE server credentials.", 1011); return;
    }
    if (this.closed || !this.clients.has(client)) return;
    if (!Array.isArray(iceServers) || iceServers.some(server => !isRecord(server)
      || !(typeof server.urls === "string" || (Array.isArray(server.urls) && server.urls.every(url => typeof url === "string")))
      || (server.username !== undefined && typeof server.username !== "string")
      || (server.credential !== undefined && typeof server.credential !== "string"))) {
      this.reject(client, "ICE server provider returned an invalid result.", 1011); return;
    }

    let clusterPeers: string[] = [];
    if (this.options.cluster) {
      try { clusterPeers = await this.options.cluster.join(context, this.maxPlayersPerRoom, metadata); }
      catch (error) {
        this.report(error, client);
        const message = error instanceof Error && /room invite/i.test(error.message)
          ? error.message : "Could not join the distributed signaling room.";
        this.reject(client, message, /room invite/i.test(message) ? 1008 : 1013); return;
      }
      if (this.closed || !this.clients.has(client)) {
        this.trackCluster(this.options.cluster.leave(context).catch(error => this.report(error, client)));
        return;
      }
    }

    const isNewRoom = !room;
    room ??= {
      clients: new Map(), discoverable: metadata.discoverable,
      ...(metadata.name ? { name: metadata.name } : {}),
      inviteOnly: metadata.inviteOnly,
      ...(metadata.roomSecretHash ? { roomSecretHash: metadata.roomSecretHash } : {}),
      ...(metadata.inviteExpiresAt !== undefined ? { inviteExpiresAt: metadata.inviteExpiresAt } : {}),
      ...(metadata.inviteId !== undefined ? { inviteId: metadata.inviteId } : {}),
      oneTime: metadata.oneTime ?? false,
      inviteConsumed: false,
      inviteRevoked: false,
      hostPlayerId: context.playerId
    };
    if (!this.options.cluster && !isNewRoom && room.inviteOnly && room.oneTime
      && context.playerId !== room.hostPlayerId) room.inviteConsumed = true;
    this.rooms.set(key, room);
    client.context = context;
    room.clients.set(context.playerId, client);
    const peers = [...new Set([...room.clients.keys(), ...clusterPeers])].filter(id => id !== context.playerId);
    this.send(client, { type: "joined", gameId: context.gameId, roomId: context.roomId, playerId: context.playerId, peers, iceServers });
    if (!this.clients.has(client)) return;
    const joined = { type: "peer-joined", gameId: context.gameId, roomId: context.roomId, playerId: context.playerId };
    this.broadcast(room, client, joined);
    if (this.options.cluster) {
      this.trackCluster(this.options.cluster.publishPresence(context, "peer-joined").catch(error => this.report(error, client)));
    }
    this.events.emit("join", context);
  }


  private async manageInvite(client: JoinedClient, input: Record<string, unknown>): Promise<void> {
    const context = client.context;
    if (!context.playerId) { this.reject(client, "Join a room before managing its invite."); return; }
    const key = roomKey(context.gameId, context.roomId);
    const room = this.rooms.get(key);
    if (!room || !room.inviteOnly || (!this.options.cluster && room.hostPlayerId !== context.playerId)) {
      this.reject(client, "Only the room host may manage its invite.", 1008); return;
    }
    if (input.type === "invite-revoke") {
      if (typeof input.inviteId !== "string" || input.inviteId !== room.inviteId) {
        this.reject(client, "Invite revocation does not match the active invite.", 1008); return;
      }
      if (this.options.cluster?.revokeInvite) {
        const revoked = await this.options.cluster.revokeInvite(context, input.inviteId);
        if (!revoked) { this.reject(client, "Could not revoke the active invite.", 1011); return; }
      } else if (this.options.cluster) {
        this.reject(client, "The configured cluster adapter does not support invite revocation.", 1011); return;
      } else if (room.hostPlayerId !== context.playerId) {
        this.reject(client, "Only the room host may revoke its invite.", 1008); return;
      }
      room.inviteRevoked = true;
      this.send(client, { type: "invite-revoked", gameId: context.gameId, roomId: context.roomId, inviteId: input.inviteId });
      return;
    }
    if (typeof input.secret !== "string" || !/^[a-f0-9]{64}$/.test(input.secret)
      || typeof input.inviteId !== "string" || !/^[a-f0-9]{32}$/.test(input.inviteId)
      || typeof input.inviteOneTime !== "boolean"
      || !Number.isSafeInteger(input.inviteExpiresAt)
      || (input.inviteExpiresAt as number) <= Date.now()
      || (input.inviteExpiresAt as number) > Date.now() + MAX_ROOM_INVITE_TTL_MS) {
      this.reject(client, "Replacement invite is invalid or expired."); return;
    }
    let replacementSecretHash: string;
    try { replacementSecretHash = await hashRoomSecret(input.secret); }
    catch (error) {
      this.report(error, client);
      this.reject(client, "Secure room invite rotation is unavailable.", 1011);
      return;
    }
    const metadata: SignalingRoomMetadata = {
      discoverable: room.discoverable, ...(room.name ? { name: room.name } : {}), inviteOnly: true,
      roomSecretHash: replacementSecretHash, inviteExpiresAt: input.inviteExpiresAt as number,
      inviteId: input.inviteId, oneTime: input.inviteOneTime
    };
    if (this.options.cluster) {
      if (!this.options.cluster.rotateInvite || !await this.options.cluster.rotateInvite(context, metadata)) {
        this.reject(client, "The configured cluster adapter could not rotate the invite.", 1011); return;
      }
    } else if (room.hostPlayerId !== context.playerId) {
      this.reject(client, "Only the room host may rotate its invite.", 1008); return;
    }
    room.roomSecretHash = replacementSecretHash;
    room.inviteExpiresAt = input.inviteExpiresAt as number;
    room.inviteId = input.inviteId as string;
    room.oneTime = metadata.oneTime ?? false;
    room.inviteConsumed = false;
    room.inviteRevoked = false;
    this.send(client, { type: "invite-rotated", gameId: context.gameId, roomId: context.roomId, inviteId: input.inviteId, expiresAt: input.inviteExpiresAt });
  }

  private async relay(client: JoinedClient, input: Record<string, unknown>): Promise<void> {
    const context = client.context;
    if (!context.playerId) { this.reject(client, "Join a room before sending signaling data."); return; }
    if (!isId(input.targetPlayerId)) { this.reject(client, "Signaling message requires targetPlayerId."); return; }
    if (input.type === "offer" || input.type === "answer") {
      if (typeof input.sdp !== "string" || input.sdp.length === 0) {
        this.reject(client, "Offer and answer messages require SDP."); return;
      }
    } else if (!isRecord(input.candidate)) { this.reject(client, "ICE messages require a candidate object."); return; }

    const payload: Record<string, unknown> = {
      type: input.type, gameId: context.gameId, roomId: context.roomId, fromPlayerId: context.playerId
    };
    if (input.type === "ice") payload.candidate = input.candidate;
    else payload.sdp = input.sdp;
    const target = this.rooms.get(roomKey(context.gameId, context.roomId))?.clients.get(input.targetPlayerId);
    if (target) { this.send(target, payload); return; }
    if (this.options.cluster) {
      try {
        if (await this.options.cluster.send(context, input.targetPlayerId, payload)) return;
      } catch (error) { this.report(error, client); }
    }
    this.send(client, { type: "error", error: "Target player is not in this room." });
  }

  private handleClusterDelivery(delivery: SignalingClusterDelivery): void {
    if (this.closed || (delivery.kind !== "relay" && delivery.kind !== "presence")) return;
    const room = this.rooms.get(roomKey(delivery.context.gameId, delivery.context.roomId));
    if (!room) return;
    if (delivery.kind === "presence") {
      const payload = {
        type: delivery.event, gameId: delivery.context.gameId,
        roomId: delivery.context.roomId, playerId: delivery.context.playerId
      };
      for (const client of room.clients.values()) this.send(client, payload);
      return;
    }
    const target = room.clients.get(delivery.targetPlayerId);
    if (target) this.send(target, delivery.payload);
  }

  private broadcast(room: SignalingRoom, except: JoinedClient, payload: unknown): void {
    for (const client of room.clients.values()) if (client !== except) this.send(client, payload);
  }

  private send(client: JoinedClient, payload: unknown): void {
    try {
      const encoded = JSON.stringify({ protocol: SIGNAL_PROTOCOL, version: SIGNAL_VERSION, ...payload as object });
      if (byteLength(encoded) > this.maxMessageBytes) throw new RangeError("Outgoing signaling message exceeds the configured size limit.");
      client.socket.send(encoded);
    } catch (error) { this.report(error, client); this.detach(client); }
  }

  private reject(client: JoinedClient, message: string, code = 1008): void {
    this.send(client, { type: "error", error: message });
    this.detach(client);
    try { client.socket.close(code, message); } catch { /* transport close race */ }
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
    const left = { type: "peer-left", gameId: context.gameId, roomId: context.roomId, playerId: context.playerId };
    this.broadcast(room, client, left);
    if (room.clients.size === 0 && (!room.inviteOnly
      || room.inviteExpiresAt === undefined || room.inviteExpiresAt <= Date.now())) this.rooms.delete(key);
    if (this.options.cluster) {
      this.trackCluster(this.options.cluster.leave(context).catch(error => this.report(error, client)));
      this.trackCluster(this.options.cluster.publishPresence(context, "peer-left").catch(error => this.report(error, client)));
    }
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
  private assertOpen(): void { if (this.closed) throw new Error("SignalingHub has been closed."); }
}
