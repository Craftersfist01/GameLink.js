import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "../src/core/EventEmitter";
import { Room } from "../src/network/Room";
import type { PeerConnection, PeerConnectionEvents } from "../src/network/PeerConnection";
import type { MessageEnvelope } from "../src/network/protocol";

class FakePeer {
  readonly events = new EventEmitter<PeerConnectionEvents>();
  readonly sent: Array<{ type: string; payload: unknown; delivery: string }> = [];
  closed = false;
  connectionState: RTCPeerConnectionState = "connected";
  failSend = false;

  constructor(
    readonly gameId = "game",
    readonly roomId = "room",
    readonly playerId = "host"
  ) {}

  on<K extends keyof PeerConnectionEvents>(
    event: K,
    listener: (payload: PeerConnectionEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  send(type: string, payload: unknown, delivery = "reliable"): string {
    if (this.closed) throw new Error("closed");
    if (this.failSend) throw new Error("channel unavailable");
    this.sent.push({ type, payload, delivery });
    return `id-${this.sent.length}`;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connectionState = "closed";
    this.events.emit("statechange", "closed");
    this.events.emit("close", undefined);
  }

  simulateRemoteClose(): void {
    this.connectionState = "closed";
    this.events.emit("statechange", "closed");
  }

  receive(senderId: string): void {
    const message: MessageEnvelope = {
      protocol: "gamelink",
      protocolVersion: 1,
      gameId: this.gameId,
      roomId: this.roomId,
      messageId: "message-1",
      senderId,
      sequence: 1,
      sentAt: Date.now(),
      type: "chat",
      delivery: "reliable",
      payload: { text: "hello" }
    };
    this.events.emit("message", message);
  }
}

function fakePeer(): FakePeer {
  return new FakePeer();
}

describe("Room", () => {
  it("attaches peers and forwards messages from the expected sender", () => {
    const room = new Room({ gameId: "game", roomId: "room", localPlayerId: "host" });
    const peer = fakePeer();
    const message = vi.fn();
    const error = vi.fn();
    const joined = vi.fn();
    room.on("message", message);
    room.on("error", error);
    room.on("peerjoin", joined);

    room.attachPeer("guest-1", peer as unknown as PeerConnection);
    peer.receive("guest-1");
    peer.receive("spoofed-id");

    expect(room.playerIds).toEqual(["guest-1"]);
    expect(room.peerCount).toBe(1);
    expect(joined).toHaveBeenCalledWith({ playerId: "guest-1" });
    expect(message).toHaveBeenCalledTimes(1);
    expect(message.mock.calls[0][0].playerId).toBe("guest-1");
    expect(error).toHaveBeenCalledWith(expect.objectContaining({
      playerId: "guest-1",
      error: expect.objectContaining({ message: expect.stringContaining("senderId") })
    }));
    room.close();
  });

  it("validates peer scope, local identity, duplicates and capacity", () => {
    const room = new Room({
      gameId: "game",
      roomId: "room",
      localPlayerId: "host",
      maxPeers: 1
    });
    expect(() => room.attachPeer("bad", new FakePeer("other") as unknown as PeerConnection))
      .toThrow("different game or room");
    expect(() => room.attachPeer("bad", new FakePeer("game", "room", "other") as unknown as PeerConnection))
      .toThrow("localPlayerId");
    const alreadyClosed = new FakePeer();
    alreadyClosed.connectionState = "closed";
    expect(() => room.attachPeer("closed", alreadyClosed as unknown as PeerConnection))
      .toThrow("closed PeerConnection");

    const first = fakePeer();
    room.attachPeer("guest-1", first as unknown as PeerConnection);
    expect(() => room.attachPeer("guest-1", fakePeer() as unknown as PeerConnection))
      .toThrow("already attached");
    expect(() => room.attachPeer("guest-2", fakePeer() as unknown as PeerConnection))
      .toThrow("maximum peer count");
    room.close();
  });

  it("sends directly and reports partial broadcast failures", () => {
    const room = new Room({ gameId: "game", roomId: "room", localPlayerId: "host" });
    const first = fakePeer();
    const second = fakePeer();
    second.failSend = true;
    room.attachPeer("guest-1", first as unknown as PeerConnection);
    room.attachPeer("guest-2", second as unknown as PeerConnection);

    expect(room.sendTo("guest-1", "chat", { text: "one" })).toBe("id-1");
    const result = room.broadcast("state", { score: 2 }, "unreliable");
    expect(result.sent).toEqual([{ playerId: "guest-1", messageId: "id-2" }]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].playerId).toBe("guest-2");
    expect(() => room.sendTo("missing", "chat", {})).toThrow("not attached");
    room.close();
  });

  it("removes closed peers and closes attached peers on room shutdown", () => {
    const room = new Room({ gameId: "game", roomId: "room", localPlayerId: "host" });
    const first = fakePeer();
    const second = fakePeer();
    const left = vi.fn();
    room.on("peerleave", left);
    room.attachPeer("guest-1", first as unknown as PeerConnection);
    room.attachPeer("guest-2", second as unknown as PeerConnection);

    first.close();
    expect(room.playerIds).toEqual(["guest-2"]);
    expect(left).toHaveBeenCalledWith({ playerId: "guest-1" });
    expect(room.removePeer("guest-2")).toBe(true);
    expect(second.closed).toBe(true);
    expect(room.removePeer("guest-2")).toBe(false);

    const third = fakePeer();
    room.attachPeer("guest-3", third as unknown as PeerConnection);
    third.simulateRemoteClose();
    expect(room.playerIds).toEqual([]);
    room.close();
    expect(() => room.broadcast("event", {})).toThrow("closed");
  });

  it("emits peerready when an attached connection becomes ready", () => {
    const room = new Room({ gameId: "game", roomId: "room", localPlayerId: "host" });
    const peer = fakePeer();
    const ready = vi.fn();
    room.on("peerready", ready);
    room.attachPeer("guest-1", peer as unknown as PeerConnection);
    peer.events.emit("channelsready", undefined);
    expect(ready).toHaveBeenCalledWith({ playerId: "guest-1" });
    room.close();
  });


  it("emits peerready when an attached connection becomes ready", () => {
    const room = new Room({ gameId: "game", roomId: "room", localPlayerId: "host" });
    const peer = fakePeer();
    const ready = vi.fn();
    room.on("peerready", ready);
    room.attachPeer("guest-1", peer as unknown as PeerConnection);
    peer.events.emit("channelsready", undefined);
    expect(ready).toHaveBeenCalledWith({ playerId: "guest-1" });
    room.close();
  });

});
