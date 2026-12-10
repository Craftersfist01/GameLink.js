import { describe, expect, it } from "vitest";
import { Database } from "../src/database/Database";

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

  it("rejects empty collection names", async () => {
    const db = await Database.open({ adapter: "memory" });
    expect(() => db.collection(" ")).toThrow("Collection name");
    db.close();
  });
});