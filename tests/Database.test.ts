import { describe, expect, it, vi } from "vitest";
import { Database } from "../src/database/Database";
import { MemoryAdapter } from "../src/database/MemoryAdapter";

describe("Database collections", () => {
  it("provides a typed collection facade", async () => {
    const db = await Database.open({ adapter: "memory" });
    const players = db.collection<{ name: string; score: number }>("players");

    await players.set("p1", { name: "Ada", score: 12 });
    expect(await players.get("p1")).toEqual({ name: "Ada", score: 12 });
    expect(await players.getAll()).toEqual([{ name: "Ada", score: 12 }]);

    await players.delete("p1");
    expect(await players.get("p1")).toBeUndefined();
    await db.close();
  });

  it("accepts an injected DatabaseAdapter instance", async () => {
    const adapter = new MemoryAdapter();
    const db = await Database.open({ adapter });
    await db.collection("settings").set("volume", 0.75);
    expect(await db.collection("settings").get("volume")).toBe(0.75);
    db.close();
  });

  it("rejects empty collection names", async () => {
    const db = await Database.open({ adapter: "memory" });
    expect(() => db.collection(" ")).toThrow("Collection name");
    db.close();
  });

  it("runs a multi-collection transaction atomically", async () => {
    const db = await Database.open({ adapter: "memory" });
    await db.collection("players").set("p1", { score: 10 });

    const result = await db.transaction(["players", "stats"], async transaction => {
      const player = await transaction.get<{ score: number }>("players", "p1");
      await transaction.set("players", "p1", { score: (player?.score ?? 0) + 5 });
      await transaction.set("stats", "rounds", 1);
      return "committed";
    });

    expect(result).toBe("committed");
    expect(await db.collection("players").get("p1")).toEqual({ score: 15 });
    expect(await db.collection("stats").get("rounds")).toBe(1);
    db.close();
  });

  it("rolls back all staged memory changes when a transaction fails", async () => {
    const db = await Database.open({ adapter: "memory" });
    await db.collection("players").set("p1", { score: 10 });

    await expect(db.transaction(["players", "stats"], async transaction => {
      await transaction.set("players", "p1", { score: 99 });
      await transaction.set("stats", "rounds", 2);
      throw new Error("abort transaction");
    })).rejects.toThrow("abort transaction");

    expect(await db.collection("players").get("p1")).toEqual({ score: 10 });
    expect(await db.collection("stats").get("rounds")).toBeUndefined();
    db.close();
  });

  it("rejects writes outside the declared transaction scope", async () => {
    const db = await Database.open({ adapter: "memory" });
    await expect(db.transaction(["players"], transaction =>
      transaction.set("stats", "rounds", 1)
    )).rejects.toThrow("outside this transaction scope");
    db.close();
  });

  it("supports indexed lookups through the collection facade", async () => {
    const db = await Database.open({ adapter: "memory" });
    const players = db.collection<{ profile: { rank: string }; score: number }>("players");
    await players.set("p1", { profile: { rank: "gold" }, score: 10 });
    await players.set("p2", { profile: { rank: "silver" }, score: 20 });
    await players.set("p3", { profile: { rank: "gold" }, score: 30 });

    expect(await players.getByIndex("profile.rank", "gold")).toEqual([
      { profile: { rank: "gold" }, score: 10 },
      { profile: { rank: "gold" }, score: 30 }
    ]);
    db.close();
  });
});
