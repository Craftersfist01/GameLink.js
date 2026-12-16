import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID, generateKeyPairSync, sign as signChallenge, verify as verifySignature } from "node:crypto";
import { WebSocket } from "ws";
import { createBackendServer, createCoturnIceServers, verifyPlayerToken } from "./server.mjs";

const secret = "test-secret-with-at-least-thirty-two-bytes";
const origin = "http://localhost:3000";
const registrySecret = "replica-registry-service-secret-at-least-32-bytes";

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
}

function manifestAuthorityEnv() {
  const pair = generateKeyPairSync("ed25519");
  return {
    GAMELINK_MANIFEST_PRIVATE_KEY: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
    GAMELINK_MANIFEST_PUBLIC_KEY: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    publicKey: pair.publicKey
  };
}

function token(sub, exp = Math.floor(Date.now() / 1000) + 60) {
  const payload = Buffer.from(JSON.stringify({ sub, exp })).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

async function start(overrides = {}) {
  const app = createBackendServer({
    env: {
      GAMELINK_TOKEN_SECRET: secret,
      ALLOWED_ORIGINS: origin,
      HOST: "127.0.0.1",
      PORT: "0",
      HEARTBEAT_INTERVAL_MS: "60000",
      ...overrides
    },
    logger: { info() {}, error() {} }
  });
  const address = await app.listen();
  return { app, url: `ws://127.0.0.1:${address.port}/signaling`, httpUrl: `http://127.0.0.1:${address.port}` };
}

function createSseReader(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return async function nextEvent() {
    while (true) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block.split("\n").find(line => line.startsWith("data:"));
        if (data) return JSON.parse(data.slice(5).trim());
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("Snapshot event stream ended unexpectedly.");
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    }
  };
}

function nextMessage(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for WebSocket message.")), 1500);
    socket.once("message", data => { clearTimeout(timer); resolve(JSON.parse(data.toString())); });
    socket.once("error", error => { clearTimeout(timer); reject(error); });
  });
}

test("token verification checks signature, subject and expiry", () => {
  assert.equal(verifyPlayerToken(token("player-1"), secret).playerId, "player-1");
  assert.throws(() => verifyPlayerToken(token("player-1", 1), secret), /expired|invalid/i);
  assert.throws(() => verifyPlayerToken(token("player-1"), "wrong-secret"), /signature/i);
});

test("health endpoint reports server status", async t => {
  const { app, httpUrl } = await start();
  t.after(() => app.close());
  const response = await fetch(`${httpUrl}/health`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "ok");
});

test("metrics endpoint is disabled by default", async t => {
  const { app, httpUrl } = await start();
  t.after(() => app.close());
  const response = await fetch(`${httpUrl}/metrics`);
  assert.equal(response.status, 404);
});

test("metrics endpoint requires a long bearer token and emits Prometheus metrics", async t => {
  const metricsToken = "metrics-secret-with-at-least-thirty-two-bytes";
  const { app, httpUrl } = await start({ METRICS_ENABLED: "true", METRICS_TOKEN: metricsToken });
  t.after(() => app.close());
  const denied = await fetch(`${httpUrl}/metrics`);
  assert.equal(denied.status, 401);
  const response = await fetch(`${httpUrl}/metrics`, {
    headers: { authorization: `Bearer ${metricsToken}` }
  });
  assert.equal(response.status, 200);
  assert.ok(response.headers.get("content-type").startsWith("text/plain"));
  const body = await response.text();
  assert.match(body, /gamelink_backend_up 1/);
  assert.ok(body.includes('gamelink_http_requests_total{method="GET",route="/metrics",status="401"} 1'));
});


test("signed key manifest service requires both authority keys and PostgreSQL", () => {
  assert.throws(() => createBackendServer({
    env: { GAMELINK_TOKEN_SECRET: secret, ALLOWED_ORIGINS: origin, GAMELINK_MANIFEST_PRIVATE_KEY: "private-only" }
  }), /must be configured together/);
  const authority = manifestAuthorityEnv();
  assert.throws(() => createBackendServer({
    env: {
      GAMELINK_TOKEN_SECRET: secret,
      ALLOWED_ORIGINS: origin,
      GAMELINK_MANIFEST_PRIVATE_KEY: authority.GAMELINK_MANIFEST_PRIVATE_KEY,
      GAMELINK_MANIFEST_PUBLIC_KEY: authority.GAMELINK_MANIFEST_PUBLIC_KEY
    }
  }), /DATABASE_URL is required/);
});

