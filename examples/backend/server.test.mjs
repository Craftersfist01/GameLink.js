import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { WebSocket } from "ws";
import { createBackendServer, verifyPlayerToken } from "./server.mjs";

const secret = "test-secret-with-at-least-thirty-two-bytes";
const origin = "http://localhost:3000";

function token(sub, exp = Math.floor(Date.now() / 1000) + 60) {
  const payload = Buffer.from(JSON.stringify({ sub, exp })).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

async function start() {
  const app = createBackendServer({
    env: {
      GAMELINK_TOKEN_SECRET: secret,
      ALLOWED_ORIGINS: origin,
      HOST: "127.0.0.1",
      PORT: "0",
      HEARTBEAT_INTERVAL_MS: "60000"
    },
    logger: { info() {}, error() {} }
  });
  const address = await app.listen();
  return { app, url: `ws://127.0.0.1:${address.port}/signaling`, httpUrl: `http://127.0.0.1:${address.port}` };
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

test("WebSocket upgrade rejects an unlisted origin", async t => {
  const { app, url } = await start();
  t.after(() => app.close());
  const socket = new WebSocket(url, { origin: "https://evil.example" });
  const error = await new Promise(resolve => socket.once("error", resolve));
  assert.ok(error);
});
