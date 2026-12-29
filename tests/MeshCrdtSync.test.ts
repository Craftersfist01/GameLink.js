import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "../src/core/EventEmitter";
import { GCounter, ORSet } from "../src/network/Crdt";
import { MeshCrdtSync } from "../src/network/MeshCrdtSync";
import { SelfHealingEngine } from "../src/network/SelfHealingEngine";
import { ReplicaStabilityTracker } from "../src/network/ReplicaStabilityTracker";
import type { RoomEvents, RoomOptions } from "../src/network/Room";
import type { MessageEnvelope } from "../src/network/protocol";

class FakeRoom {
  readonly events = new EventEmitter<RoomEvents>();
  readonly peers = new Map<string, FakeRoom>();
  readonly sent: Array<{ type: string; payload: unknown }> = [];
  sendAttempts = 0;
  failNextSend = 0;
  constructor(readonly options: RoomOptions) {}
  on<K extends keyof RoomEvents>(event: K, listener: (payload: RoomEvents[K]) => void): () => void {
    return this.events.on(event, listener);
  }
  get playerIds(): string[] { return [...this.peers.keys()]; }
  connect(other: FakeRoom): void {
    this.peers.set(other.options.localPlayerId, other);
    other.peers.set(this.options.localPlayerId, this);
    this.events.emit("peerready", { playerId: other.options.localPlayerId });
    other.events.emit("peerready", { playerId: this.options.localPlayerId });
  }
  sendTo(peerId: string, type: string, payload: unknown): string {
    this.sendAttempts += 1;
    if (this.failNextSend > 0) {
      this.failNextSend -= 1;
      throw new Error("temporary peer send failure");
    }
    const remote = this.peers.get(peerId);
    if (!remote) throw new Error("peer missing");
    this.sent.push({ type, payload });
    const senderId = this.options.localPlayerId;
    const message: MessageEnvelope = {
      protocol: "gamelink",
      protocolVersion: 1,
      gameId: this.options.gameId,
      roomId: this.options.roomId,
      messageId: `${senderId}-${Math.random()}`,
      senderId,
      sequence: 1,
      sentAt: Date.now(),
      type,
      delivery: "reliable",
      payload
    };
    remote.events.emit("message", { playerId: senderId, message });
    return message.messageId;
  }
  close(): void { this.events.emit("close", undefined); }
}

function room(id: string): FakeRoom {
  return new FakeRoom({ gameId: "game", roomId: "room", localPlayerId: id });
}

describe("GCounter", () => {
  it("merges by per-actor maximum and is idempotent and order-independent", () => {
    const a = new GCounter("a");
    const b = new GCounter("b");
    a.increment(2);
    b.increment(3);
    const as = a.exportState();
    const bs = b.exportState();

    const left = new GCounter("left");
    const right = new GCounter("right");
    left.merge(as);
    left.merge(bs);
    left.merge(bs);
    right.merge(bs);
    right.merge(as);

    expect(left.value).toBe(5);
    expect(right.value).toBe(5);
    expect(left.exportState()).toEqual(right.exportState());
  });

  it("rejects negative components and actor-limit overflow", () => {
    const counter = new GCounter("local", () => {}, 1);
    expect(() => counter.merge({ components: { remote: -1 } })).toThrow();
    expect(() => counter.merge({ components: { remote: 1, other: 2 } })).toThrow("actor limit");
  });
});

