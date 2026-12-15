import { describe, expect, it, vi } from "vitest";
import { GameLink } from "../src/GameLink";
import { MemoryAdapter } from "../src/database/MemoryAdapter";

describe("GameLink", () => {
  it("initializes, emits ready and closes cleanly", async () => {
    const game = new GameLink({
      gameId: "test-game",
      database: { adapter: "memory" }
    });
    const ready = vi.fn();
    game.on("ready", ready);

    await game.init();
    expect(game.isInitialized).toBe(true);
    expect(ready).toHaveBeenCalledWith({ gameId: "test-game" });

    await game.db.set("settings", "volume", 0.5);
    expect(await game.db.get("settings", "volume")).toBe(0.5);

    await game.destroy();
    expect(game.isInitialized).toBe(false);
    expect(game.isDestroyed).toBe(true);
    await expect(game.init()).rejects.toThrow("destroyed");
  });

  it("shares one initialization across concurrent callers", async () => {
    const game = new GameLink({
      gameId: "concurrent-game",
      database: { adapter: "memory" }
    });
    const ready = vi.fn();
    game.on("ready", ready);

    const [first, second, third] = await Promise.all([
      game.init(),
      game.init(),
      game.init()
    ]);

    expect(first).toBe(game);
    expect(second).toBe(game);
    expect(third).toBe(game);
    expect(ready).toHaveBeenCalledTimes(1);
    await game.destroy();
  });

  it("initializes only explicitly enabled modules and cleans them up on destroy", async () => {
    const calls: string[] = [];
    const game = new GameLink({
      gameId: "module-game",
      database: { adapter: "memory" },
      enabledModules: ["lobby"],
      moduleDefinitions: [
        {
          id: "storage-helper",
          initialize: ({ db }) => {
            calls.push("storage:init");
            expect(db).toBeDefined();
            return () => { calls.push("storage:destroy"); };
          }
        },
        {
          id: "lobby",
          dependencies: ["storage-helper"],
          initialize: ({ game: instance }) => {
            calls.push("lobby:init");
            expect(instance).toBe(game);
          }
        },
        {
          id: "unused",
          initialize: () => { calls.push("unused:init"); }
        }
      ]
    });

    await game.init();
    expect(calls).toEqual(["storage:init", "lobby:init"]);
    expect(game.modules.initializedIds).toEqual(["storage-helper", "lobby"]);

    await game.destroy();
    expect(calls).toEqual(["storage:init", "lobby:init", "storage:destroy"]);
  });

  it("exposes runtime capabilities before initialization", () => {
    const game = new GameLink({
      gameId: "capability-game",
      capabilityOverrides: {
        runtime: "browser",
        features: { webRTC: true, indexedDB: false }
      }
    });
    expect(game.capabilities.runtime).toBe("browser");
    expect(game.capabilities.features.webRTC).toBe(true);
    expect(game.capabilities.features.indexedDB).toBe(false);
  });

  it("does not leave the database open when an enabled module fails", async () => {
    const game = new GameLink({
      gameId: "failed-module-game",
      database: { adapter: "memory" },
      enabledModules: ["broken"],
      moduleDefinitions: [{
        id: "broken",
        initialize: () => { throw new Error("module initialization failed"); }
      }]
    });

    await expect(game.init()).rejects.toThrow("module initialization failed");
    expect(game.isInitialized).toBe(false);
    expect(game.modules.initializedIds).toEqual([]);
  });


  it("injects a validated platform adapter into enabled module contexts", async () => {
    const capabilities = {
      runtime: "browser" as const,
      secureContext: true,
      features: {
        webRTC: false,
        indexedDB: false,
        webCrypto: true,
        broadcastChannel: false,
        webSocket: false,
        serviceWorker: false,
        secureContext: true
      }
    };
    const platformAdapter = {
      id: "fake-browser",
      runtime: "browser" as const,
      capabilities,
      clock: {
        now: () => 10,
        setTimeout: () => 1,
        clearTimeout: () => undefined
      },
      random: { bytes: (length: number) => new Uint8Array(length) }
    };
    let receivedPlatform: unknown;
    const game = new GameLink({
      gameId: "adapter-game",
      database: { adapter: "memory" },
      platformAdapter,
      enabledModules: ["adapter-check"],
      moduleDefinitions: [{
        id: "adapter-check",
        initialize: context => { receivedPlatform = context.platformAdapter; }
      }]
    });

    expect(game.platformAdapter).toBe(platformAdapter);
    expect(game.capabilities).toBe(capabilities);
    await game.init();
    expect(receivedPlatform).toBe(platformAdapter);
    await game.destroy();
  });

  it("uses the platform database factory when no database adapter is explicitly selected", async () => {
    const capabilities = {
      runtime: "browser" as const,
      secureContext: true,
      features: {
        webRTC: false,
        indexedDB: true,
        webCrypto: true,
        broadcastChannel: false,
        webSocket: false,
        serviceWorker: false,
        secureContext: true
      }
    };
    const databaseAdapter = new MemoryAdapter();
    const createDatabaseAdapter = vi.fn(async () => databaseAdapter);
    const platformAdapter = {
      id: "test-browser",
      runtime: "browser" as const,
      capabilities,
      clock: {
        now: () => 10,
        setTimeout: () => 1,
        clearTimeout: () => undefined
      },
      random: { bytes: (length: number) => new Uint8Array(length) },
      createDatabaseAdapter
    };
    const game = new GameLink({
      gameId: "platform-database-game",
      platformAdapter
    });

    await game.init();
    expect(createDatabaseAdapter).toHaveBeenCalledWith({
      name: "gamelink:platform-database-game"
    });
    await game.db.collection("settings").set("volume", 0.6);
    expect(await game.db.collection("settings").get("volume")).toBe(0.6);
    await game.destroy();
  });

  it("keeps an explicitly selected memory database over the platform database factory", async () => {
    const capabilities = {
      runtime: "browser" as const,
      secureContext: true,
      features: {
        webRTC: false,
        indexedDB: true,
        webCrypto: true,
        broadcastChannel: false,
        webSocket: false,
        serviceWorker: false,
        secureContext: true
      }
    };
    const createDatabaseAdapter = vi.fn(async () => new MemoryAdapter());
    const game = new GameLink({
      gameId: "explicit-memory-game",
      database: { adapter: "memory" },
      platformAdapter: {
        id: "test-browser",
        runtime: "browser",
        capabilities,
        clock: {
          now: () => 10,
          setTimeout: () => 1,
          clearTimeout: () => undefined
        },
        random: { bytes: (length: number) => new Uint8Array(length) },
        createDatabaseAdapter
      }
    });

    await game.init();
    expect(createDatabaseAdapter).not.toHaveBeenCalled();
    await game.destroy();
  });

  it("requires a gameId and rejects blank player names", () => {
    expect(() => new GameLink({ gameId: " " })).toThrow("gameId");
    expect(() => new GameLink({ gameId: "game", playerName: " " })).toThrow("playerName");
  });
});