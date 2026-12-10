import { describe, expect, it } from "vitest";
import { EventEmitter } from "../src/core/EventEmitter";
import { StateSync } from "../src/network/StateSync";
import type { PeerConnectionEvents } from "../src/network/PeerConnection";
import type { MessageEnvelope } from "../src/network/protocol";

class FakePeer {
  readonly events = new EventEmitter<PeerConnectionEvents>();
  remote?: FakePeer;
  readonly sent: MessageEnvelope[] = [];
  isReady = false;
  readonly gameId = "game";
  readonly roomId = "room";
  constructor(readonly playerId: string) {}

  on<K extends keyof PeerConnectionEvents>(
    event: K,
    listener: (payload: PeerConnectionEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  send(type: string, payload: unknown): string {
    const message: MessageEnvelope = {
      protocol: "gamelink",
      protocolVersion: 1,
      gameId: this.gameId,
      roomId: this.roomId,
      messageId: `${this.playerId}-${this.sent.length + 1}`,
      senderId: this.playerId,
      sequence: this.sent.length + 1,
      sentAt: Date.now(),
      type,
      delivery: "reliable",
      payload
    };
    this.sent.push(message);
    this.remote?.events.emit("message", message);
    return message.messageId;
  }

  ready(): void {
    this.isReady = true;
    this.events.emit("channelsready", undefined);
  }

  receive(message: MessageEnvelope): void {
    this.events.emit("message", message);
  }
}

function envelope(senderId: string, type: string, payload: unknown): MessageEnvelope {
  return {
    protocol: "gamelink",
    protocolVersion: 1,
    gameId: "game",
    roomId: "room",
    messageId: `${senderId}-incoming`,
    senderId,
    sequence: 1,
    sentAt: Date.now(),
    type,
    delivery: "reliable",
    payload
  };
}

describe("StateSync", () => {
  it("broadcasts local operations and applies remote state", () => {
    const left = new FakePeer("left");
    const right = new FakePeer("right");
    left.remote = right;
    right.remote = left;
    const leftSync = new StateSync(left as never);
    const rightSync = new StateSync(right as never);

    left.ready();
    right.ready();
    leftSync.set("score", 42);

    expect(rightSync.get("score")).toBe(42);
    expect(left.sent.some(message => message.type === "__gamelink_sync_operation")).toBe(true);
    leftSync.close();
    rightSync.close();
  });

  it("ignores duplicate operations and rejects sender spoofing", () => {
    const peer = new FakePeer("host");
    const sync = new StateSync(peer as never);
    const operation = {
      operationId: "op-1",
      actorId: "guest",
      sequence: 1,
      clock: 1,
      kind: "set",
      key: "ready",
      value: true
    };
    const message = envelope("guest", "__gamelink_sync_operation", operation);
    peer.receive(message);
    peer.receive(message);
    expect(sync.get("ready")).toBe(true);

    const spoofed = envelope("other", "__gamelink_sync_operation", {
      ...operation,
      operationId: "op-2"
    });
    peer.receive(spoofed);
    expect(sync.get("ready")).toBe(true);
    sync.close();
  });

  it("resolves equal-clock conflicts deterministically by actor ID", () => {
    const peer = new FakePeer("local");
    const sync = new StateSync(peer as never);
    sync.applySnapshot({
      version: 1,
      gameId: "game",
      roomId: "room",
      clock: 5,
      records: [
        { key: "winner", deleted: false, actorId: "zeta", clock: 5, operationId: "z-op", value: "z" },
        { key: "winner", deleted: false, actorId: "alpha", clock: 5, operationId: "a-op", value: "a" }
      ],
      operations: []
    });
    expect(sync.get("winner")).toBe("z");
    sync.close();
  });

  it("exports and merges snapshots including delete tombstones", () => {
    const source = new FakePeer("source");
    const target = new FakePeer("target");
    const sourceSync = new StateSync(source as never);
    const targetSync = new StateSync(target as never);
    sourceSync.set("name", "Ada");
    sourceSync.delete("name");
    targetSync.applySnapshot(sourceSync.exportSnapshot());
    expect(targetSync.get("name")).toBeUndefined();
    expect(targetSync.exportSnapshot().records).toHaveLength(1);
    sourceSync.close();
    targetSync.close();
  });

  it("rejects wrong-scope snapshots and oversized values", () => {
    const peer = new FakePeer("host");
    const sync = new StateSync(peer as never, { maxValueBytes: 8 });
    expect(() => sync.set("large", "a value that is too large")).toThrow("maximum size");
    expect(() => sync.applySnapshot({
      version: 1,
      gameId: "other",
      roomId: "room",
      clock: 0,
      records: [],
      operations: []
    })).toThrow("out-of-scope");
    sync.close();
  });

  it("removes listeners and rejects writes after close", () => {
    const peer = new FakePeer("host");
    const sync = new StateSync(peer as never);
    sync.close();
    expect(() => sync.set("closed", true)).toThrow("closed");
    expect(peer.events.listenerCount("message")).toBe(0);
  });
});
