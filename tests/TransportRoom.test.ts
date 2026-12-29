import { describe, expect, it, vi } from "vitest";
import { MeshCrdtSync } from "../src/network/MeshCrdtSync";
import { TransportRoom } from "../src/network/TransportRoom";
import type {
  PlatformDeliveryMode,
  PlatformTransportAdapter,
  PlatformTransportConnection,
  PlatformTransportMessage,
  PlatformTransportOptions
} from "../src/core/PlatformAdapter";

class FakeConnection implements PlatformTransportConnection {
  state: PlatformTransportConnection["state"] = "open";
  readonly messages = new Set<(message: PlatformTransportMessage) => void>();
  readonly states = new Set<(state: PlatformTransportConnection["state"]) => void>();
  readonly sent: Array<{ data: Uint8Array; delivery: PlatformDeliveryMode }> = [];
  closed = false;

  send(data: Uint8Array, delivery: PlatformDeliveryMode = "reliable"): void {
    if (this.state !== "open") throw new Error("not open");
    this.sent.push({ data, delivery });
  }

  onMessage(listener: (message: PlatformTransportMessage) => void): () => void {
    this.messages.add(listener);
    return () => this.messages.delete(listener);
  }

  onStateChange(listener: (state: PlatformTransportConnection["state"]) => void): () => void {
    this.states.add(listener);
    listener(this.state);
    return () => this.states.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.setState("closed");
  }

  setState(state: PlatformTransportConnection["state"]): void {
    this.state = state;
    for (const listener of [...this.states]) listener(state);
  }

  receive(data: unknown, senderId = "guest", delivery: PlatformDeliveryMode = "reliable"): void {
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    for (const listener of [...this.messages]) listener({ data: bytes, senderId, delivery });
  }
}

function createHarness() {
  const connections = new Map<string, FakeConnection>();
  const connect = vi.fn(async (options: PlatformTransportOptions) => {
    const connection = new FakeConnection();
    connections.set(options.peerId, connection);
    return connection;
  });
  const transport: PlatformTransportAdapter = { connect };
  return { transport, connect, connections };
}

describe("TransportRoom", () => {
  it("connects through the injected adapter and emits membership/readiness", async () => {
    const harness = createHarness();
    const room = new TransportRoom({
      gameId: "game", roomId: "room", localPlayerId: "host", transport: harness.transport
    });
    const joined = vi.fn();
    const ready = vi.fn();
    room.on("peerjoin", joined);
    room.on("peerready", ready);

    await room.connectPeer("guest", { metadata: { source: "invite" } });

    expect(harness.connect).toHaveBeenCalledWith({ metadata: { source: "invite" }, peerId: "guest" });
    expect(room.playerIds).toEqual(["guest"]);
    expect(joined).toHaveBeenCalledWith({ playerId: "guest" });
    expect(ready).toHaveBeenCalledWith({ playerId: "guest" });
  });

  it("frames direct and broadcast messages with room scope and delivery", async () => {
    const harness = createHarness();
    const room = new TransportRoom({
      gameId: "game", roomId: "room", localPlayerId: "host", transport: harness.transport
    });
    await room.connectPeer("guest");
    const connection = harness.connections.get("guest")!;

    expect(room.sendTo("guest", "chat", { text: "hi" }, "unreliable")).toBe("host:1");
    const sent = JSON.parse(new TextDecoder().decode(connection.sent[0].data));
    expect(sent).toMatchObject({
      protocol: "gamelink", protocolVersion: 1, gameId: "game", roomId: "room",
      messageId: "host:1", senderId: "host", type: "chat", delivery: "unreliable",
      payload: { text: "hi" }
    });
    expect(connection.sent[0].delivery).toBe("unreliable");
    expect(room.broadcast("score", { value: 3 }).sent).toEqual([
      { playerId: "guest", messageId: "host:2" }
    ]);
    room.close();
  });

  it("forwards valid messages and rejects spoofed identity and invalid envelopes", async () => {
    const harness = createHarness();
    const room = new TransportRoom({
      gameId: "game", roomId: "room", localPlayerId: "host", transport: harness.transport
    });
    await room.connectPeer("guest");
    const connection = harness.connections.get("guest")!;
    const received = vi.fn();
    const errors = vi.fn();
    room.on("message", received);
    room.on("error", errors);
    const envelope = {
      protocol: "gamelink", protocolVersion: 1, gameId: "game", roomId: "room",
      messageId: "guest:1", senderId: "guest", sequence: 1, sentAt: 1,
      type: "chat", delivery: "reliable", payload: { text: "hello" }
    };
    connection.receive(envelope);
    connection.receive({ ...envelope, senderId: "other" });
    connection.receive({ nope: true });
    expect(received).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledTimes(2);
    room.close();
  });

  it("removes failed peers and closes remaining peers on room shutdown", async () => {
    const harness = createHarness();
    const room = new TransportRoom({
      gameId: "game", roomId: "room", localPlayerId: "host", transport: harness.transport
    });
    const left = vi.fn();
    room.on("peerleave", left);
    await room.connectPeer("guest");
    const connection = harness.connections.get("guest")!;
    connection.setState("failed");
    expect(room.peerCount).toBe(0);
    expect(left).toHaveBeenCalledWith({ playerId: "guest" });

    await room.connectPeer("guest-2");
    const remaining = harness.connections.get("guest-2")!;
    room.close();
    expect(remaining.closed).toBe(true);
    expect(room.isClosed).toBe(true);
    expect(() => room.broadcast("x", {})).toThrow("closed");
  });

  it("closes a connection that finishes after the room has closed", async () => {
    let finish!: (connection: PlatformTransportConnection) => void;
    const pending = new Promise<PlatformTransportConnection>(resolve => { finish = resolve; });
    const transport: PlatformTransportAdapter = { connect: () => pending };
    const room = new TransportRoom({
      gameId: "game", roomId: "room", localPlayerId: "host", transport
    });
    const joining = room.connectPeer("guest");
    room.close();
    const connection = new FakeConnection();
    finish(connection);
    await expect(joining).rejects.toThrow("Room was closed");
    expect(connection.closed).toBe(true);
  });

  it("enforces duplicate and peer capacity checks", async () => {
    const harness = createHarness();
    const room = new TransportRoom({
      gameId: "game", roomId: "room", localPlayerId: "host",
      transport: harness.transport, maxPeers: 1
    });
    await room.connectPeer("guest");
    await expect(room.connectPeer("guest")).rejects.toThrow("already connected");
    await expect(room.connectPeer("second")).rejects.toThrow("maximum peer count");
    room.close();
  });
});


