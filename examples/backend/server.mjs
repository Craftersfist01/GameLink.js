import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import "dotenv/config";
import { AuthoritativeRoom, SignalingHub } from "../../dist/gamelink.js";
import { WebSocketServer, WebSocket } from "ws";
import { createRedisSignalingCluster } from "./redis-cluster.mjs";
import { createPostgresRoomStore } from "./postgres-store.mjs";
import { createPostgresReplicaStabilityStore } from "./replica-stability-store.mjs";
import { createPostgresKeyManifestStore } from "./key-manifest-store.mjs";

function positiveInteger(value, fallback, name) {
  const parsed = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new TypeError(`${name} must be a positive safe integer.`);
  return parsed;
}

function readConfig(env) {
  const secret = env.GAMELINK_TOKEN_SECRET ?? "";
  if (Buffer.byteLength(secret, "utf8") < 32) throw new Error("GAMELINK_TOKEN_SECRET must contain at least 32 bytes.");
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean);
  if (allowedOrigins.length === 0) throw new Error("Set ALLOWED_ORIGINS to a comma-separated origin allowlist.");
  for (const origin of allowedOrigins) {
    let parsed;
    try { parsed = new URL(origin); } catch { throw new Error(`Invalid allowed origin: ${origin}`); }
    if (parsed.origin !== origin || !["http:", "https:"].includes(parsed.protocol)) {
      throw new Error(`Allowed origins must be exact HTTP(S) origins: ${origin}`);
    }
  }
  const port = env.PORT === undefined || env.PORT === "" ? 8787 : Number(env.PORT);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new TypeError("PORT must be an integer from 0 to 65535.");
  const turnUrls = (env.TURN_URLS ?? "").split(",").map(value => value.trim()).filter(Boolean);
  const turnSecret = env.TURN_SHARED_SECRET ?? "";
  const replicaRegistrySecret = env.REPLICA_REGISTRY_SECRET ?? "";
  const manifestPrivateKeyPkcs8 = env.GAMELINK_MANIFEST_PRIVATE_KEY ?? "";
  const manifestPublicKeySpki = env.GAMELINK_MANIFEST_PUBLIC_KEY ?? "";
  if (Boolean(manifestPrivateKeyPkcs8) !== Boolean(manifestPublicKeySpki)) throw new Error("GAMELINK_MANIFEST_PRIVATE_KEY and GAMELINK_MANIFEST_PUBLIC_KEY must be configured together.");
  if ((manifestPrivateKeyPkcs8 || manifestPublicKeySpki) && !env.DATABASE_URL) throw new Error("DATABASE_URL is required when signed key manifests are enabled.");
  const metricsEnabled = env.METRICS_ENABLED === "true";
  const metricsToken = env.METRICS_TOKEN ?? "";
  if (metricsEnabled && Buffer.byteLength(metricsToken, "utf8") < 32) {
    throw new Error("METRICS_TOKEN must contain at least 32 bytes when METRICS_ENABLED=true.");
  }
  if (replicaRegistrySecret && Buffer.byteLength(replicaRegistrySecret, "utf8") < 32) {
    throw new Error("REPLICA_REGISTRY_SECRET must contain at least 32 bytes when configured.");
  }
  if (turnUrls.some(url => !/^turns?:/i.test(url))) throw new Error("TURN_URLS entries must use turn: or turns: schemes.");
  if (turnUrls.length > 0 && Buffer.byteLength(turnSecret, "utf8") < 32) {
    throw new Error("TURN_SHARED_SECRET must contain at least 32 bytes when TURN_URLS is configured.");
  }
  if (turnUrls.length === 0 && turnSecret) throw new Error("TURN_URLS is required when TURN_SHARED_SECRET is set.");
  return {
    secret, allowedOrigins: new Set(allowedOrigins), host: env.HOST || "127.0.0.1", port,
    maxConnections: positiveInteger(env.MAX_CONNECTIONS, 1000, "MAX_CONNECTIONS"),
    maxConnectionsPerIp: positiveInteger(env.MAX_CONNECTIONS_PER_IP, 20, "MAX_CONNECTIONS_PER_IP"),
    maxMessageBytes: positiveInteger(env.MAX_MESSAGE_BYTES, 64 * 1024, "MAX_MESSAGE_BYTES"),
    maxApiBodyBytes: positiveInteger(env.MAX_API_BODY_BYTES, 64 * 1024, "MAX_API_BODY_BYTES"),
    maxRooms: positiveInteger(env.MAX_ROOMS, 1000, "MAX_ROOMS"),
    maxPlayersPerRoom: positiveInteger(env.MAX_PLAYERS_PER_ROOM, 8, "MAX_PLAYERS_PER_ROOM"),
    messageRateLimit: positiveInteger(env.MESSAGE_RATE_LIMIT, 40, "MESSAGE_RATE_LIMIT"),
    messageRateWindowMs: positiveInteger(env.MESSAGE_RATE_WINDOW_MS, 10_000, "MESSAGE_RATE_WINDOW_MS"),
    heartbeatIntervalMs: positiveInteger(env.HEARTBEAT_INTERVAL_MS, 30_000, "HEARTBEAT_INTERVAL_MS"),
    turnUrls, turnSecret, turnTtlSeconds: positiveInteger(env.TURN_TTL_SECONDS, 600, "TURN_TTL_SECONDS"),
    replicaRegistrySecret, manifestPrivateKeyPkcs8, manifestPublicKeySpki,
    metricsEnabled, metricsToken,
    redisUrl: env.REDIS_URL ?? "",
    databaseUrl: env.DATABASE_URL ?? "",
    databaseSsl: env.DATABASE_SSL === "true",
    gameRulesModule: env.GAME_RULES_MODULE || "./examples/backend/game-rules.mjs"
  };
}

