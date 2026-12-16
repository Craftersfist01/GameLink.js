import { EventEmitter } from "../core/EventEmitter";
import type { TransportRoom } from "./TransportRoom";

export type PlayerConnectionState = "connecting" | "connected" | "reconnecting";
export type PlayerRole = "host" | "player" | "spectator" | "moderator";
export type PlayerProfile = Readonly<Record<string, string | number | boolean | null>>;

export interface PlayerPresence {
  readonly playerId: string;
  readonly name: string;
  readonly ready: boolean;
  readonly connectionState: PlayerConnectionState;
  readonly role: PlayerRole;
  readonly profile: PlayerProfile;
}

export interface RoomSessionOptions {
  readonly room: TransportRoom;
  readonly localPlayerId: string;
  readonly localPlayerName?: string;
  readonly hostPlayerId?: string;
  readonly localPlayerRole?: PlayerRole;
}

export interface RoomSessionEvents {
  playerjoin: { player: PlayerPresence };
  playerupdate: { player: PlayerPresence; previous: PlayerPresence };
  playerleave: { playerId: string };
  localplayerchange: { player: PlayerPresence };
  error: { playerId: string; error: Error };
  close: undefined;
}

const PRESENCE_MESSAGE = "gamelink:session:presence";
const ROLE_MESSAGE = "gamelink:session:role";
const MAX_PLAYER_NAME_LENGTH = 64;
const MAX_PROFILE_BYTES = 4 * 1024;
function isProfile(value: unknown): value is PlayerProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.length <= 32 && entries.every(([key, item]) => key.length > 0 && key.length <= 48
    && (item === null || typeof item === "string" || typeof item === "number" || typeof item === "boolean")
    && (typeof item !== "number" || Number.isFinite(item))
    && (typeof item !== "string" || item.length <= 256))
    && new TextEncoder().encode(JSON.stringify(value)).byteLength <= MAX_PROFILE_BYTES;
}
function normalizeProfile(profile: PlayerProfile): PlayerProfile {
  if (!isProfile(profile)) throw new TypeError("Player profile must contain at most 32 small JSON primitive fields.");
  return Object.freeze({ ...profile });
}

function normalizeName(name: string): string {
  if (typeof name !== "string") throw new TypeError("Player name must be a string.");
  const normalized = name.trim();
  if (!normalized) throw new TypeError("Player name must not be empty.");
  if (normalized.length > MAX_PLAYER_NAME_LENGTH) {
    throw new RangeError(`Player name must be at most ${MAX_PLAYER_NAME_LENGTH} characters.`);
  }
  return normalized;
}

function isPresencePayload(value: unknown): value is { name: string; ready: boolean; role?: PlayerRole; profile?: PlayerProfile } {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.name === "string"
    && candidate.name.length > 0
    && candidate.name.length <= MAX_PLAYER_NAME_LENGTH
    && candidate.name.trim() === candidate.name
    && typeof candidate.ready === "boolean"
    && (candidate.role === undefined || ["host", "player", "spectator", "moderator"].includes(String(candidate.role)))
    && (candidate.profile === undefined || isProfile(candidate.profile));
}

/**
 * Transport-independent player/presence lifecycle layered over a TransportRoom.
 *
 * Player IDs and admission remain application-owned. Presence messages are
 * informational and unauthenticated unless the application authenticates peers
 * before connecting them. This class does not make a peer authoritative.
 */
export class RoomSession {
  readonly events = new EventEmitter<RoomSessionEvents>();
  private readonly players = new Map<string, PlayerPresence>();
  private readonly disposers: Array<() => void> = [];
  private localPlayer: PlayerPresence;
  private closed = false;

  constructor(readonly options: RoomSessionOptions) {
    if (!options.room || options.room.isClosed) throw new Error("RoomSession requires an open TransportRoom.");
    if (!options.localPlayerId.trim()) throw new TypeError("localPlayerId must not be empty.");
    if (options.localPlayerId !== options.room.options.localPlayerId) {
      throw new Error("localPlayerId must match the TransportRoom localPlayerId.");
    }

    this.localPlayer = Object.freeze({
      playerId: options.localPlayerId,
      name: normalizeName(options.localPlayerName ?? "Player"),
      ready: false,
      connectionState: "connected",
      role: options.localPlayerRole ?? (options.localPlayerId === options.hostPlayerId ? "host" : "player"),
      profile: Object.freeze({})
    });

    this.disposers.push(
      options.room.on("peerjoin", ({ playerId }) => this.addPlayer(playerId, "connecting")),
      options.room.on("peerready", ({ playerId }) => {
        this.updatePlayer(playerId, { connectionState: "connected" });
        this.sendPresence(playerId);
      }),
      options.room.on("peerreconnecting", ({ playerId }) =>
        this.updatePlayer(playerId, { connectionState: "reconnecting" })),
      options.room.on("peerreconnected", ({ playerId }) =>
        this.updatePlayer(playerId, { connectionState: "connected" })),
      options.room.on("peerleave", ({ playerId }) => this.removePlayer(playerId)),
      options.room.on("message", ({ playerId, message }) => {
        if (message.type === ROLE_MESSAGE) {
          const payload = message.payload as { targetPlayerId?: unknown; role?: unknown };
          if (playerId !== options.hostPlayerId || typeof payload?.targetPlayerId !== "string"
            || !["player", "spectator", "moderator"].includes(String(payload.role))) {
            this.events.emit("error", { playerId, error: new Error("Rejected invalid role assignment.") });
            return;
          }
          if (payload.targetPlayerId === this.localPlayer.playerId) this.updateLocal({ role: payload.role as PlayerRole });
          else this.updatePlayer(payload.targetPlayerId, { role: payload.role as PlayerRole });
          return;
        }
        if (message.type !== PRESENCE_MESSAGE) return;
        if (!isPresencePayload(message.payload)) {
          this.events.emit("error", { playerId, error: new Error("Received invalid player presence data.") });
          return;
        }
        this.updatePlayer(playerId, { name: message.payload.name, ready: message.payload.ready,
          ...(message.payload.profile === undefined ? {} : { profile: normalizeProfile(message.payload.profile) })
        });
      }),
      options.room.on("error", ({ playerId, error }) => this.events.emit("error", { playerId, error })),
      options.room.on("close", () => this.close())
    );

    // A session may be created after transport peers have already joined.
    for (const playerId of options.room.playerIds) {
      this.addPlayer(playerId, "connected");
      this.sendPresence(playerId);
    }
  }