describe("TransportRoom reconnect", () => {
  it("reconnects through the adapter only when explicitly enabled", async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness();
      const room = new TransportRoom({
        gameId: "game", roomId: "room", localPlayerId: "host",
        transport: harness.transport,
        reconnect: { enabled: true, initialDelayMs: 10, maxDelayMs: 20, maxAttempts: 2 }
      });
      const reconnecting = vi.fn();
      const reconnected = vi.fn();
      room.on("peerreconnecting", reconnecting);
      room.on("peerreconnected", reconnected);
      await room.connectPeer("guest");
      const first = harness.connections.get("guest")!;
      first.setState("failed");
      expect(room.peerCount).toBe(1);
      expect(reconnecting).toHaveBeenCalledWith({ playerId: "guest", attempt: 1, delayMs: 10 });
      await vi.advanceTimersByTimeAsync(10);
      const replacement = harness.connections.get("guest")!;
      expect(harness.connect).toHaveBeenCalledTimes(2);
      expect(replacement).not.toBe(first);
      expect(first.closed).toBe(true);
      expect(reconnected).toHaveBeenCalledWith({ playerId: "guest", attempt: 1 });
      expect(room.playerIds).toEqual(["guest"]);
      room.close();
    } finally { vi.useRealTimers(); }
  });

  it("publishes current CRDT state on transport replacement without sending while offline", async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness();
      const room = new TransportRoom({
        gameId: "game", roomId: "room", localPlayerId: "host", transport: harness.transport,
        reconnect: { enabled: true, initialDelayMs: 10 }
      });
      const sync = new MeshCrdtSync(room);
      await room.connectPeer("guest");
      await vi.advanceTimersByTimeAsync(0);
      const first = harness.connections.get("guest")!;
      const sentBefore = first.sent.length;
      first.setState("failed");
      sync.counter("score").increment(7);
      await vi.advanceTimersByTimeAsync(0);
      expect(first.sent).toHaveLength(sentBefore);
      await vi.advanceTimersByTimeAsync(10);
      const replacement = harness.connections.get("guest")!;
      expect(replacement).not.toBe(first);
      expect(replacement.sent).toHaveLength(1);
      const envelope = JSON.parse(new TextDecoder().decode(replacement.sent[0].data));
      expect(envelope.payload.state.counters.score.components.host).toBe(7);
      expect(envelope.payload.kind).not.toBe("delta");
      room.close();
    } finally { vi.useRealTimers(); }
  });

  it("cancels a pending retry when the peer is removed", async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness();
      const room = new TransportRoom({
        gameId: "game", roomId: "room", localPlayerId: "host",
        transport: harness.transport,
        reconnect: { enabled: true, initialDelayMs: 10 }
      });
      await room.connectPeer("guest");
      harness.connections.get("guest")!.setState("closed");
      room.removePeer("guest", false);
      await vi.advanceTimersByTimeAsync(100);
      expect(harness.connect).toHaveBeenCalledTimes(1);
      expect(room.peerCount).toBe(0);
      room.close();
    } finally { vi.useRealTimers(); }
  });

  it("removes a peer after the configured retry budget is exhausted", async () => {
    vi.useFakeTimers();
    try {
      const first = new FakeConnection();
      const connect = vi.fn().mockResolvedValueOnce(first).mockRejectedValue(new Error("signaling unavailable"));
      const transport: PlatformTransportAdapter = { connect };
      const room = new TransportRoom({
        gameId: "game", roomId: "room", localPlayerId: "host",
        transport, reconnect: { enabled: true, maxAttempts: 2, initialDelayMs: 1, maxDelayMs: 1 }
      });
      const failures = vi.fn();
      const left = vi.fn();
      room.on("reconnectfailed", failures);
      room.on("peerleave", left);
      await room.connectPeer("guest");
      first.setState("failed");
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(3);
      expect(failures).toHaveBeenCalledTimes(2);
      expect(room.peerCount).toBe(0);
      expect(left).toHaveBeenCalledWith({ playerId: "guest" });
    } finally { vi.useRealTimers(); }
  });

  it("keeps the existing default behavior when reconnect is omitted", async () => {
    const harness = createHarness();
    const room = new TransportRoom({ gameId: "game", roomId: "room", localPlayerId: "host", transport: harness.transport });
    await room.connectPeer("guest");
    harness.connections.get("guest")!.setState("failed");
    expect(room.peerCount).toBe(0);
    room.close();
  });
});
