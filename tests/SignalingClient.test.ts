import { describe, expect, it, vi } from "vitest";
import { SignalingClient } from "../src/network/SignalingClient";
import type { SignalingClientSocket } from "../src/network/SignalingClient";
import { serializeSignal } from "../src/network/protocol";

class FakeSocket implements SignalingClientSocket {
  readyState = 0;
  sent: string[] = [];
  private target = new EventTarget();

  addEventListener(type: "open", listener: (event: Event) => void): void {
    this.target.addEventListener(type, listener as EventListener);
  }
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void {
    this.target.addEventListener(type, listener as EventListener);
  }
  addEventListener(type: "error", listener: (event: Event) => void): void {
    this.target.addEventListener(type, listener as EventListener);
  }
  addEventListener(type: "close", listener: (event: CloseEvent) => void): void {
    this.target.addEventListener(type, listener as EventListener);
  }
  send(data: string): void { this.sent.push(data); }
  open(): void {
    this.readyState = 1;
    this.target.dispatchEvent(new Event("open"));
  }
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

describe("SignalingClient", () => {
  it("joins an authenticated room and exchanges offer/answer and ICE messages", async () => {
    const socket = new FakeSocket();
    const client = new SignalingClient({
      url: "wss://backend.example/signaling",
      gameId: "game",
      roomId: "room",
      token: "short-lived-token",
      discoverable: true,
      roomName: "Co-op room",
      createWebSocket: () => socket
    });
    const joinedEvent = vi.fn();
    const remoteOffer = vi.fn();
    client.on("joined", joinedEvent);
    client.on("offer", remoteOffer);

    const connecting = client.connect();
    socket.open();
    expect(JSON.parse(socket.sent[0])).toMatchObject({
      type: "join", gameId: "game", roomId: "room",
      token: "short-lived-token", discoverable: true, roomName: "Co-op room"
    });
    socket.receive({
      type: "joined", gameId: "game", roomId: "room",
      playerId: "host", peers: ["guest"], iceServers: []
    });
    const joined = await connecting;
    expect(joined.playerId).toBe("host");
    expect(joined.peers).toEqual(["guest"]);
    expect(joinedEvent).toHaveBeenCalledWith(joined);

    client.sendOffer("guest", serializeSignal("offer", "offer-sdp", "game", "room"));
    expect(JSON.parse(socket.sent[1])).toMatchObject({
      type: "offer", targetPlayerId: "guest", sdp: "offer-sdp"
    });

    socket.receive({
      type: "offer", gameId: "game", roomId: "room",
      fromPlayerId: "guest", sdp: "remote-offer"
    });
    expect(remoteOffer).toHaveBeenCalledWith({
      fromPlayerId: "guest",
      signal: serializeSignal("offer", "remote-offer", "game", "room")
    });

    client.sendAnswer("guest", serializeSignal("answer", "answer-sdp", "game", "room"));
    client.sendIceCandidate("guest", { candidate: "candidate:1", sdpMid: "0" });
    expect(JSON.parse(socket.sent[2])).toMatchObject({
      type: "answer", targetPlayerId: "guest", sdp: "answer-sdp"
    });
    expect(JSON.parse(socket.sent[3])).toMatchObject({
      type: "ice", targetPlayerId: "guest", candidate: { candidate: "candidate:1", sdpMid: "0" }
    });

    client.leave();
    expect(JSON.parse(socket.sent[4]).type).toBe("leave");
    expect(socket.readyState).toBe(3);
  });

  it("rejects authentication failures and signals outside the configured room", async () => {
    const socket = new FakeSocket();
    const client = new SignalingClient({
      url: "wss://backend.example/signaling", gameId: "game", roomId: "room",
      token: "expired-token", createWebSocket: () => socket
    });
    const connecting = client.connect();
    socket.open();
    socket.receive({ type: "error", error: "Authentication failed." });
    await expect(connecting).rejects.toThrow("Authentication failed");

    const secondSocket = new FakeSocket();
    const second = new SignalingClient({
      url: "wss://backend.example/signaling", gameId: "game", roomId: "room",
      token: "token", createWebSocket: () => secondSocket
    });
    const joined = second.connect();
    secondSocket.open();
    secondSocket.receive({
      type: "joined", gameId: "game", roomId: "room",
      playerId: "host", peers: [], iceServers: []
    });
    await joined;
    expect(() => second.sendOffer("guest", serializeSignal("offer", "sdp", "game", "other")))
      .toThrow("different game or room");
    second.close();
  });

  it("sends invite revocation and rotation commands from a joined host", async () => {
    const socket = new FakeSocket();
    const client = new SignalingClient({ url: "wss://backend.example/signaling", gameId: "game", roomId: "room", token: "host-token",
      inviteOnly: true, roomSecret: "a".repeat(64), inviteExpiresAt: Date.now() + 60_000,
      inviteId: "1".repeat(32), inviteOneTime: true, createWebSocket: () => socket });
    const connected = client.connect(); socket.open();
    socket.receive({ type: "joined", gameId: "game", roomId: "room", playerId: "host", peers: [], iceServers: [] });
    await connected;
    client.revokeInvite();
    expect(JSON.parse(socket.sent[1])).toMatchObject({ type: "invite-revoke", inviteId: "1".repeat(32) });
    socket.receive({ type: "invite-revoked", gameId: "game", roomId: "room", inviteId: "1".repeat(32) });
    client.rotateInvite({ gameId: "game", roomId: "room", secret: "b".repeat(64), inviteId: "2".repeat(32), expiresAt: Date.now() + 60_000, oneTime: false });
    expect(JSON.parse(socket.sent[2])).toMatchObject({ type: "invite-rotate", inviteId: "2".repeat(32), inviteOneTime: false });
    client.revokeInvite();
    expect(JSON.parse(socket.sent[3])).toMatchObject({ type: "invite-revoke", inviteId: "1".repeat(32) });
    socket.receive({ type: "invite-rotated", gameId: "game", roomId: "room", inviteId: "2".repeat(32), expiresAt: Date.now() + 60_000 });
    client.revokeInvite();
    expect(JSON.parse(socket.sent[4])).toMatchObject({ type: "invite-revoke", inviteId: "2".repeat(32) });
    client.close();
  });

  it("validates WebSocket URL and room options", () => {
    expect(() => new SignalingClient({
      url: "https://backend.example/signaling", gameId: "game", roomId: "room", token: "token"
    })).toThrow("ws:// or wss://");
    expect(() => new SignalingClient({
      url: "wss://backend.example/signaling", gameId: "game", roomId: "room",
      token: "token", roomName: " ".repeat(81)
    })).toThrow("roomName");
  });
});
