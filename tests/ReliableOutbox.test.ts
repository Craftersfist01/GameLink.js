import { describe, expect, it, vi } from "vitest";
import { Database } from "../src/database/Database";
import { ReliableOutbox } from "../src/network/ReliableOutbox";
import { SelfHealingEngine } from "../src/network/SelfHealingEngine";
import type { PeerConnection, PeerConnectionEvents } from "../src/network/PeerConnection";

class FakePeer {
  readonly gameId = "game";
  readonly roomId = "room";
  isReady = true;
  sent: Array<{ type: string; payload: unknown; id: string }> = [];
  private sequence = 0;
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

  send(type: string, payload: unknown): string {
    if (!this.isReady) throw new Error("not ready");
    const id = `transport-${++this.sequence}`;
    this.sent.push({ type, payload, id });
    return id;
  }

  acknowledge(messageId: string): void {
    for (const listener of this.listeners.get("messageacknowledged") ?? []) {
      listener({ messageId } as never);
    }
  }

  fail(messageId: string): void {
    for (const listener of this.listeners.get("messagedeliveryfailed") ?? []) {
      listener({ messageId, error: new Error("delivery failed") } as never);
    }
  }

  ready(): void {
    this.isReady = true;
    for (const listener of this.listeners.get("channelsready") ?? []) listener(undefined as never);
  }
}

const asPeer = (peer: FakePeer): PeerConnection => peer as unknown as PeerConnection;

describe("ReliableOutbox", () => {
  it("persists messages while offline and replays them on a ready peer", async () => {
    const db = await Database.open({ adapter: "memory" });
    const outbox = new ReliableOutbox(db, { gameId: "game", roomId: "room" });

    const entryId = await outbox.enqueue("chat", { text: "saved offline" });
    expect(await outbox.count()).toBe(1);

    const peer = new FakePeer();
    expect(await outbox.attach(asPeer(peer))).toBe(1);
    expect(peer.sent).toHaveLength(1);
    expect(peer.sent[0]).toMatchObject({ type: "chat", payload: { text: "saved offline" } });

    peer.acknowledge(peer.sent[0].id);
    await vi.waitFor(async () => expect(await outbox.count()).toBe(0));

    outbox.close();
    db.close();
    expect(entryId).toBeTruthy();
  });

  it("keeps unacknowledged entries when a peer fails and replays after reattachment", async () => {
    const db = await Database.open({ adapter: "memory" });
    const outbox = new ReliableOutbox(db, { gameId: "game", roomId: "room" });
    await outbox.enqueue("state-change", { score: 4 });

    const firstPeer = new FakePeer();
    await outbox.attach(asPeer(firstPeer));
    firstPeer.fail(firstPeer.sent[0].id);
    outbox.detach();
    expect(await outbox.count()).toBe(1);

    const secondPeer = new FakePeer();
    await outbox.attach(asPeer(secondPeer));
    expect(secondPeer.sent).toHaveLength(1);
    expect(secondPeer.sent[0].payload).toEqual({ score: 4 });

    secondPeer.acknowledge(secondPeer.sent[0].id);
    await vi.waitFor(async () => expect(await outbox.count()).toBe(0));
    outbox.close();
    db.close();
  });


  it("uses guarded self-healing to retry a failed delivery only in auto mode", async () => {
    const db = await Database.open({ adapter: "memory" });
    const engine = new SelfHealingEngine({ mode: "auto", cooldownMs: 0 });
    const outbox = new ReliableOutbox(db, {
      gameId: "game",
      roomId: "room",
      selfHealing: engine
    });
    await outbox.enqueue("state-change", { score: 9 });
    const peer = new FakePeer();
    await outbox.attach(asPeer(peer));
    peer.fail(peer.sent[0].id);
    await vi.waitFor(() => expect(peer.sent).toHaveLength(2));
    expect(await outbox.count()).toBe(1);
    peer.acknowledge(peer.sent[1].id);
    await vi.waitFor(async () => expect(await outbox.count()).toBe(0));
    outbox.close();
    engine.close();
    db.close();
  });

  it("does not delete persisted messages when detached or closed", async () => {
    const db = await Database.open({ adapter: "memory" });
    const outbox = new ReliableOutbox(db, { gameId: "game", roomId: "room" });
    await outbox.enqueue("chat", { text: "keep me" });
    outbox.close();
    expect(await db.collection("gamelink_outbox").getAll()).toHaveLength(1);
    db.close();
  });

  it("enforces queue limits and validates peer scope", async () => {
    const db = await Database.open({ adapter: "memory" });
    const outbox = new ReliableOutbox(db, {
      gameId: "game",
      roomId: "room",
      maxEntries: 1
    });
    await outbox.enqueue("chat", { text: "first" });
    await expect(outbox.enqueue("chat", { text: "second" })).rejects.toThrow("outbox is full");

    const wrongPeer = new FakePeer();
    Object.defineProperty(wrongPeer, "roomId", { value: "other" });
    await expect(outbox.attach(asPeer(wrongPeer))).rejects.toThrow("different game or room");
    outbox.close();
    db.close();
  });

  it("does not transmit until channels are ready", async () => {
    const db = await Database.open({ adapter: "memory" });
    const outbox = new ReliableOutbox(db, { gameId: "game", roomId: "room" });
    await outbox.enqueue("chat", { text: "wait" });
    const peer = new FakePeer();
    peer.isReady = false;
    expect(await outbox.attach(asPeer(peer))).toBe(0);
    expect(peer.sent).toHaveLength(0);

    peer.ready();
    await vi.waitFor(() => expect(peer.sent).toHaveLength(1));
    outbox.close();
    db.close();
  });
});
