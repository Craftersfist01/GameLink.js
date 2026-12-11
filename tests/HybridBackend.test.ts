import { describe, expect, it, vi } from "vitest";
import {
  AuthoritativeRoom,
  SignalingHub
} from "../src";
import type {
  AuthoritativeRoomSnapshot,
  AuthoritativeRoomStore,
  SignalingSocket
} from "../src";

class FakeSocket implements SignalingSocket {
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly messageListeners = new Set<(data: string) => void>();
  private readonly closeListeners = new Set<() => void>();
  closed = false;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) listener();
  }

  onMessage(listener: (data: string) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  receive(message: Record<string, unknown>): void {
    for (const listener of [...this.messageListeners]) listener(JSON.stringify(message));
  }

  latest(type: string): Record<string, unknown> | undefined {
    return [...this.sent].reverse().find(message => message.type === type);
  }
}

const signal = (type: string, extra: Record<string, unknown> = {}) => ({
  protocol: "gamelink-signaling",
  version: 1,
  type,
  ...extra
});

const flush = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 0));
};

describe("SignalingHub", () => {
  it("authenticates player identity and relays offers only within a room", async () => {
    const authenticate = vi.fn((token: string) => ({ playerId: token === "token-a" ? "player-a" : "player-b" }));
    const iceServers = [{ urls: "turn:turn.example.test", username: "temporary", credential: "short-lived" }];
    const hub = new SignalingHub({ authenticate, getIceServers: () => iceServers });
    const first = new FakeSocket();
    const second = new FakeSocket();
    hub.attach(first);
    hub.attach(second);

    first.receive(signal("join", { gameId: "game", roomId: "room", token: "token-a", playerId: "spoofed" }));
    second.receive(signal("join", { gameId: "game", roomId: "room", token: "token-b" }));
    await flush();

    expect(first.latest("joined")).toMatchObject({ playerId: "player-a", peers: [], iceServers });
    expect(first.latest("peer-joined")).toMatchObject({ playerId: "player-b" });
    expect(second.latest("joined")).toMatchObject({ playerId: "player-b", peers: ["player-a"] });
    expect(authenticate).toHaveBeenCalledTimes(2);

    first.receive(signal("offer", { targetPlayerId: "player-b", sdp: "offer-sdp" }));
    await flush();
    expect(second.latest("offer")).toMatchObject({ fromPlayerId: "player-a", sdp: "offer-sdp" });

    first.receive(signal("offer", { targetPlayerId: "outside-room", sdp: "bad" }));
    await flush();
    expect(first.latest("error")?.error).toContain("not in this room");

    first.close();
    expect(second.latest("peer-left")).toMatchObject({ playerId: "player-a" });
    hub.close();
    expect(hub.roomCount).toBe(0);
  });

  it("rejects unauthenticated joins, duplicate identities and full rooms", async () => {
    const hub = new SignalingHub({
      authenticate: token => {
        if (token === "bad") throw new Error("invalid token");
        return { playerId: token };
      },
      maxPlayersPerRoom: 1
    });
    const invalid = new FakeSocket();
    hub.attach(invalid);
    invalid.receive(signal("join", { gameId: "g", roomId: "r", token: "bad" }));
    await flush();
    expect(invalid.latest("error")?.error).toBe("Authentication failed.");

    const first = new FakeSocket();
    const second = new FakeSocket();
    hub.attach(first);
    hub.attach(second);
    first.receive(signal("join", { gameId: "g", roomId: "r", token: "p1" }));
    second.receive(signal("join", { gameId: "g", roomId: "r", token: "p2" }));
    await flush();
    expect(first.latest("joined")?.playerId).toBe("p1");
    expect(second.latest("error")?.error).toBe("Room is full.");
    expect(hub.clientCount).toBe(1);
    hub.close();
  });

  it("serializes concurrent joins so room capacity cannot be exceeded", async () => {
    const hub = new SignalingHub({
      authenticate: token => ({ playerId: token }),
      maxPlayersPerRoom: 1
    });
    const a = new FakeSocket();
    const b = new FakeSocket();
    hub.attach(a);
    hub.attach(b);
    a.receive(signal("join", { gameId: "g", roomId: "r", token: "a" }));
    b.receive(signal("join", { gameId: "g", roomId: "r", token: "b" }));
    await flush();
    expect([a.latest("joined"), b.latest("joined")].filter(Boolean)).toHaveLength(1);
    expect([a.latest("error"), b.latest("error")].filter(Boolean)).toHaveLength(1);
    hub.close();
  });

  it("rejects oversized and malformed frames", async () => {
    const hub = new SignalingHub({ authenticate: token => ({ playerId: token }), maxMessageBytes: 128 });
    const socket = new FakeSocket();
    hub.attach(socket);
    socket.receive(signal("join", { gameId: "game", roomId: "room", token: "p".repeat(300) }));
    await flush();
    expect(socket.latest("error")?.error).toContain("size limit");
    hub.close();
  });
});

