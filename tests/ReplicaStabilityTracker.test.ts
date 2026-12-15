import { describe, expect, it } from "vitest";
import { ReplicaStabilityTracker } from "../src/network/ReplicaStabilityTracker";

const sessionA = "session-token-replica-a";
const sessionB = "session-token-replica-b";

describe("ReplicaStabilityTracker", () => {
  it("uses the minimum tombstone acknowledgement across synchronized live replicas", () => {
    let now = 1_000;
    const tracker = new ReplicaStabilityTracker("game", "room", { leaseMs: 100, now: () => now });
    tracker.register("replica-a", sessionA);
    tracker.register("replica-b", sessionB);
    expect(tracker.getStableVector()).toEqual({});
    tracker.markSynchronized("replica-a", sessionA, { "actor-a": 12, "actor-b": 4 });
    expect(tracker.getStableVector()).toEqual({});
    tracker.markSynchronized("replica-b", sessionB, { "actor-a": 10, "actor-b": 7 });
    expect(tracker.getStableVector()).toEqual({ "actor-a": 10, "actor-b": 4 });
    tracker.acknowledge("replica-b", sessionB, { "actor-a": 13, "actor-b": 8 });
    expect(tracker.getStableVector()).toEqual({ "actor-a": 12, "actor-b": 4 });
  });

  it("fences expired sessions and requires a full snapshot before a returning replica participates", () => {
    let now = 10;
    const tracker = new ReplicaStabilityTracker("game", "room", { leaseMs: 50, now: () => now });
    tracker.register("replica-a", sessionA);
    tracker.markSynchronized("replica-a", sessionA, { "actor-a": 9 });
    expect(tracker.getStableVector()).toEqual({ "actor-a": 9 });

    now = 61;
    expect(tracker.expire()).toEqual(["replica-a"]);
    expect(tracker.getStableVector()).toEqual({});
    const registration = tracker.register("replica-a", "new-session-token-replica-a");
    expect(registration.requiresSnapshot).toBe(true);
    expect(() => tracker.acknowledge("replica-a", "new-session-token-replica-a", { "actor-a": 10 }))
      .toThrow("full snapshot");
    expect(() => tracker.heartbeat("replica-a", sessionA)).toThrow("fenced");
    tracker.markSynchronized("replica-a", "new-session-token-replica-a", { "actor-a": 11 });
    expect(tracker.getStableVector()).toEqual({ "actor-a": 11 });
  });

  it("renews leases and rejects duplicate active identities and session tokens", () => {
    let now = 100;
    const tracker = new ReplicaStabilityTracker("game", "room", { leaseMs: 30, now: () => now });
    tracker.register("replica-a", sessionA);
    expect(() => tracker.register("replica-a", "another-session-token")).toThrow("active session");
    expect(() => tracker.register("replica-b", sessionA)).toThrow("already in use");
    now = 120;
    tracker.heartbeat("replica-a", sessionA);
    now = 140;
    expect(tracker.expire()).toEqual([]);
    now = 151;
    expect(tracker.expire()).toEqual(["replica-a"]);
  });

  it("unregisters only the active session and advances the membership epoch", () => {
    const tracker = new ReplicaStabilityTracker("game", "room");
    const registration = tracker.register("replica-a", sessionA);
    tracker.markSynchronized("replica-a", sessionA, { "actor-a": 5 });
    expect(() => tracker.unregister("replica-a", sessionB)).toThrow("fenced");
    expect(tracker.unregister("replica-a", sessionA)).toBe(true);
    expect(tracker.unregister("replica-a", sessionA)).toBe(false);
    expect(tracker.exportSnapshot().epoch).toBe(registration.epoch + 1);
    expect(tracker.getStableVector()).toEqual({});
    expect(() => tracker.heartbeat("replica-a", sessionA)).toThrow("fenced");
  });

  it("removes all installations in one authenticated owner namespace", () => {
    const tracker = new ReplicaStabilityTracker("game", "room");
    const ownerPrefix = "a".repeat(32) + ":";
    tracker.register(ownerPrefix + "phone", sessionA);
    tracker.register(ownerPrefix + "tablet", sessionB);
    tracker.register("b".repeat(32) + ":phone", "session-token-replica-c");
    expect(tracker.unregisterOwner(ownerPrefix)).toBe(2);
    expect(tracker.exportSnapshot().members.map(member => member.replicaId)).toEqual(["b".repeat(32) + ":phone"]);
    expect(() => tracker.unregisterOwner("not-a-server-owner-prefix")).toThrow("server-derived");
  });

  it("restores a validated registry snapshot and preserves epoch fencing", () => {
    const source = new ReplicaStabilityTracker("game", "room");
    source.register("replica-a", sessionA);
    source.markSynchronized("replica-a", sessionA, { "actor-a": 3 });
    const restored = new ReplicaStabilityTracker("game", "room");
    restored.restore(source.exportSnapshot());
    expect(restored.getStableVector()).toEqual({ "actor-a": 3 });
    expect(restored.exportSnapshot().epoch).toBe(source.exportSnapshot().epoch);
    expect(() => restored.restore({ ...source.exportSnapshot(), roomId: "other-room" })).toThrow("out-of-scope");
  });

  it("rejects malformed vectors and exhausted membership capacity", () => {
    const tracker = new ReplicaStabilityTracker("game", "room", { maxReplicas: 1 });
    tracker.register("replica-a", sessionA);
    expect(() => tracker.register("replica-b", sessionB)).toThrow("limit");
    expect(() => tracker.markSynchronized("replica-a", sessionA, { "actor-a": -1 })).toThrow();
  });
});
