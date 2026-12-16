import { EventEmitter } from "../core/EventEmitter";
import type { RoomSession, PlayerPresence } from "./RoomSession";
import type { TransportRoom } from "./TransportRoom";

export type LobbyPhase = "waiting" | "running" | "paused";

export interface LobbyTeam {
  readonly id: string;
  readonly name: string;
  readonly playerIds: readonly string[];
}

export interface LobbySnapshot {
  readonly hostPlayerId: string;
  readonly revision: number;
  readonly phase: LobbyPhase;
  readonly config: Readonly<Record<string, unknown>>;
  readonly teams: readonly LobbyTeam[];
  readonly players: readonly PlayerPresence[];
}

export interface LobbyOptions {
  readonly session: RoomSession;
  readonly hostPlayerId?: string;
  readonly minPlayersToStart?: number;
  readonly maxConfigBytes?: number;
  readonly maxTeams?: number;
}

export interface LobbyEvents {
  change: { snapshot: LobbySnapshot };
  start: { snapshot: LobbySnapshot };
  pause: { snapshot: LobbySnapshot };
  resume: { snapshot: LobbySnapshot };
  reset: { snapshot: LobbySnapshot };
  hostleft: { hostPlayerId: string };
  error: { playerId: string; error: Error };
  close: undefined;
}

