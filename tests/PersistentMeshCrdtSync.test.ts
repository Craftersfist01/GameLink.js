import { describe, expect, it, vi } from "vitest";
import { Database } from "../src/database/Database";
import { EventEmitter } from "../src/core/EventEmitter";
import { PersistentMeshCrdtSync } from "../src/network/PersistentMeshCrdtSync";
import { TransportRoom } from "../src/network/TransportRoom";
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
  it("restores durable state before the first TransportRoom snapshot", async () => {
    const database = await Database.open({ adapter: "memory" });
    const first = await PersistentMeshCrdtSync.open(room("player-a") as never, database);
    first.counter("score").increment(9);
    await first.close();
    const sent: Uint8Array[] = [];
    const transportRoom = new TransportRoom({
      gameId: "game", roomId: "persistent-room", localPlayerId: "player-a",
      transport: { connect: async () => ({
        state: "open", send: data => { sent.push(data); },
        onMessage: () => () => {}, onStateChange: () => () => {}, close: () => {}
      }) }
    });
    await transportRoom.connectPeer("guest");
    const restored = await PersistentMeshCrdtSync.open(transportRoom, database);
    expect(sent.length).toBeGreaterThan(0);
    for (const data of sent) {
      const frame = JSON.parse(new TextDecoder().decode(data));
      expect(frame.payload.state.counters.score.components["player-a"]).toBe(9);
    }
    await restored.close();
    transportRoom.close();
    database.close();
  });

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
    await target.applySnapshot(snapshot);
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

  it("delivers synced only after the merged snapshot is committed locally", async () => {
    const database = await Database.open({ adapter: "memory" });
    const source = await PersistentMeshCrdtSync.open(room("player-a") as never, database);
    source.counter("score").increment(5);
    const snapshot = source.exportSnapshot();

    const target = await PersistentMeshCrdtSync.open(room("player-b") as never, database);
    let durableWhenSynced = false;
    target.on("synced", () => {
      void database.getAll(" __gamelink_crdt_snapshots_v1".trim()).then(records => {
        durableWhenSynced = records.length > 0;
      });
    });

    await target.applySnapshot(snapshot);
    await vi.waitFor(() => expect(durableWhenSynced).toBe(true));

    await target.close();
    await source.close();
    database.close();
  });
});

 it("retries a failed final durable write and shares concurrent close calls", async () => {
  const database = await Database.open({ adapter: "memory" });
  const sync = await PersistentMeshCrdtSync.open(room("player-a") as never, database);
  sync.counter("score").increment(8);
  await sync.flush();
  const write = vi.spyOn(database, "set").mockRejectedValueOnce(new Error("storage unavailable"));
  const first = sync.close();
  expect(sync.close()).toBe(first);
  await expect(first).rejects.toThrow("storage unavailable");
  write.mockRestore();
  await sync.close();
  const restored = await PersistentMeshCrdtSync.open(room("player-a") as never, database);
  expect(restored.counter("score").value).toBe(8);
  await restored.close();
  database.close();
});
