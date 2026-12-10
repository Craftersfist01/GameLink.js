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
    await expect(game.init()).rejects.toThrow("destroyed");
  });

  it("requires a gameId", () => {
    expect(() => new GameLink({ gameId: " " })).toThrow("gameId");
  });
});