const LOBBY_MESSAGE = "gamelink:lobby:snapshot";
const MAX_TEAM_ID_LENGTH = 64;
const MAX_TEAM_NAME_LENGTH = 64;
const DEFAULT_MAX_CONFIG_BYTES = 16 * 1024;

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function cloneJson<T>(value: T): T {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch (error) {
    throw new TypeError(`Lobby data must be JSON serializable: ${asError(error).message}`);
  }
  if (encoded === undefined) throw new TypeError("Lobby data must be JSON serializable.");
  return JSON.parse(encoded) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSnapshot(value: unknown): value is LobbySnapshot {
  if (!isRecord(value)
    || typeof value.hostPlayerId !== "string"
    || !Number.isSafeInteger(value.revision) || (value.revision as number) < 0
    || !["waiting", "running", "paused"].includes(String(value.phase))
    || !isRecord(value.config)
    || !Array.isArray(value.teams)
    || !Array.isArray(value.players)) return false;

  const teamIds = new Set<string>();
  for (const team of value.teams) {
    if (!isRecord(team)
      || typeof team.id !== "string" || team.id.length === 0 || team.id.length > MAX_TEAM_ID_LENGTH
      || typeof team.name !== "string" || team.name.length === 0 || team.name.length > MAX_TEAM_NAME_LENGTH
      || !Array.isArray(team.playerIds)
      || team.playerIds.some(id => typeof id !== "string")) return false;
    if (teamIds.has(team.id)) return false;
    teamIds.add(team.id);
  }

  for (const player of value.players) {
    if (!isRecord(player)
      || typeof player.playerId !== "string"
      || typeof player.name !== "string"
      || typeof player.ready !== "boolean"
      || !["connecting", "connected", "reconnecting"].includes(String(player.connectionState))) return false;
  }
  return true;
}

/**
 * Lightweight host-coordinated lobby over RoomSession/TransportRoom.
 *
 * The host distributes lobby snapshots; this is coordination, not trusted
 * server authority. Authenticate peers outside this class before admission.
 * A disconnected host is not automatically replaced.
 */
export class Lobby {
  readonly events = new EventEmitter<LobbyEvents>();
  readonly hostPlayerId: string;
  readonly minPlayersToStart: number;
  readonly maxConfigBytes: number;
  readonly maxTeams: number;
  private readonly session: RoomSession;
  private readonly room: TransportRoom;
  private readonly disposers: Array<() => void> = [];
  private config: Record<string, unknown> = {};
  private teams = new Map<string, { id: string; name: string; playerIds: string[] }>();
  private phase: LobbyPhase = "waiting";
  private revision = 0;
  private closed = false;

  constructor(options: LobbyOptions) {
    if (!options.session) throw new TypeError("Lobby requires a RoomSession.");
    this.session = options.session;
    this.room = options.session.options.room;
    if (this.room.isClosed) throw new Error("Lobby requires an open TransportRoom.");
    this.hostPlayerId = options.hostPlayerId ?? options.session.local.playerId;
    if (!this.hostPlayerId.trim()) throw new TypeError("hostPlayerId must not be empty.");
    if (!options.session.getPlayer(this.hostPlayerId)) {
      throw new Error("hostPlayerId must identify a player in this session.");
    }
    this.minPlayersToStart = options.minPlayersToStart ?? 2;
    this.maxConfigBytes = options.maxConfigBytes ?? DEFAULT_MAX_CONFIG_BYTES;
    this.maxTeams = options.maxTeams ?? 16;
    for (const [name, value] of Object.entries({
      minPlayersToStart: this.minPlayersToStart,
      maxConfigBytes: this.maxConfigBytes,
      maxTeams: this.maxTeams
    })) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer.`);
    }

    this.disposers.push(
      this.room.on("message", ({ playerId, message }) => {
        if (message.type !== LOBBY_MESSAGE) return;
        if (this.isHost) {
          this.events.emit("error", { playerId, error: new Error("Only the lobby host may publish lobby snapshots.") });
          return;
        }
        if (playerId !== this.hostPlayerId) {
          this.events.emit("error", { playerId, error: new Error("Rejected lobby snapshot from a non-host player.") });
          return;
        }
        this.applyRemoteSnapshot(playerId, message.payload);
      }),
      this.session.on("playerjoin", () => { if (this.isHost) this.publish(); }),
      this.session.on("playerupdate", () => { if (this.isHost) this.publish(); }),
      this.session.on("playerleave", ({ playerId }) => {
        for (const team of this.teams.values()) team.playerIds = team.playerIds.filter(id => id !== playerId);
        if (playerId === this.hostPlayerId) this.events.emit("hostleft", { hostPlayerId: playerId });
        if (this.isHost) this.publish();
      }),
      this.session.on("error", ({ playerId, error }) => this.events.emit("error", { playerId, error })),
      this.room.on("close", () => this.close())
    );

    if (this.isHost) this.publish();
  }

  on<K extends keyof LobbyEvents>(event: K, listener: (payload: LobbyEvents[K]) => void): () => void {
    return this.events.on(event, listener);
  }

  get isHost(): boolean {
    return this.session.local.playerId === this.hostPlayerId;
  }

  get snapshot(): LobbySnapshot {
    return this.makeSnapshot();
  }

  updateConfig(config: Record<string, unknown>): void {
    this.assertHost();
    this.assertWaiting();
    if (!isRecord(config)) throw new TypeError("Lobby config must be an object.");
    const copy = cloneJson(config);
    this.assertConfigSize(copy);
    this.config = copy;
    this.publish();
  }

  createTeam(id: string, name: string): LobbyTeam {
    this.assertHost();
    this.assertWaiting();
    this.validateTeamId(id);
    this.validateTeamName(name);
    if (this.teams.has(id)) throw new Error(`Team "${id}" already exists.`);
    if ([...this.teams.values()].some(team => team.name === name)) throw new Error("Team names must be unique.");
    if (this.teams.size >= this.maxTeams) throw new Error("Lobby has reached its maximum team count.");
    const team = { id, name, playerIds: [] as string[] };
    this.teams.set(id, team);
    this.publish();
    return this.cloneTeam(team);
  }

  renameTeam(id: string, name: string): LobbyTeam {
    this.assertHost();
    this.assertWaiting();
    this.validateTeamName(name);
    const team = this.requireTeam(id);
    if ([...this.teams.values()].some(other => other.id !== id && other.name === name)) {
      throw new Error("Team names must be unique.");
    }
    team.name = name;
    this.publish();
    return this.cloneTeam(team);
  }

  deleteTeam(id: string): boolean {
    this.assertHost();
    this.assertWaiting();
    const removed = this.teams.delete(id);
    if (removed) this.publish();
    return removed;
  }

  assignPlayer(playerId: string, teamId: string): void {
    this.assertHost();
    this.assertWaiting();
    if (!this.session.getPlayer(playerId)) throw new Error(`Player "${playerId}" is not in this room.`);
    const target = this.requireTeam(teamId);
    for (const team of this.teams.values()) team.playerIds = team.playerIds.filter(id => id !== playerId);
    target.playerIds.push(playerId);
    target.playerIds.sort();
    this.publish();
  }

  start(): LobbySnapshot {
    this.assertHost();
    this.assertWaiting();
    const players = this.session.getPlayers();
    if (players.length < this.minPlayersToStart) {
      throw new Error(`At least ${this.minPlayersToStart} players are required to start.`);
    }
    const unready = players.filter(player => player.connectionState !== "connected" || !player.ready);
    if (unready.length > 0) {
      throw new Error("All players must be connected and ready before the game can start.");
    }
    this.phase = "running";
    const snapshot = this.publish();
    this.events.emit("start", { snapshot });
    return snapshot;
  }

  pause(): LobbySnapshot {
    this.assertHost();
    if (this.phase !== "running") throw new Error("Lobby can only be paused while running.");
    this.phase = "paused";
    const snapshot = this.publish();
    this.events.emit("pause", { snapshot });
    return snapshot;
  }

  resume(): LobbySnapshot {
    this.assertHost();
    if (this.phase !== "paused") throw new Error("Lobby can only be resumed while paused.");
    this.phase = "running";
    const snapshot = this.publish();
    this.events.emit("resume", { snapshot });
    return snapshot;
  }

  reset(): LobbySnapshot {
    this.assertHost();
    this.phase = "waiting";
    for (const player of this.session.getPlayers()) {
      if (player.ready) {
        if (player.playerId === this.session.local.playerId) this.session.setReady(false);
      }
    }
    const snapshot = this.publish();
    this.events.emit("reset", { snapshot });
    return snapshot;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const dispose of this.disposers.splice(0)) dispose();
    this.teams.clear();
    this.events.emit("close", undefined);
    this.events.removeAllListeners();
  }

  private applyRemoteSnapshot(playerId: string, input: unknown): void {
    try {
      if (!isSnapshot(input)) throw new TypeError("Invalid lobby snapshot.");
      if (input.hostPlayerId !== this.hostPlayerId) throw new TypeError("Lobby snapshot host does not match configured host.");
      if (input.revision <= this.revision) return;
      const config = cloneJson(input.config);
      this.assertConfigSize(config);
      const teams = new Map<string, { id: string; name: string; playerIds: string[] }>();
      for (const team of input.teams) {
        const copy = { id: team.id, name: team.name, playerIds: [...team.playerIds] };
        if (teams.has(copy.id) || [...teams.values()].some(item => item.name === copy.name)) {
          throw new TypeError("Lobby snapshot contains duplicate teams.");
        }
        if (copy.playerIds.some(id => !this.session.getPlayer(id))) {
          throw new TypeError("Lobby snapshot assigns a player who is not in the room.");
        }
        teams.set(copy.id, copy);
      }
      this.config = config;
      this.teams = teams;
      this.phase = input.phase;
      this.revision = input.revision;
      this.events.emit("change", { snapshot: this.makeSnapshot(input.players) });
    } catch (cause) {
      this.events.emit("error", { playerId, error: asError(cause) });
    }
  }

  private publish(): LobbySnapshot {
    this.revision++;
    const snapshot = this.makeSnapshot();
    const result = this.room.broadcast(LOBBY_MESSAGE, snapshot, "reliable");
    for (const failure of result.failed) {
      this.events.emit("error", { playerId: failure.playerId, error: failure.error });
    }
    this.events.emit("change", { snapshot });
    return snapshot;
  }

  private makeSnapshot(players: readonly PlayerPresence[] = this.session.getPlayers()): LobbySnapshot {
    return cloneJson({
      hostPlayerId: this.hostPlayerId,
      revision: this.revision,
      phase: this.phase,
      config: this.config,
      teams: [...this.teams.values()].map(team => this.cloneTeam(team)),
      players
    });
  }

  private cloneTeam(team: { id: string; name: string; playerIds: string[] }): LobbyTeam {
    return { id: team.id, name: team.name, playerIds: [...team.playerIds] };
  }

  private requireTeam(id: string): { id: string; name: string; playerIds: string[] } {
    const team = this.teams.get(id);
    if (!team) throw new Error(`Team "${id}" does not exist.`);
    return team;
  }

  private validateTeamId(id: string): void {
    if (typeof id !== "string" || id.trim().length === 0 || id.length > MAX_TEAM_ID_LENGTH) {
      throw new TypeError(`Team IDs must contain between 1 and ${MAX_TEAM_ID_LENGTH} characters.`);
    }
  }

  private validateTeamName(name: string): void {
    if (typeof name !== "string" || name.trim().length === 0 || name.length > MAX_TEAM_NAME_LENGTH) {
      throw new TypeError(`Team names must contain between 1 and ${MAX_TEAM_NAME_LENGTH} characters.`);
    }
  }

  private assertConfigSize(config: Record<string, unknown>): void {
    const bytes = new TextEncoder().encode(JSON.stringify(config)).byteLength;
    if (bytes > this.maxConfigBytes) throw new RangeError("Lobby config exceeds the configured byte limit.");
  }

  private assertHost(): void {
    this.assertOpen();
    if (!this.isHost) throw new Error("Only the configured lobby host may change lobby state.");
  }

  private assertWaiting(): void {
    if (this.phase !== "waiting") throw new Error("Lobby configuration can only change while waiting.");
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Lobby has been closed.");
  }
}
