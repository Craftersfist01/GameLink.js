import { describe, expect, it } from "vitest";
import { Database } from "../src/database/Database";
import { EventEmitter } from "../src/core/EventEmitter";
import { PersistentMeshCrdtSync } from "../src/network/PersistentMeshCrdtSync";
import type { RoomEvents, RoomOptions } from "../src/network/Room";

class FakeRoom {
  readonly events = new EventEmitter<RoomEvents>();
  constructor(readonly options: RoomOptions) {}
  on<K extends keyof RoomEvents>(event: K, listener: (payload: RoomEvents[K]) => void): () => void {
    return this.events.on(event, listener);
  }
  get playerIds(): string[] { return []; }
  sendTo(): string { throw new Error("No peers connected"); }
}

function room(playerId: string): FakeRoom {
  return new FakeRoom({ gameId: "game", roomId: "persistent-room", localPlayerId: playerId });
}

describe("PersistentMeshCrdtSync", () => {
  it("restores counters and OR-Set state from the database", async () => {
    const database = await Database.open({ adapter: "memory" });
    const first = await PersistentMeshCrdtSync.open(room("player-a") as never, database);
    first.counter("score").increment(7);
    first.set<string>("readyPlayers").add("player-a");
    await first.flush();
    await first.close();

    const second = await PersistentMeshCrdtSync.open(room("player-a") as never, database);
    expect(second.counter("score").value).toBe(7);
    expect(second.set<string>("readyPlayers").has("player-a")).toBe(true);
    await second.close();
    database.close();
  });

  it("persists remote snapshot merges and isolates different rooms", async () => {
    const database = await Database.open({ adapter: "memory" });
    const source = await PersistentMeshCrdtSync.open(room("player-a") as never, database);
    source.counter("score").increment(3);
    const snapshot = source.exportSnapshot();

    const target = await PersistentMeshCrdtSync.open(room("player-b") as never, database);
    target.applySnapshot(snapshot);
    await target.flush();
    await target.close();

    const restored = await PersistentMeshCrdtSync.open(room("player-b") as never, database);
    expect(restored.counter("score").value).toBe(3);
    await restored.close();

    const otherRoom = new FakeRoom({
      gameId: "game",
      roomId: "different-room",
      localPlayerId: "player-b"
    });
    const isolated = await PersistentMeshCrdtSync.open(otherRoom as never, database);
    expect(isolated.exportSnapshot().counters).toEqual({});
    await isolated.close();
    await source.close();
    database.close();
  });
});
