import { describe, expect, it } from "vitest";
import { SignalingHub } from "../src/server/SignalingHub";
import type { SignalingClusterAdapter, SignalingClusterDelivery, SignalingSocket } from "../src/server/SignalingHub";

class FakeSocket implements SignalingSocket {
  readonly sent: string[] = [];
  closed = false;
  private messages = new Set<(data: string) => void>();
  private closes = new Set<() => void>();
  send(data: string): void { this.sent.push(data); }
  close(): void { this.closed = true; for (const listener of [...this.closes]) listener(); }
  onMessage(listener: (data: string) => void): () => void { this.messages.add(listener); return () => this.messages.delete(listener); }
  onClose(listener: () => void): () => void { this.closes.add(listener); return () => this.closes.delete(listener); }
  receive(payload: Record<string, unknown>): void {
    for (const listener of [...this.messages]) listener(JSON.stringify({ protocol: "gamelink-signaling", version: 1, ...payload }));
  }
  last(): Record<string, unknown> | undefined {
    const value = this.sent.at(-1);
    return value ? JSON.parse(value) as Record<string, unknown> : undefined;
  }
}
const secretA = "a".repeat(64);
const secretB = "b".repeat(64);
const inviteA = "1".repeat(32);
const inviteB = "2".repeat(32);
const inviteExpiry = Date.now() + 60_000;
const expiresAt = () => inviteExpiry;
const waitForMessage = async (socket: FakeSocket, type: string): Promise<void> => {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (socket.last()?.type === type) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for signaling message: ${type}`);
};
function join(socket: FakeSocket, playerId: string, secret = secretA, inviteId = inviteA, oneTime = false): void {
  socket.receive({ type: "join", gameId: "game", roomId: "room", token: playerId, inviteOnly: true,
    roomSecret: secret, inviteExpiresAt: expiresAt(), inviteId, inviteOneTime: oneTime });
}
describe("SignalingHub invite lifecycle", () => {
  it("ignores cluster events owned by other backend services", async () => {
    let deliver: ((event: SignalingClusterDelivery) => void) | undefined;
    const cluster: SignalingClusterAdapter = {
      serverId: "test-server",
      join: async () => [],
      leave: async () => {},
      send: async () => false,
      publishPresence: async () => {},
      subscribe: listener => { deliver = listener; return () => { deliver = undefined; }; }
    };
    const hub = new SignalingHub({ authenticate: token => ({ playerId: token }), cluster });
    expect(deliver).toBeTypeOf("function");
    expect(() => deliver?.({ kind: "snapshot", gameId: "game", roomId: "room", snapshot: {} })).not.toThrow();
    expect(() => deliver?.({ kind: "key-manifest", playerId: "player", envelope: {} })).not.toThrow();
    await hub.close();
  });

  it("allows exactly one guest to consume a one-time invite", async () => {
    const hub = new SignalingHub({ authenticate: token => ({ playerId: token }) });
    const host = new FakeSocket(); const guest = new FakeSocket(); const secondGuest = new FakeSocket();
    hub.attach(host); hub.attach(guest); hub.attach(secondGuest);
    join(host, "host", secretA, inviteA, true); await waitForMessage(host, "joined");
    expect(host.last()?.type).toBe("joined");
    join(guest, "guest", secretA, inviteA, true); await waitForMessage(guest, "joined");
    expect(guest.last()?.type).toBe("joined");
    join(secondGuest, "second", secretA, inviteA, true); await waitForMessage(secondGuest, "error");
    expect(secondGuest.last()?.type).toBe("error");
    expect(secondGuest.closed).toBe(true);
    await hub.close();
  });
  it("does not reset one-time invite consumption when every peer disconnects", async () => {
    const hub = new SignalingHub({ authenticate: token => ({ playerId: token }) });
    const host = new FakeSocket();
    const guest = new FakeSocket();
    const secondGuest = new FakeSocket();
    hub.attach(host); hub.attach(guest); hub.attach(secondGuest);
    join(host, "host", secretA, inviteA, true); await waitForMessage(host, "joined");
    join(guest, "guest", secretA, inviteA, true); await waitForMessage(guest, "joined");
    expect(guest.last()?.type).toBe("joined");
    host.close();
    guest.close();
    join(secondGuest, "second-guest", secretA, inviteA, true); await waitForMessage(secondGuest, "error");
    expect(secondGuest.last()?.type).toBe("error");
    expect(secondGuest.closed).toBe(true);
    await hub.close();
  });
  it("allows the authenticated host to reconnect after a guest consumes a one-time invite", async () => {
    const hub = new SignalingHub({ authenticate: token => ({ playerId: token }) });
    const host = new FakeSocket();
    const guest = new FakeSocket();
    const hostReconnect = new FakeSocket();
    hub.attach(host); hub.attach(guest);
    join(host, "host", secretA, inviteA, true); await waitForMessage(host, "joined");
    join(guest, "guest", secretA, inviteA, true); await waitForMessage(guest, "joined");
    expect(guest.last()?.type).toBe("joined");
    host.close();
    hub.attach(hostReconnect);
    join(hostReconnect, "host", secretA, inviteA, true); await waitForMessage(hostReconnect, "joined");
    expect(hostReconnect.last()?.type).toBe("joined");
    await hub.close();
  });
  it("revokes an invite and lets the host rotate to a replacement", async () => {
    const hub = new SignalingHub({ authenticate: token => ({ playerId: token }) });
    const host = new FakeSocket(); const oldGuest = new FakeSocket(); const newGuest = new FakeSocket();
    hub.attach(host); hub.attach(oldGuest); hub.attach(newGuest);
    join(host, "host"); await waitForMessage(host, "joined");
    expect(host.last()?.type).toBe("joined");
    host.receive({ type: "invite-revoke", inviteId: inviteA }); await waitForMessage(host, "invite-revoked");
    expect(host.last()?.type).toBe("invite-revoked");
    host.close();
    join(oldGuest, "old-guest"); await waitForMessage(oldGuest, "error");
    expect(oldGuest.last()?.type).toBe("error");
    const hostReconnect = new FakeSocket();
    hub.attach(hostReconnect);
    join(hostReconnect, "host"); await waitForMessage(hostReconnect, "joined");
    hostReconnect.receive({ type: "invite-rotate", secret: secretB, inviteId: inviteB, inviteExpiresAt: expiresAt(), inviteOneTime: false }); await waitForMessage(hostReconnect, "invite-rotated");
    expect(hostReconnect.last()?.type).toBe("invite-rotated");
    join(newGuest, "new-guest", secretB, inviteB); await waitForMessage(newGuest, "joined");
    expect(newGuest.last()?.type).toBe("joined");
    await hub.close();
  });
  it("does not allow a guest to revoke the host invite", async () => {
    const hub = new SignalingHub({ authenticate: token => ({ playerId: token }) });
    const host = new FakeSocket(); const guest = new FakeSocket(); const rotateGuest = new FakeSocket(); const laterGuest = new FakeSocket();
    hub.attach(host); hub.attach(guest); hub.attach(rotateGuest); hub.attach(laterGuest);
    join(host, "host"); await waitForMessage(host, "joined");
    join(guest, "guest"); await waitForMessage(guest, "joined");
    guest.receive({ type: "invite-revoke", inviteId: inviteA }); await waitForMessage(guest, "error");
    expect(guest.last()?.type).toBe("error");
    join(rotateGuest, "rotate-guest"); await waitForMessage(rotateGuest, "joined");
    rotateGuest.receive({ type: "invite-rotate", secret: secretB, inviteId: inviteB, inviteExpiresAt: expiresAt(), inviteOneTime: false }); await waitForMessage(rotateGuest, "error");
    expect(rotateGuest.last()?.type).toBe("error");
    join(laterGuest, "later"); await waitForMessage(laterGuest, "joined");
    expect(laterGuest.last()?.type).toBe("joined");
    await hub.close();
  });
});
