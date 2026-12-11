import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import "dotenv/config";
import { SignalingHub } from "../../dist/gamelink.js";
import { WebSocketServer, WebSocket } from "ws";

function positiveInteger(value, fallback, name) {
  const parsed = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new TypeError(`${name} must be a positive safe integer.`);
  }
  return parsed;
}

function readConfig(env) {
  const secret = env.GAMELINK_TOKEN_SECRET ?? "";
  if (Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("GAMELINK_TOKEN_SECRET must contain at least 32 bytes.");
  }
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? "")
    .split(",").map(value => value.trim()).filter(Boolean);
  if (allowedOrigins.length === 0) {
    throw new Error("Set ALLOWED_ORIGINS to a comma-separated origin allowlist.");
  }
  for (const origin of allowedOrigins) {
    let parsed;
    try { parsed = new URL(origin); } catch { throw new Error(`Invalid allowed origin: ${origin}`); }
    if (parsed.origin !== origin || !["http:", "https:"].includes(parsed.protocol)) {
      throw new Error(`Allowed origins must be exact HTTP(S) origins: ${origin}`);
    }
  }
  const port = env.PORT === undefined || env.PORT === "" ? 8787 : Number(env.PORT);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new TypeError("PORT must be an integer from 0 to 65535.");
  return {
    secret,
    allowedOrigins: new Set(allowedOrigins),
    host: env.HOST || "127.0.0.1",
    port,
    maxConnections: positiveInteger(env.MAX_CONNECTIONS, 1000, "MAX_CONNECTIONS"),
    maxConnectionsPerIp: positiveInteger(env.MAX_CONNECTIONS_PER_IP, 20, "MAX_CONNECTIONS_PER_IP"),
    maxMessageBytes: positiveInteger(env.MAX_MESSAGE_BYTES, 64 * 1024, "MAX_MESSAGE_BYTES"),
    maxRooms: positiveInteger(env.MAX_ROOMS, 1000, "MAX_ROOMS"),
    maxPlayersPerRoom: positiveInteger(env.MAX_PLAYERS_PER_ROOM, 8, "MAX_PLAYERS_PER_ROOM"),
    messageRateLimit: positiveInteger(env.MESSAGE_RATE_LIMIT, 40, "MESSAGE_RATE_LIMIT"),
    messageRateWindowMs: positiveInteger(env.MESSAGE_RATE_WINDOW_MS, 10_000, "MESSAGE_RATE_WINDOW_MS"),
    heartbeatIntervalMs: positiveInteger(env.HEARTBEAT_INTERVAL_MS, 30_000, "HEARTBEAT_INTERVAL_MS")
  };
}

/**
 * Verify a compact GameLink HMAC token:
 * base64url(JSON { sub, exp, nbf? }).base64url(HMAC-SHA256(encodedPayload)).
 * In production, issue tokens only after authenticating the player in your app.
 */
export function verifyPlayerToken(token, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string" || token.length > 4096) throw new Error("Invalid token.");
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error("Invalid token.");
  const [encodedPayload, encodedSignature] = parts;
  const expected = createHmac("sha256", secret).update(encodedPayload).digest();
  let actual;
  try { actual = Buffer.from(encodedSignature, "base64url"); } catch { throw new Error("Invalid token."); }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error("Invalid token signature.");
  }
  let claims;
  try { claims = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")); }
  catch { throw new Error("Invalid token payload."); }
  if (!claims || typeof claims !== "object" || Array.isArray(claims)
    || typeof claims.sub !== "string" || claims.sub.trim().length === 0 || claims.sub.length > 128
    || !Number.isSafeInteger(claims.exp) || claims.exp <= nowSeconds
    || (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > nowSeconds))) {
    throw new Error("Token claims are invalid or expired.");
  }
  return { playerId: claims.sub };
}

function createSocketAdapter(socket) {
  return {
    send(data) {
      if (socket.readyState !== WebSocket.OPEN) throw new Error("WebSocket is not open.");
      socket.send(data);
    },
    close(code, reason) {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close(code, reason);
      }
    },
    onMessage(listener) {
      const handler = (data, isBinary) => {
        if (isBinary) {
          socket.close(1003, "Only text signaling frames are supported.");
          return;
        }
        listener(data.toString("utf8"));
      };
      socket.on("message", handler);
      return () => socket.off("message", handler);
    },
    onClose(listener) {
      socket.on("close", listener);
      return () => socket.off("close", listener);
    }
  };
}

