import { EventEmitter } from "./core/EventEmitter";
import { Database } from "./database/Database";
import type { DatabaseOptions } from "./database/types";

export interface GameLinkOptions {
  gameId: string;
  playerName?: string;
  debug?: boolean;
  database?: DatabaseOptions;
}

export interface GameLinkEvents {
  ready: { gameId: string };
  error: { error: Error };
  destroyed: undefined;
}

function createId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `gl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

export class GameLink {
  readonly gameId: string;
  readonly playerId: string;
  readonly playerName: string;
  readonly events = new EventEmitter<GameLinkEvents>();
  db!: Database;
  private initialized = false;
  private destroyed = false;
  private initPromise: Promise<this> | undefined;

  constructor(private readonly options: GameLinkOptions) {
    if (!options.gameId?.trim()) throw new TypeError("GameLink requires a non-empty gameId.");
    if (options.playerName !== undefined && !options.playerName.trim()) {
      throw new TypeError("playerName must not be empty.");
    }
    this.gameId = options.gameId;
    this.playerId = createId();
    this.playerName = options.playerName ?? "Player";
  }

  async init(): Promise<this> {
    if (this.destroyed) throw new Error("This GameLink instance has been destroyed.");
    if (this.initialized) return this;
    if (this.initPromise) return this.initPromise;

    this.initPromise = this.initialize();
    try {
      return await this.initPromise;
    } finally {
      this.initPromise = undefined;
    }
  }

  private async initialize(): Promise<this> {
    try {
      const database = await Database.open({
        name: `gamelink:${this.gameId}`,
        ...this.options.database
      });

      if (this.destroyed) {
        database.close();
        throw new Error("This GameLink instance was destroyed during initialization.");
      }

      this.db = database;
      this.initialized = true;
      this.events.emit("ready", { gameId: this.gameId });
      return this;
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      this.events.emit("error", { error });
      throw error;
    }
  }

  on<K extends keyof GameLinkEvents>(event: K, listener: (payload: GameLinkEvents[K]) => void): () => void {
    return this.events.on(event, listener);
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;

    const pendingInit = this.initPromise;
    if (pendingInit) {
      try {
        await pendingInit;
      } catch {
        // Initialization already reports its error through the error event.
      }
    }

    if (this.initialized) this.db.close();
    this.initialized = false;
    this.events.emit("destroyed", undefined);
    this.events.removeAllListeners();
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }
}