test("authenticated key manifest API publishes, serves and revokes signed public keys", {
  skip: !process.env.TEST_DATABASE_URL || !process.env.TEST_REDIS_URL
}, async t => {
  const authority = manifestAuthorityEnv();
  const playerId = "manifest-" + randomUUID();
  const { app, httpUrl } = await start({
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    REDIS_URL: process.env.TEST_REDIS_URL,
    GAMELINK_MANIFEST_PRIVATE_KEY: authority.GAMELINK_MANIFEST_PRIVATE_KEY,
    GAMELINK_MANIFEST_PUBLIC_KEY: authority.GAMELINK_MANIFEST_PUBLIC_KEY
  });
  t.after(() => app.close());
  const second = await start({
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    REDIS_URL: process.env.TEST_REDIS_URL,
    GAMELINK_MANIFEST_PRIVATE_KEY: authority.GAMELINK_MANIFEST_PRIVATE_KEY,
    GAMELINK_MANIFEST_PUBLIC_KEY: authority.GAMELINK_MANIFEST_PUBLIC_KEY
  });
  t.after(() => second.app.close());
  const frameKey = generateKeyPairSync("ed25519");
  const publicKeySpki = frameKey.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const badProof = await fetch(`${httpUrl}/api/me/key-manifest`, {
    method: "POST",
    headers: { authorization: `Bearer ${token(playerId)}`, "content-type": "application/json" },
    body: JSON.stringify({ keyId: "device-key-1", publicKeySpki, proof: "invalid-proof" })
  });
  assert.equal(badProof.status, 403);
  const proof = signChallenge(
    null,
    Buffer.from("GameLink-Key-Registration\n" + playerId + "\n" + "device-key-1" + "\n" + publicKeySpki),
    frameKey.privateKey
  ).toString("base64url");
  const publish = await fetch(`${httpUrl}/api/me/key-manifest`, {
    method: "POST",
    headers: { authorization: `Bearer ${token(playerId)}`, "content-type": "application/json" },
    body: JSON.stringify({ keyId: "device-key-1", publicKeySpki, proof })
  });
  assert.equal(publish.status, 200);
  const envelope = await publish.json();
  assert.equal(envelope.manifest.playerId, playerId);
  assert.equal(envelope.manifest.sequence, 1);
  assert.equal(envelope.manifest.keys.length, 1);
  assert.equal(verifySignature(
    null, Buffer.from(canonical(envelope.manifest)), authority.publicKey, Buffer.from(envelope.signature, "base64url")
  ), true);

  const read = await fetch(`${second.httpUrl}/api/players/${playerId}/key-manifest`, {
    headers: { authorization: `Bearer ${token("another-player")}` }
  });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), envelope);

  const controller = new AbortController();
  const events = await fetch(`${second.httpUrl}/api/players/${playerId}/key-manifest/events`, {
    headers: { authorization: `Bearer ${token("watcher")}`, accept: "text/event-stream" },
    signal: controller.signal
  });
  assert.equal(events.status, 200);
  assert.match(events.headers.get("content-type"), /text\/event-stream/);
  const nextManifestEvent = createSseReader(events.body);
  const initialManifestEvent = await nextManifestEvent();
  assert.equal(initialManifestEvent.manifest.sequence, 1);

  const secondFrameKey = generateKeyPairSync("ed25519");
  const secondPublicKeySpki = secondFrameKey.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const secondProof = signChallenge(
    null,
    Buffer.from("GameLink-Key-Registration\n" + playerId + "\n" + "device-key-2" + "\n" + secondPublicKeySpki),
    secondFrameKey.privateKey
  ).toString("base64url");
  const publishSecond = await fetch(`${httpUrl}/api/me/key-manifest`, {
    method: "POST",
    headers: { authorization: `Bearer ${token(playerId)}`, "content-type": "application/json" },
    body: JSON.stringify({ keyId: "device-key-2", publicKeySpki: secondPublicKeySpki, proof: secondProof })
  });
  assert.equal(publishSecond.status, 200);
  const rotatedManifestEvent = await nextManifestEvent();
  assert.equal(rotatedManifestEvent.manifest.sequence, 2);
  assert.equal(rotatedManifestEvent.manifest.keys.length, 2);

  const stolen = await fetch(`${httpUrl}/api/me/key-manifest/device-key-1`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token("another-player")}` }
  });
  assert.equal(stolen.status, 409);
  const stolenBody = await stolen.json();
  assert.match(stolenBody.error, /not active/i);

  const revoke = await fetch(`${httpUrl}/api/me/key-manifest/device-key-1`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token(playerId)}` }
  });
  assert.equal(revoke.status, 200);
  const revokedEnvelope = await revoke.json();
  const revokedManifestEvent = await nextManifestEvent();
  assert.equal(revokedManifestEvent.manifest.sequence, 3);
  assert.deepEqual(revokedManifestEvent.manifest.revokedKeyIds, ["device-key-1"]);
  controller.abort();
  assert.equal(revokedEnvelope.manifest.sequence, 3);
  assert.deepEqual(revokedEnvelope.manifest.keys.map(entry => entry.keyId), ["device-key-2"]);
  assert.deepEqual(revokedEnvelope.manifest.revokedKeyIds, ["device-key-1"]);
  assert.equal(verifySignature(
    null, Buffer.from(canonical(revokedEnvelope.manifest)), authority.publicKey, Buffer.from(revokedEnvelope.signature, "base64url")
  ), true);
});