describe("ORSet", () => {
  it("preserves a concurrent add that a remove did not observe", () => {
    const a = new ORSet<string>("a");
    const b = new ORSet<string>("b");
    a.add("shared");
    b.add("shared");
    a.remove("shared");

    a.merge(b.exportState());
    b.merge(a.exportState());

    expect(a.has("shared")).toBe(true);
    expect(b.has("shared")).toBe(true);
    expect(a.exportState()).toEqual(b.exportState());
  });

  it("uses canonical JSON identity and makes merge idempotent", () => {
    const a = new ORSet("a");
    const b = new ORSet("b");
    a.add({ first: 1, second: 2 });
    expect(b.has({ second: 2, first: 1 })).toBe(false);
    b.merge(a.exportState());
    expect(b.has({ second: 2, first: 1 })).toBe(true);
    const before = b.exportState();
    b.merge(a.exportState());
    expect(b.exportState()).toEqual(before);
  });

  it("rejects prototype-sensitive keys and bounded-state overflow", () => {
    const set = new ORSet("a", () => {}, 1, 2);
    expect(() => set.add(JSON.parse('{"__proto__":{"polluted":true}}'))).toThrow("prototype-sensitive");
    set.add("one");
    expect(() => set.add("two")).toThrow("element limit");
  });

  it("compacts only causally stable tombstones and blocks stale resurrection", () => {
    const current = new ORSet<string>("actor-a");
    const staleReplica = new ORSet<string>("actor-b");
    current.add("removed-item");
    staleReplica.merge(current.exportState());

    current.remove("removed-item");
    expect(current.exportState().removed).toEqual(["actor-a#1"]);
    expect(current.compact({ "actor-a": 0 })).toBe(0);
    expect(current.compact({ "actor-a": 1 })).toBe(1);

    const compacted = current.exportState();
    expect(compacted.removed).toEqual([]);
    expect(compacted.entries).toEqual([]);
    expect(compacted.removedRanges).toEqual({ "actor-a": [{ start: 1, end: 1 }] });

    staleReplica.merge(compacted);
    expect(staleReplica.has("removed-item")).toBe(false);
    current.merge(staleReplica.exportState());
    expect(current.has("removed-item")).toBe(false);
  });

  it("keeps local add sequences monotonic after tombstone compaction", () => {
    const set = new ORSet<string>("actor-a");
    set.add("item");
    set.remove("item");
    set.compact({ "actor-a": 1 });
    expect(set.add("item")).toBe(true);
    expect(set.values()).toEqual(["item"]);
    expect(set.exportState().entries[0].tags).toEqual(["actor-a#2"]);
  });

  it("preserves concurrent adds when merging compacted tombstones", () => {
    const current = new ORSet<string>("actor-a");
    const concurrent = new ORSet<string>("actor-b");
    current.add("shared");
    current.remove("shared");
    current.compact({ "actor-a": 1 });
    concurrent.add("shared");

    concurrent.merge(current.exportState());
    current.merge(concurrent.exportState());

    expect(concurrent.has("shared")).toBe(true);
    expect(current.has("shared")).toBe(true);
  });
});

