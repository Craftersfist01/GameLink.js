import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SignalingHub } from "../../dist/gamelink.js";
import { createRedisSignalingCluster } from "./redis-cluster.mjs";

class FakeSocket {
  sent = [];
  messageListeners = new Set();
  closeListeners = new Set();
  closed = false;
  send(data) { this.sent.push(JSON.parse(data)); }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) listener();
  }
  onMessage(listener) { this.messageListeners.add(listener); return () => this.messageListeners.delete(listener); }
  onClose(listener) { this.closeListeners.add(listener); return () => this.closeListeners.delete(listener); }
  receive(message) { for (const listener of [...this.messageListeners]) listener(JSON.stringify(message)); }
  latest(type) { return [...this.sent].reverse().find(item => item.type === type); }
}

const frame = (type, extra = {}) => ({ protocol: "gamelink-signaling", version: 1, type, ...extra });
const waitFor = async predicate => {
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for clustered signaling event.");
};

test("Redis cluster shares presence and routes signaling between backend instances", {
  skip: !process.env.TEST_REDIS_URL
}, async t => {
  const suffix = randomUUID();
  const clusterA = await createRedisSignalingCluster(process.env.TEST_REDIS_URL);
  const clusterB = await createRedisSignalingCluster(process.env.TEST_REDIS_URL);
  const hubA = new SignalingHub({ authenticate: token => ({ playerId: token }), cluster: clusterA });
  const hubB = new SignalingHub({ authenticate: token => ({ playerId: token }), cluster: clusterB });
  t.after(async () => { await hubA.close(); await hubB.close(); });

  const a = new FakeSocket();
  const b = new FakeSocket();
  hubA.attach(a);
  hubB.attach(b);
  a.receive(frame("join", { gameId: "cluster-test", roomId: suffix, token: "player-a" }));
  await waitFor(() => Boolean(a.latest("joined")));
  b.receive(frame("join", { gameId: "cluster-test", roomId: suffix, token: "player-b" }));
  await waitFor(() => Boolean(b.latest("joined") && a.latest("peer-joined")));

  assert.deepEqual(b.latest("joined").peers, ["player-a"]);
  a.receive(frame("offer", { targetPlayerId: "player-b", sdp: "cluster-offer" }));
  await waitFor(() => Boolean(b.latest("offer")));
  assert.equal(b.latest("offer").fromPlayerId, "player-a");
  assert.equal(b.latest("offer").sdp, "cluster-offer");
});

test("Redis rate limits are shared between instances", {
  skip: !process.env.TEST_REDIS_URL
}, async t => {
  const a = await createRedisSignalingCluster(process.env.TEST_REDIS_URL);
  const b = await createRedisSignalingCluster(process.env.TEST_REDIS_URL);
  t.after(async () => { await a.close(); await b.close(); });
  const key = "cluster-rate-test:" + randomUUID();
  assert.equal(await a.consumeRateLimit(key, 1, 10_000), true);
  assert.equal(await b.consumeRateLimit(key, 1, 10_000), false);
});