/** Verify base64url(JSON { sub, exp, nbf? }).base64url(HMAC-SHA256(payload)). */
export function verifyPlayerToken(token, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string" || token.length > 4096) throw new Error("Invalid token.");
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error("Invalid token.");
  const [encodedPayload, encodedSignature] = parts;
  const expected = createHmac("sha256", secret).update(encodedPayload).digest();
  const actual = Buffer.from(encodedSignature, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("Invalid token signature.");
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

/** Create coturn REST API credentials. The shared secret never leaves this process. */
export function createCoturnIceServers({ urls, secret, ttlSeconds = 600 }, playerId, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!Array.isArray(urls) || urls.length === 0) return [];
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) throw new Error("TURN shared secret is not configured securely.");
  if (typeof playerId !== "string" || !playerId.trim()) throw new TypeError("playerId is required for TURN credentials.");
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) throw new RangeError("ttlSeconds must be a positive safe integer.");
  const username = `${nowSeconds + ttlSeconds}:${playerId}`;
  const credential = createHmac("sha1", secret).update(username).digest("base64");
  return [{ urls, username, credential }];
}

function createSocketAdapter(socket) {
  return {
    send(data) {
      if (socket.readyState !== WebSocket.OPEN) throw new Error("WebSocket is not open.");
      socket.send(data);
    },
    close(code, reason) {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(code, reason);
    },
    onMessage(listener) {
      const handler = (data, isBinary) => {
        if (isBinary) { socket.close(1003, "Only text signaling frames are supported."); return; }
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

function sendJson(response, status, value, origin) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...(origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {})
  });
  response.end(body);
}

async function readJsonBody(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error("Request body exceeds the configured size limit."), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
    return value;
  } catch {
    throw Object.assign(new Error("Request body must be a valid JSON object."), { statusCode: 400 });
  }
}

function validRouteId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function scopedReplicaPrefix(playerId) {
  return createHash("sha256").update(playerId).digest("hex").slice(0, 32) + ":";
}

function scopedReplicaId(playerId, replicaId) {
  if (typeof replicaId !== "string" || !/^[a-zA-Z0-9._-]{1,95}$/.test(replicaId)) {
    throw new TypeError("replicaId must be 1-95 characters using letters, numbers, dot, underscore or hyphen.");
  }
  return scopedReplicaPrefix(playerId) + replicaId;
}