test("metrics configuration requires a strong bearer token", () => {
  assert.throws(() => createBackendServer({
    env: { GAMELINK_TOKEN_SECRET: secret, ALLOWED_ORIGINS: origin, METRICS_ENABLED: "true" }
  }), /METRICS_TOKEN/);
});

test("signaling join uses the authenticated subject, not a client playerId", async t => {
  const { app, url } = await start();
  t.after(() => app.close());
  const socket = new WebSocket(url, { origin });
  t.after(() => socket.close());
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const joined = nextMessage(socket);
  socket.send(JSON.stringify({
    protocol: "gamelink-signaling",
    version: 1,
    type: "join",
    gameId: "test-game",
    roomId: "test-room",
    token: token("verified-player"),
    playerId: "forged-player"
  }));
  const message = await joined;
  assert.equal(message.type, "joined");
  assert.equal(message.playerId, "verified-player");
});



test("invite-only rooms require the matching unexpired room secret", async t => {
  const { app, url } = await start();
  t.after(() => app.close());
  const expiresAt = Date.now() + 60_000;
  const secret = "a".repeat(64);
  const host = new WebSocket(url, { origin });
  t.after(() => host.close());
  await new Promise((resolve, reject) => { host.once("open", resolve); host.once("error", reject); });
  const hostJoined = nextMessage(host);
  host.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId: "invite-game", roomId: "invite-room", token: token("invite-host"),
    inviteOnly: true, roomSecret: secret, inviteExpiresAt: expiresAt, inviteId: "1".repeat(32)
  }));
  assert.equal((await hostJoined).type, "joined");

  const wrongGuest = new WebSocket(url, { origin });
  t.after(() => wrongGuest.close());
  await new Promise((resolve, reject) => { wrongGuest.once("open", resolve); wrongGuest.once("error", reject); });
  const wrongResponse = nextMessage(wrongGuest);
  wrongGuest.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId: "invite-game", roomId: "invite-room", token: token("wrong-invite-guest"),
    inviteOnly: true, roomSecret: "b".repeat(64), inviteExpiresAt: expiresAt, inviteId: "1".repeat(32)
  }));
  const rejected = await wrongResponse;
  assert.equal(rejected.type, "error");
  assert.match(rejected.error, /invalid|expired|revoked/);

  const changedExpiryGuest = new WebSocket(url, { origin });
  t.after(() => changedExpiryGuest.close());
  await new Promise((resolve, reject) => { changedExpiryGuest.once("open", resolve); changedExpiryGuest.once("error", reject); });
  const changedExpiryResponse = nextMessage(changedExpiryGuest);
  changedExpiryGuest.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId: "invite-game", roomId: "invite-room", token: token("changed-expiry-guest"),
    inviteOnly: true, roomSecret: secret, inviteExpiresAt: expiresAt + 1_000, inviteId: "1".repeat(32)
  }));
  const changedExpiry = await changedExpiryResponse;
  assert.equal(changedExpiry.type, "error");
  assert.match(changedExpiry.error, /invalid|expired|revoked/);

  const guest = new WebSocket(url, { origin });
  t.after(() => guest.close());
  await new Promise((resolve, reject) => { guest.once("open", resolve); guest.once("error", reject); });
  const joined = nextMessage(guest);
  guest.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId: "invite-game", roomId: "invite-room", token: token("valid-invite-guest"),
    inviteOnly: true, roomSecret: secret, inviteExpiresAt: expiresAt, inviteId: "1".repeat(32)
  }));
  assert.equal((await joined).type, "joined");
});

