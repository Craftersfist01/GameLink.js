import { describe, expect, it, vi } from "vitest";
import { Lobby } from "../src/network/Lobby";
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
  send(data: Uint8Array, delivery: "reliable" | "unreliable" = "reliable"): void { this.sent.push({ data, delivery }); }
  onMessage(listener: (message: PlatformTransportMessage) => void): () => void {
    this.messages.add(listener); return () => this.messages.delete(listener);
  }
  onStateChange(listener: (state: PlatformTransportConnection["state"]) => void): () => void {
    this.states.add(listener); listener(this.state); return () => this.states.delete(listener);
  }
  close(): void { this.state = "closed"; for (const listener of [...this.states]) listener(this.state); }
  receive(payload: unknown, senderId = "guest"): void {
    const data = new TextEncoder().encode(JSON.stringify(payload));
    for (const listener of [...this.messages]) listener({ data, senderId, delivery: "reliable" });
  }
}

function setup() {
  const connections = new Map<string, FakeConnection>();
  const transport: PlatformTransportAdapter = {
    connect: async (options: PlatformTransportOptions) => {
      const connection = new FakeConnection(); connections.set(options.peerId, connection); return connection;
    }
  };
  const room = new TransportRoom({ gameId: "game", roomId: "room", localPlayerId: "host", transport });
  const session = new RoomSession({ room, localPlayerId: "host", localPlayerName: "Host" });
  const lobby = new Lobby({ session });
  return { room, session, lobby, connections };
}

describe("Lobby", () => {
  it("creates teams, assigns players and publishes configuration", async () => {
    const { room, session, lobby, connections } = setup();
    await room.connectPeer("guest");
    lobby.updateConfig({ map: "forest", rounds: 3 });
    lobby.createTeam("red", "Red");
    lobby.assignPlayer("guest", "red");
    expect(lobby.snapshot.config).toEqual({ map: "forest", rounds: 3 });
    expect(lobby.snapshot.teams).toEqual([{ id: "red", name: "Red", playerIds: ["guest"] }]);
    const frames = connections.get("guest")!.sent.map(frame =>
      JSON.parse(new TextDecoder().decode(frame.data)) as { payload: { revision: number } }
    );
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.at(-1)!.payload.revision).toBe(lobby.snapshot.revision);
    lobby.close(); session.close(); room.close();
  });

  it("requires every player to be connected and ready before start", async () => {
    const { room, session, lobby } = setup();
    await room.connectPeer("guest");
    expect(() => lobby.start()).toThrow("All players must be connected and ready");
    session.setReady(true);
    // Remote presence is deliberately not forgeable through this local API.
    expect(() => lobby.start()).toThrow("All players must be connected and ready");
    lobby.close(); session.close(); room.close();
  });

  it("supports host-controlled start, pause, resume and reset", () => {
    const { room, session, lobby } = setup();
    const solo = new Lobby({ session, minPlayersToStart: 1 });
    session.setReady(true);
    expect(solo.start().phase).toBe("running");
    expect(solo.pause().phase).toBe("paused");
    expect(solo.resume().phase).toBe("running");
    expect(solo.reset().phase).toBe("waiting");
    solo.close(); lobby.close(); session.close(); room.close();
  });

  it("rejects guest-side mutations and invalid configuration", async () => {
    const { room, session, lobby } = setup();
    const guestRoom = new TransportRoom({
      gameId: "game", roomId: "room", localPlayerId: "guest",
      transport: { connect: async (_options: PlatformTransportOptions) => new FakeConnection() }
    });
    await guestRoom.connectPeer("host");
    const guestSession = new RoomSession({ room: guestRoom, localPlayerId: "guest" });
    const guestLobby = new Lobby({ session: guestSession, hostPlayerId: "host" });
    expect(() => guestLobby.updateConfig({ x: 1 })).toThrow("Only the configured lobby host");
    expect(() => lobby.updateConfig({ value: BigInt(1) })).toThrow("JSON serializable");
    expect(() => lobby.updateConfig({ text: "x".repeat(20_000) })).toThrow("byte limit");
    guestLobby.close(); guestSession.close(); guestRoom.close();
    lobby.close(); session.close(); room.close();
  });

  it("locks the lobby, enforces team capacity and supports host kick", async () => {
    const { room, session, lobby } = setup();
    await room.connectPeer("guest");
    lobby.setLocked(true);
    expect(lobby.snapshot.locked).toBe(true);
    lobby.createTeam("red", "Red");
    const limited = new Lobby({ session, maxPlayersPerTeam: 1 });
    limited.createTeam("blue", "Blue");
    limited.assignPlayer("guest", "blue");
    expect(() => limited.assignPlayer("host", "blue")).toThrow("player limit");
    expect(lobby.kickPlayer("guest")).toBe(true);
    expect(session.getPlayer("guest")).toBeUndefined();
    expect(() => lobby.kickPlayer("host")).toThrow("cannot kick itself");
    limited.close(); lobby.close(); session.close(); room.close();
  });

  it("rejects a snapshot from a non-host peer", async () => {
    const { room, session, lobby, connections } = setup();
    await room.connectPeer("guest");
    const errors = vi.fn();
    lobby.on("error", errors);
    connections.get("guest")!.receive({
      protocol: "gamelink", protocolVersion: 1, gameId: "game", roomId: "room",
      messageId: "guest:9", senderId: "guest", sequence: 9, sentAt: 1,
      type: "gamelink:lobby:snapshot", delivery: "reliable",
      payload: { hostPlayerId: "host", revision: 99, phase: "running", locked: false, allowSpectators: true, config: {}, teams: [], players: [] }
    });
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ playerId: "guest" }));
    expect(lobby.snapshot.phase).toBe("waiting");
    lobby.close(); session.close(); room.close();
  });
});