  on<K extends keyof RoomSessionEvents>(
    event: K,
    listener: (payload: RoomSessionEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  get local(): PlayerPresence {
    return this.localPlayer;
  }

  get playerCount(): number {
    return this.players.size + 1;
  }

  getPlayers(): PlayerPresence[] {
    return [this.localPlayer, ...this.players.values()].map(player => ({ ...player }));
  }

  getPlayer(playerId: string): PlayerPresence | undefined {
    const player = playerId === this.localPlayer.playerId
      ? this.localPlayer
      : this.players.get(playerId);
    return player ? { ...player } : undefined;
  }

  setReady(ready: boolean): void {
    this.assertOpen();
    if (typeof ready !== "boolean") throw new TypeError("ready must be a boolean.");
    this.updateLocal({ ready });
    this.broadcastPresence();
  }

  setName(name: string): void {
    this.assertOpen();
    this.updateLocal({ name: normalizeName(name) });
    this.broadcastPresence();
  }

  setProfile(profile: PlayerProfile): void {
    this.assertOpen();
    this.updateLocal({ profile: normalizeProfile(profile) });
    this.broadcastPresence();
  }

  setLocalRole(role: PlayerRole): void {
    this.assertOpen();
    if (!["host", "player", "spectator", "moderator"].includes(role)) throw new TypeError("Unsupported player role.");
    this.updateLocal({ role });
    this.broadcastPresence();
  }

  assignRole(playerId: string, role: Exclude<PlayerRole, "host">): void {
    this.assertOpen();
    if (this.options.localPlayerId !== this.options.hostPlayerId) throw new Error("Only the configured host may assign remote player roles.");
    if (!["player", "spectator", "moderator"].includes(role)) throw new TypeError("Unsupported assigned role.");
    if (!this.players.has(playerId)) throw new Error("Player is not connected to this room.");
    this.updatePlayer(playerId, { role });
    for (const peerId of this.players.keys()) {
      this.options.room.sendTo(peerId, ROLE_MESSAGE, { targetPlayerId: playerId, role });
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const dispose of this.disposers.splice(0)) dispose();
    this.players.clear();
    this.events.emit("close", undefined);
    this.events.removeAllListeners();
  }

  private addPlayer(playerId: string, connectionState: PlayerConnectionState): void {
    if (this.closed || !playerId || playerId === this.localPlayer.playerId || this.players.has(playerId)) return;
    const player: PlayerPresence = Object.freeze({
      playerId,
      name: "Player",
      ready: false,
      connectionState,
      role: playerId === this.options.hostPlayerId ? "host" : "player",
      profile: Object.freeze({})
    });
    this.players.set(playerId, player);
    this.events.emit("playerjoin", { player: { ...player } });
  }

  private removePlayer(playerId: string): void {
    if (!this.players.delete(playerId)) return;
    this.events.emit("playerleave", { playerId });
  }

  private updatePlayer(playerId: string, patch: Partial<Pick<PlayerPresence, "name" | "ready" | "connectionState" | "role" | "profile">>): void {
    const current = this.players.get(playerId);
    if (!current) return;
    const next = Object.freeze({ ...current, ...patch });
    if (current.name === next.name
      && current.ready === next.ready
      && current.connectionState === next.connectionState
      && current.role === next.role
      && JSON.stringify(current.profile) === JSON.stringify(next.profile)) return;
    this.players.set(playerId, next);
    this.events.emit("playerupdate", { player: { ...next }, previous: { ...current } });
  }

  private updateLocal(patch: Partial<Pick<PlayerPresence, "name" | "ready" | "role" | "profile">>): void {
    const previous = this.localPlayer;
    const next = Object.freeze({ ...previous, ...patch });
    if (previous.name === next.name && previous.ready === next.ready && previous.role === next.role && JSON.stringify(previous.profile) === JSON.stringify(next.profile)) return;
    this.localPlayer = next;
    this.events.emit("localplayerchange", { player: { ...next } });
  }

  private sendPresence(playerId: string): void {
    try {
      this.options.room.sendTo(playerId, PRESENCE_MESSAGE, {
        name: this.localPlayer.name,
        ready: this.localPlayer.ready,
        role: this.localPlayer.role,
        profile: this.localPlayer.profile
      });
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      this.events.emit("error", { playerId, error });
    }
  }

  private broadcastPresence(): void {
    for (const playerId of this.players.keys()) this.sendPresence(playerId);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("RoomSession has been closed.");
  }
}