test("invite-only rooms reject public discovery and expired invite credentials", async t => {
  const { app, url } = await start();
  t.after(() => app.close());
  const socket = new WebSocket(url, { origin });
  t.after(() => socket.close());
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const response = nextMessage(socket);
  socket.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId: "invite-game", roomId: "invalid-invite-room", token: token("expired-invite-host"),
    inviteOnly: true, discoverable: true, roomSecret: "c".repeat(64),
    inviteExpiresAt: Date.now() + 60_000, inviteId: "2".repeat(32)
  }));
  const message = await response;
  assert.equal(message.type, "error");
  assert.match(message.error, /cannot be publicly discoverable/);
});

test("signaling hub rejects an already expired room invite before creating a room", async t => {
  const { app, url } = await start();
  t.after(() => app.close());
  const socket = new WebSocket(url, { origin });
  t.after(() => socket.close());
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const response = nextMessage(socket);
  socket.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId: "expired-invite-game", roomId: "expired-invite-room",
    token: token("expired-invite-player"), inviteOnly: true,
    roomSecret: "9".repeat(64), inviteExpiresAt: Date.now() - 1
  }));
  const message = await response;
  assert.equal(message.type, "error");
  assert.match(message.error, /expire/);
});

test("Redis invite-only admission verifies the room secret across backend instances", {
  skip: !process.env.TEST_REDIS_URL
}, async t => {
  const gameId = "redis-invite-" + randomUUID();
  const roomId = randomUUID();
  const expiresAt = Date.now() + 60_000;
  const secret = "d".repeat(64);
  const first = await start({ REDIS_URL: process.env.TEST_REDIS_URL });
  const second = await start({ REDIS_URL: process.env.TEST_REDIS_URL });
  t.after(async () => { await first.app.close(); await second.app.close(); });
  const host = new WebSocket(first.url, { origin });
  t.after(() => host.close());
  await new Promise((resolve, reject) => { host.once("open", resolve); host.once("error", reject); });
  const hostJoined = nextMessage(host);
  host.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId, roomId, token: token("redis-invite-host"),
    inviteOnly: true, roomSecret: secret, inviteExpiresAt: expiresAt, inviteId: "3".repeat(32)
  }));
  assert.equal((await hostJoined).type, "joined");

  const wrongGuest = new WebSocket(second.url, { origin });
  t.after(() => wrongGuest.close());
  await new Promise((resolve, reject) => { wrongGuest.once("open", resolve); wrongGuest.once("error", reject); });
  const wrongResponse = nextMessage(wrongGuest);
  wrongGuest.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId, roomId, token: token("redis-wrong-invite"),
    inviteOnly: true, roomSecret: "e".repeat(64), inviteExpiresAt: expiresAt, inviteId: "3".repeat(32)
  }));
  assert.match((await wrongResponse).error, /invalid or expired/);

  const guest = new WebSocket(second.url, { origin });
  t.after(() => guest.close());
  await new Promise((resolve, reject) => { guest.once("open", resolve); guest.once("error", reject); });
  const joined = nextMessage(guest);
  guest.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId, roomId, token: token("redis-valid-invite"),
    inviteOnly: true, roomSecret: secret, inviteExpiresAt: expiresAt, inviteId: "3".repeat(32)
  }));
  assert.equal((await joined).type, "joined");
});