describe("MeshCrdtSync", () => {
  it("compacts OR-Set tombstones only after every live replica is synchronized", () => {
    const local = room("player-a");
    const sync = new MeshCrdtSync(local, { replicaId: "replica-a" });
    const set = sync.set<string>("ready");
    set.add("player-x");
    set.remove("player-x");

    const tracker = new ReplicaStabilityTracker("game", "room");
    tracker.register("replica-a", "replica-a-session-token");
    tracker.markSynchronized("replica-a", "replica-a-session-token", { "replica-a": 1 });
    tracker.register("replica-b", "replica-b-session-token");
    expect(sync.compactStableSets(tracker)).toBe(0);

    tracker.markSynchronized("replica-b", "replica-b-session-token", { "replica-a": 1 });
    expect(sync.compactStableSets(tracker)).toBe(1);
    expect(set.exportState().removedRanges).toEqual({ "replica-a": [{ start: 1, end: 1 }] });
    sync.close();
  });

  it("rejects a stability tracker scoped to another room", () => {
    const sync = new MeshCrdtSync(room("player-a"), { replicaId: "replica-a" });
    const tracker = new ReplicaStabilityTracker("game", "different-room");
    expect(() => sync.compactStableSets(tracker)).toThrow("different game or room");
    sync.close();
  });
  it("uses a stable replica ID for CRDT actor tags", () => {
    const local = room("player-account");
    const sync = new MeshCrdtSync(local as never, { replicaId: "device-installation-1" });
    sync.counter("score").increment(2);
    sync.set<string>("ready").add("player-account");

    const snapshot = sync.exportSnapshot();
    expect(snapshot.counters.score.components["device-installation-1"]).toBe(2);
    expect(snapshot.sets.ready.entries[0].tags).toEqual(["device-installation-1#1"]);
    sync.close();
  });


  it("retries a failed peer snapshot through the self-healing coordinator", async () => {
    const a = room("repair-a");
    const b = room("repair-b");
    const engine = new SelfHealingEngine({ initialDelayMs: 0, maxDelayMs: 0, cooldownMs: 0 });
    const source = new MeshCrdtSync(a as never, { selfHealing: engine });
    const target = new MeshCrdtSync(b as never);
    source.counter("score").increment(3);
    a.failNextSend = 1;
    a.connect(b);

    await vi.waitFor(() => expect(target.counter("score").value).toBe(3));
    // One initial send fails; the bounded self-healing snapshot retry succeeds.
    expect(a.sendAttempts).toBe(2);
    expect(a.sent).toHaveLength(1);
    source.close();
    target.close();
    engine.close();
  });

  it("does not send queued snapshots after close", async () => {
    const a = room("closed-a");
    const b = room("closed-b");
    const source = new MeshCrdtSync(a as never);
    source.counter("score").increment();
    a.connect(b);
    source.close();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(a.sendAttempts).toBe(0);
  });

  it("sends incremental deltas after the initial full peer snapshot", async () => {
    const a = room("delta-a");
    const b = room("delta-b");
    const source = new MeshCrdtSync(a as never);
    const target = new MeshCrdtSync(b as never);
    a.connect(b);
    await vi.waitFor(() => expect(a.sent.length).toBeGreaterThan(0));
    a.sent.length = 0;
    source.counter("score").increment(1);

    await vi.waitFor(() => expect(target.counter("score").value).toBe(1));
    const sent = a.sent[a.sent.length - 1];
    expect(sent.type).toBe("__gamelink_mesh_crdt");
    expect((sent.payload as { kind?: string }).kind).toBe("delta");
    expect((sent.payload as { state: { counters: Record<string, { components: Record<string, number> }> } })
      .state.counters.score.components["delta-a"]).toBe(1);

    source.close();
    target.close();
  });

  it("forwards merged CRDT state across a three-peer chain", async () => {
    const a = room("a");
    const b = room("b");
    const c = room("c");
    const sa = new MeshCrdtSync(a as never);
    const sb = new MeshCrdtSync(b as never);
    const sc = new MeshCrdtSync(c as never);

    a.connect(b);
    b.connect(c);
    sa.counter("score").increment(7);
    sa.set<string>("ready").add("a");

    await vi.waitFor(() => {
      expect(sb.counter("score").value).toBe(7);
      expect(sc.counter("score").value).toBe(7);
      expect(sc.set<string>("ready").has("a")).toBe(true);
    });

    sa.close();
    sb.close();
    sc.close();
  });

  it("rejects unauthorized peers and requires valid signatures when configured", async () => {
    const sender = room("sender");
    const receiver = room("receiver");
    const sign = (payload: string) => `sig:${payload.length}`;
    const verify = (_origin: string, payload: string, signature: string) => signature === sign(payload);
    const source = new MeshCrdtSync(sender as never, {
      signPayload: sign,
      verifyPayload: verify,
      requireSignatures: true
    });
    const error = vi.fn();
    const target = new MeshCrdtSync(receiver as never, {
      signPayload: sign,
      verifyPayload: verify,
      requireSignatures: true,
      authorizePeer: id => id === "sender"
    });
    target.on("error", error);
    sender.connect(receiver);
    source.counter("score").increment();
    await vi.waitFor(() => expect(target.counter("score").value).toBe(1));

    const forged: MessageEnvelope = {
      protocol: "gamelink",
      protocolVersion: 1,
      gameId: "game",
      roomId: "room",
      messageId: "forged",
      senderId: "sender",
      sequence: 9,
      sentAt: Date.now(),
      type: "__gamelink_mesh_crdt",
      delivery: "reliable",
      payload: {
        version: 1,
        id: "forged-frame",
        originId: "sender",
        path: ["sender"],
        state: { version: 1, gameId: "game", roomId: "room", counters: { score: { components: { sender: 99 } } }, sets: {} },
        signature: "bad"
      }
    };
    receiver.events.emit("message", { playerId: "sender", message: forged });
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(target.counter("score").value).toBe(1);
    source.close();
    target.close();
  });

  it("rejects invalid snapshots and enforces relay-hop bounds", () => {
    const local = room("local");
    const sync = new MeshCrdtSync(local as never, { maxHops: 1 });
    expect(() => sync.applySnapshot({
      version: 1,
      gameId: "wrong",
      roomId: "room",
      counters: {},
      sets: {}
    })).toThrow("out-of-scope");
    sync.close();
    expect(() => sync.counter("closed")).toThrow("closed");
  });

  it("detaches from Room without closing it", () => {
    const local = room("local");
    const sync = new MeshCrdtSync(local as never);
    const before = local.events.listenerCount("message");
    expect(before).toBe(1);
    sync.close();
    expect(local.events.listenerCount("message")).toBe(0);
  });

  it("rejects relay paths beyond the configured hop limit", async () => {
    const local = room("local");
    const sync = new MeshCrdtSync(local as never, { maxHops: 1 });
    const error = vi.fn();
    sync.on("error", error);
    const message: MessageEnvelope = {
      protocol: "gamelink",
      protocolVersion: 1,
      gameId: "game",
      roomId: "room",
      messageId: "too-many-hops",
      senderId: "relay-2",
      sequence: 1,
      sentAt: Date.now(),
      type: "__gamelink_mesh_crdt",
      delivery: "reliable",
      payload: {
        version: 1,
        id: "frame-hop-limit",
        originId: "origin",
        path: ["origin", "relay-1", "relay-2"],
        state: { version: 1, gameId: "game", roomId: "room", counters: {}, sets: {} }
      }
    };
    local.events.emit("message", { playerId: "relay-2", message });
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(sync.exportSnapshot().counters).toEqual({});
    sync.close();
  });

});