export function createBackendServer({ env = process.env, logger = console } = {}) {
  const config = readConfig(env);
  const socketsPerIp = new Map();
  const sockets = new Set();

  const hub = new SignalingHub({
    authenticate: token => verifyPlayerToken(token, config.secret),
    maxMessageBytes: config.maxMessageBytes,
    maxRooms: config.maxRooms,
    maxPlayersPerRoom: config.maxPlayersPerRoom
  });

  hub.on("error", event => logger.error?.("[GameLink signaling]", event.error));
  hub.on("join", context => logger.info?.("[GameLink join]", context.gameId, context.roomId, context.playerId));
  hub.on("leave", context => logger.info?.("[GameLink leave]", context.gameId, context.roomId, context.playerId));

  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      const body = JSON.stringify({
        status: "ok",
        signaling: { rooms: hub.roomCount, clients: hub.clientCount }
      });
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        "cache-control": "no-store"
      });
      response.end(body);
      return;
    }
    response.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "Not found" }));
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.maxMessageBytes,
    perMessageDeflate: false
  });

  server.on("upgrade", (request, socket, head) => {
    const origin = request.headers.origin;
    const ip = request.socket.remoteAddress ?? "unknown";
    const ipCount = socketsPerIp.get(ip) ?? 0;
    const reject = (status, message) => {
      socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    if (request.url !== "/signaling") return reject(404, "Not Found");
    if (typeof origin !== "string" || !config.allowedOrigins.has(origin)) return reject(403, "Forbidden");
    if (sockets.size >= config.maxConnections || ipCount >= config.maxConnectionsPerIp) {
      return reject(429, "Too Many Requests");
    }

    wss.handleUpgrade(request, socket, head, ws => {
      sockets.add(ws);
      socketsPerIp.set(ip, ipCount + 1);
      ws.__gamelinkAlive = true;
      let windowStartedAt = Date.now();
      let messagesInWindow = 0;
      ws.on("pong", () => { ws.__gamelinkAlive = true; });
      ws.on("message", () => {
        const now = Date.now();
        if (now - windowStartedAt >= config.messageRateWindowMs) {
          windowStartedAt = now;
          messagesInWindow = 0;
        }
        messagesInWindow += 1;
        if (messagesInWindow > config.messageRateLimit) {
          ws.close(1008, "Message rate limit exceeded.");
        }
      });
      ws.on("close", () => {
        sockets.delete(ws);
        const remaining = Math.max(0, (socketsPerIp.get(ip) ?? 1) - 1);
        if (remaining === 0) socketsPerIp.delete(ip);
        else socketsPerIp.set(ip, remaining);
      });
      hub.attach(createSocketAdapter(ws));
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of sockets) {
      if (!aliveSocket(ws)) {
        ws.terminate();
        continue;
      }
      ws.__gamelinkAlive = false;
      ws.ping();
    }
  }, config.heartbeatIntervalMs);
  heartbeat.unref?.();

  let closing = false;
  return {
    server,
    hub,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = error => { server.off("listening", onListening); reject(error); };
        const onListening = () => { server.off("error", onError); resolve(server.address()); };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(config.port, config.host);
      });
    },
    async close() {
      if (closing) return;
      closing = true;
      clearInterval(heartbeat);
      hub.close();
      for (const ws of sockets) ws.terminate();
      await new Promise(resolve => wss.close(() => resolve()));
      if (server.listening) {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    }
  };

  function aliveSocket(ws) {
    return ws.__gamelinkAlive !== false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createBackendServer();
  const address = await app.listen();
  console.info(`GameLink backend listening on http://${address.address}:${address.port}`);
  const shutdown = async signal => {
    console.info(`Received ${signal}; shutting down.`);
    try { await app.close(); process.exitCode = 0; }
    catch (error) { console.error(error); process.exitCode = 1; }
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}