interface CounterState {
  count: number;
}

interface CounterAction {
  amount: number;
}

class MemoryRoomStore implements AuthoritativeRoomStore<CounterState> {
  readonly records = new Map<string, AuthoritativeRoomSnapshot<CounterState>>();
  failSave = false;

  async load(roomId: string): Promise<AuthoritativeRoomSnapshot<CounterState> | undefined> {
    const value = this.records.get(roomId);
    return value ? structuredClone(value) : undefined;
  }

  async save(snapshot: AuthoritativeRoomSnapshot<CounterState>): Promise<void> {
    if (this.failSave) throw new Error("storage unavailable");
    this.records.set(snapshot.roomId, structuredClone(snapshot));
  }
}

const roomOptions = (store: MemoryRoomStore) => ({
  store,
  authorize: (playerId: string) => playerId !== "banned",
  reduce: (state: CounterState, action: CounterAction) => ({ count: state.count + action.amount })
});

describe("AuthoritativeRoom", () => {
  it("serializes actions, checks versions and deduplicates operation IDs", async () => {
    const store = new MemoryRoomStore();
    const room = await AuthoritativeRoom.open<CounterState, CounterAction>("match-1", { count: 0 }, roomOptions(store));
    const changed = vi.fn();
    room.on("change", changed);

    const [one, two] = await Promise.all([
      room.apply("p1", "op-1", { amount: 2 }, 0),
      room.apply("p2", "op-2", { amount: 3 }, 1)
    ]);
    expect(one.snapshot.version).toBe(1);
    expect(two.snapshot).toMatchObject({ version: 2, state: { count: 5 } });
    expect(changed).toHaveBeenCalledTimes(2);

    const duplicate = await room.apply("p1", "op-1", { amount: 200 }, 0);
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.snapshot.state.count).toBe(5);
    await expect(room.apply("p3", "op-3", { amount: 1 }, 0)).rejects.toThrow("Version conflict");
    await expect(room.apply("banned", "op-4", { amount: 1 })).rejects.toThrow("not authorized");
    room.close();
  });

  it("restores snapshots and operation deduplication after reopening", async () => {
    const store = new MemoryRoomStore();
    const first = await AuthoritativeRoom.open<CounterState, CounterAction>("match-2", { count: 0 }, roomOptions(store));
    await first.apply("p1", "persisted-op", { amount: 7 });
    first.close();

    const reopened = await AuthoritativeRoom.open<CounterState, CounterAction>("match-2", { count: 99 }, roomOptions(store));
    expect(reopened.getSnapshot()).toMatchObject({ version: 1, state: { count: 7 } });
    const duplicate = await reopened.apply("p1", "persisted-op", { amount: 100 });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.snapshot.state.count).toBe(7);
    reopened.close();
  });

  it("does not publish state when durable storage fails", async () => {
    const store = new MemoryRoomStore();
    const room = await AuthoritativeRoom.open<CounterState, CounterAction>("match-3", { count: 1 }, roomOptions(store));
    store.failSave = true;
    await expect(room.apply("p1", "op-1", { amount: 10 })).rejects.toThrow("storage unavailable");
    expect(room.getSnapshot()).toMatchObject({ version: 0, state: { count: 1 } });
    room.close();
  });

  it("copies action payloads before queuing them", async () => {
    const store = new MemoryRoomStore();
    const room = await AuthoritativeRoom.open<CounterState, CounterAction>("match-4", { count: 0 }, roomOptions(store));
    const action = { amount: 2 };
    const pending = room.apply("p1", "op-1", action);
    action.amount = 500;
    expect((await pending).snapshot.state.count).toBe(2);
    room.close();
  });
});