describe("Phase 2 recovery integrity", () => {
  it("rejects combined capacity overflow without partially applying a snapshot", () => {
    const source = new MeshCrdtSync(room("source") as never);
    const target = new MeshCrdtSync(room("target") as never, { maxStructures: 2 });
    target.counter("existing").increment(1);
    source.counter("existing").increment(5);
    source.counter("new").increment(2);
    source.set("extra").add("value");
    const before = target.exportSnapshot();
    expect(() => target.applySnapshot(source.exportSnapshot())).toThrow();
    expect(target.exportSnapshot()).toEqual(before);
    source.close(); target.close();
  });

  it("converges after repeated disconnects with changes on both sides", async () => {
    const a = room("a"); const b = room("b");
    const left = new MeshCrdtSync(a as never);
    const right = new MeshCrdtSync(b as never);
    a.connect(b);
    for (let round = 1; round <= 3; round++) {
      a.peers.clear(); b.peers.clear();
      left.counter("score").increment(2);
      right.counter("score").increment(3);
      await new Promise(resolve => setTimeout(resolve, 0));
      a.connect(b);
      await vi.waitFor(() => {
        expect(left.counter("score").value).toBe(round * 5);
        expect(right.counter("score").value).toBe(round * 5);
      });
    }
    left.close(); right.close();
  });
});

 it("coalesces a synchronous burst into one durable delta publication", async () => {
  const a = room("burst-a"); const b = room("burst-b");
  const persist = vi.fn(async () => {});
  const left = new MeshCrdtSync(a as never, { persistSnapshot: persist });
  const right = new MeshCrdtSync(b as never);
  a.connect(b);
  await new Promise(resolve => setTimeout(resolve, 0));
  persist.mockClear(); a.sent.length = 0;
  for (let i = 0; i < 100; i++) left.counter("score").increment(1);
  await vi.waitFor(() => expect(right.counter("score").value).toBe(100));
  expect(persist).toHaveBeenCalledTimes(1);
  expect(a.sent).toHaveLength(1);
  left.close(); right.close();
});
