import { EventEmitter } from "./core/EventEmitter";
import {
  detectCapabilities,
  ModuleRegistry,
  type CapabilityOverrides,
  type GameLinkModule,
  type RuntimeCapabilities
} from "./core/ModuleRegistry";
import { Database } from "./database/Database";
import type { DatabaseOptions } from "./database/types";
import { assertPlatformAdapter, type PlatformAdapter } from "./core/PlatformAdapter";
import { SelfHealingEngine, type SelfHealingOptions } from "./network/SelfHealingEngine";

export interface GameLinkModuleContext {
  readonly game: GameLink;
  readonly db: Database;
  readonly capabilities: RuntimeCapabilities;
  readonly platformAdapter: PlatformAdapter | undefined;
  readonly selfHealing: SelfHealingEngine;
  readonly [key: string]: unknown;
}

export interface GameLinkOptions {
  gameId: string;
  playerName?: string;
  debug?: boolean;
  database?: DatabaseOptions;
  /** IDs of registered optional modules to initialize. Dependencies are resolved automatically. */
  enabledModules?: readonly string[];
  /** Optional module implementations available to this GameLink instance. */
  moduleDefinitions?: readonly GameLinkModule<GameLinkModuleContext>[];
  /** Primarily useful for tests and platform adapters with known capabilities. */
  capabilityOverrides?: CapabilityOverrides;
  /** Optional platform implementation for clock, secure randomness and platform services. */
  platformAdapter?: PlatformAdapter;
  /** Event-driven background recovery coordinator. Enabled by default; set false to disable. */
  selfHealing?: boolean | SelfHealingOptions;
}

export interface GameLinkEvents {
  ready: { gameId: string };
  error: { error: Error };
  destroyed: undefined;
}

function createId(random?: PlatformAdapter["random"]): string {
  if (random) {
    const bytes = random.bytes(16);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 16) {
      throw new TypeError("Platform random adapter must return exactly the requested number of bytes.");
    }
    return `gl_${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`;
  }
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    return `gl_${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`;
  }
  throw new Error("Secure random UUID generation is unavailable; provide a platform random adapter.");
}

export class GameLink {
  readonly gameId: string;
  readonly playerId: string;
  readonly playerName: string;
  readonly events = new EventEmitter<GameLinkEvents>();
  readonly capabilities: RuntimeCapabilities;
  readonly platformAdapter: PlatformAdapter | undefined;
  readonly modules = new ModuleRegistry<GameLinkModuleContext>();
  readonly selfHealing: SelfHealingEngine;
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
    this.playerId = createId(options.platformAdapter?.random);
    this.playerName = options.playerName ?? "Player";
    this.platformAdapter = options.platformAdapter
      ? assertPlatformAdapter(options.platformAdapter)
      : undefined;
    this.capabilities = this.platformAdapter?.capabilities ?? detectCapabilities(options.capabilityOverrides);
    this.selfHealing = new SelfHealingEngine(
      options.selfHealing === false ? { enabled: false } : options.selfHealing === true ? {} : options.selfHealing ?? {}
    );
    for (const module of options.moduleDefinitions ?? []) this.modules.register(module);
    this.modules.enable(options.enabledModules ?? []);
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
    let database: Database | undefined;
    try {
      const databaseOptions: DatabaseOptions = {
        name: `gamelink:${this.gameId}`,
        ...this.options.database
      };
      if (databaseOptions.adapter === undefined && this.platformAdapter?.createDatabaseAdapter) {
        databaseOptions.adapter = await this.platformAdapter.createDatabaseAdapter({ ...databaseOptions });
      }
      database = await Database.open(databaseOptions);

      if (this.destroyed) {
        database.close();
        throw new Error("This GameLink instance was destroyed during initialization.");
      }

      await this.modules.initialize({
        game: this,
        db: database,
        capabilities: this.capabilities,
        platformAdapter: this.platformAdapter,
        selfHealing: this.selfHealing
      });

      if (this.destroyed) {
        await this.modules.destroy();
        throw new Error("This GameLink instance was destroyed during initialization.");
      }

      this.db = database;
      this.initialized = true;
      this.events.emit("ready", { gameId: this.gameId });
      return this;
    } catch (cause) {
      if (database) {
        try {
          database.close();
        } catch {
          // Preserve the initialization error.
        }
      }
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

    let cleanupError: unknown;
    try {
      await this.modules.destroy();
    } catch (error) {
      cleanupError = error;
    } finally {
      this.selfHealing.close();
      if (this.initialized) this.db.close();
      this.initialized = false;
      this.events.emit("destroyed", undefined);
      this.events.removeAllListeners();
    }
    if (cleanupError) throw cleanupError;
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }
}
