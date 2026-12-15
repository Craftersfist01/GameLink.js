import { createHash, randomUUID } from "node:crypto";
import { createClient } from "redis";

const CHANNEL = "gamelink:cluster:events";
const ROOM_PREFIX = "gamelink:cluster:room:";
const SERVER_PREFIX = "gamelink:cluster:server:";
const RATE_PREFIX = "gamelink:cluster:rate:";

const JOIN_SCRIPT = `
local room = KEYS[1]
local player = ARGV[1]
local server = ARGV[2]
local maxPlayers = tonumber(ARGV[3])
local serverPrefix = ARGV[4]
local members = redis.call('HGETALL', room)
local peers = {}
for i = 1, #members, 2 do
  local member = members[i]
  local owner = members[i + 1]
  if redis.call('EXISTS', serverPrefix .. owner) == 0 then
    redis.call('HDEL', room, member)
  else
    if member == player then return { -1 } end
    table.insert(peers, member)
  end
end
if #peers >= maxPlayers then return { -2 } end
redis.call('HSET', room, player, server)
redis.call('EXPIRE', room, 120)
return peers
`;
const RATE_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
if count > tonumber(ARGV[2]) then return 0 end
return 1
`;

function roomKey(gameId, roomId) {
  const digest = createHash("sha256").update(JSON.stringify([gameId, roomId])).digest("hex");
  return ROOM_PREFIX + digest;
}

/**
 * Redis-backed room directory and cross-instance signaling event bus.
 * Membership is leased to a live server heartbeat and stale owners are pruned on join.
 */
export async function createRedisSignalingCluster(url, { serverId = randomUUID(), logger = console } = {}) {
  const publisher = createClient({ url });
  const subscriber = publisher.duplicate();
  publisher.on("error", error => logger.error?.("[GameLink Redis publisher]", error));
  subscriber.on("error", error => logger.error?.("[GameLink Redis subscriber]", error));
  await Promise.all([publisher.connect(), subscriber.connect()]);
  const listeners = new Set();
  const joinedRooms = new Map();
  const serverKey = SERVER_PREFIX + serverId;
  await publisher.set(serverKey, "1", { EX: 60 });

  await subscriber.subscribe(CHANNEL, message => {
    let event;
    try { event = JSON.parse(message); } catch { return; }
    if (!event || event.sourceServerId === serverId) return;
    if (event.kind === "relay" && event.targetServerId !== serverId) return;
    if (event.kind !== "relay" && event.kind !== "presence" && event.kind !== "snapshot" && event.kind !== "key-manifest") return;
    for (const listener of listeners) {
      try { listener(event); } catch (error) { logger.error?.("[GameLink Redis delivery]", error); }
    }
  });

  let closed = false;
  let heartbeatTask = Promise.resolve();
  const heartbeat = setInterval(() => {
    heartbeatTask = heartbeatTask.then(async () => {
      if (closed) return;
      await publisher.set(serverKey, "1", { EX: 60 });
      for (const key of joinedRooms.keys()) await publisher.expire(key, 120);
    }).catch(error => logger.error?.("[GameLink Redis heartbeat]", error));
  }, 20_000);
  heartbeat.unref?.();

  return {
    serverId,
    async join(context, maxPlayers) {
      if (closed) throw new Error("Redis signaling cluster is closed.");
      const result = await publisher.eval(JOIN_SCRIPT, {
        keys: [roomKey(context.gameId, context.roomId)],
        arguments: [context.playerId, serverId, String(maxPlayers), SERVER_PREFIX]
      });
      if (Array.isArray(result) && result[0] === -1) throw new Error("Player is already connected to this room.");
      if (Array.isArray(result) && result[0] === -2) throw new Error("Room is full.");
      if (!Array.isArray(result)) throw new Error("Redis returned an invalid room admission result.");
      const key = roomKey(context.gameId, context.roomId);
      const members = joinedRooms.get(key) ?? new Set();
      members.add(context.playerId);
      joinedRooms.set(key, members);
      return result.map(String);
    },
    async isMember(context, playerId) {
      if (closed) throw new Error("Redis signaling cluster is closed.");
      const key = roomKey(context.gameId, context.roomId);
      const owner = await publisher.hGet(key, playerId);
      if (!owner) return false;
      if (await publisher.exists(SERVER_PREFIX + owner) === 0) {
        await publisher.hDel(key, playerId);
        return false;
      }
      return true;
    },
    async leave(context) {
      if (closed) return;
      const key = roomKey(context.gameId, context.roomId);
      await publisher.eval(`
        redis.call('HDEL', KEYS[1], ARGV[1])
        if redis.call('HLEN', KEYS[1]) == 0 then redis.call('DEL', KEYS[1]) end
        return 1
      `, { keys: [key], arguments: [context.playerId] });
      const members = joinedRooms.get(key);
      members?.delete(context.playerId);
      if (members?.size === 0) joinedRooms.delete(key);
    },
    async send(context, targetPlayerId, payload) {
      if (closed) return false;
      const key = roomKey(context.gameId, context.roomId);
      const owner = await publisher.hGet(key, targetPlayerId);
      if (!owner) return false;
      if (await publisher.exists(SERVER_PREFIX + owner) === 0) {
        await publisher.hDel(key, targetPlayerId);
        return false;
      }
      await publisher.publish(CHANNEL, JSON.stringify({
        kind: "relay", sourceServerId: serverId, targetServerId: owner,
        context, targetPlayerId, payload
      }));
      return true;
    },
    async publishPresence(context, event) {
      if (closed) return;
      await publisher.publish(CHANNEL, JSON.stringify({ kind: "presence", sourceServerId: serverId, event, context }));
    },
    async publishSnapshot({ gameId, roomId, snapshot }) {
      if (closed) return;
      await publisher.publish(CHANNEL, JSON.stringify({
        kind: "snapshot", sourceServerId: serverId, gameId, roomId, snapshot
      }));
    },
    async publishKeyManifest({ playerId, envelope }) {
      if (closed) return;
      await publisher.publish(CHANNEL, JSON.stringify({
        kind: "key-manifest", sourceServerId: serverId, playerId, envelope
      }));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async consumeRateLimit(key, limit, windowMs) {
      if (closed) throw new Error("Redis signaling cluster is closed.");
      const safeKey = createHash("sha256").update(key).digest("hex");
      const allowed = await publisher.eval(RATE_SCRIPT, {
        keys: [RATE_PREFIX + safeKey],
        arguments: [String(windowMs), String(limit)]
      });
      return Number(allowed) === 1;
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      await heartbeatTask;
      await publisher.del(serverKey);
      joinedRooms.clear();
      await Promise.all([subscriber.quit(), publisher.quit()]);
      listeners.clear();
    }
  };
}
