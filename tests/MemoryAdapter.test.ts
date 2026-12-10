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
});