test("authenticated room discovery lists only explicitly public live rooms", async t => {
  const { app, url, httpUrl } = await start();
  t.after(() => app.close());
  const host = new WebSocket(url, { origin });
  t.after(() => host.close());
  await new Promise((resolve, reject) => { host.once("open", resolve); host.once("error", reject); });
  const hostJoined = nextMessage(host);
  host.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId: "discovery-game", roomId: "public-room", token: token("discovery-host"),
    discoverable: true, roomName: "Public Match"
  }));
  assert.equal((await hostJoined).type, "joined");

  const endpoint = httpUrl + "/api/games/discovery-game/rooms";
  const unauthorized = await fetch(endpoint);
  assert.equal(unauthorized.status, 401);
  const auth = { authorization: "Bearer " + token("browser-player") };
  const initial = await fetch(endpoint, { headers: auth });
  assert.equal(initial.status, 200);
  assert.deepEqual((await initial.json()).rooms, [{
    gameId: "discovery-game", roomId: "public-room",
    playerCount: 1, maxPlayers: 8, name: "Public Match"
  }]);

  const privateSocket = new WebSocket(url, { origin });
  t.after(() => privateSocket.close());
  await new Promise((resolve, reject) => { privateSocket.once("open", resolve); privateSocket.once("error", reject); });
  const privateJoined = nextMessage(privateSocket);
  privateSocket.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId: "discovery-game", roomId: "private-room", token: token("private-host")
  }));
  assert.equal((await privateJoined).type, "joined");
  const afterPrivate = await fetch(endpoint, { headers: auth });
  assert.equal((await afterPrivate.json()).rooms.length, 1);

  const guest = new WebSocket(url, { origin });
  t.after(() => guest.close());
  await new Promise((resolve, reject) => { guest.once("open", resolve); guest.once("error", reject); });
  const guestJoined = nextMessage(guest);
  guest.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId: "discovery-game", roomId: "public-room", token: token("discovery-guest")
  }));
  assert.equal((await guestJoined).type, "joined");
  const updated = await fetch(endpoint + "?limit=10", { headers: auth });
  assert.equal((await updated.json()).rooms[0].playerCount, 2);

  const badLimit = await fetch(endpoint + "?limit=51", { headers: auth });
  assert.equal(badLimit.status, 400);
});


test("Redis room discovery is shared across backend instances", {
  skip: !process.env.TEST_REDIS_URL
}, async t => {
  const gameId = "redis-discovery-" + randomUUID();
  const roomId = randomUUID();
  const first = await start({ REDIS_URL: process.env.TEST_REDIS_URL });
  const second = await start({ REDIS_URL: process.env.TEST_REDIS_URL });
  t.after(async () => { await first.app.close(); await second.app.close(); });
  const host = new WebSocket(first.url, { origin });
  t.after(() => host.close());
  await new Promise((resolve, reject) => { host.once("open", resolve); host.once("error", reject); });
  const joined = nextMessage(host);
  host.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId, roomId, token: token("redis-discovery-host"),
    discoverable: true, roomName: "Cluster Match"
  }));
  assert.equal((await joined).type, "joined");
  const response = await fetch(second.httpUrl + "/api/games/" + gameId + "/rooms", {
    headers: { authorization: "Bearer " + token("redis-discovery-browser") }
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).rooms, [{
    gameId, roomId, playerCount: 1, maxPlayers: 8, name: "Cluster Match"
  }]);
});

test("signaling join validates discovery metadata", async t => {
  const { app, url } = await start();
  t.after(() => app.close());
  const socket = new WebSocket(url, { origin });
  t.after(() => socket.close());
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const response = nextMessage(socket);
  socket.send(JSON.stringify({
    protocol: "gamelink-signaling", version: 1, type: "join",
    gameId: "discovery-game", roomId: "bad-room", token: token("bad-metadata"),
    discoverable: "yes"
  }));
  const message = await response;
  assert.equal(message.type, "error");
  assert.match(message.error, /discoverable/);
});

