import { describe, expect, it, vi } from "vitest";
import { GameLink } from "../src/GameLink";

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

  it("requires a gameId and rejects blank player names", () => {
    expect(() => new GameLink({ gameId: " " })).toThrow("gameId");
    expect(() => new GameLink({ gameId: "game", playerName: " " })).toThrow("playerName");
  });
});