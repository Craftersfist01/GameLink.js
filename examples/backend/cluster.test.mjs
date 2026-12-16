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
    if (await predicate()) return;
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


test("Redis cluster atomically consumes one-time room invites across instances", {
  skip: !process.env.TEST_REDIS_URL
}, async t => {
  const suffix = randomUUID();
  const clusters = await Promise.all([0, 1, 2].map(() => createRedisSignalingCluster(process.env.TEST_REDIS_URL)));
  const hubs = clusters.map(cluster => new SignalingHub({ authenticate: token => ({ playerId: token }), cluster }));
  t.after(async () => { await Promise.all(hubs.map(hub => hub.close())); });

  const expiry = Date.now() + 60_000;
  const inviteId = randomUUID().replace(/-/g, "").slice(0, 32);
  const secret = randomUUID().replace(/-/g, "").padEnd(64, "a").slice(0, 64);
  const host = new FakeSocket();
  const guest = new FakeSocket();
  const secondGuest = new FakeSocket();
  hubs[0].attach(host); hubs[1].attach(guest); hubs[2].attach(secondGuest);
  const invite = { inviteOnly: true, roomSecret: secret, inviteExpiresAt: expiry, inviteId, inviteOneTime: true };
  host.receive(frame("join", { gameId: "invite-cluster-test", roomId: suffix, token: "host", ...invite }));
  await waitFor(() => Boolean(host.latest("joined")));
  guest.receive(frame("join", { gameId: "invite-cluster-test", roomId: suffix, token: "guest", ...invite }));
  await waitFor(() => Boolean(guest.latest("joined")));
  host.close();
  guest.close();
  const context = { gameId: "invite-cluster-test", roomId: suffix };
  await waitFor(async () => !(await clusters[0].isMember(context, "host"))
    && !(await clusters[1].isMember(context, "guest")));
  const hostReconnect = new FakeSocket();
  hubs[0].attach(hostReconnect);
  hostReconnect.receive(frame("join", { gameId: "invite-cluster-test", roomId: suffix, token: "host", ...invite }));
  await waitFor(() => Boolean(hostReconnect.latest("joined")));
  secondGuest.receive(frame("join", { gameId: "invite-cluster-test", roomId: suffix, token: "second", ...invite }));
  await waitFor(() => Boolean(secondGuest.latest("error")));
  assert.match(secondGuest.latest("error").error, /already been used|invalid|revoked/i);
});

test("Redis cluster host can revoke and rotate invites from another signaling instance", {
  skip: !process.env.TEST_REDIS_URL
}, async t => {
  const suffix = randomUUID();
  const clusterA = await createRedisSignalingCluster(process.env.TEST_REDIS_URL);
  const clusterB = await createRedisSignalingCluster(process.env.TEST_REDIS_URL);
  const hubA = new SignalingHub({ authenticate: token => ({ playerId: token }), cluster: clusterA });
  const hubB = new SignalingHub({ authenticate: token => ({ playerId: token }), cluster: clusterB });
  t.after(async () => { await hubA.close(); await hubB.close(); });

  const expiry = Date.now() + 60_000;
  const oldId = randomUUID().replace(/-/g, "").slice(0, 32);
  const newId = randomUUID().replace(/-/g, "").slice(0, 32);
  const oldSecret = randomUUID().replace(/-/g, "").padEnd(64, "a").slice(0, 64);
  const newSecret = randomUUID().replace(/-/g, "").padEnd(64, "b").slice(0, 64);
  const host = new FakeSocket();
  const oldGuest = new FakeSocket();
  const newGuest = new FakeSocket();
  hubA.attach(host); hubB.attach(oldGuest); hubB.attach(newGuest);
  host.receive(frame("join", { gameId: "invite-rotate-test", roomId: suffix, token: "host",
    inviteOnly: true, roomSecret: oldSecret, inviteExpiresAt: expiry, inviteId: oldId }));
  await waitFor(() => Boolean(host.latest("joined")));
  host.receive(frame("invite-revoke", { inviteId: oldId }));
  await waitFor(() => Boolean(host.latest("invite-revoked")));
  host.close();
  await waitFor(async () => !(await clusterA.isMember({ gameId: "invite-rotate-test", roomId: suffix }, "host")));
  oldGuest.receive(frame("join", { gameId: "invite-rotate-test", roomId: suffix, token: "old-guest",
    inviteOnly: true, roomSecret: oldSecret, inviteExpiresAt: expiry, inviteId: oldId }));
  await waitFor(() => Boolean(oldGuest.latest("error")));
  const hostReconnect = new FakeSocket();
  hubA.attach(hostReconnect);
  hostReconnect.receive(frame("join", { gameId: "invite-rotate-test", roomId: suffix, token: "host",
    inviteOnly: true, roomSecret: oldSecret, inviteExpiresAt: expiry, inviteId: oldId }));
  await waitFor(() => Boolean(hostReconnect.latest("joined")));
  hostReconnect.receive(frame("invite-rotate", { secret: newSecret, inviteId: newId, inviteExpiresAt: expiry, inviteOneTime: false }));
  await waitFor(() => Boolean(hostReconnect.latest("invite-rotated")));
  newGuest.receive(frame("join", { gameId: "invite-rotate-test", roomId: suffix, token: "new-guest",
    inviteOnly: true, roomSecret: newSecret, inviteExpiresAt: expiry, inviteId: newId, inviteOneTime: false }));
  await waitFor(() => Boolean(newGuest.latest("joined")));
});