test("WebSocket upgrade rejects an unlisted origin", async t => {
  const { app, url } = await start();
  t.after(() => app.close());
  const socket = new WebSocket(url, { origin: "https://evil.example" });
  const error = await new Promise(resolve => socket.once("error", resolve));
  assert.ok(error);
});


test("coturn credentials follow the REST HMAC-SHA1 format and expire", () => {
  const turnSecret = "coturn-shared-secret-with-32-bytes-minimum";
  const [server] = createCoturnIceServers({
    urls: ["turn:turn.example.test:3478", "turns:turn.example.test:5349"],
    secret: turnSecret,
    ttlSeconds: 300
  }, "player-7", 1000);
  assert.equal(server.username, "1300:player-7");
  assert.equal(server.credential, createHmac("sha1", turnSecret).update(server.username).digest("base64"));
  assert.deepEqual(server.urls, ["turn:turn.example.test:3478", "turns:turn.example.test:5349"]);
});

test("authoritative HTTP API persists actions and deduplicates operation IDs", {
  skip: !process.env.TEST_DATABASE_URL
}, async t => {
  const { app, httpUrl } = await start({ DATABASE_URL: process.env.TEST_DATABASE_URL });
  t.after(() => app.close());
  const gameId = "api-test";
  const roomId = randomUUID();
  const auth = { authorization: `Bearer ${token("verified-player")}` };
  const snapshotResponse = await fetch(`${httpUrl}/api/games/${gameId}/rooms/${roomId}/snapshot`, { headers: auth });
  assert.equal(snapshotResponse.status, 200);
  assert.equal((await snapshotResponse.json()).state.score, 0);

  const operation = {
    operationId: "score-once",
    expectedVersion: 0,
    action: { type: "add-score", amount: 5 }
  };
  const applied = await fetch(`${httpUrl}/api/games/${gameId}/rooms/${roomId}/operations`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(operation)
  });
  assert.equal(applied.status, 200);
  assert.equal((await applied.json()).snapshot.state.score, 5);

  const replay = await fetch(`${httpUrl}/api/games/${gameId}/rooms/${roomId}/operations`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ ...operation, action: { type: "add-score", amount: 90 } })
  });
  assert.equal(replay.status, 200);
  const replayBody = await replay.json();
  assert.equal(replayBody.duplicate, true);
  assert.equal(replayBody.snapshot.state.score, 5);

  const conflict = await fetch(`${httpUrl}/api/games/${gameId}/rooms/${roomId}/operations`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ operationId: "stale-version", expectedVersion: 0, action: { type: "add-score", amount: 1 } })
  });
  assert.equal(conflict.status, 409);

  const controller = new AbortController();
  const events = await fetch(`${httpUrl}/api/games/${gameId}/rooms/${roomId}/events`, {
    headers: { ...auth, accept: "text/event-stream" }, signal: controller.signal
  });
  assert.equal(events.status, 200);
  assert.match(events.headers.get("content-type"), /text\/event-stream/);
  const nextEvent = createSseReader(events.body);
  const initialEvent = await nextEvent();
  assert.equal(initialEvent.version, 1);

  const liveUpdate = await fetch(`${httpUrl}/api/games/${gameId}/rooms/${roomId}/operations`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ operationId: "live-update", expectedVersion: 1, action: { type: "add-score", amount: 2 } })
  });
  assert.equal(liveUpdate.status, 200);
  const pushedEvent = await nextEvent();
  assert.equal(pushedEvent.version, 2);
  assert.equal(pushedEvent.state.score, 7);
  controller.abort();

  const finalSnapshot = await fetch(`${httpUrl}/api/games/${gameId}/rooms/${roomId}/snapshot`, { headers: auth });
  assert.equal((await finalSnapshot.json()).state.score, 7);
});


