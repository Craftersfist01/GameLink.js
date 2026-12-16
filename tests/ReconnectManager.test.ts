import { afterEach, describe, expect, it, vi } from "vitest";
import { ReconnectManager } from "../src/network/ReconnectManager";
import { SelfHealingEngine } from "../src/network/SelfHealingEngine";
import type { PeerConnection, PeerConnectionEvents } from "../src/network/PeerConnection";

class FakePeer {
  readonly gameId = "game";
  readonly roomId = "room";
  readonly playerId = "host";
  connectionState: RTCPeerConnectionState = "connected";
  isReady = true;
  closed = false;
  private listeners = new Map<keyof PeerConnectionEvents, Set<(payload: never) => void>>();

  on<K extends keyof PeerConnectionEvents>(
    event: K,
    listener: (payload: PeerConnectionEvents[K]) => void
  ): () => void {
    let bucket = this.listeners.get(event);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(event, bucket);
    }
    bucket.add(listener as (payload: never) => void);
    return () => bucket?.delete(listener as (payload: never) => void);
  }

  setState(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    for (const listener of this.listeners.get("statechange") ?? []) listener(state as never);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connectionState = "closed";
    this.setState("closed");
    for (const listener of this.listeners.get("close") ?? []) listener(undefined as never);
  }
}

const asPeer = (peer: FakePeer): PeerConnection => peer as unknown as PeerConnection;

describe("ReconnectManager", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reconnects after a disconnected peer and replaces the old peer", async () => {
    vi.useFakeTimers();
    const first = new FakePeer();
    const replacement = new FakePeer();
    const connect = vi.fn(async () => asPeer(replacement));
    const manager = new ReconnectManager(asPeer(first), {
      connect,
      initialDelayMs: 10,
      maxDelayMs: 20,
      jitterRatio: 0
    });

    first.setState("disconnected");
    expect(manager.status).toBe("waiting");
    await vi.advanceTimersByTimeAsync(10);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(manager.currentPeer).toBe(asPeer(replacement));
    expect(manager.status).toBe("connected");
    expect(first.closed).toBe(true);
    manager.close();
  });

  it("cancels a pending retry if the original peer recovers", async () => {
    vi.useFakeTimers();
    const peer = new FakePeer();
    const connect = vi.fn(async () => asPeer(new FakePeer()));
    const manager = new ReconnectManager(asPeer(peer), {
      connect,
      initialDelayMs: 10,
      jitterRatio: 0
    });

    peer.setState("disconnected");
    peer.setState("connected");
    await vi.advanceTimersByTimeAsync(100);

    expect(connect).not.toHaveBeenCalled();
    expect(manager.status).toBe("connected");
    manager.close();
  });

  it("uses exponential backoff and stops at the configured attempt limit", async () => {
    vi.useFakeTimers();
    const peer = new FakePeer();
    const connect = vi.fn(async () => {
      throw new Error("signaling unavailable");
    });
    const manager = new ReconnectManager(asPeer(peer), {
      connect,
      maxAttempts: 2,
      initialDelayMs: 5,
      maxDelayMs: 20,
      jitterRatio: 0
    });

    peer.setState("failed");
    await vi.advanceTimersByTimeAsync(5);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(manager.status).toBe("waiting");

    await vi.advanceTimersByTimeAsync(10);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(manager.status).toBe("exhausted");
    expect(manager.attemptCount).toBe(2);
    manager.close();
  });


  it("uses one bounded self-healing reconnect cycle after automatic attempts are exhausted", async () => {
    vi.useFakeTimers();
    const peer = new FakePeer();
    const connect = vi.fn(async () => { throw new Error("signaling unavailable"); });
    const engine = new SelfHealingEngine({ initialDelayMs: 0, maxDelayMs: 0, cooldownMs: 0 });
    const manager = new ReconnectManager(asPeer(peer), {
      connect,
      selfHealing: engine,
      maxAttempts: 1,
      initialDelayMs: 1,
      maxDelayMs: 1,
      jitterRatio: 0
    });

    peer.setState("failed");
    await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(connect).toHaveBeenCalledTimes(2);
    expect(manager.status).toBe("exhausted");
    expect(engine.activeRepairs).toBe(0);
    manager.close();
    engine.close();
  });

  it("rejects a replacement peer from another room", async () => {
    const peer = new FakePeer();
    const wrongRoom = new FakePeer();
    Object.defineProperty(wrongRoom, "roomId", { value: "other-room" });
    const manager = new ReconnectManager(asPeer(peer), {
      connect: async () => asPeer(wrongRoom),
      maxAttempts: 1
    });

    expect(await manager.reconnectNow()).toBe(false);
    expect(wrongRoom.closed).toBe(true);
    expect(manager.status).toBe("exhausted");
    manager.close();
  });

  it("closes cleanly and prevents future manual reconnects", async () => {
    const peer = new FakePeer();
    const connect = vi.fn(async () => asPeer(new FakePeer()));
    const manager = new ReconnectManager(asPeer(peer), { connect });
    manager.close();

    expect(peer.closed).toBe(true);
    await expect(manager.reconnectNow()).rejects.toThrow("closed");
    expect(connect).not.toHaveBeenCalled();
  });
});
