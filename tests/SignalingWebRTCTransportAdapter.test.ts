import { describe, expect, it, vi } from "vitest";
import { SignalingClient } from "../src/network/SignalingClient";
import type { SignalingClientSocket } from "../src/network/SignalingClient";
import { createSignalingWebRTCTransportAdapter } from "../src/platform/SignalingWebRTCTransportAdapter";
import type { PeerConnection } from "../src/network/PeerConnection";
import { serializeSignal } from "../src/network/protocol";

class FakeSocket implements SignalingClientSocket {
  readyState = 0;
  sent: string[] = [];
  private target = new EventTarget();
  addEventListener(type: "open" | "message" | "error" | "close", listener: EventListener): void {
    this.target.addEventListener(type, listener);
  }
  send(data: string): void { this.sent.push(data); }
  open(): void { this.readyState = 1; this.target.dispatchEvent(new Event("open")); }
  receive(payload: Record<string, unknown>): void {
    this.target.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
      protocol: "gamelink-signaling", version: 1, ...payload
    }) }));
  }
  close(code = 1000, reason = "closed"): void {
    this.readyState = 3;
    const event = new Event("close") as CloseEvent;
    Object.defineProperties(event, {
      code: { value: code }, reason: { value: reason }, wasClean: { value: true }
    });
    this.target.dispatchEvent(event);
  }
}

class FakePeer {
  isReady = true;
  connectionState: RTCPeerConnectionState = "connected";
  calls: string[] = [];
  private listeners = new Map<string, Set<(value?: unknown) => void>>();
  on(event: string, listener: (value?: unknown) => void): () => void {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return () => listeners.delete(listener);
  }
  async createOffer(): Promise<string> { this.calls.push("createOffer"); return serializeSignal("offer", "local-sdp", "game", "room"); }
  async acceptAnswer(signal: string): Promise<void> { this.calls.push("acceptAnswer:" + signal); }
  async acceptOffer(signal: string): Promise<string> { this.calls.push("acceptOffer:" + signal); return serializeSignal("answer", "local-answer", "game", "room"); }
  send(): string { return "message-id"; }
  close(): void {
    this.connectionState = "closed";
    for (const listener of this.listeners.get("close") ?? []) listener();
  }
}

function createClient(socket: FakeSocket): SignalingClient {
  return new SignalingClient({
    url: "wss://backend.example/signaling",
    gameId: "game",
    roomId: "room",
    token: "player-token",
    createWebSocket: () => socket
  });
}

describe("SignalingWebRTCTransportAdapter", () => {
  it("uses a deterministic initiator and waits for the matching answer", async () => {
    const socket = new FakeSocket();
    const signaling = createClient(socket);
    const peer = new FakePeer();
    const adapter = createSignalingWebRTCTransportAdapter(signaling, {
      createPeer: () => peer as unknown as PeerConnection
    });
    const connecting = adapter.connect({ peerId: "zulu" });
    socket.open();
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(JSON.parse(socket.sent[0]).type).toBe("join");
    socket.receive({
      type: "joined", gameId: "game", roomId: "room",
      playerId: "alpha", peers: ["zulu"], iceServers: []
    });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
    expect(JSON.parse(socket.sent[1])).toMatchObject({
      type: "offer", targetPlayerId: "zulu", sdp: "local-sdp"
    });
    socket.receive({ type: "answer", gameId: "game", roomId: "room", fromPlayerId: "zulu", sdp: "remote-answer" });
    const connection = await connecting;
    expect(connection.state).toBe("open");
    expect(peer.calls).toEqual(["createOffer", "acceptAnswer:" + serializeSignal("answer", "remote-answer", "game", "room")]);
    adapter.close();
    expect(peer.connectionState).toBe("closed");
    signaling.close();
  });

  it("consumes an offer received before connect and sends an answer for the higher player ID", async () => {
    const socket = new FakeSocket();
    const signaling = createClient(socket);
    const joined = signaling.connect();
    socket.open();
    socket.receive({
      type: "joined", gameId: "game", roomId: "room",
      playerId: "zulu", peers: ["alpha"], iceServers: []
    });
    await joined;
    const peer = new FakePeer();
    const adapter = createSignalingWebRTCTransportAdapter(signaling, {
      createPeer: () => peer as unknown as PeerConnection
    });
    socket.receive({ type: "offer", gameId: "game", roomId: "room", fromPlayerId: "alpha", sdp: "remote-offer" });
    const connection = await adapter.connect({ peerId: "alpha" });
    expect(connection.state).toBe("open");
    expect(peer.calls).toEqual(["acceptOffer:" + serializeSignal("offer", "remote-offer", "game", "room")]);
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({
      type: "answer", targetPlayerId: "alpha", sdp: "local-answer"
    });
    adapter.close();
    signaling.close();
  });

  it("rejects unknown peers and validates timeout configuration", async () => {
    const socket = new FakeSocket();
    const signaling = createClient(socket);
    const connecting = signaling.connect();
    socket.open();
    socket.receive({
      type: "joined", gameId: "game", roomId: "room",
      playerId: "alpha", peers: [], iceServers: []
    });
    await connecting;
    const adapter = createSignalingWebRTCTransportAdapter(signaling);
    await expect(adapter.connect({ peerId: "missing" })).rejects.toThrow("not a member");
    expect(() => createSignalingWebRTCTransportAdapter(signaling, { negotiationTimeoutMs: 0 }))
      .toThrow("positive safe integer");
    adapter.close();
    signaling.close();
  });
});
