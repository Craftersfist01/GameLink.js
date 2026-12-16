import { describe, expect, it } from "vitest";
import { SignalingHub } from "../src/server/SignalingHub";
import type { SignalingSocket } from "../src/server/SignalingHub";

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
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
function join(socket: FakeSocket, playerId: string, secret = secretA, inviteId = inviteA, oneTime = false): void {
  socket.receive({ type: "join", gameId: "game", roomId: "room", token: playerId, inviteOnly: true,
    roomSecret: secret, inviteExpiresAt: expiresAt(), inviteId, inviteOneTime: oneTime });
}
describe("SignalingHub invite lifecycle", () => {
  it("allows exactly one guest to consume a one-time invite", async () => {
    const hub = new SignalingHub({ authenticate: token => ({ playerId: token }) });
    const host = new FakeSocket(); const guest = new FakeSocket(); const secondGuest = new FakeSocket();
    hub.attach(host); hub.attach(guest); hub.attach(secondGuest);
    join(host, "host", secretA, inviteA, true); await flush();
    expect(host.last()?.type).toBe("joined");
    join(guest, "guest", secretA, inviteA, true); await flush();
    expect(guest.last()?.type).toBe("joined");
    join(secondGuest, "second", secretA, inviteA, true); await flush();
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
    join(host, "host", secretA, inviteA, true); await flush();
    join(guest, "guest", secretA, inviteA, true); await flush();
    expect(guest.last()?.type).toBe("joined");
    host.close();
    guest.close();
    join(secondGuest, "second-guest", secretA, inviteA, true); await flush();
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
    join(host, "host", secretA, inviteA, true); await flush();
    join(guest, "guest", secretA, inviteA, true); await flush();
    expect(guest.last()?.type).toBe("joined");
    host.close();
    hub.attach(hostReconnect);
    join(hostReconnect, "host", secretA, inviteA, true); await flush();
    expect(hostReconnect.last()?.type).toBe("joined");
    await hub.close();
  });
  it("revokes an invite and lets the host rotate to a replacement", async () => {
    const hub = new SignalingHub({ authenticate: token => ({ playerId: token }) });
    const host = new FakeSocket(); const oldGuest = new FakeSocket(); const newGuest = new FakeSocket();
    hub.attach(host); hub.attach(oldGuest); hub.attach(newGuest);
    join(host, "host"); await flush();
    expect(host.last()?.type).toBe("joined");
    host.receive({ type: "invite-revoke", inviteId: inviteA }); await flush();
    expect(host.last()?.type).toBe("invite-revoked");
    join(oldGuest, "old-guest"); await flush();
    expect(oldGuest.last()?.type).toBe("error");
    host.receive({ type: "invite-rotate", secret: secretB, inviteId: inviteB, inviteExpiresAt: expiresAt(), inviteOneTime: false }); await flush();
    expect(host.last()?.type).toBe("invite-rotated");
    join(newGuest, "new-guest", secretB, inviteB); await flush();
    expect(newGuest.last()?.type).toBe("joined");
    await hub.close();
  });
  it("does not allow a guest to revoke the host invite", async () => {
    const hub = new SignalingHub({ authenticate: token => ({ playerId: token }) });
    const host = new FakeSocket(); const guest = new FakeSocket(); const laterGuest = new FakeSocket();
    hub.attach(host); hub.attach(guest); hub.attach(laterGuest);
    join(host, "host"); await flush();
    join(guest, "guest"); await flush();
    guest.receive({ type: "invite-revoke", inviteId: inviteA }); await flush();
    expect(guest.last()?.type).toBe("error");
    guest.receive({ type: "invite-rotate", secret: secretB, inviteId: inviteB, inviteExpiresAt: expiresAt(), inviteOneTime: false }); await flush();
    expect(guest.last()?.type).toBe("error");
    join(laterGuest, "later"); await flush();
    expect(laterGuest.last()?.type).toBe("joined");
    await hub.close();
  });
});