export function createBackendServer({ env = process.env, logger = console } = {}) {
  const config = readConfig(env);
  const socketsPerIp = new Map();
  const sockets = new Set();
  const httpRequestCounts = new Map();
  let cluster;
  let roomStore;
  let replicaStabilityStore;
  let keyManifestStore;
  let hub;
  let rulesPromise;
  let initialization;
  const snapshotSubscribers = new Map();
  const keyManifestSubscribers = new Map();
  const localRoomMembers = new Map();
  const replicaCleanupTasks = new Set();
  let unsubscribeClusterSnapshots;

  function roomEventKey(gameId, roomId) {
    return createHash("sha256").update(JSON.stringify([gameId, roomId])).digest("hex");
  }

  function trackLocalRoomMember(context, joined) {
    const key = roomEventKey(context.gameId, context.roomId);
    const members = localRoomMembers.get(key) ?? new Set();
    if (joined) members.add(context.playerId);
    else members.delete(context.playerId);
    if (members.size === 0) localRoomMembers.delete(key);
    else localRoomMembers.set(key, members);
  }

  async function isRoomMember(gameId, roomId, playerId) {
    if (cluster?.isMember) return cluster.isMember({ gameId, roomId }, playerId);
    return localRoomMembers.get(roomEventKey(gameId, roomId))?.has(playerId) ?? false;
  }

  function writeSnapshotEvent(subscriber, snapshot) {
    if (subscriber.closed || snapshot.version <= subscriber.lastVersion) return;
    subscriber.lastVersion = snapshot.version;
    subscriber.response.write("id: " + snapshot.version + "\nevent: snapshot\ndata: " + JSON.stringify(snapshot) + "\n\n");
  }

  function broadcastSnapshot(gameId, roomId, snapshot) {
    const subscribers = snapshotSubscribers.get(roomEventKey(gameId, roomId)) ?? [];
    for (const subscriber of subscribers) {
      if (!subscriber.ready) subscriber.pending.push(snapshot);
      else writeSnapshotEvent(subscriber, snapshot);
    }
  }

  async function publishSnapshot(gameId, roomId, snapshot) {
    broadcastSnapshot(gameId, roomId, snapshot);
    if (cluster?.publishSnapshot) {
      try { await cluster.publishSnapshot({ gameId, roomId, snapshot }); }
      catch (error) { logger.error?.("[GameLink snapshot publish]", error); }
    }
  }

  
  function writeKeyManifestEvent(subscriber, envelope) {
    if (subscriber.closed || envelope.manifest.sequence <= subscriber.lastSequence) return;
    subscriber.lastSequence = envelope.manifest.sequence;
    subscriber.response.write("id: " + envelope.manifest.sequence + "\nevent: key-manifest\ndata: " + JSON.stringify(envelope) + "\n\n");
  }

  function broadcastKeyManifest(playerId, envelope) {
    const subscribers = keyManifestSubscribers.get(playerId) ?? [];
    for (const subscriber of subscribers) {
      if (!subscriber.ready) subscriber.pending.push(envelope);
      else writeKeyManifestEvent(subscriber, envelope);
    }
  }

  async function publishKeyManifest(playerId, envelope) {
    broadcastKeyManifest(playerId, envelope);
    if (cluster?.publishKeyManifest) {
      try { await cluster.publishKeyManifest({ playerId, envelope }); }
      catch (error) { logger.error?.("[GameLink key manifest publish]", error); }
    }
  }

  async function initialize() {
    if (initialization) return initialization;
    initialization = (async () => {
      if (config.redisUrl) cluster = await createRedisSignalingCluster(config.redisUrl, { logger });
      if (config.databaseUrl) {
        roomStore = createPostgresRoomStore(config.databaseUrl, { ssl: config.databaseSsl });
        await roomStore.ensureSchema();
        replicaStabilityStore = createPostgresReplicaStabilityStore(config.databaseUrl, { ssl: config.databaseSsl });
        await replicaStabilityStore.ensureSchema();
        if (config.manifestPrivateKeyPkcs8) {
          keyManifestStore = createPostgresKeyManifestStore(config.databaseUrl, {
            privateKeyPkcs8: config.manifestPrivateKeyPkcs8, publicKeySpki: config.manifestPublicKeySpki, ssl: config.databaseSsl
          });
          await keyManifestStore.ensureSchema();
        }
      }
      hub = new SignalingHub({
        authenticate: token => verifyPlayerToken(token, config.secret),
        getIceServers: context => createCoturnIceServers({
          urls: config.turnUrls, secret: config.turnSecret, ttlSeconds: config.turnTtlSeconds
        }, context.playerId),
        ...(cluster ? { cluster } : {}),
        maxMessageBytes: config.maxMessageBytes,
        maxRooms: config.maxRooms,
        maxPlayersPerRoom: config.maxPlayersPerRoom
      });
      if (cluster?.subscribe) {
        unsubscribeClusterSnapshots = cluster.subscribe(event => {
          if (event.kind === "snapshot" && event.gameId && event.roomId && event.snapshot) {
            broadcastSnapshot(event.gameId, event.roomId, event.snapshot);
          } else if (event.kind === "key-manifest" && event.playerId && event.envelope) {
            broadcastKeyManifest(event.playerId, event.envelope);
          }
        });
      }
      hub.on("error", event => logger.error?.("[GameLink signaling]", event.error));
      hub.on("join", context => { trackLocalRoomMember(context, true); logger.info?.("[GameLink join]", context.gameId, context.roomId, context.playerId); });
      hub.on("leave", context => {
        trackLocalRoomMember(context, false);
        logger.info?.("[GameLink leave]", context.gameId, context.roomId, context.playerId);
        if (replicaStabilityStore) {
          const task = replicaStabilityStore.unregisterOwner(
            context.gameId, context.roomId, scopedReplicaPrefix(context.playerId)
          ).catch(error => logger.error?.("[GameLink replica leave cleanup]", error))
            .finally(() => replicaCleanupTasks.delete(task));
          replicaCleanupTasks.add(task);
        }
      });
    })();
    try { await initialization; } catch (error) { initialization = undefined; throw error; }
  }

  async function getRulesModule() {
    if (!rulesPromise) {
      const moduleUrl = pathToFileURL(resolve(config.gameRulesModule)).href;
      rulesPromise = import(moduleUrl);
    }
    const module = await rulesPromise;
    if (typeof module.createRoomDefinition !== "function") throw new Error("GAME_RULES_MODULE must export createRoomDefinition({ gameId, roomId }).");
    return module;
  }

  async function withAuthoritativeRoom(gameId, roomId, operation) {
    if (!roomStore) throw Object.assign(new Error("Authoritative API requires DATABASE_URL."), { statusCode: 503 });
    const internalRoomId = createHash("sha256").update(JSON.stringify([gameId, roomId])).digest("hex");
    return roomStore.withRoomLock(internalRoomId, async transactionStore => {
      const rules = await getRulesModule();
      const definition = await rules.createRoomDefinition({ gameId, roomId });
      if (!definition || typeof definition.authorize !== "function" || typeof definition.reduce !== "function"
        || !Object.prototype.hasOwnProperty.call(definition, "initialState")) {
        throw new Error("Game rules module returned an invalid room definition.");
      }
      const roomStoreAdapter = {
        async load() {
          const snapshot = await transactionStore.load(internalRoomId);
          return snapshot ? { ...snapshot, roomId } : undefined;
        },
        save(snapshot) {
          return transactionStore.save({ ...snapshot, roomId: internalRoomId });
        }
      };
      const room = await AuthoritativeRoom.open(roomId, definition.initialState, {
        authorize: definition.authorize,
        reduce: definition.reduce,
        store: roomStoreAdapter
      });
      try {
        const result = await operation(room);
        return result;
      } finally {
        await room.flush();
        room.close();
      }
    });
  }

  async function handleHttp(request, response) {
    const origin = request.headers.origin;
    if (origin && !config.allowedOrigins.has(origin)) {
      sendJson(response, 403, { error: "Origin is not allowed." });
      return;
    }
    if (request.method === "OPTIONS" && request.url?.startsWith("/api/")) {
      response.writeHead(204, {
        "access-control-allow-origin": origin || "",
        "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-max-age": "600",
        vary: "Origin"
      });
      response.end();
      return;
    }
    if (request.method === "GET" && request.url === "/metrics") {
      if (!config.metricsEnabled) { sendJson(response, 404, { error: "Not found." }); return; }
      const bearer = /^Bearer (.+)$/.exec(request.headers.authorization || "");
      const expected = Buffer.from(config.metricsToken, "utf8");
      const actual = Buffer.from(bearer?.[1] ?? "", "utf8");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        sendJson(response, 401, { error: "Metrics bearer token required." });
        return;
      }
      const snapshotSubscriberCount = [...snapshotSubscribers.values()]
        .reduce((total, subscribers) => total + subscribers.size, 0);
      const lines = [
        "# HELP gamelink_backend_up Backend process is running.",
        "# TYPE gamelink_backend_up gauge",
        "gamelink_backend_up 1",
        "# HELP gamelink_backend_websocket_connections Active WebSocket connections.",
        "# TYPE gamelink_backend_websocket_connections gauge",
        "gamelink_backend_websocket_connections " + sockets.size,
        "# HELP gamelink_backend_snapshot_subscribers Active SSE snapshot subscribers.",
        "# TYPE gamelink_backend_snapshot_subscribers gauge",
        "gamelink_backend_snapshot_subscribers " + snapshotSubscriberCount,
        "# HELP gamelink_backend_signaling_rooms Active signaling rooms.",
        "# TYPE gamelink_backend_signaling_rooms gauge",
        "gamelink_backend_signaling_rooms " + (hub?.roomCount ?? 0),
        "# HELP gamelink_backend_signaling_clients Active signaling clients.",
        "# TYPE gamelink_backend_signaling_clients gauge",
        "gamelink_backend_signaling_clients " + (hub?.clientCount ?? 0),
        "# HELP gamelink_backend_database_connected PostgreSQL connection configured.",
        "# TYPE gamelink_backend_database_connected gauge",
        "gamelink_backend_database_connected " + (roomStore ? 1 : 0),
        "# HELP gamelink_backend_redis_connected Redis connection configured.",
        "# TYPE gamelink_backend_redis_connected gauge",
        "gamelink_backend_redis_connected " + (cluster ? 1 : 0),
        "# HELP gamelink_backend_replica_registry_enabled Trusted replica registry configured.",
        "# TYPE gamelink_backend_replica_registry_enabled gauge",
        "gamelink_backend_replica_registry_enabled " + (replicaStabilityStore && config.replicaRegistrySecret ? 1 : 0),
        "# HELP gamelink_process_uptime_seconds Process uptime in seconds.",
        "# TYPE gamelink_process_uptime_seconds gauge",
        "gamelink_process_uptime_seconds " + process.uptime(),
        "# HELP gamelink_process_resident_memory_bytes Resident memory in bytes.",
        "# TYPE gamelink_process_resident_memory_bytes gauge",
        "gamelink_process_resident_memory_bytes " + process.memoryUsage().rss,
        "# HELP gamelink_http_requests_total Completed HTTP requests by method, route and status.",
        "# TYPE gamelink_http_requests_total counter"
      ];
      for (const [key, count] of httpRequestCounts) {
        const [method, route, status] = key.split("|");
        lines.push('gamelink_http_requests_total{method="' + method + '",route="' + route + '",status="' + status + '"} ' + count);
      }
      response.writeHead(200, {
        "content-type": "text/plain; version=0.0.4; charset=utf-8",
        "cache-control": "no-store"
      });
      response.end(lines.join("\n") + "\n");
      return;
    }
    if (request.method === "GET" && request.url === "/health") {
      sendJson(response, 200, {
        status: "ok",
        signaling: { rooms: hub?.roomCount ?? 0, clients: hub?.clientCount ?? 0 },
        redis: cluster ? "connected" : "not-configured",
        database: roomStore ? "connected" : "not-configured",
        replicaStability: !replicaStabilityStore ? "not-configured" : config.replicaRegistrySecret ? "enabled" : "service-key-required"
      });
      return;
    }

    const publicManifestEventsMatch = /^\/api\/players\/([^/]+)\/key-manifest\/events$/.exec(request.url || "");
    const publicManifestMatch = /^\/api\/players\/([^/]+)\/key-manifest$/.exec(request.url || "");
    const ownManifestMatch = /^\/api\/me\/key-manifest(?:\/([^/]+))?$/.exec(request.url || "");
    if (publicManifestMatch || publicManifestEventsMatch || ownManifestMatch) {
      const bearer = /^Bearer (.+)$/.exec(request.headers.authorization || "");
      if (!bearer) { sendJson(response, 401, { error: "Bearer token required." }, origin); return; }
      let identity;
      try { identity = verifyPlayerToken(bearer[1], config.secret); }
      catch { sendJson(response, 401, { error: "Authentication failed." }, origin); return; }
      if (!keyManifestStore) {
        sendJson(response, 503, { error: "Signed key manifest service is not configured." }, origin);
        return;
      }
      if (cluster?.consumeRateLimit) {
        try {
          const allowed = await cluster.consumeRateLimit(`key-manifest:${identity.playerId}`, 60, 60_000);
          if (!allowed) { sendJson(response, 429, { error: "Rate limit exceeded." }, origin); return; }
        } catch (error) {
          logger.error?.("[GameLink key manifest rate limit]", error);
          sendJson(response, 503, { error: "Rate limiter unavailable." }, origin);
          return;
        }
      }
      try {
        if ((publicManifestMatch || publicManifestEventsMatch) && request.method === "GET") {
          const playerId = decodeURIComponent((publicManifestMatch || publicManifestEventsMatch)[1]);
          if (!validRouteId(playerId)) { sendJson(response, 400, { error: "Invalid player ID." }, origin); return; }
          if (publicManifestEventsMatch) {
            const subscriber = { response, ready: false, pending: [], lastSequence: -1, closed: false };
            const subscribers = keyManifestSubscribers.get(playerId) ?? new Set();
            if (subscribers.size >= 100) { sendJson(response, 429, { error: "Too many key manifest subscribers." }, origin); return; }
            subscribers.add(subscriber);
            keyManifestSubscribers.set(playerId, subscribers);
            let keepAlive;
            const cleanup = () => {
              if (subscriber.closed) return;
              subscriber.closed = true;
              if (keepAlive) clearInterval(keepAlive);
              subscribers.delete(subscriber);
              if (subscribers.size === 0) keyManifestSubscribers.delete(playerId);
            };
            response.on("close", cleanup);
            response.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache, no-transform",
              connection: "keep-alive",
              "x-accel-buffering": "no",
              ...(origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {})
            });
            response.write("retry: 2000\\n\\n");
            keepAlive = setInterval(() => {
              if (!subscriber.closed) response.write(": keep-alive\\n\\n");
            }, 20_000);
            keepAlive.unref?.();
            const current = await keyManifestStore.get(playerId);
            if (!current) { response.end(); return; }
            await publishKeyManifest(playerId, current);
            if (subscriber.closed) return;
            writeKeyManifestEvent(subscriber, current);
            subscriber.ready = true;
            for (const pending of subscriber.pending) writeKeyManifestEvent(subscriber, pending);
            subscriber.pending.length = 0;
            return;
          }
          const envelope = await keyManifestStore.get(playerId);
          if (!envelope) { sendJson(response, 404, { error: "No key manifest exists for this player." }, origin); return; }
          await publishKeyManifest(playerId, envelope);
          sendJson(response, 200, envelope, origin);
          return;
        }
        if (ownManifestMatch && !ownManifestMatch[1] && request.method === "POST") {
          const body = await readJsonBody(request, config.maxApiBodyBytes);
          const envelope = await keyManifestStore.publish(identity.playerId, body.keyId, body.publicKeySpki, body.proof);
          await publishKeyManifest(identity.playerId, envelope);
          sendJson(response, 200, envelope, origin);
          return;
        }
        if (ownManifestMatch && ownManifestMatch[1] && request.method === "DELETE") {
          const keyId = decodeURIComponent(ownManifestMatch[1]);
          const envelope = await keyManifestStore.revoke(identity.playerId, keyId);
          await publishKeyManifest(identity.playerId, envelope);
          sendJson(response, 200, envelope, origin);
          return;
        }
        sendJson(response, 405, { error: "Method not allowed." }, origin);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = error?.statusCode ?? (error instanceof TypeError || error instanceof RangeError ? 400
          : /proof-of-possession/i.test(message) ? 403
          : /not active|cannot be rebound|revoked key ID/i.test(message) ? 409 : 500);
        sendJson(response, status, { error: status >= 500 ? "Internal server error." : message }, origin);
      }
      return;
    }

    const discoveryUrl = new URL(request.url || "/", "http://localhost");
    const discoveryMatch = /^\/api\/games\/([^/]+)\/rooms$/.exec(discoveryUrl.pathname);
    if (request.method === "GET" && discoveryMatch) {
      let gameId;
      try { gameId = decodeURIComponent(discoveryMatch[1]); }
      catch { sendJson(response, 400, { error: "Invalid game ID." }, origin); return; }
      if (!validRouteId(gameId)) {
        sendJson(response, 400, { error: "gameId must contain 1 to 128 characters." }, origin); return;
      }
      const bearer = /^Bearer (.+)$/.exec(request.headers.authorization || "");
      if (!bearer) { sendJson(response, 401, { error: "Bearer token required." }, origin); return; }
      let identity;
      try { identity = verifyPlayerToken(bearer[1], config.secret); }
      catch { sendJson(response, 401, { error: "Authentication failed." }, origin); return; }
      if (cluster?.consumeRateLimit) {
        try {
          const allowed = await cluster.consumeRateLimit("room-discovery:" + identity.playerId, 30, 60_000);
          if (!allowed) { sendJson(response, 429, { error: "Room discovery rate limit exceeded." }, origin); return; }
        } catch (error) {
          logger.error?.("[GameLink room discovery rate limit]", error);
          sendJson(response, 503, { error: "Room discovery is temporarily unavailable." }, origin);
          return;
        }
      }
      const requestedLimit = Number(discoveryUrl.searchParams.get("limit") ?? 50);
      if (!Number.isSafeInteger(requestedLimit) || requestedLimit <= 0 || requestedLimit > 50) {
        sendJson(response, 400, { error: "limit must be an integer from 1 to 50." }, origin); return;
      }
      try {
        const rooms = await hub.listRooms(gameId, requestedLimit);
        sendJson(response, 200, { rooms }, origin);
      } catch (error) {
        logger.error?.("[GameLink room discovery]", error);
        sendJson(response, 503, { error: "Room discovery is temporarily unavailable." }, origin);
      }
      return;
    }

    const match = /^\/api\/games\/([^/]+)\/rooms\/([^/]+)\/(snapshot|operations|events|replicas\/(?:register|unregister|heartbeat|synchronized|acknowledge|stable-vector))$/.exec(request.url || "");
    if (!match) { sendJson(response, 404, { error: "Not found." }); return; }
    let gameId;
    let roomId;
    try {
      gameId = decodeURIComponent(match[1]);
      roomId = decodeURIComponent(match[2]);
    } catch { sendJson(response, 400, { error: "Invalid room path." }, origin); return; }
    if (!validRouteId(gameId) || !validRouteId(roomId)) {
      sendJson(response, 400, { error: "gameId and roomId must contain 1 to 128 characters." }, origin); return;
    }

    const authorization = request.headers.authorization || "";
    const bearer = /^Bearer (.+)$/.exec(authorization);
    if (!bearer) { sendJson(response, 401, { error: "Bearer token required." }, origin); return; }
    let identity;
    try { identity = verifyPlayerToken(bearer[1], config.secret); }
    catch { sendJson(response, 401, { error: "Authentication failed." }, origin); return; }

    if (match[3].startsWith("replicas/")) {
      const action = match[3].slice("replicas/".length);
      if (["synchronized", "acknowledge", "stable-vector"].includes(action)) {
        const expected = Buffer.from(config.replicaRegistrySecret, "utf8");
        const provided = Buffer.from(
          typeof request.headers["x-gamelink-replica-registry-key"] === "string"
            ? request.headers["x-gamelink-replica-registry-key"] : "",
          "utf8"
        );
        if (expected.length < 32 || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
          sendJson(response, config.replicaRegistrySecret ? 403 : 503, {
            error: config.replicaRegistrySecret ? "Replica registry service authentication failed." : "Replica registry service actions are disabled."
          }, origin);
          return;
        }
      }
    }

    if (cluster?.consumeRateLimit) {
      try {
        const allowed = await cluster.consumeRateLimit(`api:${request.socket.remoteAddress || "unknown"}`, 120, 60_000);
        if (!allowed) { sendJson(response, 429, { error: "Rate limit exceeded." }, origin); return; }
      } catch (error) {
        logger.error?.("[GameLink API distributed rate limit]", error);
        sendJson(response, 503, { error: "Rate limiter unavailable." }, origin);
        return;
      }
    }

    try {
      if (match[3].startsWith("replicas/")) {
        if (!replicaStabilityStore) {
          sendJson(response, 503, { error: "Replica stability API requires DATABASE_URL." }, origin);
          return;
        }
        const action = match[3].slice("replicas/".length);
        if (["register", "heartbeat", "synchronized", "acknowledge"].includes(action)
          && !(await isRoomMember(gameId, roomId, identity.playerId))) {
          sendJson(response, 403, { error: "Player must be an active member of this game room." }, origin);
          return;
        }
        if (action === "stable-vector" && request.method === "GET") {
          const stableVector = await replicaStabilityStore.getStableVector(gameId, roomId);
          sendJson(response, 200, { stableVector }, origin);
          return;
        }
        if (request.method !== "POST") {
          sendJson(response, 405, { error: "Method not allowed." }, origin);
          return;
        }
        const body = await readJsonBody(request, config.maxApiBodyBytes);
        const replicaId = scopedReplicaId(identity.playerId, body.replicaId);
        if (action === "register") {
          const registration = await replicaStabilityStore.register(gameId, roomId, replicaId);
          sendJson(response, 201, { replicaId: body.replicaId, ...registration }, origin);
          return;
        }
        if (typeof body.sessionId !== "string" || body.sessionId.length < 16 || body.sessionId.length > 256) {
          sendJson(response, 400, { error: "A valid replica sessionId is required." }, origin);
          return;
        }
        if (action === "unregister") {
          const removed = await replicaStabilityStore.unregister(gameId, roomId, replicaId, body.sessionId);
          sendJson(response, 200, { accepted: true, removed }, origin);
          return;
        }
        if (action === "heartbeat") {
          const expiresAt = await replicaStabilityStore.heartbeat(gameId, roomId, replicaId, body.sessionId);
          sendJson(response, 200, { expiresAt }, origin);
          return;
        }
        if (action === "synchronized" || action === "acknowledge") {
          if (!body.acknowledged || typeof body.acknowledged !== "object" || Array.isArray(body.acknowledged)) {
            sendJson(response, 400, { error: "acknowledged must be an actor watermark object." }, origin);
            return;
          }
          if (action === "synchronized") {
            await replicaStabilityStore.markSynchronized(gameId, roomId, replicaId, body.sessionId, body.acknowledged);
          } else {
            await replicaStabilityStore.acknowledge(gameId, roomId, replicaId, body.sessionId, body.acknowledged);
          }
          sendJson(response, 200, { accepted: true }, origin);
          return;
        }
        sendJson(response, 404, { error: "Not found." }, origin);
        return;
      }
      if (match[3] === "events" && request.method === "GET") {
        const key = roomEventKey(gameId, roomId);
        const subscriber = { response, ready: false, pending: [], lastVersion: -1, closed: false };
        const subscribers = snapshotSubscribers.get(key) ?? new Set();
        if (subscribers.size >= 100) {
          sendJson(response, 429, { error: "Too many snapshot subscribers for this room." }, origin);
          return;
        }
        subscribers.add(subscriber);
        snapshotSubscribers.set(key, subscribers);
        let keepAlive;
        const cleanup = () => {
          if (subscriber.closed) return;
          subscriber.closed = true;
          if (keepAlive) clearInterval(keepAlive);
          subscribers.delete(subscriber);
          if (subscribers.size === 0) snapshotSubscribers.delete(key);
        };
        response.on("close", cleanup);
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          ...(origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {})
        });
        response.write("retry: 2000\n\n");
        keepAlive = setInterval(() => {
          if (!subscriber.closed) response.write(": keep-alive\n\n");
        }, 20_000);
        keepAlive.unref?.();
        const snapshot = await withAuthoritativeRoom(gameId, roomId, room => room.getSnapshot());
        if (subscriber.closed) return;
        writeSnapshotEvent(subscriber, snapshot);
        subscriber.ready = true;
        for (const pending of subscriber.pending) writeSnapshotEvent(subscriber, pending);
        subscriber.pending.length = 0;
        return;
      }
      if (match[3] === "snapshot" && request.method === "GET") {
        const snapshot = await withAuthoritativeRoom(gameId, roomId, room => room.getSnapshot());
        sendJson(response, 200, snapshot, origin);
        return;
      }
      if (match[3] === "operations" && request.method === "POST") {
        const body = await readJsonBody(request, config.maxApiBodyBytes);
        if (typeof body.operationId !== "string" || body.operationId.trim().length === 0 || body.operationId.length > 128
          || !Object.prototype.hasOwnProperty.call(body, "action")) {
          sendJson(response, 400, { error: "operationId and action are required." }, origin); return;
        }
        const result = await withAuthoritativeRoom(gameId, roomId, room =>
          room.apply(identity.playerId, body.operationId, body.action, body.expectedVersion));
        if (result.accepted && !result.duplicate) await publishSnapshot(gameId, roomId, result.snapshot);
        sendJson(response, 200, {
          accepted: result.accepted, duplicate: result.duplicate, snapshot: result.snapshot
        }, origin);
        return;
      }
      sendJson(response, 405, { error: "Method not allowed." }, origin);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error?.statusCode ?? (/Version conflict|already has an active session/i.test(message) ? 409
        : /not authorized|missing, expired or fenced/i.test(message) ? 403
        : error instanceof TypeError || error instanceof RangeError ? 400 : 500);
      if (response.headersSent) response.destroy();
      else sendJson(response, status, { error: status >= 500 ? "Internal server error." : message }, origin);
    }
  }

  const server = createServer((request, response) => {
    response.once("finish", () => {
      const path = (request.url || "/").split("?")[0];
      const route = path === "/health" ? "/health"
        : path === "/metrics" ? "/metrics"
        : path.startsWith("/api/games/") && path.endsWith("/rooms") ? "/api/games/:gameId/rooms"
        : path.startsWith("/api/games/") ? "/api/games/:gameId/rooms/:roomId/:action"
        : path === "/signaling" ? "/signaling" : "other";
      const key = (request.method || "GET") + "|" + route + "|" + response.statusCode;
      httpRequestCounts.set(key, (httpRequestCounts.get(key) ?? 0) + 1);
    });
    void handleHttp(request, response).catch(error => {
      logger.error?.("[GameLink HTTP]", error);
      if (!response.headersSent) sendJson(response, 500, { error: "Internal server error." });
      else response.destroy();
    });
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxMessageBytes, perMessageDeflate: false });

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
    if (sockets.size >= config.maxConnections || ipCount >= config.maxConnectionsPerIp) return reject(429, "Too Many Requests");

    wss.handleUpgrade(request, socket, head, ws => {
      sockets.add(ws);
      socketsPerIp.set(ip, ipCount + 1);
      ws.__gamelinkAlive = true;
      let windowStartedAt = Date.now();
      let messagesInWindow = 0;
      ws.on("pong", () => { ws.__gamelinkAlive = true; });
      ws.on("message", () => {
        const now = Date.now();
        if (now - windowStartedAt >= config.messageRateWindowMs) { windowStartedAt = now; messagesInWindow = 0; }
        messagesInWindow += 1;
        if (messagesInWindow > config.messageRateLimit) { ws.close(1008, "Message rate limit exceeded."); return; }
        if (cluster?.consumeRateLimit) {
          void cluster.consumeRateLimit(`ws:${ip}`, config.messageRateLimit, config.messageRateWindowMs)
            .then(allowed => { if (!allowed && ws.readyState === WebSocket.OPEN) ws.close(1008, "Distributed message rate limit exceeded."); })
            .catch(error => {
              logger.error?.("[GameLink WebSocket rate limit]", error);
              if (ws.readyState === WebSocket.OPEN) ws.close(1011, "Rate limiter unavailable.");
            });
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
      if (ws.__gamelinkAlive !== true) { ws.terminate(); continue; }
      ws.__gamelinkAlive = false;
      ws.ping();
    }
  }, config.heartbeatIntervalMs);
  heartbeat.unref?.();

  let closing = false;
  return {
    server,
    get hub() { return hub; },
    async listen() {
      await initialize();
      return new Promise((resolveListen, reject) => {
        const onError = error => { server.off("listening", onListening); reject(error); };
        const onListening = () => { server.off("error", onError); resolveListen(server.address()); };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(config.port, config.host);
      });
    },
    async close() {
      if (closing) return;
      closing = true;
      clearInterval(heartbeat);
      unsubscribeClusterSnapshots?.();
      for (const subscribers of snapshotSubscribers.values()) {
        for (const subscriber of subscribers) subscriber.response.end();
      }
      snapshotSubscribers.clear();
      for (const subscribers of keyManifestSubscribers.values()) {
        for (const subscriber of subscribers) subscriber.response.end();
      }
      keyManifestSubscribers.clear();
      if (hub) await hub.close();
      else if (cluster) await cluster.close();
      for (const ws of sockets) ws.terminate();
      await new Promise(resolveClose => wss.close(() => resolveClose()));
      if (server.listening) await new Promise((resolveClose, reject) =>
        server.close(error => error ? reject(error) : resolveClose()));
      await Promise.all([...replicaCleanupTasks]);
      if (keyManifestStore) await keyManifestStore.close();
      if (replicaStabilityStore) await replicaStabilityStore.close();
      if (roomStore) await roomStore.close();
      else if (cluster) await cluster.close();
    }
  };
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
