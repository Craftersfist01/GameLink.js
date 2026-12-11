import { EventEmitter } from "../core/EventEmitter";
import type { Room } from "../network/Room";

export interface ChatMessage {
  id: string;
  playerId: string;
  text: string;
  sentAt: number;
}

export interface ChatServiceOptions {
  maxMessages?: number;
  maxTextLength?: number;
  maxSeenMessages?: number;
}

export interface ChatServiceEvents {
  message: { message: ChatMessage; source: "local" | "remote" };
  error: { playerId?: string; error: Error };
}

const CHAT_MESSAGE_TYPE = "__gamelink_chat";

function createId(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function validPlayerId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

/**
 * Reliable room chat. Messages are plain text; the consuming game must render
 * them as text rather than injecting them as HTML.
 */
export class ChatService {
  readonly events = new EventEmitter<ChatServiceEvents>();
  private readonly history: ChatMessage[] = [];
  private readonly seen = new Map<string, true>();
  private readonly unsubscribe: () => void;
  private readonly maxMessages: number;
  private readonly maxTextLength: number;
  private readonly maxSeenMessages: number;
  private closed = false;

  constructor(private readonly room: Room, options: ChatServiceOptions = {}) {
    this.maxMessages = options.maxMessages ?? 200;
    this.maxTextLength = options.maxTextLength ?? 2000;
    this.maxSeenMessages = options.maxSeenMessages ?? 2000;
    for (const [name, value] of Object.entries({
      maxMessages: this.maxMessages,
      maxTextLength: this.maxTextLength,
      maxSeenMessages: this.maxSeenMessages
    })) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer.`);
    }
    this.unsubscribe = room.on("message", event => {
      if (event.message.type !== CHAT_MESSAGE_TYPE) return;
      this.receive(event.playerId, event.message.payload);
    });
  }

  on<K extends keyof ChatServiceEvents>(event: K, listener: (payload: ChatServiceEvents[K]) => void): () => void {
    return this.events.on(event, listener);
  }

  get messages(): ChatMessage[] {
    return this.history.map(message => ({ ...message }));
  }

  send(text: string): ChatMessage {
    this.assertOpen();
    if (typeof text !== "string" || text.trim().length === 0) throw new TypeError("Chat text must not be empty.");
    if (text.length > this.maxTextLength) throw new RangeError("Chat text exceeds the configured length limit.");
    const message: ChatMessage = {
      id: createId("chat"),
      playerId: this.room.options.localPlayerId,
      text,
      sentAt: Date.now()
    };
    this.remember(message);
    this.append(message, "local");
    const result = this.room.broadcast(CHAT_MESSAGE_TYPE, message, "reliable");
    for (const failure of result.failed) {
      this.events.emit("error", { playerId: failure.playerId, error: failure.error });
    }
    return { ...message };
  }

  clearHistory(): void {
    this.assertOpen();
    this.history.length = 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.history.length = 0;
    this.seen.clear();
    this.events.removeAllListeners();
  }

  private receive(senderId: string, input: unknown): void {
    if (this.closed) return;
    try {
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new TypeError("Invalid chat message.");
      }
      const value = input as Record<string, unknown>;
      if (typeof value.id !== "string" || value.id.length === 0 || value.id.length > 128
        || value.playerId !== senderId || !validPlayerId(value.playerId)
        || typeof value.text !== "string" || value.text.trim().length === 0
        || value.text.length > this.maxTextLength
        || !Number.isSafeInteger(value.sentAt) || (value.sentAt as number) < 0) {
        throw new TypeError("Invalid chat message payload.");
      }
      const message: ChatMessage = {
        id: value.id,
        playerId: senderId,
        text: value.text,
        sentAt: value.sentAt as number
      };
      if (this.seen.has(message.id)) return;
      this.remember(message);
      this.append(message, "remote");
    } catch (error) {
      this.events.emit("error", { playerId: senderId, error: toError(error) });
    }
  }

  private append(message: ChatMessage, source: "local" | "remote"): void {
    this.history.push(message);
    if (this.history.length > this.maxMessages) this.history.splice(0, this.history.length - this.maxMessages);
    this.events.emit("message", { message: { ...message }, source });
  }

  private remember(message: ChatMessage): void {
    this.seen.set(message.id, true);
    while (this.seen.size > this.maxSeenMessages) {
      const oldest = this.seen.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("ChatService has been closed.");
  }
}

export interface Team {
  id: string;
  name: string;
  playerIds: string[];
}

export interface TeamServiceEvents {
  change: { teams: Team[] };
}

/** Local team roster helper. Persist or replicate its changes through your chosen authority. */
export class TeamService {
  readonly events = new EventEmitter<TeamServiceEvents>();
  private readonly teams = new Map<string, Team>();
  private closed = false;

  on<K extends keyof TeamServiceEvents>(event: K, listener: (payload: TeamServiceEvents[K]) => void): () => void {
    return this.events.on(event, listener);
  }


  createTeam(id: string, name: string): Team {
    this.assertOpen();
    this.validateId(id);
    this.validateName(name);
    if (this.teams.has(id)) throw new Error(`Team "${id}" already exists.`);
    if ([...this.teams.values()].some(team => team.name === name)) throw new Error("Team names must be unique.");
    const team = { id, name, playerIds: [] };
    this.teams.set(id, team);
    this.changed();
    return this.clone(team);
  }

  renameTeam(id: string, name: string): Team {
    this.assertOpen();
    this.validateName(name);
    const team = this.requireTeam(id);
    if ([...this.teams.values()].some(other => other.id !== id && other.name === name)) {
      throw new Error("Team names must be unique.");
    }
    team.name = name;
    this.changed();
    return this.clone(team);
  }

  assignPlayer(playerId: string, teamId: string): Team {
    this.assertOpen();
    this.validateId(playerId);
    const target = this.requireTeam(teamId);
    for (const team of this.teams.values()) team.playerIds = team.playerIds.filter(id => id !== playerId);
    target.playerIds.push(playerId);
    target.playerIds.sort();
    this.changed();
    return this.clone(target);
  }

  removePlayer(playerId: string): boolean {
    this.assertOpen();
    this.validateId(playerId);
    let changed = false;
    for (const team of this.teams.values()) {
      const next = team.playerIds.filter(id => id !== playerId);
      if (next.length !== team.playerIds.length) {
        team.playerIds = next;
        changed = true;
      }
    }
    if (changed) this.changed();
    return changed;
  }

  deleteTeam(id: string): boolean {
    this.assertOpen();
    const removed = this.teams.delete(id);
    if (removed) this.changed();
    return removed;
  }

  getTeamForPlayer(playerId: string): Team | undefined {
    this.assertOpen();
    const team = [...this.teams.values()].find(item => item.playerIds.includes(playerId));
    return team ? this.clone(team) : undefined;
  }

  getAll(): Team[] {
    this.assertOpen();
    return [...this.teams.values()].sort((a, b) => a.id.localeCompare(b.id)).map(team => this.clone(team));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.teams.clear();
    this.events.removeAllListeners();
  }

  private requireTeam(id: string): Team {
    const team = this.teams.get(id);
    if (!team) throw new Error(`Team "${id}" does not exist.`);
    return team;
  }

  private validateId(id: string): void {
    if (typeof id !== "string" || id.trim().length === 0 || id.length > 128) {
      throw new TypeError("IDs must contain between 1 and 128 characters.");
    }
  }

  private validateName(name: string): void {
    if (typeof name !== "string" || name.trim().length === 0 || name.length > 64) {
      throw new TypeError("Team names must contain between 1 and 64 characters.");
    }
  }

  private clone(team: Team): Team {
    return { id: team.id, name: team.name, playerIds: [...team.playerIds] };
  }

  private changed(): void {
    this.events.emit("change", { teams: this.getAll() });
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("TeamService has been closed.");
  }
}

export interface TurnState {
  playerIds: string[];
  currentPlayerId: string | null;
  round: number;
  active: boolean;
}

export interface TurnManagerEvents {
  change: TurnState;
  round: { round: number };
  turn: { playerId: string; round: number };
}

/** Deterministic local turn order. The application decides who is allowed to advance it. */
export class TurnManager {
  readonly events = new EventEmitter<TurnManagerEvents>();
  private players: string[] = [];
  private index = -1;
  private round = 0;
  private active = false;
  private closed = false;

  on<K extends keyof TurnManagerEvents>(event: K, listener: (payload: TurnManagerEvents[K]) => void): () => void {
    return this.events.on(event, listener);
  }


  start(playerIds: string[]): TurnState {
    this.assertOpen();
    this.validatePlayers(playerIds);
    if (playerIds.length === 0) throw new RangeError("At least one player is required to start turns.");
    this.players = [...playerIds];
    this.index = 0;
    this.round = 1;
    this.active = true;
    this.emitChange();
    this.events.emit("round", { round: this.round });
    this.events.emit("turn", { playerId: this.players[this.index]!, round: this.round });
    return this.snapshot();
  }

  next(): TurnState {
    this.assertOpen();
    if (!this.active || this.players.length === 0) throw new Error("TurnManager is not active.");
    this.index++;
    if (this.index >= this.players.length) {
      this.index = 0;
      this.round++;
      this.events.emit("round", { round: this.round });
    }
    this.emitChange();
    this.events.emit("turn", { playerId: this.players[this.index]!, round: this.round });
    return this.snapshot();
  }

  removePlayer(playerId: string): boolean {
    this.assertOpen();
    const oldIndex = this.players.indexOf(playerId);
    if (oldIndex < 0) return false;
    this.players.splice(oldIndex, 1);
    if (this.players.length === 0) {
      this.stop();
      return true;
    }
    if (oldIndex < this.index) this.index--;
    else if (oldIndex === this.index && this.index >= this.players.length) this.index = 0;
    this.emitChange();
    if (this.active) this.events.emit("turn", { playerId: this.players[this.index]!, round: this.round });
    return true;
  }

  stop(): void {
    this.assertOpen();
    this.active = false;
    this.players = [];
    this.index = -1;
    this.emitChange();
  }

  snapshot(): TurnState {
    return {
      playerIds: [...this.players],
      currentPlayerId: this.active && this.index >= 0 ? this.players[this.index] ?? null : null,
      round: this.round,
      active: this.active
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.players = [];
    this.events.removeAllListeners();
  }

  private validatePlayers(playerIds: string[]): void {
    if (!Array.isArray(playerIds) || playerIds.some(id => typeof id !== "string" || id.trim().length === 0 || id.length > 128)) {
      throw new TypeError("Player IDs must be non-empty strings of at most 128 characters.");
    }
    if (new Set(playerIds).size !== playerIds.length) throw new TypeError("Player IDs must be unique.");
  }

  private emitChange(): void {
    this.events.emit("change", this.snapshot());
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("TurnManager has been closed.");
  }
}

export interface GameTimerSnapshot {
  durationMs: number;
  remainingMs: number;
  status: "idle" | "running" | "paused" | "finished";
}

export interface GameTimerEvents {
  start: GameTimerSnapshot;
  pause: GameTimerSnapshot;
  resume: GameTimerSnapshot;
  finish: GameTimerSnapshot;
  reset: GameTimerSnapshot;
}

/**
 * One-shot game timer. Time is measured against Date.now(); browser suspension
 * can delay the finish callback, so always read remainingMs when resuming a game.
 */
export class GameTimer {
  readonly events = new EventEmitter<GameTimerEvents>();
  private duration = 0;
  private remaining = 0;
  private startedAt = 0;
  private status: GameTimerSnapshot["status"] = "idle";
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  on<K extends keyof GameTimerEvents>(event: K, listener: (payload: GameTimerEvents[K]) => void): () => void {
    return this.events.on(event, listener);
  }


  get remainingMs(): number {
    if (this.status !== "running") return this.remaining;
    return Math.max(0, this.remaining - (Date.now() - this.startedAt));
  }

  get state(): GameTimerSnapshot {
    return this.snapshot();
  }

  start(durationMs: number): GameTimerSnapshot {
    this.assertOpen();
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
      throw new RangeError("Timer duration must be a positive safe integer in milliseconds.");
    }
    this.clearTimeout();
    this.duration = durationMs;
    this.remaining = durationMs;
    this.status = "running";
    this.startedAt = Date.now();
    this.scheduleFinish(durationMs);
    const state = this.snapshot();
    this.events.emit("start", state);
    return state;
  }

  pause(): GameTimerSnapshot {
    this.assertOpen();
    if (this.status !== "running") return this.snapshot();
    this.remaining = this.remainingMs;
    this.clearTimeout();
    if (this.remaining <= 0) {
      this.remaining = 0;
      this.status = "finished";
      const finished = this.snapshot();
      this.events.emit("finish", finished);
      return finished;
    }
    this.status = "paused";
    const state = this.snapshot();
    this.events.emit("pause", state);
    return state;
  }

  resume(): GameTimerSnapshot {
    this.assertOpen();
    if (this.status !== "paused" || this.remaining <= 0) return this.snapshot();
    this.status = "running";
    this.startedAt = Date.now();
    this.scheduleFinish(this.remaining);
    const state = this.snapshot();
    this.events.emit("resume", state);
    return state;
  }

  reset(): GameTimerSnapshot {
    this.assertOpen();
    this.clearTimeout();
    this.remaining = this.duration;
    this.status = "idle";
    const state = this.snapshot();
    this.events.emit("reset", state);
    return state;
  }

  stop(): GameTimerSnapshot {
    this.assertOpen();
    this.clearTimeout();
    this.remaining = 0;
    this.status = "finished";
    const state = this.snapshot();
    this.events.emit("finish", state);
    return state;
  }

  snapshot(): GameTimerSnapshot {
    const remainingMs = this.remainingMs;
    return { durationMs: this.duration, remainingMs, status: this.status };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimeout();
    this.events.removeAllListeners();
  }

  private scheduleFinish(delay: number): void {
    this.timeout = setTimeout(() => {
      if (this.closed || this.status !== "running") return;
      const remaining = this.remainingMs;
      if (remaining > 0) {
        this.remaining = remaining;
        this.startedAt = Date.now();
        this.scheduleFinish(remaining);
        return;
      }
      this.remaining = 0;
      this.status = "finished";
      this.timeout = undefined;
      this.events.emit("finish", this.snapshot());
    }, Math.min(delay, 2_147_483_647));
  }

  private clearTimeout(): void {
    if (this.timeout !== undefined) clearTimeout(this.timeout);
    this.timeout = undefined;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("GameTimer has been closed.");
  }
}

export interface ScoreEntry {
  playerId: string;
  score: number;
}

export interface ScoreboardEvents {
  change: { entries: ScoreEntry[] };
}

/** Local score helper. Competitive results need validation by a trusted authority. */
export class Scoreboard {
  readonly events = new EventEmitter<ScoreboardEvents>();
  private readonly scores = new Map<string, number>();
  private closed = false;

  on<K extends keyof ScoreboardEvents>(event: K, listener: (payload: ScoreboardEvents[K]) => void): () => void {
    return this.events.on(event, listener);
  }


  set(playerId: string, score: number): number {
    this.assertOpen();
    this.validatePlayerId(playerId);
    this.validateScore(score);
    this.scores.set(playerId, score);
    this.changed();
    return score;
  }

  add(playerId: string, amount: number): number {
    this.assertOpen();
    this.validatePlayerId(playerId);
    this.validateScore(amount);
    const next = (this.scores.get(playerId) ?? 0) + amount;
    this.validateScore(next);
    this.scores.set(playerId, next);
    this.changed();
    return next;
  }

  remove(playerId: string): boolean {
    this.assertOpen();
    const removed = this.scores.delete(playerId);
    if (removed) this.changed();
    return removed;
  }

  get(playerId: string): number {
    this.assertOpen();
    return this.scores.get(playerId) ?? 0;
  }

  getRanking(): ScoreEntry[] {
    this.assertOpen();
    return [...this.scores.entries()]
      .map(([playerId, score]) => ({ playerId, score }))
      .sort((a, b) => b.score - a.score || a.playerId.localeCompare(b.playerId));
  }

  reset(): void {
    this.assertOpen();
    this.scores.clear();
    this.changed();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.scores.clear();
    this.events.removeAllListeners();
  }

  private validatePlayerId(playerId: string): void {
    if (typeof playerId !== "string" || playerId.trim().length === 0 || playerId.length > 128) {
      throw new TypeError("Player ID must contain between 1 and 128 characters.");
    }
  }

  private validateScore(score: number): void {
    if (!Number.isSafeInteger(score)) throw new RangeError("Scores must be safe integers.");
  }

  private changed(): void {
    this.events.emit("change", { entries: this.getRanking() });
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Scoreboard has been closed.");
  }
}
