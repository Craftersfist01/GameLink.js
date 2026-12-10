import { describe, expect, it } from "vitest";
import { MemoryAdapter } from "../src/database/MemoryAdapter";

describe("MemoryAdapter", () => {
  it("stores, reads and deletes values by collection and key", async () => {
    const db = new MemoryAdapter();
    await db.set("players", "p1", { score: 10 });
    expect(await db.get("players", "p1")).toEqual({ score: 10 });
    expect(await db.getAll("players")).toEqual([{ score: 10 }]);
    await db.delete("players", "p1");
    expect(await db.get("players", "p1")).toBeUndefined();
  });

  it("does not expose mutable references", async () => {
    const db = new MemoryAdapter();
    const original = { nested: { score: 1 } };
    await db.set("players", "p1", original);
    original.nested.score = 99;
    expect(await db.get("players", "p1")).toEqual({ nested: { score: 1 } });
  });

  it("filters nested indexed fields", async () => {
    const db = new MemoryAdapter();
    await db.set("players", "p1", { profile: { rank: "gold" } });
    await db.set("players", "p2", { profile: { rank: "silver" } });
    expect(await db.getByIndex("players", "profile.rank", "gold")).toEqual([
      { profile: { rank: "gold" } }
    ]);
  });

  it("commits staged transactions only after the callback succeeds", async () => {
    const db = new MemoryAdapter();
    await db.set("players", "p1", { score: 1 });
    await expect(db.transaction(["players"], async transaction => {
      await transaction.set("players", "p1", { score: 2 });
      throw new Error("stop");
    })).rejects.toThrow("stop");
    expect(await db.get("players", "p1")).toEqual({ score: 1 });

    await db.transaction(["players"], transaction =>
      transaction.set("players", "p1", { score: 3 })
    );
    expect(await db.get("players", "p1")).toEqual({ score: 3 });
  });
});