test("replica stability API binds leases to the authenticated player and persists watermarks", {
  skip: !process.env.TEST_DATABASE_URL
}, async t => {
  const gameId = "replica-api-test";
  const roomId = randomUUID();
  const { app, httpUrl, url } = await start({ DATABASE_URL: process.env.TEST_DATABASE_URL, REDIS_URL: process.env.TEST_REDIS_URL, REPLICA_REGISTRY_SECRET: registrySecret });
  t.after(() => app.close());
  const observer = await start({ DATABASE_URL: process.env.TEST_DATABASE_URL, REDIS_URL: process.env.TEST_REDIS_URL, REPLICA_REGISTRY_SECRET: registrySecret });
  t.after(() => observer.app.close());
  const socket = new WebSocket(url, { origin });
  t.after(() => socket.close());
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const joined = nextMessage(socket);
  socket.send(JSON.stringify({ protocol: "gamelink-signaling", version: 1, type: "join", gameId, roomId, token: token("replica-owner") }));
  await joined;
  const base = `${httpUrl}/api/games/${gameId}/rooms/${roomId}/replicas`;
  const registryUrl = process.env.TEST_REDIS_URL ? observer.httpUrl : httpUrl;
  const auth = playerId => ({ authorization: `Bearer ${token(playerId)}`, "x-gamelink-replica-registry-key": registrySecret, "content-type": "application/json" });
  const playerAuth = playerId => ({ authorization: `Bearer ${token(playerId)}`, "content-type": "application/json" });
  const register = await fetch(`${registryUrl}/api/games/${gameId}/rooms/${roomId}/replicas/register`, {
    method: "POST",
    headers: playerAuth("replica-owner"),
    body: JSON.stringify({ replicaId: "device-a" })
  });
  assert.equal(register.status, 201);
  const registration = await register.json();
  const noServiceKey = await fetch(`${base}/register`, {
    method: "POST",
    headers: playerAuth("not-joined"),
    body: JSON.stringify({ replicaId: "no-service-key" })
  });
  assert.equal(noServiceKey.status, 403);

  assert.equal(registration.requiresSnapshot, true);
  assert.equal(registration.replicaId, "device-a");
  assert.equal(registration.sessionId.length, 43);

  const stolenSession = await fetch(`${base}/heartbeat`, {
    method: "POST",
    headers: auth("different-player"),
    body: JSON.stringify({ replicaId: "device-a", sessionId: registration.sessionId })
  });
  assert.equal(stolenSession.status, 403);

  const heartbeat = await fetch(`${base}/heartbeat`, {
    method: "POST",
    headers: playerAuth("replica-owner"),
    body: JSON.stringify({ replicaId: "device-a", sessionId: registration.sessionId })
  });
  assert.equal(heartbeat.status, 200);

  const synchronized = await fetch(`${base}/synchronized`, {
    method: "POST",
    headers: auth("replica-owner"),
    body: JSON.stringify({
      replicaId: "device-a",
      sessionId: registration.sessionId,
      acknowledged: { "actor-a": 4 }
    })
  });
  assert.equal(synchronized.status, 200);

  const stable = await fetch(`${base}/stable-vector`, {
    headers: { authorization: `Bearer ${token("replica-owner")}`, "x-gamelink-replica-registry-key": registrySecret }
  });
  assert.equal(stable.status, 200);
  assert.deepEqual((await stable.json()).stableVector, { "actor-a": 4 });

  const staleAck = await fetch(`${base}/acknowledge`, {
    method: "POST",
    headers: auth("replica-owner"),
    body: JSON.stringify({
      replicaId: "device-a",
      sessionId: registration.sessionId,
      acknowledged: { "actor-a": 2 }
    })
  });
  assert.equal(staleAck.status, 200);
  const afterStaleAck = await fetch(`${base}/stable-vector`, {
    headers: { authorization: `Bearer ${token("replica-owner")}`, "x-gamelink-replica-registry-key": registrySecret }
  });
  assert.deepEqual((await afterStaleAck.json()).stableVector, { "actor-a": 4 });

  const leave = await fetch(`${base}/unregister`, {
    method: "POST",
    headers: playerAuth("replica-owner"),
    body: JSON.stringify({ replicaId: "device-a", sessionId: registration.sessionId })
  });
  assert.equal(leave.status, 200);
  assert.deepEqual(await leave.json(), { accepted: true, removed: true });
  const afterLeave = await fetch(`${base}/stable-vector`, {
    headers: { authorization: `Bearer ${token("replica-owner")}`, "x-gamelink-replica-registry-key": registrySecret }
  });
  assert.deepEqual((await afterLeave.json()).stableVector, {});

  const autoRegistrationResponse = await fetch(`${base}/register`, {
    method: "POST",
    headers: playerAuth("replica-owner"),
    body: JSON.stringify({ replicaId: "auto-leave-device" })
  });
  assert.equal(autoRegistrationResponse.status, 201);
  const autoRegistration = await autoRegistrationResponse.json();
  const autoSynchronized = await fetch(`${base}/synchronized`, {
    method: "POST",
    headers: auth("replica-owner"),
    body: JSON.stringify({ replicaId: "auto-leave-device", sessionId: autoRegistration.sessionId, acknowledged: { "actor-b": 9 } })
  });
  assert.equal(autoSynchronized.status, 200);
  const beforeSocketLeave = await fetch(`${observer.httpUrl}/api/games/${gameId}/rooms/${roomId}/replicas/stable-vector`, {
    headers: { authorization: `Bearer ${token("replica-owner")}`, "x-gamelink-replica-registry-key": registrySecret }
  });
  assert.deepEqual((await beforeSocketLeave.json()).stableVector, { "actor-b": 9 });
  const socketClosed = new Promise(resolve => socket.once("close", resolve));
  socket.close();
  await socketClosed;
  let cleaned = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const response = await fetch(`${observer.httpUrl}/api/games/${gameId}/rooms/${roomId}/replicas/stable-vector`, {
      headers: { authorization: `Bearer ${token("replica-owner")}`, "x-gamelink-replica-registry-key": registrySecret }
    });
    if (Object.keys((await response.json()).stableVector).length === 0) { cleaned = true; break; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(cleaned, true, "signaling leave must remove the player's replica leases");

  const otherSocket = new WebSocket(url, { origin });
  t.after(() => otherSocket.close());
  await new Promise((resolve, reject) => { otherSocket.once("open", resolve); otherSocket.once("error", reject); });
  const otherJoined = nextMessage(otherSocket);
  otherSocket.send(JSON.stringify({ protocol: "gamelink-signaling", version: 1, type: "join", gameId, roomId, token: token("different-player") }));
  await otherJoined;
  const otherOwner = await fetch(`${registryUrl}/api/games/${gameId}/rooms/${roomId}/replicas/register`, {
    method: "POST",
    headers: playerAuth("different-player"),
    body: JSON.stringify({ replicaId: "device-a" })
  });
  assert.equal(otherOwner.status, 201);
  const otherRegistration = await otherOwner.json();
  const otherLeave = await fetch(`${base}/unregister`, {
    method: "POST",
    headers: playerAuth("different-player"),
    body: JSON.stringify({ replicaId: "device-a", sessionId: otherRegistration.sessionId })
  });
  assert.equal(otherLeave.status, 200);
});
 
test("PostgreSQL advisory locks serialize operations across backend instances", {
  skip: !process.env.TEST_DATABASE_URL
}, async t => {
  const first = await start({ DATABASE_URL: process.env.TEST_DATABASE_URL });
  const second = await start({ DATABASE_URL: process.env.TEST_DATABASE_URL });
  t.after(async () => { await first.app.close(); await second.app.close(); });
  const gameId = "multi-instance-api-test";
  const roomId = randomUUID();
  const url = `${first.httpUrl}/api/games/${gameId}/rooms/${roomId}/operations`;
  const auth = { authorization: `Bearer ${token("verified-player")}`, "content-type": "application/json" };
  const operations = await Promise.all(Array.from({ length: 24 }, (_, index) => {
    const targetUrl = index % 2 === 0 ? url : second.httpUrl + "/api/games/" + gameId + "/rooms/" + roomId + "/operations";
    return fetch(targetUrl, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ operationId: "concurrent-" + index, action: { type: "add-score", amount: 1 } })
    });
  }));
  assert.ok(operations.every(response => response.status === 200));
  const snapshot = await fetch(`${first.httpUrl}/api/games/${gameId}/rooms/${roomId}/snapshot`, {
    headers: { authorization: auth.authorization }
  });
  const value = await snapshot.json();
  assert.equal(value.version, 24);
  assert.equal(value.state.score, 24);
});
