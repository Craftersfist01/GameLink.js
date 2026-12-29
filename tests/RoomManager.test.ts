import { Database } from "../src/database/Database";
import { describe, expect, it, vi } from "vitest";
import { RoomManager } from "../src/network/RoomManager";
import type { PlatformTransportAdapter, PlatformTransportConnection, PlatformTransportMessage } from "../src/core/PlatformAdapter";

function createTransport(): PlatformTransportAdapter {
  const connections = new Map<string, {
    state: PlatformTransportConnection["state"];
    message?: (value: PlatformTransportMessage) => void;
    stateListener?: (state: PlatformTransportConnection["state"]) => void;
  }>();
  return {
    connect: async ({ peerId }) => {
      const entry: {
        state: PlatformTransportConnection["state"];
        message?: (value: PlatformTransportMessage) => void;
        stateListener?: (state: PlatformTransportConnection["state"]) => void;
      } = { state: "open" };
      connections.set(peerId, entry);
      return {
        get state() { return entry.state; },
        send: vi.fn(),
        onMessage: listener => { entry.message = listener; return () => { entry.message = undefined; }; },
        onStateChange: listener => { entry.stateListener = listener; return () => { entry.stateListener = undefined; }; },
        close: () => { entry.state = "closed"; entry.stateListener?.("closed"); }
      };
    }
  };
}

describe("RoomManager", () => {
  it("creates and tracks multiple independent rooms", () => {
    const manager = new RoomManager();
    const first = manager.createRoom({
      gameId: "game", roomId: "one", localPlayerId: "host", transport: createTransport()
    });
    const second = manager.createRoom({
      gameId: "game", roomId: "two", localPlayerId: "host", transport: createTransport()
    });

    expect(manager.roomCount).toBe(2);
    expect(manager.getRoom("game", "one")).toBe(first);
    expect(manager.getRooms()).toEqual([first, second]);

    first.leave();
    expect(manager.roomCount).toBe(1);
    expect(manager.getRoom("game", "one")).toBeUndefined();
    manager.destroy();
    expect(manager.roomCount).toBe(0);
  });

  it("rejects duplicate room keys and invalid join hosts", () => {
    const manager = new RoomManager();
    manager.createRoom({
      gameId: "game", roomId: "one", localPlayerId: "host", transport: createTransport()
    });
    expect(() => manager.createRoom({
      gameId: "game", roomId: "one", localPlayerId: "host", transport: createTransport()
    })).toThrow(/already managed/);
    expect(() => manager.joinRoom({
      gameId: "game", roomId: "two", localPlayerId: "guest", hostPlayerId: "guest", transport: createTransport()
    })).toThrow(/hostPlayerId/);
    manager.destroy();
  });

  it("tracks joins, player presence and lobby lifecycle", async () => {
    const manager = new RoomManager();
    const room = manager.joinRoom({
      gameId: "game", roomId: "match", localPlayerId: "guest",
      hostPlayerId: "host", transport: createTransport()
    });
    await room.connectPeer("host");
    expect(room.session.getPlayer("host")?.connectionState).toBe("connected");
    const lobby = room.createLobby();
    expect(lobby.isHost).toBe(false);
    room.leave();
    expect(room.isClosed).toBe(true);
    expect(manager.roomCount).toBe(0);
    manager.destroy();
  });

  it("rejects use after manager destruction", () => {
    const manager = new RoomManager();
    manager.destroy();
    expect(() => manager.createRoom({
      gameId: "game", roomId: "one", localPlayerId: "host", transport: createTransport()
    })).toThrow(/destroyed/);
  });
});

 it("opens one durable sync session and restores state after leaving", async () => {
  const database = await Database.open({ adapter: "memory" });
  const manager = new RoomManager();
  const options = {gameId:"game", roomId:"sync", localPlayerId:"host", transport:createTransport()};
  const room = manager.createRoom(options);
  const pending = room.createSync({ database });
  await expect(room.createSync()).rejects.toThrow(/already exists/);
  const sync = await pending;
  sync.counter("score").increment(4);
  await room.leaveAsync();
  const next = manager.createRoom(options);
  const restored = await next.createSync({ database });
  expect(restored.counter("score").value).toBe(4);
  await next.leaveAsync();
  manager.destroy();
  database.close();
});
