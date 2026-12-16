import { describe, expect, it, vi } from "vitest";
import { RoomSession } from "../src/network/RoomSession";
import { TransportRoom } from "../src/network/TransportRoom";
import type {
  PlatformTransportAdapter,
  PlatformTransportConnection,
  PlatformTransportMessage,
  PlatformTransportOptions
} from "../src/core/PlatformAdapter";

class FakeConnection implements PlatformTransportConnection {
  state: PlatformTransportConnection["state"] = "open";
  readonly messages = new Set<(message: PlatformTransportMessage) => void>();
  readonly states = new Set<(state: PlatformTransportConnection["state"]) => void>();
  readonly sent: Array<{ data: Uint8Array; delivery: "reliable" | "unreliable" }> = [];
  send(data: Uint8Array, delivery: "reliable" | "unreliable" = "reliable"): void {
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
    this.state = "closed";
    for (const listener of [...this.states]) listener(this.state);
  }
  receive(payload: unknown, senderId = "guest"): void {
    const data = new TextEncoder().encode(JSON.stringify(payload));
    for (const listener of [...this.messages]) listener({ data, senderId, delivery: "reliable" });
  }
}

function setup() {
  const connections = new Map<string, FakeConnection>();
  const transport: PlatformTransportAdapter = {
    connect: async (options: PlatformTransportOptions) => {
      const connection = new FakeConnection();
      connections.set(options.peerId, connection);
      return connection;
    }
  };
  const room = new TransportRoom({ gameId: "game", roomId: "room", localPlayerId: "host", transport });
  return { room, connections };
}

describe("RoomSession", () => {
  it("tracks peer join, remote presence, ready changes and leave", async () => {
    const { room, connections } = setup();
    const session = new RoomSession({ room, localPlayerId: "host", localPlayerName: "Host" });
    const joined = vi.fn();
    const updated = vi.fn();
    const left = vi.fn();
    session.on("playerjoin", joined);
    session.on("playerupdate", updated);
    session.on("playerleave", left);

    await room.connectPeer("guest");
    expect(joined).toHaveBeenCalledWith({
      player: { playerId: "guest", name: "Player", ready: false, connectionState: "connecting", role: "player", profile: {} }
    });

    connections.get("guest")!.receive({
      protocol: "gamelink", protocolVersion: 1, gameId: "game", roomId: "room",
      messageId: "guest:1", senderId: "guest", sequence: 1, sentAt: 1,
      type: "gamelink:session:presence", delivery: "reliable",
      payload: { name: "Guest", ready: true }
    });
    expect(session.getPlayer("guest")).toMatchObject({ name: "Guest", ready: true });
    expect(updated).toHaveBeenCalled();

    room.removePeer("guest");
    expect(left).toHaveBeenCalledWith({ playerId: "guest" });
    expect(session.playerCount).toBe(1);
    session.close();
    room.close();
  });

  it("broadcasts local name and ready changes to connected peers", async () => {
    const { room, connections } = setup();
    const session = new RoomSession({ room, localPlayerId: "host", localPlayerName: "Host" });
    await room.connectPeer("guest");
    session.setName("New Host");
    session.setReady(true);
    const sent = connections.get("guest")!.sent.map(item =>
      JSON.parse(new TextDecoder().decode(item.data)) as { payload: unknown }
    );
    expect(sent.map(item => item.payload)).toEqual([
      { name: "Host", ready: false, role: "player", profile: {} },
      { name: "New Host", ready: false, role: "player", profile: {} },
      { name: "New Host", ready: true, role: "player", profile: {} }
    ]);
    expect(session.local).toMatchObject({ name: "New Host", ready: true });
    session.close();
    room.close();
  });

  it("validates names and ignores malformed presence frames", async () => {
    const { room, connections } = setup();
    const session = new RoomSession({ room, localPlayerId: "host" });
    const errors = vi.fn();
    session.on("error", errors);
    expect(() => session.setName("  ")).toThrow("must not be empty");
    expect(() => session.setName("x".repeat(65))).toThrow("at most 64");
    await room.connectPeer("guest");
    connections.get("guest")!.receive({
      protocol: "gamelink", protocolVersion: 1, gameId: "game", roomId: "room",
      messageId: "guest:1", senderId: "guest", sequence: 1, sentAt: 1,
      type: "gamelink:session:presence", delivery: "reliable",
      payload: { name: "Guest", ready: "yes" }
    });
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ playerId: "guest" }));
    expect(session.getPlayer("guest")).toMatchObject({ name: "Player", ready: false });
    session.close();
    room.close();
  });

  it("validates and broadcasts player profiles", async () => {
    const { room, connections } = setup();
    const session = new RoomSession({ room, localPlayerId: "host", hostPlayerId: "host" });
    await room.connectPeer("guest");
    session.setProfile({ avatar: "blue", level: 4, premium: false });
    expect(session.local.profile).toEqual({ avatar: "blue", level: 4, premium: false });
    expect(() => session.setProfile({ invalid: { nested: true } as unknown as string })).toThrow("profile");
    const last = JSON.parse(new TextDecoder().decode(connections.get("guest")!.sent.at(-1)!.data)) as { payload: { profile: unknown } };
    expect(last.payload.profile).toEqual({ avatar: "blue", level: 4, premium: false });
    session.close();
    room.close();
  });

  it("does not close the underlying room when the session is closed", async () => {
    const { room } = setup();
    const session = new RoomSession({ room, localPlayerId: "host" });
    session.close();
    expect(room.isClosed).toBe(false);
    expect(() => session.setReady(true)).toThrow("closed");
    room.close();
  });
});
