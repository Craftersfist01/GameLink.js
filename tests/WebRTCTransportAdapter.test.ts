import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "../src/core/EventEmitter";
import { createWebRTCTransportAdapter } from "../src/platform/WebRTCTransportAdapter";
import type { PeerConnection, PeerConnectionEvents } from "../src/network/PeerConnection";
import type { MessageEnvelope } from "../src/network/protocol";

class FakePeer {
  readonly events = new EventEmitter<PeerConnectionEvents>();
  isReady = false;
  connectionState: RTCPeerConnectionState = "connecting";
  readonly sent: Array<{ type: string; payload: unknown; delivery: "reliable" | "unreliable" }> = [];
  closed = false;

  on<K extends keyof PeerConnectionEvents>(
    event: K,
    listener: (payload: PeerConnectionEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  send(type: string, payload: unknown, delivery: "reliable" | "unreliable" = "reliable"): string {
    this.sent.push({ type, payload, delivery });
    return `message-${this.sent.length}`;
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
    this.events.emit("statechange", "closed");
    this.events.emit("close", undefined);
  }

  open(): void {
    this.isReady = true;
    this.connectionState = "connected";
    this.events.emit("channelsready", undefined);
    this.events.emit("statechange", "connected");
  }

  receive(envelope: MessageEnvelope): void {
    this.events.emit("message", envelope);
  }
}

const peerAsConnection = (peer: FakePeer): PeerConnection => peer as unknown as PeerConnection;

describe("WebRTC platform transport adapter", () => {
  it("waits for channels and exposes reliable and unreliable byte messages", async () => {
    const peer = new FakePeer();
    const connector = vi.fn(async () => peerAsConnection(peer));
    const adapter = createWebRTCTransportAdapter(connector, { readyTimeoutMs: 100 });
    const connecting = adapter.connect({ peerId: "remote-player" });
    await Promise.resolve();

    expect(connector).toHaveBeenCalledWith({ peerId: "remote-player" });
    peer.open();
    const connection = await connecting;
    expect(connection.state).toBe("open");

    const bytes = new Uint8Array([0, 1, 2, 127, 255]);
    connection.send(bytes, "unreliable");
    expect(peer.sent[0]).toMatchObject({
      type: "gamelink:platform-transport:v1",
      delivery: "unreliable",
      payload: { base64: "AAECf/8=" }
    });

    const received = vi.fn();
    connection.onMessage(received);
    peer.receive({
      protocol: "gamelink",
      protocolVersion: 1,
      gameId: "game",
      roomId: "room",
      messageId: "incoming",
      senderId: "remote-player",
      sequence: 1,
      sentAt: 1,
      type: "gamelink:platform-transport:v1",
      delivery: "reliable",
      payload: { base64: "AAECf/8=" }
    });
    expect(received).toHaveBeenCalledWith({
      data: bytes,
      delivery: "reliable",
      senderId: "remote-player"
    });

    connection.close();
    expect(peer.closed).toBe(true);
    expect(connection.state).toBe("closed");
  });

  it("rejects if the peer fails before data channels open", async () => {
    const peer = new FakePeer();
    const adapter = createWebRTCTransportAdapter(async () => peerAsConnection(peer), { readyTimeoutMs: 100 });
    const connecting = adapter.connect({ peerId: "remote-player" });
    peer.connectionState = "failed";
    peer.events.emit("statechange", "failed");
    await expect(connecting).rejects.toThrow("became failed");
  });

  it("times out when channels never open and validates timeout options", async () => {
    vi.useFakeTimers();
    const peer = new FakePeer();
    const adapter = createWebRTCTransportAdapter(async () => peerAsConnection(peer), { readyTimeoutMs: 25 });
    const connecting = adapter.connect({ peerId: "remote-player" });
    await Promise.resolve();
    const rejection = expect(connecting).rejects.toThrow("Timed out waiting");
    await vi.advanceTimersByTimeAsync(25);
    await rejection;
    vi.useRealTimers();

    expect(() => createWebRTCTransportAdapter(async () => peerAsConnection(peer), { readyTimeoutMs: 0 }))
      .toThrow("positive safe integer");
  });

  it("ignores non-transport peer messages", async () => {
    const peer = new FakePeer();
    peer.open();
    const connection = await createWebRTCTransportAdapter(async () => peerAsConnection(peer))
      .connect({ peerId: "remote-player" });
    const received = vi.fn();
    connection.onMessage(received);
    peer.receive({
      protocol: "gamelink",
      protocolVersion: 1,
      gameId: "game",
      roomId: "room",
      messageId: "chat",
      senderId: "remote-player",
      sequence: 1,
      sentAt: 1,
      type: "chat",
      delivery: "reliable",
      payload: { text: "hello" }
    });
    expect(received).not.toHaveBeenCalled();
    connection.close();
  });
});
